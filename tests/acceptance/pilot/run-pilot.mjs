#!/usr/bin/env node
/**
 * Local pilot rehearsal for issue #1.
 *
 * This is the executable form of assignment J's milestone: the customer web chat runs through
 * the real Remix HTTP action, the real Nest API, the real FastAPI AI service, PostgreSQL and
 * the durable local booking fixture. Nothing here is a unit test double, and nothing here
 * contacts a provider.
 *
 * What it proves, in order:
 *
 * | Step | Evidence |
 * | --- | --- |
 * | 1 | `GET /health` on a plain API start with no concierge configuration |
 * | 2 | a configured pilot refuses to start without its credentials, and refuses an unsupported mode |
 * | 3 | the AI service keeps `/health` open and refuses `/v1/*` without the service token |
 * | 4 | a confirmation refused for its missing acknowledgement, as a field error, then a
 *       confirmed booking change with the reference the backend wrote |
 * | 5 | the API killed after confirmation, restarted, the case resumed, still exactly one write |
 * | 6 | a repeated confirmation after the restart adds no second fee and no second operation |
 * | 7 | a lost slot is refused once, with fresh alternatives and nothing charged |
 * | 8 | an operator sees, claims and holds the case; the concierge stops writing while it does |
 *
 * It does not verify a launch gate. Gates need provider-backed evidence: five live channels, a
 * provisioned Australian number, and a booking, refund or card sandbox. This run produces the
 * local evidence an assessor starts from, and `RESULTS.md` keeps reporting `0 of 6`.
 *
 * Usage (see README.md for the whole setup):
 *
 *   pnpm build
 *   DATABASE_URL=postgresql://... pnpm test:pilot
 *
 * `PILOT_POSITIVE_ONLY=1` runs the positive path alone: the confirmed change and the successor that
 * reopens and repeats it, on the real web chat, API and fixture, after one observed `SIGTERM` instead
 * of a kill, and no negative probe or unrelated scenario. It requires `CONCIERGE_FIXTURE_DIR`, so the
 * fixture state and the chat session file outlive the process for another reader. Anything it does
 * not run is not claimed.
 *
 * Exit code 0 means every local assertion passed. Any other exit code is a failure, and the
 * failing assertion is printed with the value it saw.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const API_DIR = join(ROOT, 'apps/api');
const WEB_DIR = join(ROOT, 'apps/web');
const AI_DIR = join(ROOT, 'apps/ai-service');
const apiRequire = createRequire(join(API_DIR, 'package.json'));

const API_PORT = Number(process.env.PILOT_API_PORT ?? 13101);
const WEB_PORT = Number(process.env.PILOT_WEB_PORT ?? 13111);
const AI_PORT = Number(process.env.PILOT_AI_PORT ?? 18000);
const API_URL = `http://127.0.0.1:${API_PORT}`;
const WEB_URL = `http://127.0.0.1:${WEB_PORT}`;
const AI_URL = process.env.CONCIERGE_AI_URL ?? `http://127.0.0.1:${AI_PORT}`;

const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const BOOKING_ID = '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4051';
/**
 * The pilot seed the API itself composes, read from the package the API is built against.
 *
 * The positive-only snapshot checks are held to this company, this booking and this fee rather than to
 * a literal copied into this file, so a provider record can only satisfy them by naming the same
 * booking the seeded fixture was composed with.
 */
const PILOT_BOOKING = apiRequire('@teekirol/integrations').PILOT_BOOKING;
const VERIFICATION_CODE = '246813';
const OPERATOR_TOKEN = `pilot-operator-${randomUUID()}`;
const AI_TOKEN = `pilot-ai-${randomUUID()}`;
/** The token the API presents to the AI service. */
let serviceToken = AI_TOKEN;

/**
 * The positive-only flag: the confirmed change and the successor that reopens and repeats it, without a
 * failed verification, a missing acknowledgement or any unrelated scenario, after one observed `SIGTERM`.
 */
const POSITIVE_ONLY = (process.env.PILOT_POSITIVE_ONLY?.trim() ?? '') === '1';
/** The retained fixture state and the chat session file, which the restart reopens. */
const RETAINED_FIXTURE_DIR = process.env.CONCIERGE_FIXTURE_DIR?.trim() ?? '';
const SESSION_FILE_NAME = 'chat-sessions.json';

const results = [];
let failures = 0;

function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  if (!ok) failures += 1;
  const mark = ok ? 'PASS' : 'FAIL';
  console.log(`${mark}  ${name}${ok || detail === '' ? '' : `\n      ${detail}`}`);
}

function assertEqual(name, actual, expected) {
  check(name, JSON.stringify(actual) === JSON.stringify(expected), `expected ${JSON.stringify(expected)}, saw ${JSON.stringify(actual)}`);
}

function assertIncludes(name, haystack, needle) {
  check(name, typeof haystack === 'string' && haystack.includes(needle), `expected to find ${JSON.stringify(needle)}`);
}

function assertNotIncludes(name, haystack, needle) {
  check(name, typeof haystack === 'string' && !haystack.includes(needle), `expected not to find ${JSON.stringify(needle)}`);
}

/** How often a sentence survives into the page the customer reads. */
function countOf(haystack, needle) {
  return typeof haystack === 'string' ? haystack.split(needle).length - 1 : 0;
}

function note(line) {
  console.log(`      ${line}`);
}

// --------------------------------------------------------------------------- processes

const children = new Set();

