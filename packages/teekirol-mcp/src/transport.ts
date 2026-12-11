/**
 * Package-owned stdio pipe transport for the Teekirol MCP developer preview.
 *
 * The transport is the single owner of the process pipes. It reads undecoded
 * LF-delimited bytes in readable mode, admits one dispatched request plus eight
 * queued requests in FIFO order, decides the protocol era, validates every
 * modern per-request envelope before anything reaches the SDK, serves the two
 * static `subscriptions/listen` frames itself, and writes every outbound frame
 * through one serialized LF writer.
 *
 * The SDK entry (`serveStdio`) keeps the pinned instance and the era decision;
 * this module forwards only frames it has already accepted and correlates the
 * responses that come back through `send`.
 */
import { Buffer } from 'node:buffer';
import type { Readable, Writable } from 'node:stream';
import { TextDecoder } from 'node:util';

import {
  isInitializedNotification,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResponse,
  type JSONRPCMessage,
  type JSONRPCNotification,
  type JSONRPCRequest,
  type RequestId,
  type Transport,
} from '@modelcontextprotocol/server';
import { z } from 'zod';

import { isToolName } from './tools.js';

/** Modern revision this preview serves; the only revision accepted in an envelope. */
export const MODERN_REVISION = '2026-07-28';
/** Legacy revision this preview offers in the `initialize` handshake. */
export const LEGACY_REVISION = '2025-11-25';
/** Ordered supported revisions, in preference order. */
export const SUPPORTED_REVISIONS = [MODERN_REVISION, LEGACY_REVISION] as const;

/** Branded, versioned identity used by the SDK instance and the listen result. */
export const SERVER_IDENTITY = { name: '@teekirol/mcp', version: '0.1.0' } as const;

/** Undecoded input budget: retained raw bytes plus the stream's own buffer. */
export const MAX_INPUT_BYTES = 1024 * 1024;
/** Serialized stdout budget, including the frame in flight and Node's buffer. */
export const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
/** Decoded requests allowed to wait for dispatch. */
export const MAX_QUEUED_REQUESTS = 8;
/** No-progress deadline for the serialized writer. */
export const STALL_TIMEOUT_MS = 500;
/** Largest slice handed to one `write` call: the portable Linux `PIPE_BUF`. */
export const WRITE_SLICE_BYTES = 4096;

const PROTOCOL_VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
const CLIENT_CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';
const CLIENT_INFO_KEY = 'io.modelcontextprotocol/clientInfo';
const SUBSCRIPTION_ID_KEY = 'io.modelcontextprotocol/subscriptionId';
const SERVER_INFO_KEY = 'io.modelcontextprotocol/serverInfo';
const LOG_LEVEL_KEY = 'io.modelcontextprotocol/logLevel';
const PROGRESS_TOKEN_KEY = 'progressToken';

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;
const UNSUPPORTED_PROTOCOL_VERSION = -32022;

/** Fixed text for every protocol error code the transport is willing to emit. */
const FIXED_ERROR_MESSAGES: ReadonlyMap<number, string> = new Map([
  [PARSE_ERROR, 'Parse error'],
  [INVALID_REQUEST, 'Invalid Request'],
  [METHOD_NOT_FOUND, 'Method not found'],
  [INVALID_PARAMS, 'Invalid params'],
  [INTERNAL_ERROR, 'Internal error'],
]);

/** Exactly ten ASCII bytes, four digits and two dashes: `YYYY-MM-DD`. */
const REVISION_FORM = /^\d{4}-\d{2}-\d{2}$/;

/** Requests the preview routes; anything else is answered as an unknown method. */
const ROUTED_METHODS: ReadonlySet<string> = new Set([
  'initialize',
  'ping',
  'tools/list',
  'tools/call',
  'server/discover',
  'subscriptions/listen',
]);

/** Members a JSON-RPC request frame may carry, per the public SDK schema. */
const REQUEST_KEYS: ReadonlySet<string> = new Set(['jsonrpc', 'id', 'method', 'params']);

const EMPTY = Buffer.alloc(0);

/**
 * Shared rejection for a frame dropped by cancellation. It is the one write
 * failure that is not reported: cancellation is a normal outcome, while every
 * other rejection (teardown, budget, pipe error) reaches the SDK and leaves the
 * transport closed.
 */
const CANCELLED_FRAME = new Error('cancelled');

/** Fixed diagnostics; each class is written at most once per process. */
export type DiagnosticCode = 'INVALID_FRAME' | 'TRANSPORT_FAILURE';

/** Deterministic clock seam for the stalled-writer deadline. */
export interface TransportClock {
  readonly now: () => number;
  readonly setTimer: (delayMs: number, run: () => void) => unknown;
  readonly clearTimer: (handle: unknown) => void;
}

/** Live protocol-era view exposed for accounting and source tests. */
export type TransportEra = 'unknown' | 'legacy' | 'modern';

/**
 * Deterministic accounting snapshot exposed for source tests. Every byte field
 * is retained state, so a clean shutdown reports zero.
 */
export interface TransportSnapshot {
  readonly era: TransportEra;
  /** Decoded requests waiting for dispatch. */
  readonly queued: number;
  /** Request ID of the single dispatched job, if any. */
  readonly active: RequestId | null;
  /** Whole serialized frames reserved by the writer plus Node's own buffer. */
  readonly outstandingBytes: number;
  /** Whole serialized frames reserved by the writer. */
  readonly reservedBytes: number;
  /**
   * Undecoded bytes retained in the raw remainder and the stdin buffer. A
   * closed transport retains nothing it would still decode, so it reports zero.
   */
  readonly inputBytes: number;
  /** Whether the `notifications/initialized` control frame was delivered. */
  readonly initialized: boolean;
  readonly paused: boolean;
  readonly closed: boolean;
}

