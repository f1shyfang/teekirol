import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { join } from 'node:path';

import { PrismaClient } from '@teekirol/db';
import { BOOKING_HTTP_ADAPTER_CONTRACT, InMemoryBookingProvider, bookingChangeConditionsSchema, bookingChangeParametersSchema, isoDateSchema, pilotBookingSeed, slotSchema } from '@teekirol/integrations';
import type { BookingChangeApplied, BookingProvider, ProviderResult } from '@teekirol/integrations';
import { digestSchema, operationKeySchema, uuidSchema } from '@teekirol/shared-types';
import { z } from 'zod';

import { InvalidBookingFixtureSnapshotError, createLocalBookingFixtureStore } from './booking-fixture-store.js';
import { ConciergeConfigError, loadConciergeConfig } from './config.js';
import type { ConciergeConfig } from './config.js';

/**
 * Fixture-only booking provider **process** for the acceptance harness: a standalone executable
 * (`node apps/api/dist/concierge/acceptance-booking-fixture.js`), not a Nest route. It serves the five
 * `BOOKING_HTTP_ADAPTER_CONTRACT` routes over `node:http` on loopback, so `HttpBookingProvider` can be
 * exercised over a real socket without a public route or a second HTTP stack in the API. One
 * `InMemoryBookingProvider` is seeded from `pilotBookingSeed()` and persisted through
 * `LocalBookingFixtureStore`, so a restart still answers `getOperation` for a write it applied. The
 * process is the whole interface: no import surface, no route to reset state or inject a fault.
 *
 * - **Reads.** `readResult` and `lookupResult` both map `404` to `providerOk(null)` before reading the
 *   body, so `404` is the absence answer for all four reads. No 2xx body is `null`: the record schemas
 *   do not admit it, so that would be `unparsable_response`.
 * - **Writes.** `404`/`409`/`422` is a definitive refusal (the adapter's rejection set: nothing was
 *   written). A `failed`/`ambiguous` provider result and any exception become `503`, which the adapter
 *   reads as `ambiguous`, because a failure handler cannot prove no write happened. No retries;
 *   `applyChange` is the only write path.
 * - **Ledger.** At `applyChange` entry (observer, before locking, validation, dedup or effect) one
 *   committed row lands in the preprovisioned `acceptance_booking_invocation` table through this
 *   process's own `PrismaClient` and a provider-only role: `(call_id, run_id, operation_mac)`, the MAC
 *   being `HMAC-SHA256(recordingKey, [runId, companyId, operationKey])`. Startup refuses a role that
 *   can SELECT/UPDATE/DELETE/TRUNCATE the table or is a superuser. A runtime recording failure rejects
 *   the observer (nothing changes), latches the process unready and exits nonzero under a fixed marker
 *   once the `503` is sent, so a broken recorder cannot fake zero evidence.
 * - **Output.** Logs and readiness carry fixed codes only: no paths, segments, operation keys,
 *   exceptions, credentials or submitted data.
 */

const HOST = '127.0.0.1';
const MODE = 'acceptance';
const DEFAULT_PORT = 4519;
const MAX_BODY_BYTES = 16 * 1024;
const FLUSH_TIMEOUT_MS = 1_000;
const MIN_SECRET_LENGTH = 32;
const LEDGER_TABLE = 'acceptance_booking_invocation';
const STATE_FILE = 'acceptance-booking-fixture-state.json';
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const COMPANY_HEADER = BOOKING_HTTP_ADAPTER_CONTRACT.headers.company;
const IDEMPOTENCY_HEADER = BOOKING_HTTP_ADAPTER_CONTRACT.headers.idempotency.toLowerCase();
const DECLARED_ROUTES = Object.values(BOOKING_HTTP_ADAPTER_CONTRACT.routes);
const ENV = {
  mode: 'CONCIERGE_ACCEPTANCE_BOOKING_FIXTURE', token: 'CONCIERGE_ACCEPTANCE_BOOKING_FIXTURE_TOKEN',
  key: 'CONCIERGE_ACCEPTANCE_BOOKING_FIXTURE_RECORDING_KEY', run: 'CONCIERGE_ACCEPTANCE_BOOKING_FIXTURE_RUN_ID',
  recorder: 'CONCIERGE_ACCEPTANCE_BOOKING_FIXTURE_RECORDER_URL', file: 'CONCIERGE_ACCEPTANCE_BOOKING_FIXTURE_FILE',
  port: 'CONCIERGE_ACCEPTANCE_BOOKING_FIXTURE_PORT',
} as const;