function start(label, command, args, options) {
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: { ...process.env, ...options.env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const log = [];
  child.stdout.on('data', (chunk) => log.push(chunk.toString()));
  child.stderr.on('data', (chunk) => log.push(chunk.toString()));
  const handle = {
    label,
    child,
    log,
    exited: new Promise((done) => child.on('exit', (code, signal) => done({ code, signal }))),
  };
  child.on('exit', () => children.delete(handle));
  children.add(handle);
  return handle;
}

async function stop(handle, signal = 'SIGTERM') {
  if (handle.child.exitCode !== null || handle.child.signalCode !== null) return;
  handle.child.kill(signal);
  await handle.exited;
}

/** The exit one child reports, or `null` when the bounded wait ran out before it did. */
function exitWithin(handle, ms) {
  let timer = null;
  const expired = new Promise((done) => {
    timer = setTimeout(() => done(null), ms);
  });
  return Promise.race([handle.exited, expired]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

/**
 * The positive-only stop: one `SIGTERM` to the live child, and the departure this run observes.
 *
 * The claim is narrow — the confirmed write survived an observed `TERM` and the successor that followed
 * reopened it — so the four facts here are checked rather than assumed: the child was still live when
 * the signal was sent, the send really delivered it (`kill` answering `true`), it left inside a bounded
 * wait, and the departure is one of the two this API's own shutdown produces — `code 0` with no signal,
 * or no code with `SIGTERM`, because the pinned Nest cleanup re-signals its own process. Neither is
 * reported as a normal exit. A wait that runs out is force-killed for cleanup only, under its own
 * bounded wait, and returns `false`, so the caller starts no successor. Nothing the child printed is
 * read, printed or attached to a detail.
 */
async function stopWithObservedTerm(handle, timeoutMs = 15_000) {
  const live = handle.child.exitCode === null && handle.child.signalCode === null;
  check(
    'the API is still running when the observed stop begins',
    live,
    `exit=${handle.child.exitCode ?? 'none'} signal=${handle.child.signalCode ?? 'none'}`,
  );
  if (!live) return false;
  const delivered = handle.child.kill('SIGTERM') === true;
  check('the observed stop delivers SIGTERM to the live API process', delivered);
  if (!delivered) return false;
  const exit = await exitWithin(handle, timeoutMs);
  check('the signalled API leaves inside the bounded wait', exit !== null, `waited_ms=${timeoutMs}`);
  if (exit === null) {
    // Cleanup only: no successor starts on a departure this run could not observe.
    handle.child.kill('SIGKILL');
    await exitWithin(handle, timeoutMs);
    return false;
  }
  const departed = (exit.code === 0 && exit.signal === null) || (exit.code === null && exit.signal === 'SIGTERM');
  check(
    'the observed departure is code 0 with no signal, or SIGTERM with no code',
    departed,
    `code=${exit.code ?? 'none'} signal=${exit.signal ?? 'none'}`,
  );
  return departed;
}

/**
 * The positive-only cleanup stop: the same `TERM` the regular stop sends, on a bound, then a `KILL`.
 *
 * A passing run's credit rests on the departure `stopWithObservedTerm` actually observed before the
 * process was replaced, never on this: nothing forced here is checked, counted or reported, so a
 * cleanup `KILL` earns no pass. It exists only so a `TERM` this run could not observe ends the run
 * instead of waiting on a child forever.
 */
async function stopBounded(handle, timeoutMs = 15_000) {
  if (handle.child.exitCode !== null || handle.child.signalCode !== null) return;
  handle.child.kill('SIGTERM');
  if (await exitWithin(handle, timeoutMs) !== null) return;
  handle.child.kill('SIGKILL');
  await exitWithin(handle, timeoutMs);
}

async function waitFor(label, url, timeoutMs = 30_000, accept = (response) => response.ok) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no attempt';
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { redirect: 'manual' });
      if (accept(response)) return response;
      lastError = `status ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await sleep(150);
  }
  throw new Error(`${label} did not answer at ${url}: ${lastError}`);
}

function sleep(ms) {
  return new Promise((done) => setTimeout(done, ms));
}

async function portFree(url) {
  try {
    await fetch(url, { signal: AbortSignal.timeout(1_000) });
    return false;
  } catch {
    return true;
  }
}

// ------------------------------------------------------------------------------- http

function cookieFrom(response) {
  const header = response.headers.getSetCookie?.() ?? [];
  for (const value of header.length > 0 ? header : [response.headers.get('set-cookie') ?? '']) {
    const match = /(?:^|;\s*)teekirol_chat=([^;]+)/.exec(value) ?? /^teekirol_chat=([^;]+)/.exec(value);
    if (match) return decodeURIComponent(match[1]);
  }
  return null;
}

async function openChat(session) {
  const response = await fetch(`${WEB_URL}/concierge/chat`, {
    redirect: 'manual',
    headers: session ? { cookie: `teekirol_chat=${session}` } : {},
  });
  const body = await response.text();
  const cookie = cookieFrom(response);
  return { status: response.status, body, session: cookie ?? session };
}

async function submit(session, fields) {
  const form = new URLSearchParams(fields);
  const response = await fetch(`${WEB_URL}/concierge/chat`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: `teekirol_chat=${session}`,
    },
    body: form.toString(),
  });
  const body = await response.text();
  return { status: response.status, body, location: response.headers.get('location'), session: cookieFrom(response) };
}

function textOf(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/g, ' ')
    .replace(/<style[\s\S]*?<\/style>/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ');
}

function field(html, name) {
  const pattern = new RegExp(`name="${name}"[^>]*value="([^"]*)"`);
  const match = pattern.exec(html);
  return match ? match[1] : null;
}

// ------------------------------------------------------------------------- api helpers