export interface PipeTransportOptions {
  readonly stdin: Readable;
  readonly stdout: Writable;
  readonly clock?: TransportClock;
  readonly onDiagnostic?: (code: DiagnosticCode) => void;
  readonly onClosed?: () => void;
}

interface LocalReply {
  readonly code: number;
  readonly message: string;
  readonly data?: Record<string, unknown>;
}

type RequestJob =
  | {
      readonly kind: 'sdk';
      readonly id: RequestId;
      readonly key: string;
      readonly message: JSONRPCRequest;
      readonly abort: AbortController;
      cancelled: boolean;
    }
  | {
      readonly kind: 'reply';
      readonly id: RequestId;
      readonly key: string;
      readonly reply: LocalReply;
      cancelled: boolean;
    }
  | {
      readonly kind: 'listen';
      readonly id: RequestId;
      readonly key: string;
      cancelled: boolean;
    };

type ListenJob = Extract<RequestJob, { kind: 'listen' }>;

/** One serialized frame: a single retained buffer, written in bounded slices. */
interface PendingFrame {
  readonly bytes: Buffer;
  readonly job: RequestJob | null;
  readonly reserved: number;
  readonly settle: (error?: Error) => void;
  offset: number;
  issued: boolean;
}

/**
 * State of the slice the writer has handed to `stdout.write`. The callback and
 * `drain` may each run before or after the other, and a synchronous stream may
 * run the callback before `write` returns, so both are tracked here.
 */
interface SliceState {
  readonly from: number;
  readonly end: number;
  readonly last: boolean;
  inWrite: boolean;
  called: boolean;
  waitDrain: boolean;
  drainSeen: boolean;
}

type EnvelopeVerdict =
  | { readonly kind: 'legacy' }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'unsupported'; readonly requested: string }
  | { readonly kind: 'modern'; readonly version: string };

type RequestPlan =
  | { readonly kind: 'sdk' }
  | { readonly kind: 'listen' }
  | { readonly kind: 'reply'; readonly reply: LocalReply };

/**
 * Wire-exact per-request envelope shapes, mirrored from the pinned SDK's
 * `RequestMetaEnvelopeSchema` for revision 2026-07-28. The public SDK does not
 * export that schema, and the transport must settle a malformed envelope with
 * the fixed `-32602` itself, before delivery, in any era.
 */
const envelopeObject = z.record(z.string(), z.unknown());

const envelopeClientCapabilities = z.object({
  experimental: z.record(z.string(), envelopeObject).optional(),
  sampling: z
    .object({ context: envelopeObject.optional(), tools: envelopeObject.optional() })
    .optional(),
  elicitation: z
    .object({
      form: z.looseObject({ applyDefaults: z.boolean().optional() }).optional(),
      url: envelopeObject.optional(),
    })
    .optional(),
  roots: z.object({ listChanged: z.boolean().optional() }).optional(),
  extensions: z.record(z.string(), envelopeObject).optional(),
});

const envelopeClientInfo = z.object({
  name: z.string(),
  title: z.string().optional(),
  version: z.string(),
  websiteUrl: z.string().optional(),
  description: z.string().optional(),
  icons: z.array(z.record(z.string(), z.unknown())).optional(),
});

const envelopeMeta = z.looseObject({
  [PROGRESS_TOKEN_KEY]: z.union([z.string(), z.number().int()]).optional(),
  [PROTOCOL_VERSION_KEY]: z.string().optional(),
  [CLIENT_INFO_KEY]: envelopeClientInfo.optional(),
  [CLIENT_CAPABILITIES_KEY]: envelopeClientCapabilities.optional(),
  [LOG_LEVEL_KEY]: z
    .enum(['debug', 'info', 'notice', 'warning', 'error', 'critical', 'alert', 'emergency'])
    .optional(),
});

const subscriptionFilter = z.looseObject({
  toolsListChanged: z.boolean().optional(),
  promptsListChanged: z.boolean().optional(),
  resourcesListChanged: z.boolean().optional(),
  resourceSubscriptions: z.array(z.string()).optional(),
});

const utf8 = new TextDecoder('utf-8', { fatal: true });

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Exact UTF-8 bytes `JSON.stringify` spends on one string, both quotes included. */
function encodedStringLength(value: string): number {
  return Buffer.byteLength(JSON.stringify(value), 'utf8');
}

/**
 * Length `JSON.stringify` produces for `value`, measured from the fixed wire
 * primitives and the known outbound structure before the whole frame exists.
 *
 * Every bounded field is measured on its own, so the minified frame and its
 * Buffer are never built to find out that they cannot fit: a string is sized by
 * serializing that one string, which counts its quotes and every escape
 * exactly, and an object member adds its serialized key plus one byte for the
 * colon. Members JSON would skip count as zero, values that are not fixed wire
 * primitives below the depth cap count as zero, so the result stays a lower
 * bound for anything the transport did not construct itself. The exact size is
 * still measured and enforced after serialization, so the budget does not move.
 */
function minimumEncodedLength(value: unknown, depth = 0): number {
  if (depth > 32) return 0;
  if (typeof value === 'string') return encodedStringLength(value);
  if (typeof value === 'number') return Number.isFinite(value) ? String(value).length : 4;
  if (typeof value === 'boolean') return value ? 4 : 5;
  if (value === null) return 4;
  if (Array.isArray(value)) {
    let total = 2;
    for (let index = 0; index < value.length; index += 1) {
      total += (index === 0 ? 0 : 1) + minimumEncodedLength(value[index], depth + 1);
    }
    return total;
  }
  if (!isPlainObject(value)) return 0;
  let total = 2;
  let first = true;
  for (const [key, member] of Object.entries(value)) {
    if (member === undefined || typeof member === 'function' || typeof member === 'symbol') continue;
    const keyBytes = encodedStringLength(key) + 1;
    total += (first ? 0 : 1) + keyBytes + minimumEncodedLength(member, depth + 1);
    first = false;
  }
  return total;
}