class FixtureConfigError extends Error {
  constructor(readonly issues: readonly string[]) { super('acceptance booking fixture refuses to start'); this.name = 'FixtureConfigError'; }
}

/** The ledger did not record a call. Carries no detail: nothing of it may be printed. */
class RecorderError extends Error {
  constructor() { super('the invocation ledger did not record the call'); this.name = 'RecorderError'; }
}

interface FixtureConfig {
  readonly companyId: string; readonly booking: ConciergeConfig['booking']; readonly stateFilePath: string; readonly port: number;
  readonly bearerToken: string; readonly runId: string; readonly recorderUrl: string; readonly recordingKey: string;
}

function loopbackPostgres(value: string): boolean {
  try {
    const url = new URL(value);
    return /^postgres(ql)?:$/.test(url.protocol) && LOOPBACK.has(url.hostname);
  } catch {
    return false;
  }
}

function isUuid(value: string): boolean {
  return uuidSchema.safeParse(value).success;
}

/**
 * The fixture configuration. The opt-in makes starting this process a deliberate act; the ordinary
 * pilot loader supplies tenant, booking and file settings, so the seed cannot drift from the
 * composition it stands in for. A refusal names variables, never values.
 */
function loadFixtureConfig(env: NodeJS.ProcessEnv = process.env): FixtureConfig {
  if ((env[ENV.mode] ?? '').trim() !== MODE) {
    throw new FixtureConfigError([`${ENV.mode} must be ${JSON.stringify(MODE)}: starting this synthetic fixture has to be an explicit act`]);
  }
  const pilot = loadConciergeConfig(env); // throws `ConciergeConfigError` with field-level issues
  const issues: string[] = [];
  const token = (env[ENV.token] ?? '').trim();
  const key = (env[ENV.key] ?? '').trim();
  for (const [name, value] of [[ENV.token, token], [ENV.key, key]] as const) {
    if (value.length < MIN_SECRET_LENGTH) issues.push(`${name} must be at least ${MIN_SECRET_LENGTH} characters: this process has no default secret`);
  }
  const borrowed = [pilot.operator.token, pilot.verification.code, pilot.ai.token, pilot.ai.signingSecret];
  if (token === key || borrowed.includes(token) || borrowed.includes(key)) {
    issues.push(`${ENV.token} and ${ENV.key} must be independent synthetic secrets, not copies of each other or a pilot credential`);
  }
  const runId = (env[ENV.run] ?? '').trim();
  if (!isUuid(runId)) issues.push(`${ENV.run} must be a uuid: every ledger row is scoped to one run`);
  const recorderUrl = (env[ENV.recorder] ?? '').trim();
  if (!loopbackPostgres(recorderUrl)) issues.push(`${ENV.recorder} must point at loopback PostgreSQL`);
  else if (recorderUrl === pilot.databaseUrl) issues.push(`${ENV.recorder} must not be DATABASE_URL: the recorder role is separate`);
  if (!loopbackPostgres(pilot.databaseUrl)) issues.push('DATABASE_URL must point at loopback PostgreSQL');
  const rawPort = (env[ENV.port] ?? '').trim();
  const port = rawPort === '' ? DEFAULT_PORT : Number(rawPort);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) issues.push(`${ENV.port} must be an integer between 1 and 65535`);
  const stateFilePath = (env[ENV.file] ?? '').trim() || join(pilot.files.directory, STATE_FILE);
  if (issues.length > 0) throw new FixtureConfigError(issues);
  return { companyId: pilot.companyId, booking: pilot.booking, stateFilePath, port, bearerToken: token, runId, recorderUrl, recordingKey: key };
}

/* ---------------------------- invocation ledger ---------------------------- */