function operatorHeaders() {
  return { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json' };
}

async function operatorCase(caseId) {
  const response = await fetch(`${API_URL}/operator/cases/${caseId}`, { headers: operatorHeaders() });
  if (!response.ok) throw new Error(`operator case detail failed with ${response.status}`);
  return (await response.json()).data;
}

async function operatorQueue(status) {
  const response = await fetch(`${API_URL}/operator/cases?status=${status}&limit=200`, { headers: operatorHeaders() });
  if (!response.ok) throw new Error(`operator queue failed with ${response.status}`);
  return (await response.json()).data;
}

async function caseHistoryStep(caseId) {
  const { status } = await operatorCase(caseId);
  const queue = await operatorQueue(status);
  const entry = queue.entries.find((row) => row.caseId === caseId);
  if (!entry) throw new Error(`Case ${caseId} was missing from the ${status} queue`);
  return entry.lastConfirmedStep;
}

function readLedger(fixtureDir) {
  const file = join(fixtureDir, 'booking-fixture.json');
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8'));
}

function chargesFor(ledger, operationKey) {
  if (ledger === null) return [];
  const charges = [];
  for (const booking of ledger.bookings ?? []) {
    for (const charge of booking.charges ?? []) {
      if (operationKey === undefined || charge.operationKey === operationKey) charges.push(charge);
    }
  }
  return charges;
}

function operationRecord(ledger, operationKey) {
  if (ledger === null) return null;
  for (const entry of ledger.operations ?? []) {
    if (entry.record?.operationKey === operationKey) return entry.record;
  }
  return null;
}

/**
 * The whole pilot fixture snapshot, read as the sole entries a fresh fixture holds.
 *
 * The fixture state is one version 1 snapshot: a booking row per company and booking, the charges
 * inside that row, and one entry per operation key with its own record, which names its company, its
 * booking, its fee and its reference itself. A fresh fixture holds exactly one booking, one operation
 * and one charge, so this reads that row, that entry and that charge directly rather than filtering for
 * a key; the cardinality is scored by the caller. The values come back as they are read and nothing here
 * prints them, so a failing check reports counts and booleans.
 */
function pilotProviderFacts(ledger) {
  if (ledger === null) return null;
  const bookings = Array.isArray(ledger.bookings) ? ledger.bookings : [];
  const operations = Array.isArray(ledger.operations) ? ledger.operations : [];
  const booking = bookings[0] ?? null;
  const charges = Array.isArray(booking?.charges) ? booking.charges : [];
  const charge = charges[0] ?? null;
  const record = operations[0]?.record ?? null;
  return {
    bookings: bookings.length,
    operations: operations.length,
    charges: charges.length,
    record: {
      companyId: record?.companyId ?? null,
      bookingId: record?.bookingId ?? null,
      operationKey: record?.operationKey ?? null,
      status: record?.status ?? null,
      reference: record?.externalReference ?? null,
      feeMinor: record?.fee?.amountMinor ?? null,
      feeCurrency: record?.fee?.currency ?? null,
    },
    charge: {
      companyId: booking?.companyId ?? null,
      bookingId: booking?.bookingId ?? null,
      operationKey: charge?.operationKey ?? null,
      amountMinor: charge?.amountMinor ?? null,
      currency: charge?.currency ?? null,
      chargedAt: charge?.chargedAt ?? null,
    },
  };
}

/**
 * The positive-only provider claim, scored at each of the three stages of the lane.
 *
 * Three facts, on whole cardinalities every time: the fresh fixture holds exactly one booking, one
 * operation and one charge; the one operation is confirmed and names the seed's company, the seed's
 * booking, this run's operation key, the seed's fee and its currency, and a reference; and the one
 * charge, under that booking row, carries the same company, booking and key at the seed's amount and
 * currency, with a nonempty instant. The `first` facts are the ones the confirmation stage read: at the
 * restart and replay stages the charge's instant and the record's reference have to be the same values,
 * so a replay that wrote a second fee or a new reference is a failed check rather than a tolerance.
 * Details are counts and booleans only.
 */
function assertProviderSnapshot(stage, ledger, operationKey, first) {
  const facts = pilotProviderFacts(ledger);
  check(
    `${stage}: the whole fixture holds exactly one booking, one operation and one charge`,
    facts !== null && facts.bookings === 1 && facts.operations === 1 && facts.charges === 1,
    facts === null
      ? 'ledger=unreadable'
      : `bookings=${facts.bookings} operations=${facts.operations} charges=${facts.charges}`,
  );
  const boundRecord = facts === null
    ? false
    : facts.record.companyId === PILOT_BOOKING.companyId
      && facts.record.bookingId === PILOT_BOOKING.bookingId
      && facts.record.operationKey === operationKey
      && facts.record.status === 'confirmed'
      && facts.record.feeMinor === PILOT_BOOKING.feeMinor
      && facts.record.feeCurrency === PILOT_BOOKING.currency
      && typeof facts.record.reference === 'string'
      && facts.record.reference !== '';
  check(
    `${stage}: the one operation is confirmed for the seed's company, booking, fee and key, with a reference`,
    boundRecord,
    facts === null
      ? 'ledger=unreadable'
      : `operations=${facts.operations} key=${facts.record.operationKey === operationKey}`
        + ` company=${facts.record.companyId === PILOT_BOOKING.companyId}`
        + ` booking=${facts.record.bookingId === PILOT_BOOKING.bookingId}`
        + ` confirmed=${facts.record.status === 'confirmed'}`
        + ` fee=${facts.record.feeMinor === PILOT_BOOKING.feeMinor
          && facts.record.feeCurrency === PILOT_BOOKING.currency}`
        + ` reference=${typeof facts.record.reference === 'string' && facts.record.reference !== ''}`,
  );
  const boundCharge = facts === null
    ? false
    : facts.charge.companyId === PILOT_BOOKING.companyId
      && facts.charge.bookingId === PILOT_BOOKING.bookingId
      && facts.charge.operationKey === operationKey
      && facts.charge.amountMinor === PILOT_BOOKING.feeMinor
      && facts.charge.currency === PILOT_BOOKING.currency
      && typeof facts.charge.chargedAt === 'string'
      && facts.charge.chargedAt !== '';
  check(
    `${stage}: the one charge sits at the seed's booking and fee, with an instant`,
    boundCharge,
    facts === null
      ? 'ledger=unreadable'
      : `charges=${facts.charges} key=${facts.charge.operationKey === operationKey}`
        + ` company=${facts.charge.companyId === PILOT_BOOKING.companyId}`
        + ` booking=${facts.charge.bookingId === PILOT_BOOKING.bookingId}`
        + ` amount=${facts.charge.amountMinor === PILOT_BOOKING.feeMinor}`
        + ` currency=${facts.charge.currency === PILOT_BOOKING.currency}`
        + ` charged_at=${typeof facts.charge.chargedAt === 'string' && facts.charge.chargedAt !== ''}`,
  );
  if (first !== null && first !== undefined && facts !== null) {
    const chargedAtStable = first.charge.chargedAt === facts.charge.chargedAt;
    const referenceStable = first.record.reference === facts.record.reference;
    check(
      `${stage}: the charge and the reference are the ones the confirmation wrote`,
      chargedAtStable
        && referenceStable
        && first.charge.amountMinor === facts.charge.amountMinor
        && first.charge.currency === facts.charge.currency
        && first.record.operationKey === facts.record.operationKey,
      `charged_at_stable=${chargedAtStable} reference_stable=${referenceStable}`,
    );
  }
  return facts;
}

// ---------------------------------------------------------------------------- environment

function requireEnvironment() {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    console.error('DATABASE_URL is required: the pilot writes its cases to PostgreSQL.');
    console.error('See tests/acceptance/pilot/README.md for the local database commands.');
    process.exit(2);
  }
  if (POSITIVE_ONLY && RETAINED_FIXTURE_DIR === '') {
    console.error('PILOT_POSITIVE_ONLY=1 requires CONCIERGE_FIXTURE_DIR: the retained fixture state and the chat session file have to outlive the process.');
    process.exit(2);
  }
  if (!existsSync(join(API_DIR, 'dist/main.js'))) {
    console.error('apps/api/dist/main.js is missing. Run `pnpm build` first.');
    process.exit(2);
  }
  if (!existsSync(join(WEB_DIR, 'build/server/index.js'))) {
    console.error('apps/web/build/server/index.js is missing. Run `pnpm build` first.');
    process.exit(2);
  }
}

function apiEnvironment(fixtureDir, overrides = {}) {
  return {
    CONCIERGE_MODE: 'fixture',
    DATABASE_URL: process.env.DATABASE_URL,
    CONCIERGE_VERIFICATION_CODE: VERIFICATION_CODE,
    CONCIERGE_VERIFICATION_CONTACT: '+61412345678',
    CONCIERGE_OPERATOR_TOKEN: OPERATOR_TOKEN,
    CONCIERGE_OPERATOR_ID: 'eeeeeeee-0000-4000-8000-000000000001',
    CONCIERGE_OPERATOR_NAME: 'Pilot operator',
    CONCIERGE_AI_URL: AI_URL,
    CONCIERGE_AI_SERVICE_TOKEN: serviceToken,
    CONCIERGE_FIXTURE_DIR: fixtureDir,
    // The positive-only path names the session store itself, inside the retained directory, so the
    // restarted process reopens the conversation the stopped one issued.
    ...(POSITIVE_ONLY ? { CONCIERGE_CHAT_SESSION_FILE: join(fixtureDir, SESSION_FILE_NAME) } : {}),
    PORT: String(API_PORT),
    ...overrides,
  };
}

// ------------------------------------------------------------------------------ scenarios