/** Mirrors the public SDK `RequestIdSchema`: a string or an integer number. */
function isRequestId(value: unknown): value is RequestId {
  return typeof value === 'string' || (typeof value === 'number' && Number.isInteger(value));
}

function idKey(id: RequestId): string {
  return `${typeof id === 'number' ? 'n' : 's'}:${String(id)}`;
}

/**
 * Validates a revision claim: exactly ten ASCII bytes shaped `YYYY-MM-DD` that
 * name a real calendar date. A JavaScript `$` alone also matches a trailing
 * newline, and the date parts are checked against the month, so both the form
 * and the calendar day are enforced here.
 */
function isRevisionClaim(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 10 || !REVISION_FORM.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const lengths = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= lengths[month - 1];
}

function paramsOf(value: unknown): Record<string, unknown> | undefined {
  return isPlainObject(value) ? value : undefined;
}

function invalidParams(): LocalReply {
  return { code: INVALID_PARAMS, message: 'Invalid params' };
}

function invalidRequest(): LocalReply {
  return { code: INVALID_REQUEST, message: 'Invalid Request' };
}

function methodNotFound(): LocalReply {
  return { code: METHOD_NOT_FOUND, message: 'Method not found' };
}

function unsupportedRevision(requested: string): LocalReply {
  return {
    code: UNSUPPORTED_PROTOCOL_VERSION,
    message: 'Unsupported protocol version',
    data: { requested, supported: [...SUPPORTED_REVISIONS] },
  };
}

function errorFrame(id: RequestId, reply: LocalReply): unknown {
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: reply.code,
      message: reply.message,
      ...(reply.data !== undefined && { data: reply.data }),
    },
  };
}

function initializedNotification(): JSONRPCNotification {
  return { jsonrpc: '2.0', method: 'notifications/initialized' } as JSONRPCNotification;
}

function defaultClock(): TransportClock {
  return {
    // Monotonic, unaffected by wall-clock steps.
    now: () => performance.now(),
    setTimer: (delayMs, run) => setTimeout(run, delayMs),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  };
}

/**
 * Reads one modern-envelope claim off request params.
 *
 * A reserved key claims the modern era even when the version key is absent, so a
 * partial envelope is reported as malformed instead of falling back to legacy.
 * Malformed metadata settles as `-32602` before the revision verdict, so an
 * unsupported revision is answered with `-32022` only when the rest of the
 * envelope is well formed.
 */
function readEnvelope(params: Record<string, unknown> | undefined): EnvelopeVerdict {
  if (params === undefined) return { kind: 'legacy' };
  const meta = params['_meta'];
  if (meta === undefined) return { kind: 'legacy' };
  if (!isPlainObject(meta)) return { kind: 'invalid' };
  const claimed =
    PROTOCOL_VERSION_KEY in meta || CLIENT_CAPABILITIES_KEY in meta || CLIENT_INFO_KEY in meta;
  if (!claimed) return { kind: 'legacy' };
  if (!envelopeMeta.safeParse(meta).success) return { kind: 'invalid' };
  const version = meta[PROTOCOL_VERSION_KEY];
  if (!isRevisionClaim(version)) return { kind: 'invalid' };
  if (!(CLIENT_CAPABILITIES_KEY in meta)) return { kind: 'invalid' };
  if (version !== MODERN_REVISION) return { kind: 'unsupported', requested: version };
  return { kind: 'modern', version };
}

/**
 * Distinguishes a request whose only defect is its `params` (fixed `-32602`)
 * from a broken JSON-RPC envelope (fixed `-32600`). Frames that reach here have
 * already failed the public SDK request guard, so this class covers a
 * non-object `params`, a non-object `_meta`, and a reserved-key claim whose
 * envelope fails the wire-exact shape — the SDK's own metadata check rejects
 * that frame before it becomes a request.
 */
function malformedParamsOnly(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  for (const key of Object.keys(value)) if (!REQUEST_KEYS.has(key)) return false;
  if (value['jsonrpc'] !== '2.0') return false;
  if (typeof value['method'] !== 'string') return false;
  if (!isRequestId(value['id'])) return false;
  const params = value['params'];
  if (params === undefined) return false;
  if (!isPlainObject(params)) return true;
  const meta = params['_meta'];
  if (meta === undefined) return false;
  if (!isPlainObject(meta)) return true;
  return readEnvelope(params).kind === 'invalid';
}

function correlatableId(value: unknown): RequestId | null {
  if (!isPlainObject(value)) return null;
  const id = value['id'];
  return isRequestId(id) ? id : null;
}

function responseId(message: JSONRPCMessage): RequestId | null {
  if (!('result' in message) && !('error' in message)) return null;
  const id = (message as { readonly id?: unknown }).id;
  return isRequestId(id) ? id : null;
}

/**
 * Replaces an SDK protocol error with a fixed code, fixed message and no data,
 * so no SDK diagnostic detail or request value reaches the wire.
 */
function sanitizeResponse(message: JSONRPCMessage): unknown {
  if (!('error' in message)) return message;
  const raw = message as { readonly id?: unknown; readonly error?: unknown };
  const code = isPlainObject(raw.error) && typeof raw.error['code'] === 'number' ? raw.error['code'] : INTERNAL_ERROR;
  const fixed = FIXED_ERROR_MESSAGES.get(code);
  return {
    jsonrpc: '2.0',
    ...(raw.id !== undefined && { id: raw.id }),
    error:
      fixed === undefined
        ? { code: INTERNAL_ERROR, message: 'Internal error' }
        : { code, message: fixed },
  };
}

