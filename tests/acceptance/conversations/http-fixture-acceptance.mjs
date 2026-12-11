#!/usr/bin/env node
/**
 * Conversations HTTP fixture acceptance: the compiled application, a separately running signed
 * loopback assistant, and the installed partner SDK over real Fetch.
 *
 * This driver is the local acceptance of the enabled Conversations HTTP surface as an operator runs
 * it: the built `apps/api/dist/main.js`, the deterministic assistant started as its own process, the
 * real PostgreSQL application database and the provider's own ledger, and `@teekirol/conversations`
 * imported from a separate project that installed the packed package. Nothing is composed in this
 * process, no listener is mocked and no route is called in-process: every request travels real
 * native Fetch over the checked literal loopback address to a listening compiled process.
 *
 * What one run proves, in order:
 *
 *   1. Preconditions. The compiled artifacts exist, the external consumer resolves the installed
 *      package entry *inside its own* `node_modules/@teekirol/conversations`, the configured Python
 *      interpreter can import its assistant service, and both DSNs name a literal numeric loopback
 *      address and two different databases. This driver applies only the provider ledger's own
 *      existing DDL (`fixture-issuance-ledger.sql`); the application database is the operator's
 *      already migrated one.
 *   2. Flag off. The compiled baseline/pilot starts with `CONCIERGE_CONVERSATIONS_API_ENABLED=false`:
 *      `GET /health` answers, `POST /v1/conversations` is not a route at all (404), and the ordinary
 *      `PUT /guard-settings/versions` publishes the real Guardrails default revision under the local
 *      `policy_admin` operator session. The process is then stopped.
 *   3. Offline provisioning. The existing compiled `conversations/provision.js` entry provisions the
 *      principal and its kid from a private `0600` manifest, and the run asserts the manifest and its
 *      secret never appear in that entry's output.
 *   4. Two ordinary startup refusals. A missing required fixture setting refuses configuration
 *      before a listener exists, and a *connected* deterministic assistant started without its
 *      held-reply fixture refuses the mount readiness. Both exit nonzero, print one fixed sentence
 *      naming the stage, and print no configured value.
 *   5. Flag on. The compiled fixture starts with this composition's current posture settings, its
 *      health answers, and its readiness line reports the Guardrails revision in force.
 *   6. The journey over the installed SDK's own eight methods, on real Fetch:
 *      - start (its first normal answer is *dropped* in an ordinary caller lane and recovered with
 *        the identical `Idempotency-Key`),
 *      - the durable initial send and its receipt,
 *      - a restart of the compiled process while the admitted turn's pending work is still running,
 *      a bodyless receipt retry across that restart that answers the same receipt, and the challenge
 *        polled afterwards on the restarted process,
 *      - one deliberate page read before the proof, which the surface refuses with `403
 *        verification_required` while the case is unproved: that refusal, not a pre-proof transcript,
 *        is what the driver asserts before it submits anything,
 *      - an ordinary valid synthetic proof (its normal answer dropped, recovered with the exact
 *        bodyless submission retry on the proof's own lane), and the locked/verified projection it
 *        produces,
 *      - the protected page and its cursor, with the continuation's omitted `limit` inheriting the
 *        bound size of the walk it continues,
 *      - the first held turn's guarded final assistant message, awaited in addition to the stored
 *        verification prompt before a second message is admitted, so its turn release is evidenced,
 *      - a second admitted message whose guarded reply is the adviser request it decided (the app's
 *        own queue copy, not the model's words), with the request status read from the State and the
 *        documented explicit handoff replayed afterwards — no proof is reissued,
 *      - a second subject of the same credential, for which the conversation is absent.
 *   7. Wire behaviour, authorized: request ids, `no-store`, the start `Location`, and the routine
 *      shape/media/credential/route failures with the contract's statuses and envelope.
 *   8. A read-only observation of the database this run wrote, so a coordinator has independent
 *      counts (transcript roles and provenance, the case's adviser request, the released turn).
 *
 * Setup, with the repository's own commands. The operator provisions one dedicated, migrated
 * application database and one empty provider ledger database, both reachable over literal loopback
 * PostgreSQL, installs the packed SDK into an external project, and points the driver at a Python
 * environment that can run the assistant:
 *
 *   pnpm build
 *   DATABASE_URL=postgresql://...@127.0.0.1:5432/teekirol_conversations_http \
 *     pnpm db:migrate:deploy
 *   PACK_DIR="$(mktemp -d)"; export CONVERSATIONS_HTTP_CONSUMER_DIR="$(mktemp -d)"
 *   (cd packages/conversations && npm pack --pack-destination "$PACK_DIR")
 *   (cd "$CONVERSATIONS_HTTP_CONSUMER_DIR" && npm init -y && npm install --offline --no-audit \
 *      --no-fund "$PACK_DIR"/teekirol-conversations-0.1.0.tgz)
 *
 * Run it:
 *
 *   DATABASE_URL=... \
 *   CONVERSATIONS_FIXTURE_LEDGER_DSN=postgresql://...@127.0.0.1:5432/teekirol_provider \
 *   CONVERSATIONS_HTTP_CONSUMER_DIR="$CONVERSATIONS_HTTP_CONSUMER_DIR" \
 *   CONVERSATIONS_HTTP_PYTHON=/abs/path/to/python \
 *     node tests/acceptance/conversations/http-fixture-acceptance.mjs
 *
 * Documented knobs, all optional except the four above:
 *
 *   CONVERSATIONS_HTTP_APP_PORT        the compiled application's literal loopback port (16472)
 *   CONVERSATIONS_HTTP_AI_PORT         the assistant's literal loopback port (16471)
 *   CONVERSATIONS_HTTP_FIXTURE_ROOT    an existing private directory to keep this run's bounded
 *                                      observation file in; it is never created or emptied here
 *
 * A third loopback port is chosen by this file for the refusal's assistant origin, and it is never
 * either of the two above: the refused boot must reach an assistant of its own, not a listener this
 * run already answers on.
 *
 * Everything else is fixed by this file: one synthetic tenant, one principal and kid, one operator
 * session, one company GoKeyring set and one provider ledger, identical across the restart. The
 * bearer secret, the operator and service tokens and the verification code are generated per run,
 * travel only in child environments and request headers, and are never a command-line argument, a
 * URL or an output line. Requests are addressed only to the literal loopback port this file checked;
 * the SDK is given an observing Fetch that refuses any other origin and hands every request to the
 * real native Fetch.
 *
 * Outcomes: exit `0` when every assertion passed, `1` when one failed, `2` when a precondition is
 * missing. This is one fixture journey, not the release suite: no root script runs it, and it starts
 * no external service, helper or network peer.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const API_DIR = join(ROOT, 'apps/api');
const AI_DIR = join(ROOT, 'apps/ai-service');
const LEDGER_DDL = join(ROOT, 'tests/acceptance/conversations/fixture-issuance-ledger.sql');
const apiRequire = createRequire(join(API_DIR, 'package.json'));

// ------------------------------------------------------------------ reporting and bounded failure

const results = [];
let failed = 0;

/**
 * The only characters a failure detail may carry.
 *
 * A detail is a status, a bounded code, a count or a digest this file computed. Anything else is
 * dropped rather than printed, so a value a service echoed can never reach an operator's log.
 */
function safeDetail(detail) {
  return String(detail).replace(/[^A-Za-z0-9 .:_=/@-]/gu, '').slice(0, 160);
}