async function baselineGates(fixtureDir) {
  note('gate 1: the unconfigured API still starts and answers /health');

  const baseline = start('api-baseline', process.execPath, ['dist/main.js'], {
    cwd: API_DIR,
    env: {
      ...process.env,
      PORT: String(API_PORT),
      CONCIERGE_MODE: '',
      DATABASE_URL: '',
      CONCIERGE_VERIFICATION_CODE: '',
      CONCIERGE_OPERATOR_TOKEN: '',
    },
  });
  try {
    await waitFor('the baseline API', `${API_URL}/health`);
    const health = await fetch(`${API_URL}/health`);
    assertEqual('baseline /health body is unchanged', await health.json(), { status: 'ok' });
    const chat = await fetch(`${API_URL}/channels/web-chat/sessions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assertEqual('baseline app registers no pilot routes', chat.status, 404);
  } finally {
    await stop(baseline);
  }

  note('gate 2: a configured pilot refuses to start without its credentials');
  const incomplete = start('api-incomplete', process.execPath, ['dist/main.js'], {
    cwd: API_DIR,
    env: { ...process.env, PORT: String(API_PORT), CONCIERGE_MODE: 'fixture', DATABASE_URL: '', CONCIERGE_VERIFICATION_CODE: '', CONCIERGE_OPERATOR_TOKEN: '' },
  });
  const incompleteExit = await incomplete.exited;
  const incompleteLog = incomplete.log.join('');
  check('fixture mode without credentials exits non-zero', incompleteExit.code !== 0, `exit ${JSON.stringify(incompleteExit)}`);
  assertIncludes('the refusal names the database', incompleteLog, 'DATABASE_URL is required');
  assertIncludes('the refusal names the verification answer', incompleteLog, 'CONCIERGE_VERIFICATION_CODE is required');
  assertIncludes('the refusal names the operator token', incompleteLog, 'CONCIERGE_OPERATOR_TOKEN is required');

  note('gate 3: an unsupported mode fails closed');
  const unsupported = start('api-unsupported', process.execPath, ['dist/main.js'], {
    cwd: API_DIR,
    env: apiEnvironment(fixtureDir, { CONCIERGE_MODE: 'production' }),
  });
  const unsupportedExit = await unsupported.exited;
  check('an unsupported CONCIERGE_MODE exits non-zero', unsupportedExit.code !== 0, `exit ${JSON.stringify(unsupportedExit)}`);
  assertIncludes('the refusal explains no provider is selected', unsupported.log.join(''), 'only fixture is available');
}

async function aiGates() {
  note('gate 4: the AI service keeps health open and restricts its internal endpoints');
  const health = await fetch(`${AI_URL}/health`);
  assertEqual('AI /health stays open', await health.json(), { status: 'ok' });

  const anonymous = await fetch(`${AI_URL}/v1/turns`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assertEqual('AI /v1/turns refuses a caller without the service token', anonymous.status, 401);

  // A bearer token says "you may knock". It does not name a tenant or pin the bytes, so on its
  // own it is not enough for a message call.
  const bearerOnly = await fetch(`${AI_URL}/v1/turns`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${serviceToken}` },
    body: '{}',
  });
  assertEqual('AI /v1/turns refuses a bearer-only caller', bearerOnly.status, 401);

  const { serviceBoundaryHeaders } = apiRequire('@teekirol/guardrails');
  const body = '{}';
  const signed = await fetch(`${AI_URL}/v1/turns`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${serviceToken}`,
      ...serviceBoundaryHeaders({
        secret: serviceToken,
        method: 'POST',
        path: '/v1/turns',
        companyId: COMPANY_ID,
        stage: 'turn',
        body,
      }),
    },
    body,
  });
  const signedBody = await signed.json().catch(() => ({}));
  check(
    'AI /v1/turns accepts a signed tenant scope and validates the body',
    signed.status === 422 && signedBody?.detail?.code === 'invalid_request_shape',
    `status ${signed.status}`,
  );

  const rewritten = await fetch(`${AI_URL}/v1/turns`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${serviceToken}`,
      ...serviceBoundaryHeaders({
        secret: serviceToken,
        method: 'POST',
        path: '/v1/turns',
        companyId: COMPANY_ID,
        stage: 'turn',
        body,
      }),
      'x-teekirol-request-id': randomUUID(),
    },
    body,
  });
  assertEqual('AI /v1/turns refuses a rewritten request id', rewritten.status, 401);
}

async function interruptedDeliveryScenario(restartApi) {
  const { normalizeInboundChatEvent } = apiRequire('@teekirol/integrations');
  const { PrismaClient, createConciergeStore } = apiRequire('@teekirol/db');
  const db = new PrismaClient();
  try {
    const { session } = await openChat(null);
    const receivedAt = new Date().toISOString();
    const event = { clientMessageId: randomUUID(), text: 'Please check my booking.' };
    const response = await fetch(`${API_URL}/channels/web-chat/conversation`, {
      headers: { 'x-teekirol-chat-session': session },
    });
    if (!response.ok) throw new Error(`Could not load the issued chat session (${response.status})`);
    const { session: issued } = await response.json();
    const chat = { ...issued, companyId: COMPANY_ID, authenticatedAt: issued.createdAt };
    const normalized = normalizeInboundChatEvent({ session: chat, event, receivedAt });
    if (normalized.kind !== 'accepted') throw new Error('Invalid rehearsal chat message');
    // Recreate the committed receipt left by a process which exited before handling the turn.
    await createConciergeStore({ prisma: db }).transaction(COMPANY_ID, (scope) =>
      scope.messages.recordInbound(normalized.message),
    );
    await restartApi();
    const retry = () => submit(session, { intent: 'send', ...event });
    const submissions = await Promise.all([retry(), retry()]);
    assertEqual('both retries complete through web chat', submissions.map((response) => response.status), [302, 302]);
    const page = await openChat(session);
    const caseId = field(page.body, 'caseId');
    check('a redelivery after interrupted intake opens the case', caseId !== null);
    const scopedAddress = { companyId: COMPANY_ID, channel: 'web_chat', address: chat.address };
    assertEqual('concurrent redelivery creates one case', await db.caseParticipant.count({ where: scopedAddress }), 1);
    assertEqual('the interrupted request has one durable inbound message', await db.caseMessage.count({
      where: { ...scopedAddress, direction: 'inbound' },
    }), 1);
    assertEqual('the interrupted request receives one durable response', await db.caseMessage.count({
      where: { ...scopedAddress, direction: 'outbound' },
    }), 1);
  } finally {
    await db.$disconnect();
  }
}