type LedgerVerdict = 'ready' | 'table_missing' | 'insert_denied' | 'privileged_role' | 'unreachable';
interface LedgerRow {
  readonly present: boolean; readonly can_insert: boolean; readonly can_select: boolean; readonly can_update: boolean;
  readonly can_delete: boolean; readonly can_truncate: boolean; readonly is_superuser: boolean;
}

/**
 * The independent record that `applyChange` was entered: one `INSERT`, its own client, its own role, no
 * retry and no batching. `record` resolves only after the row is committed, which makes "record first,
 * then change" an ordering rather than a hope.
 */
class InvocationRecorder {
  private readonly prisma: PrismaClient;
  private closed = false;

  constructor(private readonly options: { databaseUrl: string; runId: string; recordingKey: string }) {
    this.prisma = new PrismaClient({ datasourceUrl: options.databaseUrl });
  }

  /**
   * Startup gate: the table must exist, this role must be able to INSERT, and it must hold no read,
   * update, delete or truncate right and no superuser bit — a role that can rewrite the ledger could
   * not testify to it.
   */
  async check(): Promise<LedgerVerdict> {
    let rows: LedgerRow[];
    try {
      rows = await this.prisma.$queryRaw<LedgerRow[]>`
        SELECT t.oid IS NOT NULL AS present,
          COALESCE(has_table_privilege(t.oid, 'INSERT'), false) AS can_insert,
          COALESCE(has_table_privilege(t.oid, 'SELECT'), false) AS can_select,
          COALESCE(has_table_privilege(t.oid, 'UPDATE'), false) AS can_update,
          COALESCE(has_table_privilege(t.oid, 'DELETE'), false) AS can_delete,
          COALESCE(has_table_privilege(t.oid, 'TRUNCATE'), false) AS can_truncate,
          COALESCE((SELECT rolsuper FROM pg_roles WHERE rolname = current_user), false) AS is_superuser
        FROM (SELECT to_regclass(COALESCE(current_schema(), 'public') || '.' || ${LEDGER_TABLE}::text) AS oid) AS t`;
    } catch {
      return 'unreachable';
    }
    const row = rows[0];
    if (row === undefined) return 'unreachable';
    if (row.present !== true) return 'table_missing';
    if (row.can_insert !== true) return 'insert_denied';
    return row.can_select || row.can_update || row.can_delete || row.can_truncate || row.is_superuser ? 'privileged_role' : 'ready';
  }

  /** Exactly one committed row per call, before the provider may change anything. */
  async record(companyId: string, operationKey: string): Promise<void> {
    const mac = createHmac('sha256', this.options.recordingKey).update(JSON.stringify([this.options.runId, companyId, operationKey])).digest('hex');
    let inserted: number;
    try {
      inserted = await this.prisma.$executeRaw`
        INSERT INTO "acceptance_booking_invocation" ("call_id", "run_id", "operation_mac")
        VALUES (${randomUUID()}::uuid, ${this.options.runId}::uuid, ${mac})`;
    } catch {
      throw new RecorderError();
    }
    if (inserted !== 1) throw new RecorderError();
  }

