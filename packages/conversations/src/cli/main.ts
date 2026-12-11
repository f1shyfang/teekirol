#!/usr/bin/env node
/**
 * `teekirol-conversations-quickstart` — the executable quickstart shipped with
 * `@teekirol/conversations`.
 *
 * One invocation advances through the documented partner flow, one journaled
 * step at a time: start the conversation, send one message, answer the current
 * challenge, then read a verified page. A single run can pass through several of
 * those steps before it reaches an outcome. It never opens an adviser request on
 * its own: a handoff is reported only when the durable request already exists.
 * Every outbound state-changing call is preceded by a private, crash-safe
 * journal write, so an interrupted run can be continued by `--resume` without
 * ever retransmitting a message body or a proof code.
 *
 * The journal is the only thing written to disk. It holds the origin, the exact
 * phase and the opaque identifiers the contract publishes — the start key K, the
 * conversation C, the client message M, the challenge H and the submission S.
 * It never holds message text, the proof code, the bearer token or the raw
 * subject, and it is created exclusively with mode 0600 and replaced atomically
 * (temporary file, fsync, rename, parent-directory fsync) at mode 0600.
 *
 * Standard output carries only public counts, receipt identifiers and statuses.
 * Prompts and bounded diagnostics go to standard error; neither stream ever
 * carries the message text or the verification code, so a redirected standard
 * error cannot capture what the customer typed. The code is read from protected
 * input and is never echoed, logged or persisted.
 */

import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { open, rename, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

import {
  ConversationsClient,
  ConversationsError,
  DEFAULT_LIST_LIMIT,
  MAX_MESSAGE_TEXT_UTF16_UNITS,
  MAX_VERIFICATION_CODE_UTF16_UNITS,
} from '../index.js';
import type {
  ConversationStart,
  ConversationState,
  FetchLike,
  MessageReceipt,
  VerificationOutcome,
} from '../index.js';

// --------------------------------------------------------------------- outcomes

const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_INPUT = 2;
const EXIT_RESUME = 75;

/** One wall-clock budget for a whole invocation, aborting in-flight requests. */
const INVOCATION_DEADLINE_MS = 60_000;
/** Bounded backoff between polls. */
const BACKOFF_START_MS = 250;
const BACKOFF_MAX_MS = 2_000;

const JOURNAL_MODE = 0o600;
/**
 * The journal is a few hundred bytes of identifiers. A bounded read keeps a
 * substituted or padded file from being read into memory.
 */
const JOURNAL_MAX_BYTES = 1_024;

/**
 * Persisted phases. A phase names the exact next step, so a resume never
 * re-derives its position from request history:
 *
 * - `start`  K saved, C not yet known: repeat `startConversation({K})`.
 * - `send`   C and M saved, the message not acknowledged: bodyless retry only.
 * - `proof`  C, H and S saved, the verdict not acknowledged: bodyless retry only.
 * - `read`   C known: supply and send a fresh message when M is unknown,
 *            otherwise answer, page or observe a handoff.
 */
const PHASES = ['start', 'send', 'proof', 'read'] as const;
type Phase = (typeof PHASES)[number];

/** Bounded status slugs printed to standard output for a non-final outcome. */
type StatusSlug =
  | 'input-required'
  | 'intake-not-committed'
  | 'content-refused'
  | 'verification-unavailable'
  | 'assisted-recovery-required'
  | 'commit-unknown'
  | 'paused';

/**
 * A deliberate termination. `status` is a bounded slug for standard output;
 * `diagnostic` is a fixed sentence for standard error. Neither is ever built
 * from caller input.
 */
class CliExit extends Error {
  readonly exitCode: number;
  readonly status: StatusSlug | null;
  readonly diagnostic: string | null;

  constructor(exitCode: number, status: StatusSlug | null = null, diagnostic: string | null = null) {
    super(diagnostic ?? status ?? 'cli exit');
    this.exitCode = exitCode;
    this.status = status;
    this.diagnostic = diagnostic;
  }
}

/** Resumable stop: the journal still describes exactly where to continue. */
function paused(slug: StatusSlug, diagnostic: string): CliExit {
  return new CliExit(EXIT_RESUME, slug, diagnostic);
}

/** Canonical lowercase UUIDv4, the only identifier form the contract publishes. */
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * A system error code is a short uppercase token such as `EACCES`; nothing else
 * from an underlying error reaches a diagnostic.
 */
const SYSTEM_CODE = /^[A-Z0-9_]{1,32}$/;

// ---------------------------------------------------------------------- journal

/**
 * The complete on-disk record. Only the origin, the phase and the opaque
 * identifiers appear here; a field is absent, never null or empty, when the
 * identifier is not yet known.
 */
interface Journal {
  origin: string;
  phase: Phase;
  k: string;
  c?: string;
  m?: string;
  h?: string;
  s?: string;
}

const JOURNAL_KEYS = ['origin', 'phase', 'k', 'c', 'm', 'h', 's'] as const;

function serializeJournal(journal: Journal): string {
  const record: Record<string, string> = {
    origin: journal.origin,
    phase: journal.phase,
    k: journal.k,
  };
  if (journal.c !== undefined) record.c = journal.c;
  if (journal.m !== undefined) record.m = journal.m;
  if (journal.h !== undefined) record.h = journal.h;
  if (journal.s !== undefined) record.s = journal.s;
  return `${JSON.stringify(record, null, 2)}\n`;
}

function journalFailure(detail: string): CliExit {
  return new CliExit(EXIT_FAILURE, null, `stopped: ${detail}`);
}

/** Durably flush a directory entry after a create or a rename. */
async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Create a brand-new journal exclusively, at mode 0600, and flush it. */
async function createJournalFile(path: string, journal: Journal): Promise<void> {
  const target = resolve(path);
  const directory = dirname(target);
  let handle;
  try {
    handle = await open(target, 'wx', JOURNAL_MODE);
  } catch (error) {
    if (isSystemCode(error, 'EEXIST')) {
      throw journalFailure('the --state path already exists; use --resume');
    }
    throw journalFailure('the --state path cannot be created');
  }
  try {
    await handle.chmod(JOURNAL_MODE);
    await handle.writeFile(serializeJournal(journal), 'utf8');
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => undefined);
    await unlink(target).catch(() => undefined);
    throw journalFailure('the journal could not be written');
  }
  await handle.close();
  await syncDirectory(directory).catch(() => {
    throw journalFailure('the journal directory could not be flushed');
  });
}