async function withdrawnOfferScenario(fixtureDir, restartApi) {
  const { session } = await openChat(null);
  const send = (text) => submit(session, { intent: 'send', clientMessageId: randomUUID(), text });
  await send('Please move my booking to Friday.');
  const locked = await openChat(session);
  const caseId = field(locked.body, 'caseId');
  await submit(session, { intent: 'verify', caseId, action: 'booking.update', code: VERIFICATION_CODE });
  await send('Friday 6 March at 14:00 suits me, please change it.');
  const offered = await openChat(session);
  const proposalId = field(offered.body, 'proposalId');
  const parametersDigest = field(offered.body, 'parametersDigest');
  check('the withdrawal scenario starts with a confirmable offer', Boolean(proposalId && parametersDigest));

  await send('Is it okay to decide later?');
  assertEqual('a question about deciding later creates no operation', (await operatorCase(caseId)).operations.length, 0);
  await send('No, I do not want this change.');
  await restartApi();
  const resumed = await openChat(session);
  assertEqual('the withdrawn offer has no confirmation form after restart', field(resumed.body, 'proposalId'), null);
  await submit(session, { intent: 'confirm', caseId, proposalId, parametersDigest, acknowledge: 'on' });
  await send('Yes, go ahead.');
  assertEqual('neither a stale form nor later assent can execute the withdrawn offer', (await operatorCase(caseId)).operations.length, 0);
  assertEqual('the withdrawn offer incurred no fee', chargesFor(readLedger(fixtureDir), `teekirol.booking.update.${proposalId}`).length, 0);
  await send('Friday 6 March at 14:00 suits me, please change it.');
  const fresh = await openChat(session);
  const freshId = field(fresh.body, 'proposalId');
  check('selecting the same slot again produces a fresh confirmation form', Boolean(freshId && freshId !== proposalId));
  await submit(session, { intent: 'confirm', caseId, proposalId, parametersDigest, acknowledge: 'on' });
  assertEqual('the old form stays invalid after the slot is offered again', (await operatorCase(caseId)).operations.length, 0);
}

async function confirmedChangeScenario(fixtureDir) {
  note('gate 5: the acknowledgement is required, then a confirmed booking change');
  const firstPage = await openChat(null);
  let session = firstPage.session;
  check('the chat page issues a session cookie', typeof session === 'string' && session.length > 10);
  check('the rendered chat page keeps the session credential out of its HTML and hydration data', !firstPage.body.includes(session));

  await submit(session, { intent: 'send', clientMessageId: randomUUID(), text: 'I need to move my booking to Friday afternoon.' });
  let page = await openChat(session);
  check('the first message opens a case and asks for verification', /name="caseId"/.test(page.body));
  const caseId = field(page.body, 'caseId');
  check('the page carries the case id', caseId !== null);
  const action = field(page.body, 'action') ?? 'booking.update';

  assertEqual('the operator sees an opened request before verification', (await caseHistoryStep(caseId)).step, 'request_opened');
  if (!POSITIVE_ONLY) {
    await submit(session, { intent: 'verify', caseId, action, code: 'invalid' });
    assertEqual('a failed verification leaves the opening milestone intact', (await caseHistoryStep(caseId)).step, 'request_opened');
  }
  const verified = await submit(session, { intent: 'verify', caseId, action, code: VERIFICATION_CODE });
  assertEqual('a correct code is accepted', verified.status, 302);
  assertEqual('the correct code advances the verification milestone', (await caseHistoryStep(caseId)).step, 'identity_verified');
  page = await openChat(session);

  const afterVerification = textOf(page.body);
  assertIncludes('the reply quotes both Friday openings', afterVerification, 'Friday 6 March at 10:00');
  assertIncludes('the reply quotes the second opening', afterVerification, 'Friday 6 March at 14:00');
  assertIncludes('the reply quotes the change fee', afterVerification, 'AUD 15.00');

  await submit(session, {
    intent: 'send',
    clientMessageId: randomUUID(),
    text: 'Friday 6 March at 14:00 suits me, please change it.',
  });
  page = await openChat(session);
  const proposed = textOf(page.body);
  assertIncludes('the proposal shows the chosen slot', proposed, 'Friday 6 March at 14:00');
  assertIncludes('the proposal shows the fee before confirmation', proposed, 'A change fee of AUD 15.00 applies');

  const proposalId = field(page.body, 'proposalId');
  const parametersDigest = field(page.body, 'parametersDigest');
  check('the confirmation form is bound to a proposal and its digest', proposalId !== null && parametersDigest !== null);

  const operationKey = `teekirol.booking.update.${proposalId}`;

  // The acknowledgement is a page-level field error: the action refuses the submission and
  // the page it returns has to say which field needs it. Nothing reaches the backend.
  if (!POSITIVE_ONLY) {
    const unacknowledged = await submit(session, { intent: 'confirm', caseId, proposalId, parametersDigest });
    assertEqual('a confirmation without the acknowledgement is refused', unacknowledged.status, 400);
    assertIncludes(
      'the page shows the field error the action returned',
      textOf(unacknowledged.body),
      'Confirm that you accept the effects to continue.',
    );
    assertEqual(
      'the refused confirmation wrote nothing',
      chargesFor(readLedger(fixtureDir), operationKey).length,
      0,
    );
  }

  const confirmed = await submit(session, {
    intent: 'confirm',
    caseId,
    proposalId,
    parametersDigest,
    acknowledge: 'on',
  });
  if (confirmed.status !== 302) {
    if (POSITIVE_ONLY) {
      note(`diagnostic: the confirmation answered ${confirmed.status} instead of 302; no child output is dumped in positive-only mode`);
    } else {
      console.error('DEBUG confirm', confirmed.status, confirmed.body.slice(0, 200));
      for (const handle of children) console.error(`DEBUG ${handle.label} log\n` + handle.log.join('').slice(-4000));
    }
  }
  assertEqual('the confirmation is accepted', confirmed.status, 302);

  const ledger = readLedger(fixtureDir);
  assertEqual('the booking backend applied the change once', chargesFor(ledger, operationKey).length, 1);
  const record = operationRecord(ledger, operationKey);
  assertEqual('the backend record is confirmed', record?.status, 'confirmed');
  const reference = record?.externalReference ?? null;
  check('the backend wrote a reference', typeof reference === 'string' && reference.length > 0);

  // The positive-only path claims the whole provider snapshot, not the one row it just found: a fresh
  // fixture with exactly one booking, one confirmed operation and one charge, each bound to the seed's
  // company and booking, to this run's key and to the seeded 1500 AUD fee — and the instant and
  // reference the restart and replay stages have to still see.
  const providerFacts = POSITIVE_ONLY
    ? assertProviderSnapshot('after the confirmation', ledger, operationKey, null)
    : null;

  const detail = await operatorCase(caseId);
  assertEqual('exactly one logical operation exists for the case', detail.operations.length, 1);
  assertEqual('the operation is confirmed', detail.operations[0]?.status, 'confirmed');
  assertEqual('the operation cites the backend reference', detail.operations[0]?.externalReference, reference);
  check('the case is resolved', detail.status === 'resolved', `status ${detail.status}`);

  // The customer has not seen the result yet: the caller replaces the API process here, which is the
  // "it dropped after the change was submitted" case.
  return { session, caseId, proposalId, parametersDigest, reference, operationKey, provider: providerFacts };
}