function check(name, ok, detail = '') {
  results.push(Boolean(ok));
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === '' ? '' : ` (${safeDetail(detail)})`}`);
}

function fatal(message) {
  console.error(`http fixture acceptance: ${safeDetail(message)}`);
  process.exit(2);
}

/** A bounded, non-reversible label for one value: the only form of it this file ever prints. */
function digest(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
}

// ------------------------------------------------------------------------------- fixed fixtures

/** The one synthetic tenant every process of this run shares. */
const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const ENDPOINT = 'local.fixture.v1';
const PRINCIPAL_ID = '6d2a4c3e-1f10-4b22-8333-944455566677';
const KID_ID = '7e3b5d4f-2a21-4c33-8444-a55566677788';
const OPERATOR_ID = 'eeeeeeee-0000-4000-8000-000000000001';

const SCOPES = ['conversations:start', 'conversations:send', 'conversations:read', 'conversations:verify'];

/** The caller-chosen identities of this journey, all canonical lowercase UUIDv4. */
const START_KEY = '11111111-1111-4111-8111-111111111111';
const M1 = '22222222-2222-4222-8222-222222222222';
const M2 = '33333333-3333-4333-8333-333333333333';
const SUBMISSION = '44444444-4444-4444-8444-444444444444';

/**
 * The predetermined synthetic messages.
 *
 * Both are safe fixture text and both select one documented deterministic outcome of the local
 * assistant: the first a booking question, the second a request for a person. Their content is
 * asserted by digest only and is never printed.
 */
const M1_TEXT = 'What time is my appointment? I would like to check the details.';
const M2_TEXT = 'Could I speak to a human about my booking, please?';

/** One subject for this journey, and one second subject that must not see its records. */
const SUBJECT = 'synthetic-http-subject-0001';
const OTHER_SUBJECT = 'synthetic-http-subject-0002';

// ------------------------------------------------------------------------------ run configuration

const HOST = '127.0.0.1';
const HTTP_TIMEOUT_MS = 20_000;
const READY_TIMEOUT_MS = 120_000;
const POLL_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 500;
const CAPTURE_LIMIT = 8 * 1024;

const APP_PORT = literalPort('CONVERSATIONS_HTTP_APP_PORT', 16472);
const AI_PORT = literalPort('CONVERSATIONS_HTTP_AI_PORT', 16471);
if (APP_PORT === AI_PORT) fatal('CONVERSATIONS_HTTP_APP_PORT and CONVERSATIONS_HTTP_AI_PORT must differ.');

/**
 * A third port for the second assistant, which must be a listener of its own.
 *
 * That assistant is only the *origin* a refused boot is pointed at, so its port may be neither port
 * this run really binds: a candidate equal to the application port would answer on the API listener
 * instead of proving the refused boot reached a connected assistant, and a candidate equal to the
 * assistant port would collide with the assistant already running. The default pair is adjacent, so
 * the neighbour of the assistant port is exactly the API port and is skipped here rather than
 * inherited.
 */
function sparePort(base) {
  for (const candidate of [base + 1, base + 2, base + 3, base - 1, base - 2]) {
    if (candidate < 1024 || candidate > 65_535) continue;
    if (candidate === APP_PORT || candidate === AI_PORT) continue;
    return candidate;
  }
  return fatal('no spare loopback port is available for the refused boot.');
}
const AI_MISMATCH_PORT = sparePort(AI_PORT);

const APP_ORIGIN = `http://${HOST}:${APP_PORT}`;
const AI_ORIGIN = `http://${HOST}:${AI_PORT}`;
const AI_MISMATCH_ORIGIN = `http://${HOST}:${AI_MISMATCH_PORT}`;
const BASE_PATH = '/v1/conversations';

/** One number in the port range, read from an optional variable and otherwise its documented default. */
function literalPort(variable, fallback) {
  const raw = process.env[variable]?.trim() ?? '';
  if (raw === '') return fallback;
  if (!/^[0-9]{1,5}$/u.test(raw)) fatal(`${variable} must be a decimal port number.`);
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) fatal(`${variable} must be a port a process may bind.`);
  return port;
}

/** One required variable, refused by name and never by value. */
function requiredVariable(variable) {
  const value = process.env[variable]?.trim() ?? '';
  if (value === '') fatal(`${variable} is required.`);
  return value;
}

// ------------------------------------------------------------------------------- run material

/**
 * The material one run generates and every process of it shares.
 *
 * The secret, the tokens and the verification code are generated here and travel only in child
 * environments or request headers. Nothing here is written to the repository, an output line or a
 * command line.
 */
const keyMaterial = (label) => createHash('sha256').update(`teekirol/http-acceptance/${label}`).digest('base64url');
const KID_SECRET = randomBytes(32).toString('base64url');
const OPERATOR_TOKEN = `synthetic-http-operator-${randomBytes(16).toString('hex')}`;
const AI_SERVICE_TOKEN = `synthetic-http-assistant-${randomBytes(16).toString('hex')}`;
const VERIFICATION_CODE = String(100_000 + (randomBytes(4).readUInt32BE(0) % 900_000));
const BEARER = `tkc_${KID_ID}.${KID_SECRET}`;

/** The private scratch root of this run: every manifest, fixture directory and log lives under it. */
const RUN_ROOT = mkdtempSync(join(tmpdir(), 'teekirol-http-fixture-'));
const RETAINED_ROOT = (() => {
  const configured = process.env.CONVERSATIONS_HTTP_FIXTURE_ROOT?.trim() ?? '';
  if (configured === '') return null;
  let root;
  try {
    root = realpathSync(configured);
  } catch {
    return fatal('CONVERSATIONS_HTTP_FIXTURE_ROOT must be an existing directory.');
  }
  if (!statSync(root).isDirectory()) fatal('CONVERSATIONS_HTTP_FIXTURE_ROOT must be an existing directory.');
  if ((statSync(root).mode & 0o077) !== 0) fatal('CONVERSATIONS_HTTP_FIXTURE_ROOT must be private (0700 or stricter).');
  return root;
})();

/** A fresh private directory under this run's scratch root. */
function privateDir(prefix) {
  const dir = mkdtempSync(join(RUN_ROOT, prefix));
  chmodSync(dir, 0o700);
  return dir;
}

// ------------------------------------------------------------------------------- preconditions

for (const [label, path] of [
  ['main', join(API_DIR, 'dist/main.js')],
  ['provision', join(API_DIR, 'dist/conversations/provision.js')],
  ['database-url', join(API_DIR, 'dist/conversations/database-url.js')],
  ['handoff-copy', join(API_DIR, 'dist/conversations/handoff-copy.js')],
]) {
  if (!existsSync(path)) fatal(`the compiled artifact ${label} is missing. Run \`pnpm build\` first.`);
}
if (!existsSync(LEDGER_DDL)) fatal('the provider ledger DDL is missing from this checkout.');

/** The shared loopback rule the compiled process itself applies, used before opening anything. */
const { checkLoopbackDatabaseUrlFor } = apiRequire('./dist/conversations/database-url.js');
const { DEFAULT_GUARD_SETTINGS } = apiRequire('@teekirol/guardrails');
const { HANDOFF_REQUESTED_REPLY } = apiRequire('./dist/conversations/handoff-copy.js');
const { PrismaClient } = apiRequire('@teekirol/db');

/** One configured DSN, checked by the rule the compiled process will apply to it. */
function checkedDsn(variable) {
  const checked = checkLoopbackDatabaseUrlFor(variable, process.env[variable] ?? '');
  if (!checked.ok) fatal(checked.issue);
  let host;
  try {
    host = new URL(checked.url).hostname;
  } catch {
    return fatal(`${variable} must be a PostgreSQL URL.`);
  }
  if (host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') {
    fatal(`${variable} must name a literal numeric loopback address.`);
  }
  return checked;
}

const APPLICATION = checkedDsn('DATABASE_URL');
const LEDGER = checkedDsn('CONVERSATIONS_FIXTURE_LEDGER_DSN');
if (APPLICATION.database === LEDGER.database) {
  fatal('DATABASE_URL and CONVERSATIONS_FIXTURE_LEDGER_DSN must name two different databases.');
}

/**
 * The external project's installed package, resolved and proved to be inside its own install.
 *
 * This is the real published entry a partner imports, not a workspace path: a resolution that lands
 * in this repository or outside `node_modules/@teekirol/conversations` is refused rather than
 * exercised.
 */
const CONSUMER_DIR = requiredVariable('CONVERSATIONS_HTTP_CONSUMER_DIR');
const CONSUMER_ENTRY = (() => {
  let consumerRoot;
  try {
    consumerRoot = realpathSync(CONSUMER_DIR);
  } catch {
    return fatal('CONVERSATIONS_HTTP_CONSUMER_DIR is not an existing directory.');
  }
  if (consumerRoot === ROOT || consumerRoot.startsWith(`${ROOT}${sep}`)) {
    fatal('CONVERSATIONS_HTTP_CONSUMER_DIR must be a real directory outside the repository.');
  }
  const installRoot = join(consumerRoot, 'node_modules', '@teekirol', 'conversations');
  let installed;
  try {
    installed = realpathSync(installRoot);
  } catch {
    return fatal('the consumer project has no installed @teekirol/conversations.');
  }
  let entry;
  try {
    entry = realpathSync(createRequire(join(consumerRoot, 'package.json')).resolve('@teekirol/conversations'));
  } catch {
    return fatal('the consumer project does not resolve @teekirol/conversations.');
  }
  if (!entry.startsWith(`${installed}${sep}`)) {
    return fatal('the resolved @teekirol/conversations entry is outside the consumer install.');
  }
  return entry;
})();

const PYTHON = requiredVariable('CONVERSATIONS_HTTP_PYTHON');
if (!existsSync(PYTHON)) fatal('CONVERSATIONS_HTTP_PYTHON must name an existing interpreter.');

/**
 * The three literal loopback ports this run binds are checked to be free before anything starts.
 *
 * A port that already answers belongs to another process — an earlier run's listener, for one — and
 * this driver would otherwise be observing that process's state instead of its own, so it refuses
 * rather than guesses.
 */