  /** Idempotent: disconnect once, never throw, leave no client behind. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.prisma.$disconnect().catch(() => undefined);
  }
}

/* ------------------------------- provider ---------------------------------- */

/** The one provider this process owns, seeded exactly as the pilot composition seeds it. */
function createProvider(config: FixtureConfig, store: ReturnType<typeof createLocalBookingFixtureStore>, recorder: InvocationRecorder): InMemoryBookingProvider {
  const seed = pilotBookingSeed();
  return new InMemoryBookingProvider({
    ...seed,
    providerId: 'booking-acceptance-fixture',
    store,
    clock: () => new Date(),
    services: (seed.services ?? []).map((s) => ({ ...s, companyId: config.companyId, serviceId: config.booking.serviceId, name: config.booking.serviceName, timezone: config.booking.timezone })),
    bookings: (seed.bookings ?? []).map((b) => ({ ...b, companyId: config.companyId, bookingId: config.booking.bookingId, serviceId: config.booking.serviceId })),
    slots: (seed.slots ?? []).map((s) => ({ ...s, companyId: config.companyId, serviceId: config.booking.serviceId })),
    // A rejected insert aborts `applyChange` with provider state untouched, so a call the ledger did
    // not see can never have changed a booking.
    applyChangeEntryObserver: async (entry) => recorder.record(entry.companyId, entry.operationKey),
  });
}

/* --------------------------------- HTTP ------------------------------------ */

interface Reply { readonly status: number; readonly body: unknown; readonly headers?: Readonly<Record<string, string>> }
interface Target { readonly url: URL; readonly segments: readonly string[] }
interface Ctx { readonly request: IncomingMessage; readonly url: URL; readonly segments: readonly string[]; readonly companyId: string }
type RouteCode = 'readyz' | 'booking' | 'operation' | 'availability' | 'change_quote' | 'change' | 'unmatched' | 'invalid_target';

interface Runtime {
  readonly companyId: string; readonly bearerToken: string; readonly runId: string; readonly provider: BookingProvider;
  readonly recorder: InvocationRecorder; readonly ledger: LedgerVerdict; readonly log: (line: string) => void;
  /** Latched when the recorder fails: readiness must never report ready again. */
  unready: boolean;
}

function failure(status: number, code: string, detail: string): Reply {
  return { status, body: { error: { code, detail } } };
}

const NOT_FOUND_CODES = new Set(['resource_not_found', 'operation_not_found']);
/** Stale state rather than a malformed request: the caller has to re-read and confirm. */
const CONFLICT_CODES = new Set(['operation_key_conflict', 'booking_changed', 'stale_availability', 'quote_superseded']);

/** Status for a definitive rejection: all three values are in the adapter's rejection set. */
function rejectionStatus(code: string): number {
  if (NOT_FOUND_CODES.has(code)) return 404;
  return CONFLICT_CODES.has(code) ? 409 : 422;
}

/**
 * The one response mapping for reads and writes. Absence is `404` (the adapter turns any read `404`
 * into `Ok(null)`); a rejection carries its own status; anything else is `503`, which the adapter
 * reads as `failed` for a read and as `ambiguous` for a write.
 */
function replyFrom<T extends object>(result: ProviderResult<T | null>, absence = 'resource_not_found'): Reply {
  if (result.ok) return result.value === null ? failure(404, absence, 'no record for this company') : { status: 200, body: result.value };
  const { failure: denied } = result;
  if (denied.kind === 'rejected') return failure(rejectionStatus(denied.code), denied.code, denied.detail);
  return failure(503, denied.code, denied.detail);
}

function bearerMatches(header: string | undefined, expected: string): boolean {
  const provided = typeof header === 'string' && header.slice(0, 7).toLowerCase() === 'bearer ' ? Buffer.from(header.slice(7), 'utf8') : null;
  const wanted = Buffer.from(expected, 'utf8');
  return provided !== null && provided.length === wanted.length && timingSafeEqual(provided, wanted);
}

function isLoopbackRemote(address: string | undefined): boolean {
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function decodeSegment(segment: string | undefined): string | null {
  try {
    return segment === undefined ? null : decodeURIComponent(segment);
  } catch {
    return null;
  }
}

function hasRequestBody(request: IncomingMessage): boolean {
  const encoding = request.headers['transfer-encoding'];
  const size = Number(request.headers['content-length'] ?? '');
  return (typeof encoding === 'string' && encoding.trim() !== '') || (Number.isFinite(size) && size > 0);
}

/** Origin-form targets only: `http://host/...` or `//host/...` could name another host. */
function parseTarget(request: IncomingMessage): Target | null {
  const raw = request.url ?? '';
  if (!raw.startsWith('/') || raw.startsWith('//')) return null;
  try {
    const url = new URL(raw, `http://${HOST}`);
    return { url, segments: url.pathname.split('/').filter((part) => part.length > 0) };
  } catch {
    return null;
  }
}

/** Fixed route names for dispatch and logs; the raw target is never printed. */
function routeCode(target: Target | null): RouteCode {
  if (target === null) return 'invalid_target';
  const s = target.segments;
  if (s.length === 1 && s[0] === 'readyz') return 'readyz';
  if (s[0] !== 'v1') return 'unmatched';
  if (s.length === 3 && s[1] === 'bookings') return 'booking';
  if (s.length === 3 && s[1] === 'operations') return 'operation';
  if (s.length !== 4) return 'unmatched';
  if (s[1] === 'services' && s[3] === 'availability') return 'availability';
  if (s[1] !== 'bookings') return 'unmatched';
  if (s[3] === 'change-quotes') return 'change_quote';
  return s[3] === 'changes' ? 'change' : 'unmatched';
}

function methodNotAllowed(allow: string): Reply {
  return { status: 405, body: { error: { code: 'method_not_allowed', detail: `this route answers ${allow} only` } }, headers: { allow } };
}

type BodyOutcome = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reply: Reply };

function refused(code: string, detail: string): BodyOutcome {
  return { ok: false, reply: failure(400, code, detail) };
}

/**
 * Read a JSON body with a hard size bound. Oversized bodies are `400`, not `413`: `413` is outside the
 * adapter's rejection set, so a write refused for size would read as `ambiguous` though nothing was
 * read. Bytes past the bound are drained rather than buffered.
 */
async function readJsonBody(request: IncomingMessage): Promise<BodyOutcome> {
  const tooLarge = `the request body must not exceed ${MAX_BODY_BYTES} bytes`;
  const declared = request.headers['content-length'];
  if (typeof declared === 'string' && declared.trim() !== '') {
    const size = Number(declared);
    request.resume();
    if (!Number.isInteger(size) || size < 0) return refused('invalid_request', 'content-length is not a byte count');
    if (size > MAX_BODY_BYTES) return refused('request_too_large', tooLarge);
  }
  const contentType = request.headers['content-type'];
  if (typeof contentType !== 'string' || !contentType.toLowerCase().trimStart().startsWith('application/json')) {
    request.resume();
    return refused('invalid_request', 'this route requires content-type: application/json');
  }
  const chunks: Buffer[] = [];
  let total = 0;
  let overflow = false;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    total += buffer.length;
    if (total > MAX_BODY_BYTES) overflow = true;
    else chunks.push(buffer);
  }
  if (overflow) return refused('request_too_large', tooLarge);
  const text = Buffer.concat(chunks).toString('utf8');
  if (text.trim() === '') return refused('invalid_request', 'a JSON body is required');
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return refused('invalid_request', 'the request body is not JSON');
  }
}