async function restartScenario(fixtureDir, state) {
  note(POSITIVE_ONLY
    ? 'gate 6: the API took SIGTERM after confirmation, and a successor reopened the case'
    : 'gate 6: the API was killed after confirmation, then restarted');

  // The customer reopens the page with the same cookie after the process was replaced: the
  // session lives in the durable session file, and the case lives in PostgreSQL.
  const page = await openChat(state.session);
  assertEqual('the resumed conversation still loads', page.status, 200);
  const resumed = textOf(page.body);
  assertIncludes('the resumed page shows the reference the backend wrote', resumed, state.reference);
  assertIncludes('the resumed page shows the confirmed slot', resumed, 'Friday 6 March at 14:00');

  const detail = await operatorCase(state.caseId);
  assertEqual('the restart added no second operation', detail.operations.length, 1);
  assertEqual('the operation is still confirmed', detail.operations[0]?.status, 'confirmed');
  if (POSITIVE_ONLY) {
    assertEqual(
      'the restarted operator detail still cites the backend reference',
      detail.operations[0]?.externalReference,
      state.reference,
    );
    // The successor stage of the same whole-fixture claim, beside the operator detail above: the same
    // one booking, one operation and one charge, at the instant and reference the confirmation wrote.
    assertProviderSnapshot('after the successor restart', readLedger(fixtureDir), state.operationKey, state.provider);
  }

  // A repeat confirmation for a write the record already holds must not charge twice.
  const repeat = await submit(state.session, {
    intent: 'confirm',
    caseId: state.caseId,
    proposalId: state.proposalId,
    parametersDigest: state.parametersDigest,
    acknowledge: 'on',
  });
  check('a repeat confirmation does not fail the customer page', repeat.status === 302 || repeat.status === 409, `status ${repeat.status}`);

  const after = await openChat(state.session);
  assertIncludes('the repeat confirmation shows the same reference', textOf(after.body), state.reference);

  const ledger = readLedger(fixtureDir);
  assertEqual('the repeat confirmation added no second fee', chargesFor(ledger, state.operationKey).length, 1);
  if (POSITIVE_ONLY) {
    // The replay stage of the same whole-fixture claim: a replay may add nothing, and the instant and
    // reference are still the confirmation's own.
    assertProviderSnapshot('after the repeat confirmation', ledger, state.operationKey, state.provider);
  }
  const again = await operatorCase(state.caseId);
  assertEqual('the repeat confirmation added no second operation', again.operations.length, 1);
  if (POSITIVE_ONLY) {
    assertEqual(
      'the operator detail still cites the backend reference after the replay',
      again.operations[0]?.externalReference,
      state.reference,
    );
  }
  check('the case stays resolved after the repeat', again.status === 'resolved', `status ${again.status}`);
}

async function expiredSessionScenario(state) {
  const historyBeforeRenewal = await caseHistoryStep(state.caseId);
  const { PrismaClient } = apiRequire('@teekirol/db');
  const db = new PrismaClient();
  try {
    const expired = await db.verificationRecord.updateMany({
      where: { companyId: COMPANY_ID, caseId: state.caseId, status: 'succeeded' },
      data: { expiresAt: new Date(Date.now() - 1) },
    });
    assertEqual('one verification expired for the returning browser', expired.count, 1);
  } finally {
    await db.$disconnect();
  }
  const response = await fetch(`${API_URL}/channels/web-chat/conversation`, {
    headers: { 'x-teekirol-chat-session': state.session },
  });
  assertEqual('the returning browser can still request verification', response.status, 200);
  const conversation = await response.json();
  assertEqual('the expired browser session is locked', conversation.lockedCase?.caseId, state.caseId);
  assertEqual('the locked API response contains no case history', conversation.transcript, []);
  assertNotIncludes('the locked API response omits the prior booking reference', JSON.stringify(conversation), state.reference);
  const page = await openChat(state.session);
  assertEqual('the locked customer page loads', page.status, 200);
  assertNotIncludes('the locked page omits the customer’s prior message', page.body, 'I need to move my booking to Friday afternoon.');
  assertNotIncludes('the locked HTML and hydration data omit the prior booking reference', page.body, state.reference);
  const verification = { intent: 'verify', caseId: state.caseId, action: 'booking.update' };
  assertIncludes('the expired case offers fresh verification', page.body, 'renew-verification');
  await submit(state.session, { ...verification, intent: 'renew-verification' });
  const renewed = await submit(state.session, { ...verification, code: VERIFICATION_CODE });
  assertEqual('the customer can verify again to reopen the history', renewed.status, 302);
  const restored = await openChat(state.session);
  assertIncludes('the verified browser can read the original booking reference again', textOf(restored.body), state.reference);
  const detail = await operatorCase(state.caseId);
  assertEqual('re-verification preserves the resolved case', detail.status, 'resolved');
  assertEqual('re-verification preserves the completed milestone and its timestamp', await caseHistoryStep(state.caseId), historyBeforeRenewal);
  assertEqual('re-verification does not create a booking operation', detail.operations.length, 1);
}

async function freshChatScenario(state) {
  const completed = await openChat(state.session);
  assertIncludes('the completed chat offers a fresh chat', textOf(completed.body), 'Start a new chat');
  assertIncludes('the completed chat still shows the booking reference', textOf(completed.body), state.reference);

  const started = await submit(state.session, { intent: 'start-new-chat' });
  assertEqual('starting a new chat redirects to the conversation', started.status, 303);
  if (!started.session || started.session === state.session) throw new Error('the fresh chat needs a different session cookie');
  const fresh = await openChat(started.session);
  assertNotIncludes('the fresh chat omits the previous booking reference', fresh.body, state.reference);
  assertEqual('the fresh chat starts without a case', field(fresh.body, 'caseId'), null);

  const submitted = await submit(started.session, {
    intent: 'send', clientMessageId: randomUUID(), text: 'Can I move my booking again?',
  });
  assertEqual('the fresh chat accepts another request', submitted.status, 302);
  const nextCase = field((await openChat(started.session)).body, 'caseId');
  check('the fresh request opens a different case', nextCase !== null && nextCase !== state.caseId);
  assertIncludes('the original session can still read its conversation', textOf((await openChat(state.session)).body), state.reference);
  assertEqual('the fresh request did not replay the completed operation', (await operatorCase(state.caseId)).operations.length, 1);
}