function callableParams(params: Record<string, unknown> | undefined): boolean {
  const name = params?.['name'];
  if (typeof name !== 'string' || !isToolName(name)) return false;
  const args = params?.['arguments'];
  return args === undefined || isPlainObject(args);
}

function destroyStream(stream: Readable | Writable): void {
  try {
    stream.destroy();
  } catch {
    // The pipe may already be gone; shutdown continues regardless.
  }
}

/**
 * One process's stdio transport: bounded input, era validation, static listen
 * serving, cancellation and the single serialized stdout writer.
 */
export class PipeTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;

  private readonly stdin: Readable;
  private readonly stdout: Writable;
  private readonly clock: TransportClock;
  private readonly onDiagnostic: ((code: DiagnosticCode) => void) | undefined;
  private readonly onClosed: (() => void) | undefined;

  private readonly queue: RequestJob[] = [];
  /**
   * At most one frame is ever pending: every producer awaits its own write
   * (the listen acknowledgment before its completion, the reply before the
   * slot is released), so the writer holds one buffer and one slice.
   */
  private readonly frames: PendingFrame[] = [];

  private started = false;
  private closed = false;
  private pulling = false;
  private pumping = false;
  private paused = false;
  private writing = false;
  private slice: SliceState | null = null;
  private reservedBytes = 0;
  private lastProgressAt = 0;
  private watchdog: unknown;
  /** Pending `setImmediate` that drops the one-shot stdout error guard. */
  private guardRemoval: unknown;

  private raw: Buffer = EMPTY;

  private era: TransportEra = 'unknown';
  private legacyOpened = false;
  private legacyReady = false;
  private legacyInitialized = false;
  private pendingInitialized = false;
  private active: RequestJob | null = null;

  constructor(options: PipeTransportOptions) {
    this.stdin = options.stdin;
    this.stdout = options.stdout;
    this.clock = options.clock ?? defaultClock();
    this.onDiagnostic = options.onDiagnostic;
    this.onClosed = options.onClosed;
  }

  /** Accounting seam for source tests. */
  snapshot(): TransportSnapshot {
    return {
      era: this.era,
      queued: this.queue.length,
      active: this.active === null ? null : this.active.id,
      // A destroyed stream keeps its last buffered chunk; nothing of it is
      // retained work once the transport is closed.
      outstandingBytes: this.closed ? 0 : this.reservedBytes + this.stdout.writableLength,
      reservedBytes: this.reservedBytes,
      inputBytes: this.closed ? 0 : this.raw.length + this.stdin.readableLength,
      initialized: this.legacyInitialized,
      paused: this.paused,
      closed: this.closed,
    };
  }

  get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Abort signal of the dispatched SDK request. Cancellation aborts it locally
   * so the SDK finishes with one correlated completion; the adapter then
   * suppresses that unsent reply and owns slot release.
   */
  activeSignal(): AbortSignal | undefined {
    return this.active?.kind === 'sdk' ? this.active.abort.signal : undefined;
  }

  /**
   * Abort signal for the dispatched request `id`.
   *
   * A cancellation admitted after dispatch but before the SDK starts the
   * handler aborts this signal, so a handler can read it on entry and skip work
   * that is no longer wanted. The SDK still completes exactly once, which is
   * what lets this transport suppress the unsent reply and release the slot.
   */
  requestSignal(id: RequestId): AbortSignal | undefined {
    const active = this.active;
    if (active === null || active.kind !== 'sdk' || active.key !== idKey(id)) return undefined;
    return active.abort.signal;
  }

  async start(): Promise<void> {
    if (this.started) throw new Error('transport already started');
    this.started = true;
    if (this.stdin.readableEnded || this.stdin.destroyed) {
      await this.close();
      return;
    }
    this.stdin.on('readable', this.onReadable);
    this.stdin.on('end', this.onInputEnd);
    this.stdin.on('close', this.onInputEnd);
    this.stdin.on('error', this.onInputError);
    this.stdout.on('error', this.onOutputError);
    this.stdout.on('drain', this.onDrain);
    this.pull();
  }

  /**
   * Accepts one SDK frame. Only the active request's correlated response is
   * written, and a cancelled request's unsent response is suppressed; anything
   * else is discarded so slot accounting stays exact.
   */
  async send(message: JSONRPCMessage): Promise<void> {
    if (this.closed) throw new Error('transport closed');
    const job = this.active;
    const id = responseId(message);
    if (job === null || job.kind !== 'sdk' || id === null || job.key !== idKey(id)) return;
    if (job.cancelled) {
      this.release(job);
      return;
    }
    let written = false;
    try {
      await this.enqueueFrame(sanitizeResponse(message), job);
      written = true;
    } catch (error) {
      if (error !== CANCELLED_FRAME) throw error;
    } finally {
      if (written && job.message.method === 'initialize') {
        // Only a successful handshake initializes the connection. A refused one
        // leaves the era open for a corrected retry, never marks the connection
        // ready, and drops a control frame that arrived before it was owed.
        if ('error' in message) {
          this.era = 'unknown';
          this.legacyOpened = false;
          this.pendingInitialized = false;
        } else {
          this.legacyReady = true;
        }
      }
      this.release(job);
    }
  }

  async close(): Promise<void> {
    this.teardown();
  }

  // --- input ----------------------------------------------------------------

  private readonly onReadable = (): void => {
    this.pull();
  };

  private readonly onInputEnd = (): void => {
    this.finishInput();
  };

  private readonly onInputError = (): void => {
    this.fail('TRANSPORT_FAILURE');
  };

  private readonly onOutputError = (): void => {
    this.fail('TRANSPORT_FAILURE');
  };

  private pull(): void {
    if (this.closed || this.pulling) return;
    this.pulling = true;
    try {
      this.pumpInput();
    } finally {
      this.pulling = false;
    }
  }

  /**
   * Reads retained bytes first, then the stream, and stops decoding the moment
   * all eight queue slots are taken: the remainder stays undecoded until a slot
   * opens, so one coalesced chunk never yields a ninth queued request.
   */
  private pumpInput(): void {
    for (;;) {
      if (this.closed) return;
      if (this.readLines()) {
        if (!this.withinInputBudget()) {
          this.fail('INVALID_FRAME');
          return;
        }
        this.pause();
        return;
      }
      if (this.stdin.readableEnded) {
        this.finishInput();
        return;
      }
      if (!this.withinInputBudget()) {
        this.fail('INVALID_FRAME');
        return;
      }
      const chunk = this.stdin.read() as Buffer | string | null;
      if (chunk === null) return;
      const bytes = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      if (bytes.length === 0) continue;
      this.raw = this.raw.length === 0 ? bytes : Buffer.concat([this.raw, bytes]);
      if (!this.withinInputBudget()) {
        this.fail('INVALID_FRAME');
        return;
      }
      this.readLines();
      if (this.closed) return;
    }
  }

  private withinInputBudget(): boolean {
    return this.raw.length + this.stdin.readableLength <= MAX_INPUT_BYTES;
  }

  /** Decodes complete retained lines. Returns `true` when it stopped at capacity. */
  private readLines(): boolean {
    for (;;) {
      if (this.closed) return false;
      if (this.queue.length >= MAX_QUEUED_REQUESTS) return true;
      const end = this.raw.indexOf(0x0a);
      if (end < 0) return false;
      const line = this.raw.subarray(0, end);
      this.raw = end + 1 === this.raw.length ? EMPTY : this.raw.subarray(end + 1);
      this.acceptLine(line);
    }
  }

  private pause(): void {
    if (this.paused || this.closed) return;
    this.paused = true;
    this.stdin.pause();
  }

  /**
   * Opens one queue slot: retained lines are consumed even when no new bytes
   * arrive, and a paused stream is re-armed with `read(0)` rather than a
   * `resume()`/`pause()` pair that would switch it to flowing mode.
   */
  private openSlot(): void {
    if (this.closed) return;
    if (this.paused) {
      this.paused = false;
      try {
        this.stdin.read(0);
      } catch {
        // The pipe is already gone; the close path handles it.
      }
    }
    this.pull();
  }

  /**
   * A capacity pause can leave complete lines in the raw remainder at a clean
   * EOF: those requests were never queued and are discarded silently, without
   * being decoded. Only a trailing line that never saw its `LF` is a framing
   * error.
   */
  private finishInput(): void {
    if (this.closed) return;
    const unterminated = this.raw.length > 0 && this.raw[this.raw.length - 1] !== 0x0a;
    this.raw = EMPTY;
    if (unterminated) this.diagnose('INVALID_FRAME');
    this.teardown();
  }

  private acceptLine(line: Buffer): void {
    if (line.length === 0) {
      this.diagnose('INVALID_FRAME');
      return;
    }
    let text: string;
    try {
      text = utf8.decode(line);
    } catch {
      this.diagnose('INVALID_FRAME');
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      this.diagnose('INVALID_FRAME');
      return;
    }
    this.acceptMessage(value);
  }

  private acceptMessage(value: unknown): void {
    if (isJSONRPCRequest(value)) {
      this.admitRequest(value);
      return;
    }
    if (isJSONRPCNotification(value)) {
      this.acceptNotification(value);
      return;
    }
    // A server never receives responses; drop them, valid or not, silently.
    if (isJSONRPCResponse(value)) return;
    if (isPlainObject(value) && ('result' in value || 'error' in value)) return;
    const id = correlatableId(value);
    if (id === null) {
      this.diagnose('INVALID_FRAME');
      return;
    }
    this.enqueue({
      kind: 'reply',
      id,
      key: idKey(id),
      reply: malformedParamsOnly(value) ? invalidParams() : invalidRequest(),
      cancelled: false,
    });
  }

  private acceptNotification(notification: JSONRPCNotification): void {
    if (notification.method === 'notifications/cancelled') {
      this.cancel(paramsOf(notification.params)?.['requestId']);
      return;
    }
    if (isInitializedNotification(notification) && this.era === 'legacy') {
      if (!this.legacyOpened || this.legacyInitialized || this.pendingInitialized) return;
      this.pendingInitialized = true;
      this.schedule();
      return;
    }
    // Every other notification is unsupported and is discarded locally.
  }

  private admitRequest(request: JSONRPCRequest): void {
    const plan = this.planRequest(request);
    const key = idKey(request.id);
    if (plan.kind === 'reply') {
      this.enqueue({ kind: 'reply', id: request.id, key, reply: plan.reply, cancelled: false });
      return;
    }
    if (plan.kind === 'listen') {
      this.enqueue({ kind: 'listen', id: request.id, key, cancelled: false });
      return;
    }
    this.enqueue({
      kind: 'sdk',
      id: request.id,
      key,
      message: request,
      cancelled: false,
      abort: new AbortController(),
    });
  }

  private enqueue(job: RequestJob): void {
    this.queue.push(job);
    this.schedule();
  }

  /**
   * Era selection, envelope validation and parameter normalization, before the
   * SDK. A claimed modern envelope is settled before method or argument routing
   * so a stale revision never reaches a tool name check.
   */
  private planRequest(request: JSONRPCRequest): RequestPlan {
    const params = paramsOf(request.params);
    const envelope = readEnvelope(params);
    if (envelope.kind === 'invalid') return { kind: 'reply', reply: invalidParams() };
    if (envelope.kind === 'unsupported') {
      return { kind: 'reply', reply: unsupportedRevision(envelope.requested) };
    }
    if (envelope.kind === 'modern') {
      // Cross-era framing: a legacy connection is already pinned, and a
      // modern-envelope initialize is not this handshake. The claimed revision
      // is one this server serves, so the refusal is a fixed invalid request
      // with no data: an unsupported-version reply would quote a revision that
      // is in fact supported, and every one of those values would be wrong.
      if (this.era === 'legacy' || request.method === 'initialize') {
        return { kind: 'reply', reply: invalidRequest() };
      }
      this.era = 'modern';
      return this.routeModern(request, params);
    }
    if (request.method === 'initialize') return this.planLegacyInitialize(params);
    // Once the connection is modern, missing required envelope metadata is
    // malformed rather than legacy traffic.
    if (this.era === 'modern') return { kind: 'reply', reply: invalidParams() };
    if (request.method === 'subscriptions/listen' || request.method === 'server/discover') {
      return { kind: 'reply', reply: invalidParams() };
    }
    if (!ROUTED_METHODS.has(request.method)) return { kind: 'reply', reply: methodNotFound() };
    if (request.method === 'tools/call' && !callableParams(params)) {
      return { kind: 'reply', reply: invalidParams() };
    }
    return { kind: 'sdk' };
  }

  private routeModern(
    request: JSONRPCRequest,
    params: Record<string, unknown> | undefined,
  ): RequestPlan {
    if (!ROUTED_METHODS.has(request.method)) return { kind: 'reply', reply: methodNotFound() };
    if (request.method === 'tools/call' && !callableParams(params)) {
      return { kind: 'reply', reply: invalidParams() };
    }
    if (request.method === 'subscriptions/listen') {
      if (!subscriptionFilter.safeParse(params?.['notifications']).success) {
        return { kind: 'reply', reply: invalidParams() };
      }
      return { kind: 'listen' };
    }
    return { kind: 'sdk' };
  }

  /**
   * Accepts the legacy handshake. A well-formed date claim is passed through so
   * the SDK counter-offers its own first legacy revision (`2025-11-25`) unless
   * the claim names it; the claim's date is not a cutoff, and a modern claim
   * never enters a legacy handshake.
   */
  private planLegacyInitialize(params: Record<string, unknown> | undefined): RequestPlan {
    // A pinned modern connection takes no handshake, and no revision metadata
    // was claimed here, so the refusal carries no data at all.
    if (this.era === 'modern') return { kind: 'reply', reply: invalidParams() };
    const requested = params?.['protocolVersion'];
    if (!isRevisionClaim(requested)) return { kind: 'reply', reply: invalidParams() };
    if (this.legacyOpened) return { kind: 'reply', reply: invalidRequest() };
    if (!isPlainObject(params?.['capabilities'])) return { kind: 'reply', reply: invalidParams() };
    if (!envelopeClientInfo.safeParse(params?.['clientInfo']).success) {
      return { kind: 'reply', reply: invalidParams() };
    }
    this.era = 'legacy';
    this.legacyOpened = true;
    return { kind: 'sdk' };
  }

  // --- dispatch -------------------------------------------------------------

  private schedule(): void {
    if (this.closed || this.pumping) return;
    this.pumping = true;
    void this.pump();
  }

  private async pump(): Promise<void> {
    try {
      while (!this.closed) {
        if (this.active !== null) return;
        if (this.pendingInitialized && this.legacyReady) {
          this.pendingInitialized = false;
          this.legacyInitialized = true;
          try {
            this.deliver(initializedNotification());
          } catch {
            // The SDK reports its own dispatch failures; no slot is held here.
          }
          continue;
        }
        const job = this.queue.shift();
        if (job === undefined) {
          this.openSlot();
          return;
        }
        // The successor is marked active before its slot opens, so a
        // cancellation carried by the bytes just admitted cannot miss it.
        this.active = job;
        this.openSlot();
        await this.run(job);
      }
    } finally {
      this.pumping = false;
    }
  }

  private async run(job: RequestJob): Promise<void> {
    let handedOff = false;
    try {
      if (job.kind === 'listen') {
        await this.writeListen(job);
        return;
      }
      if (job.kind === 'reply') {
        await this.enqueueFrame(errorFrame(job.id, job.reply), job);
        return;
      }
      if (job.cancelled) return;
      if (this.blockedBeforeInitialized(job.message.method)) {
        await this.enqueueFrame(errorFrame(job.id, invalidRequest()), job);
        return;
      }
      this.deliver(job.message);
      handedOff = true;
    } catch {
      // A cancelled, suppressed or torn-down frame is dropped silently.
    } finally {
      if (!handedOff) this.release(job);
    }
  }

  /**
   * Legacy application traffic is served only after `notifications/initialized`
   * has been delivered; anything earlier is refused locally.
   *
   * `ping` is the lifecycle liveness request, which the legacy revision allows
   * during initialization, so it is served as soon as this process has written
   * its `initialize` result. Refusing the earlier one keeps the SDK from
   * classifying a claim-less ping as the legacy opening: that would pin an
   * instance before the client chose its era.
   */
  private blockedBeforeInitialized(method: string): boolean {
    if (this.era === 'modern') return false;
    if (method === 'initialize') return false;
    if (this.legacyInitialized) return false;
    return method !== 'ping' || !this.legacyReady;
  }

  /**
   * Two committed phases: the empty-filter acknowledgment and the graceful
   * completion. A cancellation after the acknowledgment starts lets its already
   * committed bytes finish and suppresses the completion.
   */
  private async writeListen(job: ListenJob): Promise<void> {
    await this.enqueueFrame(
      {
        jsonrpc: '2.0',
        method: 'notifications/subscriptions/acknowledged',
        params: { notifications: {}, _meta: { [SUBSCRIPTION_ID_KEY]: job.id } },
      },
      job,
    );
    if (job.cancelled) return;
    await this.enqueueFrame(
      {
        jsonrpc: '2.0',
        id: job.id,
        result: {
          resultType: 'complete',
          _meta: { [SUBSCRIPTION_ID_KEY]: job.id, [SERVER_INFO_KEY]: SERVER_IDENTITY },
        },
      },
      job,
    );
  }

  private release(job: RequestJob): void {
    if (this.active !== job) return;
    this.active = null;
    this.schedule();
  }

  private deliver(message: JSONRPCMessage): void {
    this.onmessage?.(message);
  }

  /**
   * Applies one cancellation inside the admitted input window, keeping no
   * history. Frames already handed to the pipe finish; every unissued frame of
   * the target is dropped, and the active SDK request is aborted locally so the
   * SDK still makes exactly one correlated completion, which is then suppressed.
   */
  private cancel(target: unknown): void {
    if (!isRequestId(target)) return;
    const key = idKey(target);
    const active = this.active;
    if (active !== null && active.key === key) {
      if (active.cancelled) return;
      active.cancelled = true;
      if (active.kind === 'sdk') active.abort.abort();
      this.dropFrames(active);
      return;
    }
    const index = this.queue.findIndex((job) => job.key === key);
    if (index >= 0) this.queue.splice(index, 1);
  }

  private dropFrames(job: RequestJob): void {
    for (let index = this.frames.length - 1; index >= 0; index -= 1) {
      const frame = this.frames[index];
      if (frame.job !== job || frame.issued) continue;
      this.frames.splice(index, 1);
      this.reservedBytes -= frame.reserved;
      frame.settle(CANCELLED_FRAME);
    }
  }

  // --- output ---------------------------------------------------------------

  private enqueueFrame(message: unknown, job: RequestJob | null): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (this.closed) {
        reject(new Error('transport closed'));
        return;
      }
      if (job !== null && job.cancelled) {
        reject(CANCELLED_FRAME);
        return;
      }
      // Preflight the floor of the encoding before `JSON.stringify` builds the
      // whole minified frame. The escaped ID and the SDK payload body are both
      // measured here, so a frame that cannot fit even at its smallest possible
      // size closes without that string and its Buffer ever existing.
      const floor = minimumEncodedLength(message) + 1;
      if (this.reservedBytes + this.stdout.writableLength + floor >= MAX_OUTPUT_BYTES) {
        reject(new Error('output budget exceeded'));
        this.fail('TRANSPORT_FAILURE');
        return;
      }
      let text: string;
      try {
        text = JSON.stringify(message);
      } catch {
        reject(new Error('unserializable message'));
        this.fail('TRANSPORT_FAILURE');
        return;
      }
      // The exact UTF-8 size is measured and enforced here, before the frame
      // buffer exists, then the whole frame is reserved against the outstanding
      // budget. That reservation stays whole while the writer hands the stream
      // one slice, and those slice bytes are counted again in Node's own
      // buffer, so the budget must keep real room above the whole frame: a
      // frame with no room even for one byte closes the transport. The writer
      // trims each slice to the credit that is left, which keeps a
      // maximum-size frame writable.
      const size = Buffer.byteLength(text, 'utf8') + 1;
      if (this.reservedBytes + this.stdout.writableLength + size >= MAX_OUTPUT_BYTES) {
        reject(new Error('output budget exceeded'));
        this.fail('TRANSPORT_FAILURE');
        return;
      }
      this.reservedBytes += size;
      const bytes = Buffer.allocUnsafe(size);
      bytes.write(text, 0, 'utf8');
      bytes[size - 1] = 0x0a;
      this.frames.push({
        bytes,
        job,
        reserved: size,
        offset: 0,
        issued: false,
        settle: (error) => {
          if (error === undefined) resolve();
          else reject(error);
        },
      });
      this.pumpWriter();
    });
  }

  private pumpWriter(): void {
    if (this.writing || this.closed || this.frames.length === 0) return;
    this.writing = true;
    this.lastProgressAt = this.clock.now();
    this.armWatchdog();
    this.writeSlice();
  }

  private writeSlice(): void {
    const frame = this.frames[0];
    if (frame === undefined) {
      this.finishFrame();
      return;
    }
    // The whole frame stays reserved while each slice also lands in Node's
    // own buffer, so the slice is trimmed to the credit the budget has left.
    // A frame with no room for even one byte closes instead of overflowing.
    const credit = MAX_OUTPUT_BYTES - this.reservedBytes - this.stdout.writableLength;
    const length = Math.min(WRITE_SLICE_BYTES, frame.bytes.length - frame.offset, credit);
    if (length <= 0) {
      this.fail('TRANSPORT_FAILURE');
      return;
    }
    const end = frame.offset + length;
    const slice: SliceState = {
      from: frame.offset,
      end,
      last: end === frame.bytes.length,
      inWrite: true,
      called: false,
      waitDrain: false,
      drainSeen: false,
    };
    this.slice = slice;
    frame.issued = true;
    let accepted: boolean;
    try {
      accepted = this.stdout.write(frame.bytes.subarray(slice.from, slice.end), this.onSliceWritten);
    } catch {
      this.slice = null;
      this.fail('TRANSPORT_FAILURE');
      return;
    }
    const drainedDuringWrite = slice.drainSeen;
    slice.inWrite = false;
    if (this.closed) return;
    // `drain` can arrive before the callback or after it; the listener is
    // attached for the writer's whole life, so both orders settle this slice.
    // A drain seen while `write` was still returning cannot describe the chunk
    // it has just accepted, so an unaccepted write still waits for a real one.
    slice.waitDrain = !accepted;
    if (slice.waitDrain && drainedDuringWrite) slice.drainSeen = false;
    if (slice.called) this.settleSlice();
  }

  private readonly onSliceWritten = (error?: Error | null): void => {
    const slice = this.slice;
    if (slice === null || this.closed) return;
    slice.called = true;
    if (error !== undefined && error !== null) {
      // A failed write must not advance the frame or release its credit. Node
      // runs this callback before it emits the stream's own 'error' event for
      // the same write, so one guarded listener has to outlive the teardown
      // that follows and take that single event. A stream that reports the
      // failure through the callback alone emits nothing, so the guard is also
      // scheduled for removal instead of staying on the stream for good.
      this.stdout.once('error', this.swallowSliceError);
      this.guardRemoval = setImmediate(this.dropSliceErrorGuard);
      this.fail('TRANSPORT_FAILURE');
      return;
    }
    const frame = this.frames[0];
    if (frame !== undefined) frame.offset = slice.end;
    this.lastProgressAt = this.clock.now();
    this.armWatchdog();
    if (!slice.inWrite) this.settleSlice();
  };

  private readonly onDrain = (): void => {
    const slice = this.slice;
    if (slice === null || this.closed) return;
    slice.drainSeen = true;
    if (slice.called) this.settleSlice();
  };

  private settleSlice(): void {
    const slice = this.slice;
    if (slice === null || this.closed) return;
    // A stream may run both the callback and `drain` before `write` returns;
    // the writer advances only after the call has given control back.
    if (slice.inWrite) return;
    if (!slice.called) return;
    if (slice.waitDrain && !slice.drainSeen) return;
    this.slice = null;
    if (!slice.last) {
      this.writeSlice();
      return;
    }
    this.finishFrame();
  }

  private finishFrame(): void {
    const frame = this.frames.shift();
    this.writing = false;
    this.clearWatchdog();
    if (frame !== undefined) {
      // Credit is released only after the final callback and any drain.
      this.reservedBytes -= frame.reserved;
      frame.settle();
    }
    this.pumpWriter();
  }

  private armWatchdog(): void {
    this.clearWatchdog();
    if (this.closed || !this.writing) return;
    const remaining = STALL_TIMEOUT_MS - (this.clock.now() - this.lastProgressAt);
    this.watchdog = this.clock.setTimer(Math.max(0, remaining), this.checkStall);
  }

  private readonly checkStall = (): void => {
    this.watchdog = undefined;
    if (this.closed || !this.writing) return;
    if (this.clock.now() - this.lastProgressAt < STALL_TIMEOUT_MS) {
      this.armWatchdog();
      return;
    }
    this.fail('TRANSPORT_FAILURE');
  };

  private clearWatchdog(): void {
    if (this.watchdog === undefined) return;
    this.clock.clearTimer(this.watchdog);
    this.watchdog = undefined;
  }

  /**
   * Consumes the one stream error that follows a failed write callback.
   *
   * The callback reports the failed write before Node emits the stream's own
   * `'error'` for it, and the teardown that follows removes the listener which
   * would otherwise receive it, so Node would raise that event as an unhandled
   * exception: a stack on stderr and a nonzero exit instead of the one fixed
   * diagnostic. This one-shot guard outlives the teardown by exactly that
   * pending event, `once` removes it when the event arrives, and a scheduled
   * immediate removes it when the failure was reported through the callback
   * alone. The failure itself, its single diagnostic and the close are
   * unchanged: still one turn, still bounded, still no listener or timer left
   * behind.
   */
  private readonly swallowSliceError = (): void => {
    // The transport has already reported this failure and closed, and `once`
    // has removed this listener; the scheduled removal is now redundant.
    this.clearGuardRemoval();
  };

  /**
   * Drops the one-shot guard when no stream error is ever emitted.
   *
   * A stream that reports the failed write only through the callback leaves the
   * guard listening, so the next immediate removes it. The failed write still
   * closed the transport synchronously in that same turn and never settled a
   * successful slice.
   */
  private readonly dropSliceErrorGuard = (): void => {
    this.guardRemoval = undefined;
    this.stdout.off('error', this.swallowSliceError);
  };

  private clearGuardRemoval(): void {
    if (this.guardRemoval === undefined) return;
    clearImmediate(this.guardRemoval as ReturnType<typeof setImmediate>);
    this.guardRemoval = undefined;
  }

  // --- teardown -------------------------------------------------------------

  private diagnose(code: DiagnosticCode): void {
    this.onDiagnostic?.(code);
  }

  private fail(code: DiagnosticCode): void {
    if (this.closed) return;
    this.diagnose(code);
    this.teardown();
  }

  private teardown(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearWatchdog();
    this.stdin.off('readable', this.onReadable);
    this.stdin.off('end', this.onInputEnd);
    this.stdin.off('close', this.onInputEnd);
    this.stdin.off('error', this.onInputError);
    this.stdout.off('error', this.onOutputError);
    this.stdout.off('drain', this.onDrain);
    this.paused = false;
    this.raw = EMPTY;
    this.queue.length = 0;
    if (this.active?.kind === 'sdk') this.active.abort.abort();
    this.active = null;
    this.legacyOpened = false;
    this.legacyReady = false;
    this.legacyInitialized = false;
    this.pendingInitialized = false;
    this.reservedBytes = 0;
    this.writing = false;
    this.slice = null;
    const dropped = this.frames.splice(0, this.frames.length);
    for (const frame of dropped) frame.settle(new Error('transport closed'));
    try {
      this.stdin.pause();
    } catch {
      // The pipe may already be gone; shutdown continues regardless.
    }
    destroyStream(this.stdin);
    destroyStream(this.stdout);
    const onclose = this.onclose;
    this.onclose = undefined;
    this.onerror = undefined;
    this.onmessage = undefined;
    try {
      onclose?.();
    } finally {
      this.onClosed?.();
    }
  }
}

/** Builds the transport over the given pipes. */
export function createPipeTransport(options: PipeTransportOptions): PipeTransport {
  return new PipeTransport(options);
}