/** Atomically replace the journal, flushing the file and then the directory. */
async function replaceJournalFile(path: string, journal: Journal): Promise<void> {
  const target = resolve(path);
  const directory = dirname(target);
  const temporary = join(directory, `.${basename(target)}.${randomUUID()}.tmp`);
  let handle;
  try {
    handle = await open(temporary, 'wx', JOURNAL_MODE);
  } catch {
    throw journalFailure('the journal could not be replaced');
  }
  try {
    await handle.chmod(JOURNAL_MODE);
    await handle.writeFile(serializeJournal(journal), 'utf8');
    await handle.sync();
    await handle.close();
    await rename(temporary, target);
    await syncDirectory(directory);
  } catch {
    await handle.close().catch(() => undefined);
    await unlink(temporary).catch(() => undefined);
    throw journalFailure('the journal could not be replaced');
  }
}

function requireIdentifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !UUID_V4.test(value)) {
    throw journalFailure(`the journal field ${field} is not a canonical UUIDv4`);
  }
  return value;
}

function optionalIdentifier(value: unknown, field: string): string | undefined {
  return value === undefined ? undefined : requireIdentifier(value, field);
}

function parseJournal(text: string, origin: string): Journal {
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    throw journalFailure('the journal is not valid JSON');
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw journalFailure('the journal is not an object');
  }
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!(JOURNAL_KEYS as readonly string[]).includes(key)) {
      throw journalFailure('the journal contains a field the quickstart never writes');
    }
  }
  if (record.origin !== origin) {
    throw journalFailure('the journal origin does not match TEEKIROL_URL');
  }
  const phase = record.phase;
  if (typeof phase !== 'string' || !(PHASES as readonly string[]).includes(phase)) {
    throw journalFailure('the journal phase is not recognised');
  }
  const journal: Journal = {
    origin,
    phase: phase as Phase,
    k: requireIdentifier(record.k, 'k'),
  };
  const known = {
    c: optionalIdentifier(record.c, 'c'),
    m: optionalIdentifier(record.m, 'm'),
    h: optionalIdentifier(record.h, 'h'),
    s: optionalIdentifier(record.s, 's'),
  };
  // A phase requires exactly the identifiers its next step needs; anything else
  // is a journal this quickstart could not have written.
  const shape = JOURNAL_SHAPE[journal.phase];
  for (const field of ['c', 'm', 'h', 's'] as const) {
    const value = known[field];
    if (shape.required.includes(field) && value === undefined) {
      throw journalFailure(`the journal phase ${journal.phase} requires ${field}`);
    }
    if (shape.forbidden.includes(field) && value !== undefined) {
      throw journalFailure(`the journal phase ${journal.phase} must not carry ${field}`);
    }
    if (value !== undefined) {
      journal[field] = value;
    }
  }
  return journal;
}

/** Which opaque identifiers each phase requires and forbids. */
const JOURNAL_SHAPE: Readonly<
  Record<Phase, { required: ReadonlyArray<'c' | 'm' | 'h' | 's'>; forbidden: ReadonlyArray<'c' | 'm' | 'h' | 's'> }>
> = {
  start: { required: [], forbidden: ['c', 'm', 'h', 's'] },
  send: { required: ['c', 'm'], forbidden: ['h', 's'] },
  proof: { required: ['c', 'm', 'h', 's'], forbidden: [] },
  read: { required: ['c'], forbidden: ['h', 's'] },
};

/**
 * Read and validate an existing journal.
 *
 * The mode and the content come from the same open descriptor, so the file that
 * is checked is exactly the file that is read: no second path lookup can swap in
 * a wider-mode file between the check and the read. The read is bounded to the
 * size the quickstart can ever write.
 */