async function lostSlotScenario(fixtureDir, restartApi) {
  note('gate 7: a slot lost before confirmation is refused with fresh alternatives');
  let session = (await openChat(null)).session;

  await submit(session, { intent: 'send', clientMessageId: randomUUID(), text: 'I need to move my booking to Friday morning.' });
  let page = await openChat(session);
  const caseId = field(page.body, 'caseId');
  const action = field(page.body, 'action') ?? 'booking.update';
  await submit(session, { intent: 'verify', caseId, action, code: VERIFICATION_CODE });
  page = await openChat(session);
  await submit(session, {
    intent: 'send',
    clientMessageId: randomUUID(),
    text: 'Friday 6 March at 10:00 suits me, please change it.',
  });
  page = await openChat(session);
  const proposalId = field(page.body, 'proposalId');
  const parametersDigest = field(page.body, 'parametersDigest');
  check('a proposal for the morning slot is on screen', proposalId !== null && parametersDigest !== null);

  // The other customer takes the slot: the fixture ledger is the backend, so the change is
  // made there and the API is restarted, exactly as a backend change between two processes
  // would look.
  const file = join(fixtureDir, 'booking-fixture.json');
  const snapshot = JSON.parse(readFileSync(file, 'utf8'));
  const slot = (snapshot.slots ?? []).find((row) => row.slot.date === '2026-03-06' && row.slot.startTime === '10:00');
  check('the fixture still holds the quoted slot', slot !== undefined);
  slot.taken = slot.capacity;
  writeFileSync(file, `${JSON.stringify(snapshot, null, 2)}\n`);
  await restartApi();

  const rejected = await submit(session, {
    intent: 'confirm',
    caseId,
    proposalId,
    parametersDigest,
    acknowledge: 'on',
  });
  const rejectedText = textOf(rejected.body);
  assertEqual('the lost slot is refused', rejected.status, 409);
  assertIncludes('the refusal says nothing was charged', rejectedText, 'nothing was charged');
  assertIncludes('the refusal offers the remaining time', rejectedText, '2026-03-07 at 09:00');
  // The refusal is recorded on the transcript as well as returned to the form. The page must
  // read as one reply, not as the same sentence twice.
  assertEqual(
    'the refusal is written once on the returned page',
    countOf(rejectedText, 'nothing was charged'),
    1,
  );

  const operationKey = `teekirol.booking.update.${proposalId}`;
  let ledger = readLedger(fixtureDir);
  assertEqual('the refused change charged nothing', chargesFor(ledger, operationKey).length, 0);
  // The slot was taken between the confirmation and the claim, so the platform guard stopped
  // the write before the provider was asked for anything: the backend holds no record of this
  // change at all, not even a rejection. Only a request that actually reached it can do that.
  assertEqual(
    'no provider request was made for the refused change',
    operationRecord(ledger, operationKey),
    null,
  );

  const afterRefusal = await operatorCase(caseId);
  const refused = afterRefusal.operations.filter((operation) => operation.proposalId === proposalId);
  assertEqual('the refused change produced no confirmed operation', refused.filter((operation) => operation.status === 'confirmed').length, 0);

  // The fresh alternative, chosen from the new read, still has to be confirmed explicitly.
  await submit(session, {
    intent: 'send',
    clientMessageId: randomUUID(),
    text: 'Saturday 7 March at 09:00 works for me, please change it.',
  });
  page = await openChat(session);
  const alternativeProposal = field(page.body, 'proposalId');
  const alternativeDigest = field(page.body, 'parametersDigest');
  check(
    'the fresh alternative offers a confirmation form instead of a stale failure',
    alternativeProposal !== null && alternativeProposal !== proposalId && alternativeDigest !== null,
    `proposal ${alternativeProposal}, expected a new one`,
  );
  assertIncludes('the fresh proposal shows the new slot', textOf(page.body), 'Saturday 7 March at 09:00');

  const consent = { intent: 'send', clientMessageId: randomUUID(), text: 'Yes, go ahead.' };
  const confirmed = await submit(session, consent);
  if (confirmed.status !== 302) {
    console.error('TEMPDEBUG alternative confirm', confirmed.status, confirmed.body.slice(0, 400));
    for (const handle of children) console.error(`TEMPDEBUG ${handle.label} log\n` + handle.log.join('').slice(-6000));
  }
  assertEqual('the alternative is confirmed', confirmed.status, 302);
  page = await openChat(session);
  const alternativeReference = /Reference (BK-\d+)/.exec(textOf(page.body))?.[1] ?? null;
  check('the customer is shown the new reference', alternativeReference !== null);

  const alternativeKey = `teekirol.booking.update.${alternativeProposal}`;
  ledger = readLedger(fixtureDir);
  assertEqual('the alternative was applied once', chargesFor(ledger, alternativeKey).length, 1);
  assertEqual(
    'the alternative backend record cites the same reference',
    operationRecord(ledger, alternativeKey)?.externalReference,
    alternativeReference,
  );
  // Recreate the cut between committing this operation and appending its reply.
  const { PrismaClient } = apiRequire('@teekirol/db');
  const db = new PrismaClient();
  try {
    const inbound = await db.caseMessage.findFirstOrThrow({
      where: { companyId: COMPANY_ID, caseId, direction: 'inbound', deliveryId: consent.clientMessageId },
    });
    const reply = { companyId: COMPANY_ID, caseId, direction: 'outbound', inReplyToMessageId: inbound.messageId };
    const removed = await db.caseMessage.deleteMany({ where: reply });
    assertEqual('the fixture reconstructs one missing confirmation reply', removed.count, 1);
    await restartApi();
    await submit(session, consent);
    const recovered = await db.caseMessage.findMany({ where: reply });
    assertEqual('replaying the paid confirmation restores exactly one reply', recovered.length, 1);
    assertIncludes('the restored reply gives the original backend reference', recovered[0]?.text, alternativeReference);
    assertEqual('restoring the reply does not charge again', chargesFor(readLedger(fixtureDir), alternativeKey).length, 1);
  } finally {
    await db.$disconnect();
  }
  const finalDetail = await operatorCase(caseId);
  assertEqual(
    'the case holds one confirmed operation for the successful change',
    finalDetail.operations.filter((operation) => operation.status === 'confirmed').length,
    1,
  );
}

async function handoffScenario(fixtureDir) {
  note('gate 8: an operator takes over the case and the concierge stops writing');
  const session = (await openChat(null)).session;

  await submit(session, { intent: 'send', clientMessageId: randomUUID(), text: 'I want to speak to a human, please.' });
  let page = await openChat(session);
  const caseId = field(page.body, 'caseId');
  const action = field(page.body, 'action') ?? 'booking.update';
  await submit(session, { intent: 'verify', caseId, action, code: VERIFICATION_CODE });
  page = await openChat(session);
  assertIncludes('the customer is told a person is taking over', textOf(page.body), 'passing this to a team member');

  const queue = await operatorQueue('awaiting_operator');
  const entry = queue.entries.find((row) => row.caseId === caseId);
  check('the case appears in the operator queue', entry !== undefined);
  assertEqual('the queue explains the transfer', entry?.waitReason, 'customer_requested_transfer');

  const detail = await operatorCase(caseId);
  assertEqual('the console shows the requested handoff', detail.handoff?.status, 'requested');
  assertEqual('the console shows who asked for it', detail.handoff?.reason, 'customer_request');

  const claim = await fetch(`${API_URL}/operator/cases/${caseId}/claim`, {
    method: 'POST',
    headers: operatorHeaders(),
    body: JSON.stringify({ expectedClaimVersion: detail.ownership.claimVersion }),
  });
  assertEqual('the operator can claim the case', claim.status, 200);
  const claimed = (await claim.json()).data;
  assertEqual('the operator owns the case', claimed.owner.kind, 'operator');

  const owned = await operatorCase(caseId);
  assertEqual('the handoff is accepted by the claim', owned.handoff?.status, 'accepted');
  check('automation is paused while the operator owns the case', owned.ownership.automationPaused === true);

  const before = readLedger(fixtureDir);
  const chargesBefore = chargesFor(before, undefined).length;
  await submit(session, { intent: 'send', clientMessageId: randomUUID(), text: 'Please move my booking to Friday.' });
  page = await openChat(session);
  assertIncludes(
    'the concierge holds the conversation while an operator owns it',
    textOf(page.body),
    'An adviser is looking after this request',
  );

  const after = readLedger(fixtureDir);
  assertEqual('no write reached the booking backend while the operator owned the case', chargesFor(after, undefined).length, chargesBefore);
  const stillOwned = await operatorCase(caseId);
  assertEqual('the case status still points at the operator', stillOwned.status, 'awaiting_operator');

  const release = await fetch(`${API_URL}/operator/cases/${caseId}/release`, {
    method: 'POST',
    headers: operatorHeaders(),
    body: JSON.stringify({ expectedClaimVersion: stillOwned.ownership.claimVersion, note: 'Pilot rehearsal: handing back.' }),
  });
  assertEqual('the operator can hand the case back', release.status, 200);
  const released = (await release.json()).data;
  assertEqual('ownership returns to automation', released.owner.kind, 'automation');
}