/** Strict parse: a mismatch answers one fixed detail, never the submitted values. */
function parseStrict<T>(schema: z.ZodType<T>, value: unknown): T | null {
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Exactly `{toSlot}`: the declared change-quote body, with no room for extra fields. */
const changeQuoteBodySchema = z.object({ toSlot: slotSchema }).strict();

/** Exactly the declared change body; `conditions` is the only optional field. */
const changeBodySchema = z.object({
  operationKey: operationKeySchema, caseId: uuidSchema, parameters: bookingChangeParametersSchema,
  parametersDigest: digestSchema, conditions: bookingChangeConditionsSchema.optional(),
}).strict();

/** `from` and `to`, each exactly once: repeated or unknown query keys are refused. */
function readRange(params: URLSearchParams): { fromDate: string; toDate: string } | { reply: Reply } {
  const keys = [...params.keys()];
  if (keys.some((k) => k !== 'from' && k !== 'to')) return { reply: failure(400, 'invalid_request', 'only from and to are accepted') };
  if (keys.length !== 2 || new Set(keys).size !== 2) return { reply: failure(400, 'invalid_request', 'from and to are each required exactly once') };
  const fromDate = params.get('from') ?? '';
  const toDate = params.get('to') ?? '';
  if (!isoDateSchema.safeParse(fromDate).success || !isoDateSchema.safeParse(toDate).success) {
    return { reply: failure(400, 'invalid_request', 'from and to must be YYYY-MM-DD calendar days') };
  }
  return fromDate > toDate ? { reply: failure(400, 'invalid_request', 'from must not be after to') } : { fromDate, toDate };
}

function readiness(runtime: Runtime): Reply {
  const ready = !runtime.unready && runtime.ledger === 'ready';
  return {
    status: ready ? 200 : 503,
    body: {
      status: ready ? 'ready' : 'not_ready', providerId: runtime.provider.providerId, environment: runtime.provider.environment,
      guarantees: runtime.provider.guarantees, runId: runtime.runId, state: 'local durable fixture state',
      contract: { version: BOOKING_HTTP_ADAPTER_CONTRACT.version, routes: DECLARED_ROUTES },
      recorder: ready ? 'ready' : 'unavailable',
    },
  };
}

/** Shared preamble of the two GET reads: no body, no query, one validated path segment. */
async function readOne(runtime: Runtime, ctx: Ctx, kind: 'booking' | 'operation'): Promise<Reply> {
  if (ctx.request.method !== 'GET') return methodNotAllowed('GET');
  if (hasRequestBody(ctx.request)) return failure(400, 'invalid_request', 'this route accepts no request body');
  if (ctx.url.search !== '') return failure(400, 'invalid_request', 'this route accepts no query parameters');
  const id = decodeSegment(ctx.segments[2]);
  if (id === null) return failure(400, 'invalid_request', 'the path segment is not a valid value');
  if (kind === 'booking') {
    if (!isUuid(id)) return failure(400, 'invalid_request', 'the booking id must be a uuid');
    return replyFrom(await runtime.provider.getBooking({ companyId: ctx.companyId, bookingId: id }));
  }
  if (!operationKeySchema.safeParse(id).success) return failure(400, 'invalid_request', 'the operation key is not a declared operation key');
  return replyFrom(await runtime.provider.getOperation({ companyId: ctx.companyId, operationKey: id }), 'operation_not_found');
}

/** Shared preamble of the two POST writes: booking id in the path, strict JSON body. */
async function readCommand(ctx: Ctx): Promise<{ bookingId: string; value: unknown } | { reply: Reply }> {
  if (ctx.request.method !== 'POST') return { reply: methodNotAllowed('POST') };
  const bookingId = decodeSegment(ctx.segments[2]);
  if (bookingId === null || !isUuid(bookingId)) return { reply: failure(400, 'invalid_request', 'the booking id must be a uuid') };
  const body = await readJsonBody(ctx.request);
  return body.ok ? { bookingId, value: body.value } : { reply: body.reply };
}

async function quoteChange(runtime: Runtime, ctx: Ctx): Promise<Reply> {
  const command = await readCommand(ctx);
  if ('reply' in command) return command.reply;
  const parsed = parseStrict(changeQuoteBodySchema, command.value);
  if (parsed === null) return failure(400, 'invalid_request', 'the request body does not match the declared change quote');
  return replyFrom(await runtime.provider.quoteChange({ companyId: ctx.companyId, bookingId: command.bookingId, toSlot: parsed.toSlot }));
}

async function applyChange(runtime: Runtime, ctx: Ctx): Promise<Reply> {
  const command = await readCommand(ctx);
  if ('reply' in command) return command.reply;
  const parsed = parseStrict(changeBodySchema, command.value);
  if (parsed === null) return failure(400, 'invalid_request', 'the request body does not match the declared change');
  if (parsed.parameters.bookingId !== command.bookingId) return failure(400, 'invalid_request', 'parameters.bookingId must be the booking in the path');
  const idempotency = ctx.request.headers[IDEMPOTENCY_HEADER];
  if (typeof idempotency !== 'string' || idempotency.trim() !== parsed.operationKey) {
    return failure(400, 'invalid_request', `${IDEMPOTENCY_HEADER} must repeat the operation key in the body`);
  }
  // The only write path: `applyChange` always runs its entry observer, never bypassed.
  return replyFrom(await runtime.provider.applyChange({
    companyId: ctx.companyId, caseId: parsed.caseId, operationKey: parsed.operationKey, parameters: parsed.parameters,
    parametersDigest: parsed.parametersDigest, ...(parsed.conditions === undefined ? {} : { conditions: parsed.conditions }),
  }));
}

async function listAvailability(runtime: Runtime, ctx: Ctx): Promise<Reply> {
  if (ctx.request.method !== 'GET') return methodNotAllowed('GET');
  if (hasRequestBody(ctx.request)) return failure(400, 'invalid_request', 'this route accepts no request body');
  const serviceId = decodeSegment(ctx.segments[2]);
  if (serviceId === null || !isUuid(serviceId)) return failure(400, 'invalid_request', 'the service id must be a uuid');
  const range = readRange(ctx.url.searchParams);
  if ('reply' in range) return range.reply;
  return replyFrom(await runtime.provider.listAvailability({ companyId: ctx.companyId, serviceId, ...range }));
}

/**
 * Answer one request: loopback peer, constant-time bearer, then the route. Every definitive answer comes
 * from a provider result; anything thrown is answered `503` by the caller, so an unknown outcome is
 * never dressed up as a rejection.
 */
async function handle(runtime: Runtime, request: IncomingMessage, target: Target): Promise<Reply> {
  if (!isLoopbackRemote(request.socket.remoteAddress)) return failure(404, 'route_not_found', 'this process serves loopback only');
  if (!bearerMatches(request.headers.authorization, runtime.bearerToken)) return failure(401, 'unauthorized', 'this fixture requires its own bearer token');
  const route = routeCode(target);
  if (route === 'readyz') return request.method === 'GET' ? readiness(runtime) : methodNotAllowed('GET');
  if (route === 'unmatched') return failure(404, 'route_not_found', 'no such route');

  const company = request.headers[COMPANY_HEADER];
  if (typeof company !== 'string' || company.trim() === '') return failure(400, 'invalid_request', `${COMPANY_HEADER} is required`);
  // Another company is not an error the caller may distinguish: its records are absent here.
  if (company.trim() !== runtime.companyId) return failure(404, 'resource_not_found', 'no record for this company');

  const ctx: Ctx = { request, url: target.url, segments: target.segments, companyId: runtime.companyId };
  switch (route) {
    case 'booking':
    case 'operation':
      return readOne(runtime, ctx, route);
    case 'availability':
      return listAvailability(runtime, ctx);
    case 'change_quote':
      return quoteChange(runtime, ctx);
    case 'change':
      return applyChange(runtime, ctx);
    default:
      return failure(404, 'route_not_found', 'no such route');
  }
}

/* -------------------------------- process ---------------------------------- */

function exitFatal(code: string): never {
  console.error(`acceptance-booking-fixture: FATAL code=${code}`);
  process.exitCode = 1;
  process.exit(1);
}

function logLine(line: string): void {
  console.log(`acceptance-booking-fixture: ${line}`);
}

function send(response: ServerResponse, reply: Reply, onSent?: () => void): void {
  const payload = `${JSON.stringify(reply.body)}\n`;
  response.writeHead(reply.status, {
    'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store', ...reply.headers,
  });
  if (onSent === undefined) response.end(payload);
  else response.end(payload, onSent);
}

/**
 * The recorder-failure exit must not depend on the peer: a client that vanishes, a socket that stalls
 * or a write that cannot be flushed may not leave a recorder-broken fixture alive and apparently
 * healthy. `finish`, `close` and `error` all settle it, and one guard makes every path exit exactly
 * once; the fallback timer keeps the loop alive so the exit happens even when none of those fire.
 */
function exitFatalWhenSettled(response: ServerResponse): void {
  let exiting = false;
  const settle = (): void => {
    if (exiting) return;
    exiting = true;
    clearTimeout(fallback);
    response.off('finish', settle);
    response.off('close', settle);
    response.off('error', settle);
    exitFatal('invocation_ledger');
  };
  const fallback = setTimeout(settle, FLUSH_TIMEOUT_MS);
  response.once('finish', settle);
  response.once('close', settle);
  response.once('error', settle);
}

async function answer(runtime: Runtime, request: IncomingMessage, response: ServerResponse): Promise<void> {
  const target = parseTarget(request);
  const route = routeCode(target);
  let reply: Reply;
  let fatal = false;
  try {
    reply = target === null ? failure(400, 'invalid_request', 'the request target must be an absolute path') : await handle(runtime, request, target);
  } catch (error) {
    // A throw is never a rejection: a write's outcome is unknown from here. A recorder failure is
    // terminal — a ledger that missed a call would under-report, so the process latches unready,
    // answers 503 and then dies under a fixed marker.
    if (error instanceof RecorderError) {
      runtime.unready = true;
      fatal = true;
      reply = failure(503, 'invocation_ledger_unavailable', 'the ledger did not record this call, so nothing was changed');
    } else {
      reply = failure(503, 'fixture_unavailable', 'the fixture failed while answering; the outcome of a write is unknown');
    }
  }
  runtime.log(`route=${route} status=${reply.status}${fatal ? ' error=invocation_ledger' : ''}`);
  if (response.headersSent || response.writableEnded) {
    response.destroy();
    if (fatal) exitFatal('invocation_ledger');
    return;
  }
  if (!request.readableEnded) request.resume();
  if (fatal) {
    exitFatalWhenSettled(response);
    try {
      send(response, reply);
    } catch {
      exitFatal('invocation_ledger');
    }
    return;
  }
  send(response, reply);
}

/** Fixed startup codes: no environment value, file path or exception text is printed. */
function startCode(error: unknown): string {
  if (error instanceof FixtureConfigError) return 'invalid_configuration';
  if (error instanceof ConciergeConfigError) return 'invalid_pilot_configuration';
  if (error instanceof InvalidBookingFixtureSnapshotError) return 'state_snapshot_invalid';
  return 'startup_failed';
}

async function start(): Promise<void> {
  let config: FixtureConfig;
  try {
    config = loadFixtureConfig();
  } catch (error) {
    console.error(`acceptance-booking-fixture: FATAL code=${startCode(error)}`);
    // Only this fixture's own sentences are printed, and they name variables rather than values. The
    // pilot loader's issues may quote the malformed host or URL it refused, so a pilot refusal logs the
    // fixed code and nothing else.
    if (error instanceof FixtureConfigError) {
      for (const issue of error.issues) console.error(`- ${issue}`);
    }
    process.exitCode = 1;
    return;
  }

  const recorder = new InvocationRecorder({ databaseUrl: config.recorderUrl, runId: config.runId, recordingKey: config.recordingKey });
  let server: Server | null = null;
  try {
    const ledger = await recorder.check();
    if (ledger !== 'ready') {
      console.error(`acceptance-booking-fixture: FATAL code=ledger_${ledger}`);
      await recorder.close();
      process.exitCode = 1;
      return;
    }
    // The store constructor loads the snapshot: an unreadable one fails here, before `listen`.
    const provider = createProvider(config, createLocalBookingFixtureStore({ filePath: config.stateFilePath }), recorder);
    const runtime: Runtime = {
      companyId: config.companyId, bearerToken: config.bearerToken, runId: config.runId, provider, recorder, ledger,
      unready: false, log: logLine,
    };
    const listening = createServer((request, response) => void answer(runtime, request, response));
    server = listening;
    await new Promise<void>((resolve, reject) => {
      listening.once('error', reject);
      listening.listen(config.port, HOST, () => {
        listening.off('error', reject);
        resolve();
      });
    });
    logLine(`listening host=${HOST} port=${config.port} provider=${provider.providerId} environment=${provider.environment} routes=${DECLARED_ROUTES.length} ledger=insert_only`);
    listening.on('error', () => exitFatal('serve'));

    let stopping = false;
    const stop = (): void => {
      if (stopping) return;
      stopping = true;
      logLine('stopping');
      listening.close(() => void recorder.close().then(() => logLine('stopped')));
      listening.closeAllConnections();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } catch (error) {
    console.error(`acceptance-booking-fixture: FATAL code=${startCode(error)}`);
    server?.close();
    await recorder.close();
    process.exitCode = 1;
  }
}

/**
 * True only when this module is the entry point: the API build emits CommonJS, so `require.main` is this
 * module exactly when `node dist/concierge/acceptance-booking-fixture.js` started the process.
 * Importing the file for review never opens a socket.
 */
function isDirectExecution(): boolean {
  try {
    return typeof require !== 'undefined' && require.main === module;
  } catch {
    return false;
  }
}

if (isDirectExecution()) void start();