async function readJournalFile(path: string, origin: string): Promise<Journal> {
  const target = resolve(path);
  let handle;
  try {
    handle = await open(target, 'r');
  } catch {
    throw journalFailure('the --resume path does not exist or cannot be opened');
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw journalFailure('the journal is not a regular file');
    }
    if ((stats.mode & 0o077) !== 0 || (stats.mode & 0o600) !== 0o600) {
      throw journalFailure('the journal mode is not private (0600)');
    }
    const buffer = Buffer.alloc(JOURNAL_MAX_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > JOURNAL_MAX_BYTES) {
      throw journalFailure('the journal is larger than the quickstart ever writes');
    }
    return parseJournal(buffer.subarray(0, bytesRead).toString('utf8'), origin);
  } catch (error) {
    if (error instanceof CliExit) {
      throw error;
    }
    throw journalFailure('the journal could not be read');
  } finally {
    await handle.close().catch(() => undefined);
  }
}

function isSystemCode(error: unknown, code: string): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === code
  );
}

// ------------------------------------------------------------------ command line

type Command =
  | { readonly mode: 'state'; readonly path: string }
  | { readonly mode: 'resume'; readonly path: string }
  | { readonly mode: 'help' };

const USAGE = `usage: teekirol-conversations-quickstart --state PATH | --resume PATH

Run the Conversations quickstart against the origin in TEEKIROL_URL, with
TEEKIROL_TOKEN and TEEKIROL_SUBJECT, both read from the environment.

  --state PATH   start new work and create a private attempt journal at PATH
                 (exclusive creation, mode 0600)
  --resume PATH  continue the journal at PATH after an interruption

exit 0   a verified page was read, or an adviser request was already open
exit 2   fresh input or assisted recovery is required
exit 75  the response was ambiguous or work is paused; the state is resumable
exit 1   configuration, authorization or unexpected failure
`;

function parseArguments(argv: readonly string[]): Command {
  let mode: 'state' | 'resume' | null = null;
  let path: string | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--help' || argument === '-h') {
      return { mode: 'help' };
    }
    if (argument === '--state' || argument === '--resume') {
      if (mode !== null) {
        throw new CliExit(EXIT_FAILURE, null, 'stopped: pass exactly one of --state or --resume');
      }
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new CliExit(EXIT_FAILURE, null, `stopped: ${argument} needs a path`);
      }
      mode = argument === '--state' ? 'state' : 'resume';
      path = value;
      index += 1;
      continue;
    }
    throw new CliExit(EXIT_FAILURE, null, 'stopped: unrecognised argument');
  }
  if (mode === null || path === null) {
    throw new CliExit(EXIT_FAILURE, null, 'stopped: pass --state PATH or --resume PATH');
  }
  return { mode, path };
}

/** Read a required environment value, naming only the variable. */
function requireEnvironment(
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
): string {
  const value = environment[name];
  if (typeof value !== 'string' || value.length === 0) {
    throw new CliExit(EXIT_FAILURE, null, `stopped: ${name} must be set in the environment`);
  }
  return value;
}

// ------------------------------------------------------------------------ input

interface Writable {
  write(chunk: string): unknown;
}

/** A readable stream the quickstart can also drive interactively raw. */
type CliStdin = NodeJS.ReadableStream & { readonly isTTY?: boolean };

/** A pending input wait that the invocation budget ended. */
function pausedInput(): CliExit {
  return paused(
    'paused',
    'paused: the invocation budget expired while waiting for input; --resume continues',
  );
}

const INPUT_ABORTED = Symbol('input-aborted');

/**
 * Settle with a sentinel when the invocation budget ends, so a prompt that is
 * never answered cannot outlive the deadline. The listener is removed when the
 * wait ends first.
 */