// --------------------------------------------------------------------------------- main

async function main() {
  requireEnvironment();
  console.log('pilot rehearsal: local web chat -> Nest API -> FastAPI AI -> PostgreSQL -> fixture\n');

  const fixtureDir = process.env.CONCIERGE_FIXTURE_DIR ?? mkdtempSync(join(tmpdir(), 'teekirol-pilot-'));
  const createdFixtureDir = process.env.CONCIERGE_FIXTURE_DIR === undefined;
  const aiOwned = await portFree(`${AI_URL}/health`);
  let ai = null;
  let api = null;
  let web = null;
  const restartApi = async () => {
    if (api !== null) await stop(api);
    api = start('api', process.execPath, ['dist/main.js'], { cwd: API_DIR, env: apiEnvironment(fixtureDir) });
    await waitFor('the pilot API', `${API_URL}/health`);
    await sleep(300);
  };

  try {
    if (await portFree(`${API_URL}/health`) === false) throw new Error(`port ${API_PORT} is already serving; stop it or set PILOT_API_PORT`);
    if (await portFree(`${WEB_URL}/concierge/chat`) === false) throw new Error(`port ${WEB_PORT} is already serving; stop it or set PILOT_WEB_PORT`);
    if (aiOwned) {
      const python = process.env.PILOT_PYTHON ?? join(AI_DIR, '.venv/bin/python');
      if (!existsSync(python)) {
        throw new Error(`no AI service is running at ${AI_URL} and no Python environment exists at ${python}. See tests/acceptance/pilot/README.md.`);
      }
      ai = start('ai', python, ['-m', 'uvicorn', 'app.main:app', '--host', '127.0.0.1', '--port', String(AI_PORT)], {
        cwd: AI_DIR,
        env: { TEEKIROL_AI_SERVICE_TOKEN: AI_TOKEN, TEEKIROL_AI_PROVIDER: 'deterministic' },
      });
      await waitFor('the AI service', `${AI_URL}/health`);
    } else {
      const existing = process.env.CONCIERGE_AI_SERVICE_TOKEN?.trim();
      if (!existing) {
        throw new Error(
          `an AI service is already running at ${AI_URL}; set CONCIERGE_AI_SERVICE_TOKEN to the token it requires, or stop it so the rehearsal can start its own`,
        );
      }
      serviceToken = existing;
      note(`using the AI service already running at ${AI_URL}`);
    }

    if (!POSITIVE_ONLY) {
      await baselineGates(fixtureDir);
      await aiGates();
    }

    console.log('\npilot: starting the API and the web app');
    api = start('api', process.execPath, ['dist/main.js'], { cwd: API_DIR, env: apiEnvironment(fixtureDir) });
    await waitFor('the pilot API', `${API_URL}/health`);
    web = start('web', join(WEB_DIR, 'node_modules/.bin/remix-serve'), ['build/server/index.js'], {
      cwd: WEB_DIR,
      env: { PORT: String(WEB_PORT), NODE_ENV: 'production', CONCIERGE_API_URL: API_URL },
    });
    await waitFor('the web app', `${WEB_URL}/concierge/chat`, 60_000, (response) => response.status !== 500);

    if (!POSITIVE_ONLY) {
      await interruptedDeliveryScenario(restartApi);
      await withdrawnOfferScenario(fixtureDir, restartApi);
    }
    const state = await confirmedChangeScenario(fixtureDir);
    // Replace the process after the write reached the backend: by a kill, which is a crash, or — on the
    // positive-only path — by one observed SIGTERM, which is not described as a graceful or normal exit.
    if (POSITIVE_ONLY) {
      note('pilot: sending SIGTERM to the API after the confirmed write, then starting its successor');
      // The successor starts only once this departure is observed on the live child: the signal reached
      // it, it left inside the bound, and it left as code 0 with no signal or as SIGTERM with no code.
      // A stop this run could not observe aborts before the successor, and claims nothing after it.
      if (!(await stopWithObservedTerm(api))) {
        throw new Error('the positive-only run could not observe the SIGTERM departure of the API process');
      }
    } else {
      note('pilot: killing the API after the confirmed write, then restarting it');
      await stop(api, 'SIGKILL');
    }
    await restartApi();
    await restartScenario(fixtureDir, state);
    if (!POSITIVE_ONLY) {
      await expiredSessionScenario(state);
      await freshChatScenario(state);
      await lostSlotScenario(fixtureDir, restartApi);
      await handoffScenario(fixtureDir);
    }
  } finally {
    for (const handle of [...children]) {
      // The positive-only mode waits on a bound and falls back to a cleanup `KILL`: a departure it could
      // not observe must end the run rather than hold it open, and the fallback claims nothing.
      if (POSITIVE_ONLY) await stopBounded(handle);
      else await stop(handle);
    }
    if (createdFixtureDir) rmSync(fixtureDir, { recursive: true, force: true });
  }

  console.log('');
  const passed = results.filter((row) => row.ok).length;
  console.log(POSITIVE_ONLY
    ? `${passed} of ${results.length} positive-only checks passed.`
    : `${passed} of ${results.length} pilot checks passed.`);
  if (failures > 0) {
    console.log('\nStill unverified in this run: the five live channels, the Australian number, and any provider sandbox. See tests/acceptance/RESULTS.md.');
    process.exitCode = 1;
    return;
  }
  if (POSITIVE_ONLY) {
    console.log('The confirmed booking change, the observed SIGTERM departure whose successor reopened it and the repeat confirmation held locally.');
  } else {
    console.log('Booking, continuity, duplicate confirmation, lost availability and operator handoff all held locally.');
    console.log('This is not launch-gate evidence: no provider, telephony number or sandbox was contacted.');
  }
}

main().catch((error) => {
  if (POSITIVE_ONLY) {
    // The FAIL lines above name the assertion and the value it saw. Child output and the thrown
    // message stay unprinted here, so this mode reports one fixed diagnosis.
    console.error('positive-only pilot run failed: see the FAIL lines above.');
    process.exitCode = 1;
    return;
  }
  console.error(`pilot rehearsal failed: ${error instanceof Error ? error.message : String(error)}`);
  for (const handle of children) {
    const log = handle.log.join('').trim();
    if (log !== '') console.error(`\n--- ${handle.label} ---\n${log.slice(-2_000)}`);
  }
  process.exitCode = 1;
});