async function requireFreePorts() {
  for (const [label, port] of [['application', APP_PORT], ['assistant', AI_PORT], ['refusal assistant', AI_MISMATCH_PORT]]) {
    let listening = false;
    try {
      await fetch(`http://${HOST}:${port}/health`, { signal: AbortSignal.timeout(1_000) });
      listening = true;
    } catch {
      listening = false;
    }
    if (listening) fatal(`the ${label} port ${port} already answers: stop that process or name another port.`);
  }
}

/**
 * The application database has to be this fixture's own, empty one.
 *
 * Provisioning is immutable by design, so a database that already holds a provisioned kid for this
 * company can only answer a *new* run's manifest with a refusal. That is a precondition, not a
 * finding: the operator's dedicated, migrated database is expected to be fresh.
 */
async function requireFreshApplicationDatabase() {
  const client = new PrismaClient({ datasourceUrl: APPLICATION.url });
  try {
    const rows = await client.$queryRawUnsafe(
      'SELECT count(*)::int AS count FROM "ConversationKid" WHERE "companyId" = $1::uuid',
      COMPANY_ID,
    );
    if (Number(rows[0]?.count ?? 0) !== 0) {
      fatal('DATABASE_URL already holds a provisioned kid: run this journey against a fresh migrated database.');
    }
  } catch {
    fatal('DATABASE_URL could not be read: it must be the migrated application database.');
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

// ----------------------------------------------------------------------------- ledger schema

/**
 * Split one SQL script into statements, respecting quotes, dollar-quoted bodies and comments.
 *
 * The provider's DDL creates a trigger function whose body is dollar-quoted, so a naive split on
 * `;` would cut it in half. The script is a checkout artifact, not untrusted input, but the split
 * has to be exact all the same.
 */
function splitSqlStatements(sql) {
  const statements = [];
  let current = '';
  let index = 0;
  while (index < sql.length) {
    const character = sql[index];
    const next = sql[index + 1];
    if (character === '-' && next === '-') {
      const end = sql.indexOf('\n', index);
      index = end === -1 ? sql.length : end;
      current += '\n';
      continue;
    }
    if (character === '/' && next === '*') {
      const end = sql.indexOf('*/', index + 2);
      index = end === -1 ? sql.length : end + 2;
      current += ' ';
      continue;
    }
    if (character === "'") {
      let cursor = index + 1;
      while (cursor < sql.length) {
        if (sql[cursor] === "'" && sql[cursor + 1] === "'") {
          cursor += 2;
          continue;
        }
        if (sql[cursor] === "'") {
          cursor += 1;
          break;
        }
        cursor += 1;
      }
      current += sql.slice(index, cursor);
      index = cursor;
      continue;
    }
    if (character === '$') {
      const tag = /^\$[A-Za-z_0-9]*\$/u.exec(sql.slice(index));
      if (tag !== null) {
        const open = tag[0];
        const close = sql.indexOf(open, index + open.length);
        const end = close === -1 ? sql.length : close + open.length;
        current += sql.slice(index, end);
        index = end;
        continue;
      }
    }
    if (character === ';') {
      const statement = current.trim();
      if (statement !== '') statements.push(statement);
      current = '';
      index += 1;
      continue;
    }
    current += character;
    index += 1;
  }
  const tail = current.trim();
  if (tail !== '') statements.push(tail);
  return statements;
}

/** Apply the provider's own existing DDL to its dedicated ledger, then prove all four tables exist. */
async function applyProviderLedgerDdl() {
  const statements = splitSqlStatements(readFileSync(LEDGER_DDL, 'utf8'));
  if (statements.length === 0) return fatal('the provider ledger DDL is empty.');
  const client = new PrismaClient({ datasourceUrl: LEDGER.url });
  try {
    for (const statement of statements) await client.$executeRawUnsafe(statement);
    const rows = await client.$queryRawUnsafe(`
      SELECT to_regclass('conversations_fixture.issuance_invocation') IS NOT NULL AS "issuanceInvocation",
             to_regclass('conversations_fixture.issuance_acceptance') IS NOT NULL AS "issuanceAcceptance",
             to_regclass('conversations_fixture.proof_check_invocation') IS NOT NULL AS "proofInvocation",
             to_regclass('conversations_fixture.proof_check_result') IS NOT NULL AS "proofResult"
    `);
    const row = rows[0] ?? {};
    const present = row.issuanceInvocation === true && row.issuanceAcceptance === true
      && row.proofInvocation === true && row.proofResult === true;
    check('the provider ledger carries its own four tables', present, `statements=${statements.length}`);
    return present;
  } catch {
    check('the provider ledger carries its own four tables', false, 'ddl_refused');
    return false;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

// ------------------------------------------------------------------------------ child processes

/** One bounded capture of a child's output: the tail is kept, nothing is ever printed raw. */
function captureProcess({ label, command, args, env, cwd }) {
  const child = spawn(command, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  const state = { label, child, stdout: '', stderr: '', code: undefined, signal: undefined };
  const append = (text, into) => (into + text).slice(-CAPTURE_LIMIT);
  child.stdout?.on('data', (chunk) => {
    state.stdout = append(chunk.toString('utf8'), state.stdout);
  });
  child.stderr?.on('data', (chunk) => {
    state.stderr = append(chunk.toString('utf8'), state.stderr);
  });
  state.exited = new Promise((settle) => {
    child.once('exit', (code, signal) => {
      state.code = code;
      state.signal = signal;
      settle({ code, signal });
    });
  });
  return state;
}

/**
 * One bounded delay this driver can cancel.
 *
 * A `setTimeout` still pending is a live handle: raced by itself it settles the race, but left
 * uncleared it keeps Node's event loop open after the child it guarded has already exited, so a run
 * that printed its summary would hang instead of ending. Every bounded race below clears its own.
 */
function boundedDelay(milliseconds) {
  let timer;
  const promise = new Promise((settle) => {
    timer = setTimeout(() => settle(null), milliseconds);
  });
  return { promise, clear: () => clearTimeout(timer) };
}

/** Stop one child: a signal first, then the only escalation this driver makes. */
async function stopProcess(state) {
  if (state === null || state === undefined || state.code !== undefined) return;
  state.child.kill('SIGTERM');
  const grace = boundedDelay(10_000);
  const settled = await Promise.race([state.exited, grace.promise]);
  grace.clear();
  if (settled === null && state.code === undefined) {
    state.child.kill('SIGKILL');
    await state.exited;
  }
}

/** One native request, bounded in time, with the parsed body when it was JSON. */
async function httpJson(url, init = {}) {
  const response = await fetch(url, { redirect: 'error', ...init, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: response.status, headers: response.headers, text, body };
}

/** Poll one bounded predicate until it settles or the documented timeout passes. */
async function waitFor(description, predicate, { timeoutMs = POLL_TIMEOUT_MS, intervalMs = POLL_INTERVAL_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const answer = await predicate().catch(() => null);
    if (answer !== null && answer !== undefined && answer !== false) return answer;
    if (Date.now() >= deadline) fatal(`${description} did not settle within its bound.`);
    await new Promise((settle) => setTimeout(settle, intervalMs));
  }
}

/** Wait for one loopback health answer, or refuse the boot with its bounded exit state. */
async function waitForHealth(state, origin) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    if (state.code !== undefined) {
      fatal(`${state.label} exited before it was ready (code=${state.code ?? 'signal'}).`);
    }
    try {
      const answer = await httpJson(`${origin}/health`);
      if (answer.status === 200 && answer.body?.status === 'ok') return;
    } catch {
      // Not listening yet: the next attempt after the interval.
    }
    if (Date.now() >= deadline) fatal(`${state.label} did not answer its health route within its bound.`);
    await new Promise((settle) => setTimeout(settle, 250));
  }
}

// --------------------------------------------------------------------------- assistant processes

/** The explicit environment of one deterministic assistant: no live setting is inherited. */
function assistantEnv({ heldReply }) {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    TMPDIR: tmpdir(),
    PYTHONDONTWRITEBYTECODE: '1',
    TEEKIROL_AI_PROVIDER: 'deterministic',
    TEEKIROL_AI_HELD_REPLY_FIXTURE: heldReply ? 'true' : 'false',
    TEEKIROL_AI_SERVICE_TOKEN: AI_SERVICE_TOKEN,
    TEEKIROL_AI_COMPANY_ID: COMPANY_ID,
  };
}

function startAssistant({ label, port, heldReply }) {
  return captureProcess({
    label,
    command: PYTHON,
    args: ['-m', 'uvicorn', 'app.main:app', '--host', HOST, '--port', String(port)],
    env: assistantEnv({ heldReply }),
    cwd: AI_DIR,
  });
}

// ----------------------------------------------------------------------------------- the driver

/** The keyring variable values of this run: one version each, derived from fixed synthetic labels. */
const CREDENTIAL_KEYS = `v1=${keyMaterial('credential-keyring/v1')}`;
const SUBJECT_KEYS = `v1=${keyMaterial('subject-keyring/v1')}`;
const HANDLE_KEY = keyMaterial('handle/v1');
const CURSOR_KEY = keyMaterial('cursor/v1');

/** The manifest the offline provisioner reads: private, `0600`, inside this run's scratch root. */
const MANIFEST_PATH = join(privateDir('manifest-'), 'provisioning.json');

/**
 * The fixture configuration every compiled process of this run shares.
 *
 * The tenant, the keyrings, the ledger, the manifest and the assistant's signing token are the same
 * on both sides of the restart, so what a later process proves is the earlier process's durable
 * state. Only the flag, the fixture directory and (for one refusal) the assistant origin differ.
 */
function conversationFixtureEnv() {
  return {
    CONCIERGE_MODE: 'fixture',
    CONCIERGE_HOST: HOST,
    CONCIERGE_PILOT_COMPANY_ID: COMPANY_ID,
    CONCIERGE_AI_URL: AI_ORIGIN,
    CONCIERGE_AI_SERVICE_TOKEN: AI_SERVICE_TOKEN,
    CONCIERGE_OPERATOR_TOKEN: OPERATOR_TOKEN,
    CONCIERGE_OPERATOR_ROLE: 'policy_admin',
    CONCIERGE_OPERATOR_ID: OPERATOR_ID,
    CONCIERGE_VERIFICATION_CODE: VERIFICATION_CODE,
    CONCIERGE_VERIFICATION_CONTACT: '+61412345678',
    CONCIERGE_RECOVERY_INTERVAL_MS: '1000',
    DATABASE_URL: APPLICATION.url,
    CONVERSATIONS_FIXTURE_LEDGER_DSN: LEDGER.url,
    CONVERSATIONS_FIXTURE_POSTURE: 'local_fixture',
    CONVERSATIONS_FIXTURE_ENDPOINT: ENDPOINT,
    CONVERSATIONS_FIXTURE_COMPANY_ID: COMPANY_ID,
    CONVERSATIONS_FIXTURE_SCOPE_CEILING: SCOPES.join(','),
    CONVERSATIONS_CREDENTIAL_DIGEST_KEYS: CREDENTIAL_KEYS,
    CONVERSATIONS_CREDENTIAL_DIGEST_CURRENT: 'v1',
    CONVERSATIONS_SUBJECT_KEYS: SUBJECT_KEYS,
    CONVERSATIONS_SUBJECT_CURRENT: 'v1',
    CONVERSATIONS_FIXTURE_HANDLE_KEY: HANDLE_KEY,
    CONVERSATIONS_CURSOR_KEY: CURSOR_KEY,
    CONVERSATIONS_PROVISIONING_FILE: MANIFEST_PATH,
    CONVERSATIONS_START_RETRY_LIMIT: '3',
  };
}

/**
 * One compiled process's explicit environment.
 *
 * Each process gets its own trusted private fixture directory, and nothing of this process's
 * environment beyond the interpreter search path and a temporary directory is carried into it.
 */
function appEnv({ flag, overrides = {} }) {
  const fixtureDir = privateDir('fixture-');
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    TMPDIR: tmpdir(),
    PORT: String(APP_PORT),
    CONCIERGE_FIXTURE_DIR: fixtureDir,
    CONCIERGE_CONVERSATIONS_API_ENABLED: flag,
    ...conversationFixtureEnv(),
    ...overrides,
  };
}

/**
 * Start the compiled application, register it for the lifecycle close, then wait for its health.
 *
 * The registration is made the moment the process exists, not after it answers, so an application
 * this run started — the restarted one included — is always something the close has to stop. A
 * boot that never becomes ready keeps its documented refusal exit; what is registered here is what a
 * later failure, or the ordinary end of the run, still closes.
 */
async function startApplication({ label, env }) {
  const state = captureProcess({
    label,
    command: process.execPath,
    args: [join(API_DIR, 'dist/main.js')],
    env,
    cwd: ROOT,
  });
  started.applications.push(state);
  await waitForHealth(state, APP_ORIGIN);
  return state;
}

/** Forget one application the lifecycle no longer has to close: it was stopped where it was used. */
function untrackApplication(state) {
  const index = started.applications.indexOf(state);
  if (index !== -1) started.applications.splice(index, 1);
  return state;
}

/** The one manifest the offline provisioner reads, written privately and never printed. */
function writeProvisioningManifest() {
  const document = {
    posture: 'local_fixture',
    principalId: PRINCIPAL_ID,
    companyId: COMPANY_ID,
    endpoint: ENDPOINT,
    scopeCeiling: SCOPES,
    kids: [{ kid: KID_ID, secret: KID_SECRET, scopes: SCOPES, expiresAt: null }],
  };
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
  chmodSync(MANIFEST_PATH, 0o600);
  return statSync(MANIFEST_PATH).mode & 0o777;
}

/** Run the compiled offline provisioner against the private manifest and answer its exit code. */
async function runOfflineProvisioning() {
  const mode = writeProvisioningManifest();
  check('the provisioning manifest is private 0600', mode === 0o600, `mode=${mode.toString(8)}`);
  const state = captureProcess({
    label: 'provision',
    command: process.execPath,
    args: [join(API_DIR, 'dist/conversations/provision.js')],
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      TMPDIR: tmpdir(),
      DATABASE_URL: APPLICATION.url,
      ...conversationFixtureEnv(),
    },
    cwd: ROOT,
  });
  const { code } = await state.exited;
  check('offline provisioning succeeds', code === 0, `code=${code}`);
  // The offline entry is redacted by construction; this driver proves it for this run's material.
  const leaked = [KID_SECRET, VERIFICATION_CODE, OPERATOR_TOKEN, AI_SERVICE_TOKEN, 'postgresql://']
    .filter((value) => state.stdout.includes(value) || state.stderr.includes(value));
  check('offline provisioning prints no secret, code or DSN', leaked.length === 0, `leaks=${leaked.length}`);
  check(
    'offline provisioning reports the manifest kid',
    state.stdout.includes(`kid=${KID_ID}`),
    `stdout_digest=${digest(state.stdout)}`,
  );
}

// ------------------------------------------------------------------------------- wire assertions

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * One v1 answer's transport facts, and its contract envelope when the surface decided it.
 *
 * `code` is the contract code a decided failure must carry. `null` says this driver asserts no
 * envelope for the answer — a path outside the eight declared operations is answered by the
 * framework's own router, past the closed table — and then only the transport facts are checked,
 * together with the fact that the answer claims no conversation state.
 */
function checkWire(label, answer, { status, code }) {
  check(`${label} answers ${status}`, answer.status === status, `status=${answer.status}`);
  const requestId = answer.headers.get('x-request-id');
  check(`${label} carries a canonical request id`, requestId !== null && UUID.test(requestId));
  check(`${label} is never cached`, answer.headers.get('cache-control') === 'no-store');
  check(`${label} is JSON`, (answer.headers.get('content-type') ?? '').startsWith('application/json'));
  if (code !== null) {
    check(`${label} answers the contract code ${code}`, answer.body?.error?.code === code, answer.body?.error?.code ?? 'no_body');
    check(
      `${label} repeats that request id in its envelope`,
      answer.body?.error?.requestId === requestId,
    );
    check(`${label} carries only the error envelope`, JSON.stringify(Object.keys(answer.body ?? {})) === '["error"]');
  }
}

/** The start receipt's own `Location`, built from the published base path and the id. */
function startLocation(conversationId) {
  return `${BASE_PATH}/${conversationId}`;
}

/**
 * The eight real operations: the method each travels with, the exact suffixes after the base path,
 * and the one status its contract names on success.
 *
 * A template suffix is either a literal segment or one of the contract's one-letter identifier slots
 * (C, M, H, S). This is the same method-and-suffix shape the mounted surface itself routes on,
 * spelled once here, so an answer is attributed to the operation the request really was instead of
 * to the nearest operation its status or its path alone could suggest.
 */
const WIRE_OPERATIONS = [
  { operation: 'start', method: 'POST', suffixes: [], status: 201 },
  { operation: 'send', method: 'POST', suffixes: ['C', 'messages'], status: 202 },
  { operation: 'send_retry', method: 'POST', suffixes: ['C', 'messages', 'M', 'retry'], status: 202 },
  { operation: 'read', method: 'GET', suffixes: ['C'], status: 200 },
  { operation: 'read_messages', method: 'GET', suffixes: ['C', 'messages'], status: 200 },
  { operation: 'verify', method: 'POST', suffixes: ['C', 'verification'], status: 200 },
  { operation: 'verify_retry', method: 'POST', suffixes: ['C', 'verification', 'H', 'submissions', 'S', 'retry'], status: 200 },
  { operation: 'handoff', method: 'POST', suffixes: ['C', 'handoff'], status: 200 },
];

/** The identifier slots of those templates, by the contract's own shorthand. */
const TEMPLATE_SLOTS = new Set(['C', 'M', 'H', 'S']);

/** The one success status each operation answers with, read from that same table. */
const CONTRACT_STATUS = Object.fromEntries(WIRE_OPERATIONS.map((entry) => [entry.operation, entry.status]));

// ------------------------------------------------------------------------------ SDK observation

/**
 * The observing Fetch this driver gives the real installed SDK.
 *
 * Two jobs, both in the caller's lane and neither of them a server behaviour:
 *
 *  * every request is addressed to the one literal loopback origin this run checked, and is then
 *    handed to the runtime's real native Fetch, so the wire is genuinely travelled;
 *  * one chosen normal answer may be *dropped*: the response the server already committed is read
 *    into this process's memory and the caller sees a transport failure, exactly as a lost answer
 *    looks. What the drop kept is returned only for an equality assertion against the recovery.
 *
 * Each record also carries the operation the request's own method and suffixes name, the status that
 * operation owes on *this* lane (declared here, before any answer exists) and whether the request
 * travelled bodyless, so attribution and the expected status are never read back off the answer.
 */
function createObservingFetch({ dropOperation = null, expectedStatus = CONTRACT_STATUS } = {}) {
  const records = [];
  let dropped = null;
  const observing = async (input, init) => {
    const url = new URL(input);
    if (url.protocol !== 'http:' || url.hostname !== HOST || Number(url.port) !== APP_PORT) {
      throw new TypeError('the SDK addressed an origin outside the checked loopback surface');
    }
    const method = String(init?.method ?? 'GET').toUpperCase();
    const operation = classifyOperation(method, url);
    const response = await fetch(input, init);
    const text = await response.clone().text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    const record = {
      operation,
      method,
      status: response.status,
      expected: expectedStatus[operation],
      bodyless: init?.body === undefined || init?.body === null,
      requestId: response.headers.get('x-request-id'),
      location: response.headers.get('location'),
      cacheControl: response.headers.get('cache-control'),
      body,
    };
    records.push(record);
    if (dropOperation !== null && dropped === null && operation === dropOperation) {
      dropped = record;
      throw new TypeError('the answer to this request was dropped in the caller lane');
    }
    return response;
  };
  return { fetch: observing, records, takeDropped: () => dropped };
}

/**
 * The one operation a request of this surface names, from the method that was actually sent and the
 * exact suffixes the contract names.
 *
 * Both halves are needed: `POST /C/messages` is the send and `GET /C/messages` is the page, and the
 * retry suffixes are not the submissions they retry. A method or a suffix outside the eight is
 * `unknown`, which is a fact this driver asserts rather than a case it maps onto the nearest
 * operation.
 */
function classifyOperation(method, url) {
  const path = url.pathname.replace(/\/+$/u, '');
  const segments = path === '' ? [] : path.slice(1).split('/');
  // An empty segment anywhere is refused, exactly as the surface refuses it, rather than collapsed.
  if (segments.some((segment) => segment === '')) return 'unknown';
  if (segments[0] !== 'v1' || segments[1] !== 'conversations') return 'unknown';
  const rest = segments.slice(2);
  for (const candidate of WIRE_OPERATIONS) {
    if (candidate.method !== method || candidate.suffixes.length !== rest.length) continue;
    const named = candidate.suffixes.every((suffix, index) =>
      TEMPLATE_SLOTS.has(suffix) ? rest[index] !== '' : rest[index] === suffix,
    );
    if (named) return candidate.operation;
  }
  return 'unknown';
}

// ------------------------------------------------------------------------------ database oracle

/**
 * The bounded, read-only observation of what this run's own requests wrote.
 *
 * It is counts and one digest: the transcript's roles and provenance, the case's adviser requests,
 * the pending turn row, and the stored Guardrails revision. No text, address, handle, key or
 * identifier leaves this function.
 */
async function readObservation(conversationId) {
  const client = new PrismaClient({ datasourceUrl: APPLICATION.url });
  try {
    const transcript = await client.$queryRawUnsafe(
      `SELECT role, provenance, count(*)::int AS count
         FROM "ConversationMessageVisibility"
        WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
        GROUP BY role, provenance ORDER BY role, provenance`,
      COMPANY_ID,
      conversationId,
    );
    const handoffs = await client.$queryRawUnsafe(
      `SELECT count(*)::int AS count FROM "HandoffRecord" h
         JOIN "Conversation" c ON c."companyId" = h."companyId" AND c."caseId" = h."caseId"
        WHERE c."conversationId" = $1::uuid`,
      conversationId,
    );
    const turns = await client.$queryRawUnsafe(
      'SELECT count(*)::int AS count FROM "ConversationTurn" WHERE "conversationId" = $1::uuid',
      conversationId,
    );
    const revisions = await client.$queryRawUnsafe(
      'SELECT coalesce(max(revision), 0)::int AS revision FROM "GuardSettingsRevisionRecord" WHERE "companyId" = $1::uuid',
      COMPANY_ID,
    );
    const pairs = await client.$queryRawUnsafe(
      'SELECT count(*)::int AS count FROM "Conversation" WHERE "companyId" = $1::uuid',
      COMPANY_ID,
    );
    return {
      transcript: transcript.map((row) => ({ role: row.role, provenance: row.provenance, count: Number(row.count) })),
      handoffs: Number(handoffs[0]?.count ?? 0),
      pendingTurns: Number(turns[0]?.count ?? 0),
      guardrailsRevision: Number(revisions[0]?.revision ?? 0),
      conversations: Number(pairs[0]?.count ?? 0),
    };
  } catch {
    return null;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

// ----------------------------------------------------------------------------------- the phases

/** Phase: the flag-off process. Health, the absent route, and the real Guardrails publication. */
async function runFlagOff(application) {
  const health = await httpJson(`${APP_ORIGIN}/health`);
  check('flag off: health answers ok', health.status === 200 && health.body?.status === 'ok', `status=${health.status}`);

  const unrouted = await httpJson(`${APP_ORIGIN}${BASE_PATH}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${BEARER}`,
      'x-teekirol-subject': SUBJECT,
      'idempotency-key': START_KEY,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  check('flag off: the Conversations route does not exist', unrouted.status === 404, `status=${unrouted.status}`);

  // The real default revision, published by the ordinary operator route under `policy_admin`.
  const revisionBody = {
    expectedRevision: null,
    limits: DEFAULT_GUARD_SETTINGS.limits,
    pii: Object.entries(DEFAULT_GUARD_SETTINGS.pii).flatMap(([direction, rules]) =>
      Object.entries(rules).map(([piiClass, handling]) => ({ direction, piiClass, handling })),
    ),
  };
  const published = await httpJson(`${APP_ORIGIN}/guard-settings/versions`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(revisionBody),
  });
  check('flag off: the Guardrails default revision publishes', published.status === 200, `status=${published.status}`);
  check('flag off: the published revision is the first one', published.body?.revision?.revision === 1);
  check(
    'flag off: publication is a first write, not a duplicate',
    published.body?.outcome === 'published',
    published.body?.outcome ?? 'no_outcome',
  );
}

/** Phase: the two ordinary startup refusals. */
async function runRefusals() {
  // One known required fixture setting is absent: the pure configuration stage refuses, and no
  // listener is opened at all.
  const missingKeyEnv = appEnv({ flag: 'true' });
  delete missingKeyEnv.CONVERSATIONS_CURSOR_KEY;
  const missingKey = captureProcess({
    label: 'refusal-missing-setting',
    command: process.execPath,
    args: [join(API_DIR, 'dist/main.js')],
    env: missingKeyEnv,
    cwd: ROOT,
  });
  const missingKeyExit = await missingKey.exited;
  check(
    'a missing required fixture setting refuses the boot',
    missingKeyExit.code !== 0,
    `code=${missingKeyExit.code ?? 'signal'}`,
  );
  check(
    'that refusal is the fixed configuration sentence',
    missingKey.stderr.includes('the enabled fixture configuration was refused'),
    `stderr_digest=${digest(missingKey.stderr)}`,
  );
  check('that refusal printed no configured value', !missingKey.stderr.includes(CURSOR_KEY));

  // The connected deterministic assistant without its held-reply fixture: the mount readiness stage
  // is what refuses, so this is a refusal of a real signed handshake rather than of configuration.
  const assistant = startAssistant({ label: 'assistant-mismatch', port: AI_MISMATCH_PORT, heldReply: false });
  try {
    await waitForHealth(assistant, AI_MISMATCH_ORIGIN);
    const readinessEnv = appEnv({ flag: 'true', overrides: { CONCIERGE_AI_URL: AI_MISMATCH_ORIGIN } });
    const mismatched = captureProcess({
      label: 'refusal-readiness',
      command: process.execPath,
      args: [join(API_DIR, 'dist/main.js')],
      env: readinessEnv,
      cwd: ROOT,
    });
    const bootBound = boundedDelay(READY_TIMEOUT_MS);
    const exit = await Promise.race([mismatched.exited, bootBound.promise]);
    bootBound.clear();
    if (exit === null) {
      await stopProcess(mismatched);
      check('an assistant without its held-reply fixture refuses the mount', false, 'boot_did_not_settle');
    } else {
      check(
        'an assistant without its held-reply fixture refuses the mount',
        exit.code !== 0,
        `code=${exit.code ?? 'signal'}`,
      );
      check(
        'that refusal is the fixed readiness sentence',
        mismatched.stderr.includes('the mount readiness checks did not pass'),
        `stderr_digest=${digest(mismatched.stderr)}`,
      );
      check('that refusal printed no configured value', !mismatched.stderr.includes(KID_SECRET));
      await stopProcess(mismatched);
    }
  } finally {
    await stopProcess(assistant);
  }
}

/** The installed SDK, imported from the consumer's own resolution. */
async function loadConsumerSdk() {
  const sdk = await import(pathToFileURL(CONSUMER_ENTRY).href);
  if (typeof sdk.ConversationsClient !== 'function') {
    return fatal('the consumer install does not export ConversationsClient.');
  }
  return sdk;
}

/**
 * Phase: the whole journey over the installed SDK, across one restart of the compiled process.
 *
 * Every request here is one of the SDK's own eight methods; the only thing this file adds is the
 * observing Fetch, and the drop of one normal answer of start and of the proof.
 */
async function runSdkJourney({ sdk, firstApplication }) {
  const startLane = createObservingFetch({ dropOperation: 'start' });
  const client = new sdk.ConversationsClient({
    baseUrl: APP_ORIGIN,
    token: BEARER,
    subject: SUBJECT,
    fetch: startLane.fetch,
  });

  // ---- start: the normal 201 is dropped in the caller lane and recovered with the identical key.
  let startFailure = null;
  try {
    await client.startConversation({ idempotencyKey: START_KEY });
  } catch (error) {
    startFailure = error;
  }
  const droppedStart = startLane.takeDropped();
  check(
    'a dropped start answer is a network failure with a possibly committed write',
    startFailure !== null && startFailure.name === 'ConversationsNetworkError' && startFailure.commitUnknown === true,
    startFailure?.name ?? 'no_failure',
  );
  check('the dropped start answer had already served 201', droppedStart?.status === 201, `status=${droppedStart?.status ?? 'none'}`);

  const startReceipt = await client.startConversation({ idempotencyKey: START_KEY });
  check('the identical start key recovers the same conversation', startReceipt.conversationId === droppedStart?.body?.conversationId);
  check('the recovered start is the same instant', startReceipt.createdAt === droppedStart?.body?.createdAt);
  check('the start receipt carries its canonical Location', droppedStart?.location === startLocation(startReceipt.conversationId));
  check('the start answer is never cached', droppedStart?.cacheControl === 'no-store');
  check('the start and its replay are two requests', startLane.records.length === 2, `requests=${startLane.records.length}`);

  const conversationId = startReceipt.conversationId;

  // ---- the durable initial send, and its receipt.
  const send = await client.sendMessage({ conversationId, clientMessageId: M1, text: M1_TEXT });
  check('the initial message is admitted with a receipt', send.status === 'accepted' && send.conversationId === conversationId);
  check('the receipt names the message this caller sent', send.clientMessageId === M1);
  check('the receipt carries a server message id', UUID.test(send.messageId));
  check('the receipt carries an RFC 3339 instant', Number.isFinite(Date.parse(send.acceptedAt)));
  const beforeRestart = await client.getConversation({ conversationId });
  check(
    'before the restart the turn is not yet proved',
    beforeRestart.verificationState !== 'verified',
    `state=${beforeRestart.verificationState}`,
  );

  // ---- restart the compiled process while the admitted turn's pending work is still running.
  await stopProcess(firstApplication);
  untrackApplication(firstApplication);
  // Started and registered by the one helper, so this child is this run's to close whatever happens
  // to the rest of the journey — including a failure the assertions below never reach.
  const restarted = await startApplication({ label: 'compiled-restarted', env: appEnv({ flag: 'true' }) });
  check(
    'the restarted compiled process answers health',
    restarted.code === undefined && (await httpJson(`${APP_ORIGIN}/health`)).status === 200,
  );

  // The exact bodyless retry across the restart: the same receipt, from the durable admission.
  const retried = await client.retryMessage({ conversationId, clientMessageId: M1 });
  check('the bodyless receipt retry across the restart answers the same message', retried.messageId === send.messageId);
  check('the retried receipt keeps its admission instant', retried.acceptedAt === send.acceptedAt);
  check('the retried receipt still reports the admitted status', retried.status === 'accepted');

  // ---- the challenge this conversation issued, polled on the restarted process.
  const answerable = await waitFor('the challenge to become answerable', async () => {
    const state = await client.getConversation({ conversationId });
    return state.challenge === null ? null : state;
  });
  check('the challenge is exposed while it is answerable', UUID.test(answerable.challenge.challengeId));
  check('the challenge carries its own deadline', Number.isFinite(Date.parse(answerable.challenge.expiresAt)));
  check('the pre-proof projection is not yet verified', answerable.access === 'locked' || answerable.access === 'empty');

  // ---- the deliberate locked read: a page is *refused* until the case is proved, and that refusal —
  // not a pre-proof transcript — is what this driver asserts before submitting anything. A lane of its
  // own declares the 403 in advance, so the record is compared against an expectation and never
  // against itself.
  const lockedLane = createObservingFetch({ expectedStatus: { read_messages: 403 } });
  const lockedClient = new sdk.ConversationsClient({
    baseUrl: APP_ORIGIN,
    token: BEARER,
    subject: SUBJECT,
    fetch: lockedLane.fetch,
  });
  let lockedRefusal = null;
  try {
    await lockedClient.listMessages({ conversationId, limit: 10 });
  } catch (error) {
    lockedRefusal = error;
  }
  check(
    'a page is refused while the case is unproved, with the lock code',
    lockedRefusal !== null && lockedRefusal.status === 403 && lockedRefusal.code === 'verification_required',
    `${lockedRefusal?.status ?? 0}:${lockedRefusal?.code ?? 'no_failure'}`,
  );
  check(
    'that refusal is one attributed read answer bearing a request id',
    lockedLane.records.length === 1
      && lockedLane.records[0].operation === 'read_messages'
      && typeof lockedRefusal?.requestId === 'string'
      && UUID.test(lockedRefusal.requestId),
    lockedLane.records.map((record) => `${record.method}:${record.operation}:${record.status}`).join(','),
  );

  // ---- one ordinary valid synthetic proof: its normal answer is dropped, the exact retry recovers.
  const proofLane = createObservingFetch({ dropOperation: 'verify' });
  const proofClient = new sdk.ConversationsClient({
    baseUrl: APP_ORIGIN,
    token: BEARER,
    subject: SUBJECT,
    fetch: proofLane.fetch,
  });
  let proofFailure = null;
  try {
    await proofClient.submitVerification({
      conversationId,
      challengeId: answerable.challenge.challengeId,
      submissionId: SUBMISSION,
      code: VERIFICATION_CODE,
    });
  } catch (error) {
    proofFailure = error;
  }
  const droppedProof = proofLane.takeDropped();
  check(
    'a dropped proof answer is a network failure with a possibly committed write',
    proofFailure !== null && proofFailure.name === 'ConversationsNetworkError' && proofFailure.commitUnknown === true,
    proofFailure?.name ?? 'no_failure',
  );
  check('the dropped proof answer had already served 200', droppedProof?.status === 200, `status=${droppedProof?.status ?? 'none'}`);

  const recovered = await proofClient.retryVerification({
    conversationId,
    challengeId: answerable.challenge.challengeId,
    submissionId: SUBMISSION,
  });
  check('the exact bodyless submission retry answers the same verdict', recovered.outcome === droppedProof?.body?.outcome);
  check('that verdict is a completed proof', recovered.outcome === 'verified', `outcome=${recovered.outcome}`);
  check(
    'the recovery is a second request, not the dropped answer',
    proofLane.records.length === 2 && proofLane.records[0].requestId !== proofLane.records[1].requestId,
    `requests=${proofLane.records.length}`,
  );
  check(
    'the proof lane is the submit and its own exact bodyless retry',
    proofLane.records.length === 2
      && proofLane.records[0].operation === 'verify'
      && proofLane.records[0].bodyless === false
      && proofLane.records[1].operation === 'verify_retry'
      && proofLane.records[1].bodyless === true,
    proofLane.records.map((record) => `${record.method}:${record.operation}:${record.bodyless}`).join(','),
  );

  // ---- the locked/verified projection the proof produces.
  const verified = await waitFor('the case authority to be proved', async () => {
    const state = await client.getConversation({ conversationId });
    return state.access === 'verified' ? state : null;
  });
  check('the verified conversation reports its committed state', verified.verificationState === 'verified');
  check('a proved projection no longer exposes a challenge', verified.challenge === null);
  check('a proved projection claims no transfer yet', verified.handoff === null);

  // ---- the first held turn's guarded final reply, awaited in addition to the stored prompt.
  const held = await waitFor('the held turn to be answered', async () => {
    const page = await client.listMessages({ conversationId, limit: 100 });
    const spoken = page.messages.filter((message) => message.role !== 'customer');
    return spoken.length >= 2 ? { page, spoken } : null;
  });
  const beforeSecond = held.page.messages;
  check('the first turn holds one admitted inbound', beforeSecond.filter((m) => m.role === 'customer').length === 1);
  check(
    'the stored prompt and the guarded final reply are two different messages',
    held.spoken.length >= 2 && held.spoken[0].messageId !== held.spoken.at(-1).messageId,
  );
  check(
    'the guarded final reply is not the prompt it follows',
    digest(held.spoken[0].text) !== digest(held.spoken.at(-1).text),
  );
  check(
    'every message the page reports is one of the three declared roles',
    beforeSecond.every((message) => ['customer', 'assistant', 'adviser'].includes(message.role)),
  );

  // ---- the protected page and its cursor: the continuation inherits the bound size.
  const firstPage = await client.listMessages({ conversationId, limit: 1 });
  check('a bounded first page answers exactly its bound', firstPage.messages.length === 1, `messages=${firstPage.messages.length}`);
  check('a bounded first page offers the continuation', typeof firstPage.nextCursor === 'string');
  const continuation = await client.listMessages({ conversationId, cursor: firstPage.nextCursor });
  check(
    'the continuation inherits the bound size it continues',
    continuation.messages.length === 1,
    `messages=${continuation.messages.length}`,
  );
  check(
    'the inherited page continues past the first one',
    continuation.messages[0]?.messageId !== firstPage.messages[0]?.messageId,
  );
  check(
    'the inherited page still reports what remains',
    beforeSecond.length > 2 ? typeof continuation.nextCursor === 'string' : continuation.nextCursor === null,
  );

  // ---- the second admitted message: its guarded reply is the request it decided.
  // No proof is reissued: this turn is the ordinary verified continuation of a proved case.
  const second = await client.sendMessage({ conversationId, clientMessageId: M2, text: M2_TEXT });
  check('the second message is admitted with its own receipt', second.status === 'accepted' && second.clientMessageId === M2);
  check('the second admission is a different message', second.messageId !== send.messageId);

  const requested = await waitFor('the second turn to be answered and its request queued', async () => {
    const state = await client.getConversation({ conversationId });
    if (state.handoff?.status !== 'requested') return null;
    const page = await client.listMessages({ conversationId, limit: 100 });
    const last = page.messages.at(-1);
    return last !== undefined && last.role !== 'customer' && digest(last.text) === digest(HANDOFF_REQUESTED_REPLY)
      ? { state, page }
      : null;
  });
  check('the second turn reads its own verified projection', requested.state.verificationState === 'verified');
  check('the second turn keeps the verified case authority', requested.state.access === 'verified');
  check('the advised request is in the queue, not claimed as a transfer', requested.state.handoff?.status === 'requested');
  check(
    'the guarded reply is the queue copy the row decided',
    digest(requested.page.messages.at(-1).text) === digest(HANDOFF_REQUESTED_REPLY),
    `reply_digest=${digest(requested.page.messages.at(-1).text)}`,
  );
  check(
    'the second turn added its inbound and its guarded reply',
    requested.page.messages.length === beforeSecond.length + 2,
    `messages=${requested.page.messages.length}`,
  );
  check(
    'the reply is the last thing said, after the customer turn it answers',
    requested.page.messages.at(-1).role !== 'customer' && requested.page.messages.at(-2).role === 'customer',
  );

  // ---- the explicit adviser request, replayed: the same status and no second queue item.
  const replayed = await client.requestHandoff({ conversationId });
  check('the explicit adviser request reads the request status', replayed.status === 'requested', `status=${replayed.status}`);
  const replayedAgain = await client.requestHandoff({ conversationId });
  check('the explicit adviser request is idempotent', replayedAgain.status === replayed.status);
  const afterReplay = await client.getConversation({ conversationId });
  check('the replayed request is the same one the turn wrote', afterReplay.handoff?.status === 'requested');
  check('the replayed request changed no verification state', afterReplay.verificationState === 'verified');

  // ---- an ordinary second subject of the same credential: the records are absent.
  // Its own lane, so the absence of a conversation is never confused with the answers of the subject
  // that owns it, and the three refusals are attributed and expected where they are made.
  const absenceLane = createObservingFetch({
    expectedStatus: { read: 404, read_messages: 404, handoff: 404 },
  });
  const otherClient = new sdk.ConversationsClient({
    baseUrl: APP_ORIGIN,
    token: BEARER,
    subject: OTHER_SUBJECT,
    fetch: absenceLane.fetch,
  });
  const absentErrors = [];
  for (const call of [
    () => otherClient.getConversation({ conversationId }),
    () => otherClient.listMessages({ conversationId, limit: 10 }),
    () => otherClient.requestHandoff({ conversationId }),
  ]) {
    try {
      await call();
      absentErrors.push(null);
    } catch (error) {
      absentErrors.push(error);
    }
  }
  check(
    'another subject sees no conversation of this one',
    absentErrors.every((error) => error !== null && error.status === 404 && error.code === 'not_found'),
    absentErrors.map((error) => `${error?.status ?? 'ok'}:${error?.code ?? 'none'}`).join(','),
  );
  check(
    'and every absence is a request-id-bearing answer',
    absentErrors.every((error) => typeof error?.requestId === 'string' && UUID.test(error.requestId)),
  );

  // ---- every answer the SDK read on the real wire carried the transport facts the contract fixes.
  // The three lanes are kept apart: the two ordinary ones owe the contract's success statuses, the
  // locked read owes the 403 it declared, and the second subject's three reads owe a 404 each. Every
  // record is attributed by the method and suffixes its own request carried, and compared against the
  // status its lane declared before the answer arrived.
  const successLane = [...startLane.records, ...proofLane.records];
  const refusalLane = [...lockedLane.records, ...absenceLane.records];
  const observedLane = [...successLane, ...refusalLane];
  const unnamed = observedLane.filter((record) => !Object.hasOwn(CONTRACT_STATUS, record.operation));
  check(
    'every request the SDK made names one of the eight declared operations',
    unnamed.length === 0,
    unnamed.map((record) => `${record.method}:${record.operation}`).join(','),
  );
  const anonymous = observedLane.filter(
    (record) => typeof record.requestId !== 'string' || !UUID.test(record.requestId),
  );
  check(
    'every answer the SDK read carries a canonical request id',
    anonymous.length === 0,
    `answers=${observedLane.length} failing=${anonymous.length}`,
  );
  const cacheable = observedLane.filter((record) => record.cacheControl !== 'no-store');
  check(
    'every answer the SDK read is never cached',
    cacheable.length === 0,
    `answers=${observedLane.length} failing=${cacheable.length}`,
  );
  const mistimed = successLane.filter((record) => record.status !== record.expected);
  check(
    'every answered operation reports the status its contract names',
    mistimed.length === 0,
    mistimed.map((record) => `${record.method}:${record.operation}:${record.status}:${record.expected}`).join(','),
  );
  const misrefused = refusalLane.filter((record) => record.status !== record.expected);
  check(
    'every refused read answers the status its own lane declared',
    misrefused.length === 0,
    misrefused.map((record) => `${record.method}:${record.operation}:${record.status}:${record.expected}`).join(','),
  );

  return { conversationId, beforeSecond, requested, verified, observedLane };
}


/** Phase: the routine wire failures, authorized, on the compiled listener. */
async function runWireChecks(client) {
  const authorized = {
    authorization: `Bearer ${BEARER}`,
    'x-teekirol-subject': SUBJECT,
  };
  const conversationId = client.conversationId;

  const valid = await httpJson(`${APP_ORIGIN}${BASE_PATH}/${conversationId}`, { headers: authorized });
  checkWire('an authorized read', valid, { status: 200, code: null });
  check('the authorized read reports the verified projection', valid.body?.access === 'verified');

  const media = await httpJson(`${APP_ORIGIN}${BASE_PATH}`, {
    method: 'POST',
    headers: { ...authorized, 'idempotency-key': randomUUID(), 'content-type': 'text/plain' },
    body: '{}',
  });
  checkWire('a wrong media type', media, { status: 415, code: 'unsupported_media_type' });

  const syntax = await httpJson(`${APP_ORIGIN}${BASE_PATH}`, {
    method: 'POST',
    headers: { ...authorized, 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
    body: '{"text":',
  });
  checkWire('a malformed JSON body', syntax, { status: 400, code: 'invalid_request' });

  const unknownField = await httpJson(`${APP_ORIGIN}${BASE_PATH}`, {
    method: 'POST',
    headers: { ...authorized, 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
    body: '{"limit":1}',
  });
  checkWire('an undeclared body field', unknownField, { status: 400, code: 'invalid_request' });

  const notBodyless = await httpJson(`${APP_ORIGIN}${BASE_PATH}/${conversationId}/messages/${M1}/retry`, {
    method: 'POST',
    headers: { ...authorized, 'content-type': 'application/json' },
    body: '{}',
  });
  checkWire('a body on a bodyless retry', notBodyless, { status: 400, code: 'invalid_request' });

  const unauthenticated = await httpJson(`${APP_ORIGIN}${BASE_PATH}/${conversationId}`, {
    headers: { 'x-teekirol-subject': SUBJECT },
  });
  checkWire('a request with no credential', unauthenticated, { status: 401, code: 'invalid_credential' });
  check('a refused credential carries the bare challenge', unauthenticated.headers.get('www-authenticate') === 'Bearer');

  // A path under the base path that is not one of the eight: the pre-parser adapter stamps this
  // request before any route decision, and the framework's router is what answers it, so what is
  // asserted is the transport half and the absence of any state.
  const unrouted = await httpJson(`${APP_ORIGIN}${BASE_PATH}/${conversationId}/transfers`, { headers: authorized });
  checkWire('a path outside the eight operations', unrouted, { status: 404, code: null });
  check(
    'a path outside the eight operations claims no conversation state',
    unrouted.body?.conversationId === undefined && unrouted.body?.access === undefined
      && unrouted.body?.verificationState === undefined,
  );

  const absent = await httpJson(`${APP_ORIGIN}${BASE_PATH}/${randomUUID()}`, { headers: authorized });
  checkWire('a conversation this caller never started', absent, { status: 404, code: 'not_found' });
  check('an absent conversation answers no state fields', absent.body?.error !== undefined && absent.body?.conversationId === undefined);
}

// ------------------------------------------------------------------------------------- lifecycle

/** Everything this run started, so a failure at any point still closes it. */
const started = { assistants: [], applications: [] };

/** Write the bounded observation file when a private root was named, and never create it here. */
function writeObservationFile(observation) {
  if (RETAINED_ROOT === null) return null;
  const path = join(RETAINED_ROOT, 'http-fixture-observation.json');
  writeFileSync(path, `${JSON.stringify(observation, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

async function main() {
  const sdk = await loadConsumerSdk();
  check('the consumer resolves the installed package inside its own node_modules', existsSync(CONSUMER_ENTRY));
  check('the installed package is the published client', typeof sdk.ConversationsClient === 'function');

  const pythonProbe = captureProcess({
    label: 'python-probe',
    command: PYTHON,
    args: ['-c', 'import uvicorn, fastapi'],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmpdir(), PYTHONDONTWRITEBYTECODE: '1' },
    cwd: AI_DIR,
  });
  const pythonExit = await pythonProbe.exited;
  check('the configured interpreter can run the assistant', pythonExit.code === 0, `code=${pythonExit.code ?? 'signal'}`);

  check('the application DSN and the provider ledger are two databases', APPLICATION.database !== LEDGER.database);
  await requireFreePorts();
  await requireFreshApplicationDatabase();
  await applyProviderLedgerDdl();

  // ---- a deterministic assistant with its held-reply fixture, on its own literal loopback port.
  const assistant = startAssistant({ label: 'assistant', port: AI_PORT, heldReply: true });
  started.assistants.push(assistant);
  await waitForHealth(assistant, AI_ORIGIN);
  check('the deterministic assistant answers health', true);

  // ---- phase 1: the flag-off process, health, the absent route and the real publication.
  const flagOff = await startApplication({ label: 'compiled-flag-off', env: appEnv({ flag: 'false' }) });
  await runFlagOff(flagOff);
  await stopProcess(flagOff);
  untrackApplication(flagOff);

  // ---- phase 2: offline provisioning from the private manifest.
  await runOfflineProvisioning();

  // ---- phase 3: two ordinary startup refusals.
  await runRefusals();

  // ---- phase 4: the enabled surface, its own fresh fixture directory and its readiness line.
  const flagOn = await startApplication({ label: 'compiled-flag-on', env: appEnv({ flag: 'true' }) });
  check(
    'the enabled surface reported its readiness line',
    flagOn.stdout.includes('conversations api: listening'),
    `stdout_digest=${digest(flagOn.stdout)}`,
  );

  // ---- phase 5: the journey over the installed SDK, across one restart of this process.
  // The journey restarts this process itself, so what it started is what the close has to stop.
  const journey = await runSdkJourney({ sdk, firstApplication: flagOn });
  untrackApplication(flagOn);

  // ---- phase 6: the routine wire behaviour, authorized, on the restarted listener.
  await runWireChecks(journey);

  // ---- phase 7: the read-only observation of what these requests wrote.
  const observation = await readObservation(journey.conversationId);
  if (observation === null) {
    check('the database this run wrote can be observed', false, 'observation_unavailable');
  } else {
    const roles = observation.transcript.map((row) => `${row.role}:${row.provenance}`).sort();
    check(
      'the transcript holds the two admitted inbounds',
      observation.transcript
        .filter((row) => row.provenance === 'receipt_linked_inbound')
        .reduce((total, row) => total + row.count, 0) === 2,
      roles.join(','),
    );
    check(
      'the transcript holds the issued prompt',
      observation.transcript.some((row) => row.provenance === 'issued_prompt' && row.count === 1),
      roles.join(','),
    );
    check(
      'the transcript holds both guarded replies',
      observation.transcript
        .filter((row) => row.provenance === 'model_reply')
        .reduce((total, row) => total + row.count, 0) === 2,
      roles.join(','),
    );
    check('the case holds exactly one adviser request', observation.handoffs === 1, `handoffs=${observation.handoffs}`);
    check('the first turn was released, so no turn row is pending', observation.pendingTurns === 0, `turns=${observation.pendingTurns}`);
    check('one Guardrails revision is in force', observation.guardrailsRevision >= 1, `revision=${observation.guardrailsRevision}`);
    check('this run wrote exactly one conversation', observation.conversations === 1, `conversations=${observation.conversations}`);

    const path = writeObservationFile({
      label: 'conversations-http-fixture',
      statuses: {
        flagOffRoute: 404,
        start: 201,
        send: 202,
        proof: 200,
        read: 200,
        handoff: 200,
      },
      digests: {
        conversation: digest(journey.conversationId),
        firstMessage: digest(journey.beforeSecond[0]?.messageId ?? ''),
        prompt: digest(journey.beforeSecond[1]?.messageId ?? ''),
        reply: digest(journey.requested.page.messages.at(-1)?.messageId ?? ''),
      },
      counts: {
        transcript: observation.transcript,
        handoffs: observation.handoffs,
        pendingTurns: observation.pendingTurns,
        conversations: observation.conversations,
        guardrailsRevision: observation.guardrailsRevision,
      },
    });
    console.log(
      path === null
        ? `observation  transcript=${roles.join('|')} handoffs=${observation.handoffs} turns=${observation.pendingTurns}`
        : `observation  written=true digest=${digest(readFileSync(path, 'utf8'))}`,
    );
  }
}

try {
  await main();
} catch (error) {
  failed += 1;
  // A wire refusal is reported by the contract's own code, and nothing else about it is printed.
  const code = typeof error?.code === 'string' ? error.code : (error?.name ?? 'error');
  const status = Number.isInteger(error?.status) ? ` status=${error.status}` : '';
  console.log(`FAIL  the journey stopped on an unexpected state (${safeDetail(`${code}${status}`)})`);
} finally {
  for (const application of started.applications) await stopProcess(application);
  for (const assistant of started.assistants) await stopProcess(assistant);
  // A private manifest is a credential-bearing file: it does not outlive the run that made it.
  rmSync(MANIFEST_PATH, { force: true });
  rmSync(RUN_ROOT, { recursive: true, force: true });
}

console.log(
  `http fixture acceptance: ${results.filter(Boolean).length}/${results.length} checks passed, ${failed} failed`,
);
process.exitCode = failed === 0 ? 0 : 1;