async function whileBudget<T>(signal: AbortSignal, wait: Promise<T>): Promise<T> {
  if (signal.aborted) {
    throw pausedInput();
  }
  let onAbort: (() => void) | null = null;
  const aborted = new Promise<typeof INPUT_ABORTED>((settle) => {
    onAbort = () => settle(INPUT_ABORTED);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const outcome = await Promise.race([wait, aborted]);
    if (outcome === INPUT_ABORTED) {
      throw pausedInput();
    }
    return outcome;
  } finally {
    if (onAbort !== null) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/**
 * Line input for the message text and the proof code.
 *
 * A protected stream (a pipe, a fixture or a redirect) is read through one
 * long-lived async iterator, so lines queued behind an earlier prompt are kept
 * for the next one instead of being dropped. Values are never echoed.
 *
 * An interactive terminal prompts on standard error and reads raw mode with the
 * terminal's echo suppressed, so neither the message text nor the proof code is
 * ever written back to a stream that could be redirected or captured.
 *
 * Every wait is bounded by the invocation deadline: the reader is closed and the
 * terminal restored before the run reports paused, resumable work.
 */
class InputReader {
  readonly #stdin: CliStdin;
  readonly #stderr: Writable;
  readonly #signal: AbortSignal;
  readonly #interactive: boolean;
  #interface: ReturnType<typeof createInterface> | null = null;
  #lines: AsyncIterator<string> | null = null;

  constructor(stdin: CliStdin, stderr: Writable, signal: AbortSignal) {
    this.#stdin = stdin;
    this.#stderr = stderr;
    this.#signal = signal;
    this.#interactive = stdin.isTTY === true;
  }

  text(): Promise<string | null> {
    return this.#read('message text (not echoed): ', MAX_MESSAGE_TEXT_UTF16_UNITS);
  }

  code(): Promise<string | null> {
    return this.#read('verification code (not echoed): ', MAX_VERIFICATION_CODE_UTF16_UNITS);
  }

  close(): void {
    this.#interface?.close();
    this.#interface = null;
    this.#lines = null;
    this.#stdin.pause?.();
  }

  async #read(prompt: string, limit: number): Promise<string | null> {
    // Never start a prompt the budget has already ended.
    if (this.#signal.aborted) {
      throw pausedInput();
    }
    let value: string | null;
    try {
      value = await whileBudget(
        this.#signal,
        this.#interactive
          ? readTerminalLine(this.#stdin, this.#stderr, prompt, this.#signal)
          : this.#readProtected(prompt),
      );
    } catch (error) {
      // A deadline during a prompt releases the reader before the run exits.
      this.close();
      throw error;
    }
    if (value === null) {
      return null;
    }
    if (value.length > limit) {
      throw new CliExit(EXIT_FAILURE, null, 'stopped: the supplied input exceeds the documented limit');
    }
    // A blank value is no value: the customer has not supplied the input yet.
    return value.trim().length === 0 ? null : value;
  }

  async #readProtected(prompt: string): Promise<string | null> {
    this.#stderr.write(prompt);
    if (this.#lines === null) {
      this.#interface = createInterface({ input: this.#stdin, crlfDelay: Infinity, terminal: false });
      this.#lines = this.#interface[Symbol.asyncIterator]();
    }
    const next = await this.#lines.next();
    return next.done === true ? null : next.value;
  }
}

interface RawCapableStdin {
  readonly isRaw?: boolean;
  setRawMode?(mode: boolean): unknown;
  setEncoding(encoding: string): unknown;
  resume(): unknown;
  pause(): unknown;
  on(event: 'data', listener: (chunk: string) => void): unknown;
  removeListener(event: 'data', listener: (chunk: string) => void): unknown;
}

/**
 * One raw-mode terminal line. Nothing typed is written back: not a character,
 * not an erase sequence. Only the prompt and a line break reach standard error,
 * so a shoulder-surfer and a redirected diagnostic both see the input as a
 * secret. The terminal is restored on a completed line, on an interrupt and when
 * the invocation budget ends the wait.
 */
function readTerminalLine(
  stdin: CliStdin,
  stderr: Writable,
  prompt: string,
  signal: AbortSignal,
): Promise<string | null> {
  const raw = stdin as unknown as RawCapableStdin;
  return new Promise<string | null>((settle, fail) => {
    stderr.write(prompt);
    const wasRaw = raw.isRaw === true;
    raw.setRawMode?.(true);
    raw.setEncoding('utf8');
    raw.resume();
    let value = '';
    let finished = false;

    const finish = (complete: () => void): void => {
      if (finished) {
        return;
      }
      finished = true;
      raw.removeListener('data', onData);
      signal.removeEventListener('abort', onAbort);
      if (!wasRaw) {
        raw.setRawMode?.(false);
      }
      raw.pause();
      complete();
    };

    const onAbort = (): void => {
      stderr.write('\n');
      finish(() => fail(pausedInput()));
    };

    const onData = (chunk: string): void => {
      for (const character of chunk) {
        if (character === '\r' || character === '\n') {
          stderr.write('\n');
          finish(() => settle(value));
          return;
        }
        if (character === '\u0003') {
          stderr.write('\n');
          finish(() => fail(new CliExit(EXIT_FAILURE, null, 'stopped: interrupted')));
          return;
        }
        if (character === '\u0004') {
          stderr.write('\n');
          finish(() => settle(value.length === 0 ? null : value));
          return;
        }
        if (character === '\u007f' || character === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
          }
          continue;
        }
        value += character;
      }
    };

    signal.addEventListener('abort', onAbort, { once: true });
    raw.on('data', onData);
    // The budget may have ended while the listener was being attached.
    if (signal.aborted) {
      onAbort();
    }
  });
}

// ---------------------------------------------------------------------- runtime

/**
 * One monotonic budget, shared by every call and every poll of an invocation.
 *
 * Elapsed time is read from the monotonic clock, so a wall-clock adjustment
 * cannot shorten or extend the budget. The single finite timer stays referenced
 * for the whole run: it is what delivers the expiry, and an input wait on an
 * in-memory stream may leave nothing else keeping the process alive. Every exit
 * path disposes it, so a finished run still exits promptly.
 */
class Deadline {
  readonly #startedAt = performance.now();
  readonly #limit: number;
  readonly #controller = new AbortController();
  readonly #timer: NodeJS.Timeout;

  constructor(limit: number) {
    this.#limit = limit;
    this.#timer = setTimeout(() => this.#controller.abort(), limit);
  }

  get signal(): AbortSignal {
    return this.#controller.signal;
  }

  remaining(): number {
    return Math.max(0, this.#limit - (performance.now() - this.#startedAt));
  }

  expired(): boolean {
    return this.remaining() === 0;
  }

  dispose(): void {
    clearTimeout(this.#timer);
  }
}

/** Doubling delay between polls, capped so a resume stays responsive. */
class Backoff {
  #delay = BACKOFF_START_MS;

  next(): number {
    const value = this.#delay;
    this.#delay = Math.min(this.#delay * 2, BACKOFF_MAX_MS);
    return value;
  }
}

export interface CliOptions {
  readonly argv?: readonly string[];
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly stdin?: CliStdin;
  readonly stdout?: Writable;
  readonly stderr?: Writable;
  /** Transport for tests; the executable always uses the runtime's own Fetch. */
  readonly fetch?: FetchLike;
  /** Invocation budget for tests; the executable always uses 60 seconds. */
  readonly deadlineMs?: number;
}

/**
 * Run one invocation and resolve to its exit code.
 *
 * Exported so the focused tests can drive the real quickstart with a scripted
 * transport and an ordinary protected input fixture. The packaged binary calls
 * it with no options, which means the natural client, the runtime Fetch and the
 * 60-second budget.
 */
export async function runCli(options: CliOptions = {}): Promise<number> {
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  try {
    return await execute(options, { stdin, stdout, stderr });
  } catch (error) {
    const exit = toExit(error);
    if (exit.status !== null) {
      stdout.write(`status ${exit.status}\n`);
    }
    if (exit.diagnostic !== null) {
      stderr.write(`${exit.diagnostic}\n`);
    }
    return exit.exitCode;
  }
}

interface Streams {
  readonly stdin: CliStdin;
  readonly stdout: Writable;
  readonly stderr: Writable;
}

function toExit(error: unknown): CliExit {
  if (error instanceof CliExit) {
    return error;
  }
  if (error instanceof ConversationsError) {
    return translateConversationsError(error);
  }
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? (error as { code?: unknown }).code
      : null;
  const bounded = typeof code === 'string' && SYSTEM_CODE.test(code) ? ` (${code})` : '';
  return new CliExit(EXIT_FAILURE, null, `stopped: unexpected failure${bounded}`);
}

/**
 * Map a typed SDK failure to an exit. An ambiguous write stays resumable, a
 * rate-limited write pauses with its saved phase untouched, and a definitive
 * refusal that needs a person or new input is not retried here.
 */
function translateConversationsError(error: ConversationsError): CliExit {
  const where = `${error.operation ?? 'client'}`;
  const detail = `stopped: ${where} status=${error.status} code=${error.code}`;
  if (error.commitUnknown) {
    return paused('commit-unknown', `paused: ${where} commit unknown; --resume retries without a body`);
  }
  switch (error.code) {
    case 'temporarily_unavailable':
      return paused('paused', 'paused: the service is temporarily unavailable; --resume continues');
    case 'rate_limited':
      // A 429 answers without taking the request: the saved phase and the exact
      // identifiers still describe the next step, so the bodyless retry (or the
      // identical start key) is what `--resume` repeats. Nothing is resent here.
      return paused('paused', 'paused: the service is rate limiting this client; --resume continues');
    case 'turn_pending':
      return paused('paused', 'paused: another turn occupies the conversation; --resume continues');
    case 'aborted':
      // The quickstart owns the only AbortSignal, so an abort interrupted a
      // request that may have been committed.
      return paused('commit-unknown', 'paused: the 60-second invocation budget expired; --resume continues');
    case 'verification_unavailable':
      return new CliExit(
        EXIT_INPUT,
        'verification-unavailable',
        'assisted recovery required: no slot was taken for this submission; submit a fresh code on --resume',
      );
    case 'verification_required':
      return new CliExit(EXIT_INPUT, 'assisted-recovery-required', 'assisted recovery required: protected access is not available');
    case 'handoff_closed':
      return new CliExit(EXIT_INPUT, 'assisted-recovery-required', 'assisted recovery required: the adviser request is closed');
    case 'payload_too_large':
      return new CliExit(EXIT_INPUT, 'input-required', 'fresh input is required: the message is longer than the service accepts');
    default:
      return new CliExit(EXIT_FAILURE, null, detail);
  }
}

async function execute(options: CliOptions, streams: Streams): Promise<number> {
  const argv = options.argv ?? process.argv.slice(2);
  const environment = options.environment ?? process.env;
  const command = parseArguments(argv);
  if (command.mode === 'help') {
    streams.stderr.write(USAGE);
    return EXIT_OK;
  }

  const url = requireEnvironment(environment, 'TEEKIROL_URL');
  const token = requireEnvironment(environment, 'TEEKIROL_TOKEN');
  const subject = requireEnvironment(environment, 'TEEKIROL_SUBJECT');

  // The client validates the origin, the bearer token and the subject, refuses
  // redirects and uses the runtime Fetch when no transport is injected.
  const client = new ConversationsClient({
    baseUrl: url,
    token,
    subject,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });
  const origin = new URL(url).origin;

  const run = new Run(client, command.path, origin, streams, options.deadlineMs);
  try {
    return await run.execute(command.mode);
  } finally {
    run.close();
  }
}

/**
 * The journaled flow for one invocation. Each state-changing call is preceded by
 * a durable journal write, and no invocation ever sends a message body or a
 * proof code for a step it did not itself prepare.
 */
class Run {
  readonly #client: ConversationsClient;
  readonly #path: string;
  readonly #origin: string;
  readonly #streams: Streams;
  readonly #input: InputReader;
  readonly #deadline: Deadline;
  readonly #backoff = new Backoff();
  #journal: Journal;

  constructor(
    client: ConversationsClient,
    path: string,
    origin: string,
    streams: Streams,
    deadlineMs: number | undefined,
  ) {
    this.#client = client;
    this.#path = path;
    this.#origin = origin;
    this.#streams = streams;
    this.#deadline = new Deadline(deadlineMs ?? INVOCATION_DEADLINE_MS);
    this.#input = new InputReader(streams.stdin, streams.stderr, this.#deadline.signal);
    this.#journal = { origin, phase: 'start', k: '' };
  }

  close(): void {
    this.#input.close();
    this.#deadline.dispose();
  }

  async execute(mode: 'state' | 'resume'): Promise<number> {
    const journal: Journal =
      mode === 'state'
        ? { origin: this.#origin, phase: 'start', k: randomUUID() }
        : await readJournalFile(this.#path, this.#origin);
    this.#journal = journal;
    if (mode === 'state') {
      await createJournalFile(this.#path, journal);
    } else if (journal.c !== undefined) {
      this.#report(`conversation ${journal.c}`);
    }

    let phase = journal.phase;
    for (;;) {
      if (this.#deadline.expired()) {
        throw paused('paused', 'paused: the 60-second invocation budget expired; --resume continues');
      }
      phase = await this.#step(phase);
    }
  }

  // ------------------------------------------------------------------ the steps

  async #step(phase: Phase): Promise<Phase> {
    switch (phase) {
      case 'start':
        return this.#stepStart();
      case 'send':
        return this.#stepSend();
      case 'proof':
        return this.#stepProof();
      case 'read':
        return this.#stepRead();
    }
  }

  /**
   * K is already on disk. Start under the identical K first, commit C durably,
   * and only then fall through to the ordinary read phase, which asks for the
   * first message text and saves M before sending it once. Nothing typed is
   * needed to establish the conversation, so a resume after a lost start
   * response repeats K without prompting.
   */
  async #stepStart(): Promise<Phase> {
    const started = await this.#startWithKey();
    this.#journal.c = started.conversationId;
    this.#journal.phase = 'read';
    await this.#save();
    this.#report(`conversation ${started.conversationId}`);
    return 'read';
  }

  /** Entry from a saved journal: only the bodyless retry may run here. */
  async #stepSend(): Promise<Phase> {
    const receipt = await this.#retryMessage();
    this.#reportReceipt(receipt);
    this.#journal.phase = 'read';
    await this.#save();
    return 'read';
  }

  /** Entry from a saved journal: only the bodyless proof retry may run here. */
  async #stepProof(): Promise<Phase> {
    const h = this.#requireJournalField('h');
    const s = this.#requireJournalField('s');
    let outcome: VerificationOutcome;
    try {
      const verdict = await this.#client.retryVerification({
        conversationId: this.#requireJournalField('c'),
        challengeId: h,
        submissionId: s,
        signal: this.#deadline.signal,
      });
      outcome = verdict.outcome;
    } catch (error) {
      if (!isCode(error, 'verification_unavailable')) {
        throw error;
      }
      // The original S is spent. Check the current state, retire the exact
      // identifiers, and only then consider a fresh submission under a new S.
      const state = await this.#getState();
      await this.#clearProof();
      if (state.verificationState === 'answerable' && state.challenge !== null) {
        return this.#beginProof(state);
      }
      throw new CliExit(
        EXIT_INPUT,
        'assisted-recovery-required',
        'assisted recovery required: no challenge is answerable; submit a fresh code on --resume',
      );
    }
    return this.#settle(outcome);
  }

  /**
   * Settled: read State, then answer or page. A verified page ends the run with
   * exit 0; undecided states are polled with bounded backoff until the
   * invocation budget ends.
   */
  async #stepRead(): Promise<Phase> {
    if (this.#journal.m === undefined) {
      // C is known but no message was ever acknowledged: the first message of a
      // fresh conversation, or a fresh message after a definitive non-admission
      // retired M. Both need fresh text under a fresh client message ID.
      const text = await this.#requireInput(() => this.#input.text());
      const clientMessageId = randomUUID();
      this.#journal.m = clientMessageId;
      this.#journal.phase = 'send';
      await this.#save();
      const receipt = await this.#sendFresh(text, clientMessageId);
      this.#reportReceipt(receipt);
      this.#journal.phase = 'read';
      await this.#save();
      return 'read';
    }
    const state = await this.#getState();
    const next = await this.#decide(state);
    if (next !== null) {
      return next;
    }
    await this.#wait('backoff');
    return 'read';
  }

  /**
   * A decision ends the invocation or names the next phase it prepared.
   *
   * Exit 0 has exactly two causes: a verified page that was read, or a durable
   * adviser request that already exists. The quickstart never opens a request of
   * its own, so reading a page cannot create a product-side effect nobody asked
   * for.
   */
  async #decide(state: ConversationState): Promise<Phase | null> {
    const handoff = state.handoff?.status ?? null;
    if (handoff === 'requested' || handoff === 'accepted') {
      this.#report(`handoff ${handoff}`);
      throw new CliExit(EXIT_OK);
    }
    if (handoff === 'completed' || handoff === 'cancelled') {
      throw new CliExit(
        EXIT_INPUT,
        'assisted-recovery-required',
        'assisted recovery required: the adviser request is closed',
      );
    }
    if (state.verificationState === 'answerable' && state.challenge !== null) {
      return this.#beginProof(state);
    }
    if (state.access === 'verified' && state.verificationState !== 'checking') {
      await this.#readVerifiedPage();
      throw new CliExit(EXIT_OK);
    }
    if (
      state.verificationState === 'locked' ||
      state.verificationState === 'expired' ||
      state.verificationState === 'unavailable'
    ) {
      throw new CliExit(
        EXIT_INPUT,
        'assisted-recovery-required',
        'assisted recovery required: the challenge is closed and no new challenge is issued',
      );
    }
    return null;
  }

  // ------------------------------------------------------------- state changes

  /**
   * One start attempt under the saved K. An unacknowledged start is never
   * retransmitted inside the same invocation: the identical key is repeated by
   * the next `--resume`, so at most one start POST is in flight at a time.
   */
  async #startWithKey(): Promise<ConversationStart> {
    try {
      return await this.#client.startConversation({
        idempotencyKey: this.#journal.k,
        signal: this.#deadline.signal,
      });
    } catch (error) {
      // A spent start key cannot be recovered: only fresh work helps.
      if (isCode(error, 'replay_unavailable')) {
        throw new CliExit(EXIT_INPUT, 'assisted-recovery-required', 'restart required: the start key is spent; use a new --state path');
      }
      if (startUnsettled(error)) {
        throw paused(
          'commit-unknown',
          'paused: the start was not acknowledged; --resume repeats the same start key',
        );
      }
      throw error;
    }
  }

  /** A fresh body for a fresh M, saved before it is sent exactly once. */
  async #sendFresh(text: string, clientMessageId: string): Promise<MessageReceipt> {
    try {
      return await this.#client.sendMessage({
        conversationId: this.#requireJournalField('c'),
        clientMessageId,
        text,
        signal: this.#deadline.signal,
      });
    } catch (error) {
      throw await this.#translateSend(error);
    }
  }

  /** The only recovery for a saved M: its bodyless retry, zero body bytes. */
  async #retryMessage(): Promise<MessageReceipt> {
    try {
      return await this.#client.retryMessage({
        conversationId: this.#requireJournalField('c'),
        clientMessageId: this.#requireJournalField('m'),
        signal: this.#deadline.signal,
      });
    } catch (error) {
      throw await this.#translateSend(error);
    }
  }

  /**
   * Save H and the fresh S before the code is read, then submit once. A retry
   * of this exact pair uses the bodyless endpoint only.
   */
  async #beginProof(state: ConversationState): Promise<Phase> {
    const challenge = state.challenge;
    if (challenge === null) {
      throw new CliExit(EXIT_INPUT, 'input-required', 'fresh input is required: no challenge is answerable');
    }
    this.#journal.h = challenge.challengeId;
    this.#journal.s = randomUUID();
    this.#journal.phase = 'proof';
    await this.#save();

    const code = await this.#requireInput(() => this.#input.code());
    let outcome: VerificationOutcome;
    try {
      const verdict = await this.#client.submitVerification({
        conversationId: this.#requireJournalField('c'),
        challengeId: this.#requireJournalField('h'),
        submissionId: this.#requireJournalField('s'),
        code,
        signal: this.#deadline.signal,
      });
      outcome = verdict.outcome;
    } catch (error) {
      if (!isCode(error, 'verification_unavailable')) {
        throw error;
      }
      // Never present this code under S again: check the state, retire the pair.
      await this.#getState();
      await this.#clearProof();
      throw new CliExit(
        EXIT_INPUT,
        'verification-unavailable',
        'assisted recovery required: no slot was taken for this submission; submit a fresh code on --resume',
      );
    }
    return this.#settle(outcome);
  }

  /** Record a settled verdict, retire H and S, and continue from a fresh read. */
  async #settle(outcome: VerificationOutcome): Promise<Phase> {
    delete this.#journal.h;
    delete this.#journal.s;
    this.#journal.phase = 'read';
    await this.#save();
    this.#report(`verification ${outcome}`);
    return 'read';
  }

  async #clearProof(): Promise<void> {
    delete this.#journal.h;
    delete this.#journal.s;
    this.#journal.phase = 'read';
    await this.#save();
  }

  /**
   * The verified page. This is the whole of the success path: one read, public
   * counts printed, exit 0. No adviser request is created here.
   */
  async #readVerifiedPage(): Promise<void> {
    const page = await this.#read(() =>
      this.#client.listMessages({
        conversationId: this.#requireJournalField('c'),
        limit: DEFAULT_LIST_LIMIT,
        signal: this.#deadline.signal,
      }),
    );
    this.#report(`messages ${page.messages.length}${page.nextCursor === null ? '' : ' more'}`);
  }

  // -------------------------------------------------------------- reads & waits

  async #getState(): Promise<ConversationState> {
    return this.#read(() =>
      this.#client.getConversation({
        conversationId: this.#requireJournalField('c'),
        signal: this.#deadline.signal,
      }),
    );
  }

  /**
   * A read-only call is always safe to repeat, so a rate limit, a busy service
   * or a dropped response is retried inside the invocation budget.
   */
  async #read<T>(call: () => Promise<T>): Promise<T> {
    for (;;) {
      if (this.#deadline.expired()) {
        throw paused('paused', 'paused: the 60-second invocation budget expired; --resume continues');
      }
      try {
        return await call();
      } catch (error) {
        const delay = readRetryDelay(error);
        if (delay === null) {
          throw error;
        }
        if (!(await this.#wait(delay))) {
          throw paused('paused', 'paused: the 60-second invocation budget expired; --resume continues');
        }
      }
    }
  }

  /** Wait, bounded by the budget. Returns false when the budget is exhausted. */
  async #wait(delay: number | 'backoff'): Promise<boolean> {
    const requested = delay === 'backoff' ? this.#backoff.next() : delay;
    const slice = Math.min(requested, this.#deadline.remaining());
    if (slice > 0) {
      await new Promise<void>((done) => {
        setTimeout(done, slice);
      });
    }
    return !this.#deadline.expired();
  }

  // ------------------------------------------------------------------- helpers

  /** Read input and turn an absent value into the documented exit-2 outcome. */
  async #requireInput(read: () => Promise<string | null>): Promise<string> {
    const value = await read();
    if (value === null) {
      throw new CliExit(
        EXIT_INPUT,
        'input-required',
        'fresh input is required: supply it on standard input and continue with --resume',
      );
    }
    return value;
  }

  async #save(): Promise<void> {
    await replaceJournalFile(this.#path, this.#journal);
  }

  #requireJournalField(field: 'c' | 'm' | 'h' | 's'): string {
    const value = this.#journal[field];
    if (value === undefined) {
      throw new CliExit(EXIT_FAILURE, null, `stopped: the journal has no ${field}`);
    }
    return value;
  }

  #report(line: string): void {
    this.#streams.stdout.write(`${line}\n`);
  }

  #reportReceipt(receipt: MessageReceipt): void {
    this.#report(`receipt ${receipt.messageId} ${receipt.status}`);
  }

  /** Inline handling for the send failure that retires M after a state check. */
  async #translateSend(error: unknown): Promise<CliExit> {
    if (error instanceof ConversationsError) {
      if (error.code === 'intake_not_committed' || error.code === 'content_refused') {
        // A definitive non-admission can retire M only after a state check.
        await this.#getState();
        delete this.#journal.m;
        this.#journal.phase = 'read';
        await this.#save();
        return error.code === 'intake_not_committed'
          ? new CliExit(EXIT_INPUT, 'intake-not-committed', 'fresh message text and a new client message ID are required on --resume')
          : new CliExit(EXIT_INPUT, 'content-refused', 'fresh message text is required on --resume');
      }
      if (error.code === 'message_conflict') {
        return new CliExit(EXIT_FAILURE, null, 'stopped: the client message ID is bound to different text');
      }
    }
    return toExit(error);
  }
}

/**
 * A start outcome that leaves the question open: the POST may have been
 * committed, or the service was temporarily unable to answer. Both are
 * resumable by repeating the identical K; neither may be retried here.
 */
function startUnsettled(error: unknown): boolean {
  if (!(error instanceof ConversationsError)) {
    return false;
  }
  if (error.commitUnknown) {
    return true;
  }
  return (
    error.code === 'temporarily_unavailable' ||
    error.code === 'network_error' ||
    error.code === 'rate_limited' ||
    error.code === 'turn_pending' ||
    error.code === 'aborted'
  );
}

/** Only a read-only call is retried on a dropped response or a busy service. */
function readRetryDelay(error: unknown): number | 'backoff' | null {
  if (!(error instanceof ConversationsError)) {
    return null;
  }
  if (error.code === 'rate_limited') {
    return (error.retryAfterSeconds ?? 1) * 1_000;
  }
  if (error.code === 'temporarily_unavailable') {
    return error.retryAfterSeconds === null ? 'backoff' : error.retryAfterSeconds * 1_000;
  }
  if (error.code === 'network_error') {
    return 'backoff';
  }
  return null;
}

function isCode(error: unknown, code: string): boolean {
  return error instanceof ConversationsError && error.code === code;
}

/** True only when this module is the process entry point, symlinked or not. */
function invokedAsScript(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (invokedAsScript()) {
  process.exitCode = await runCli();
}
