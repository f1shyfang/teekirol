#!/usr/bin/env node
/**
 * Conversations mounted regressions: **one pre-activation terminal predecessor over the real listener**.
 *
 * This is one ordinary command of the mandatory `parser-and-contract` group in
 * `tests/acceptance/conversations/run.mjs`, on its own freshly provisioned application and provider
 * pair, and it is also selectable alone as that file's `prepared-recovery` subset. Running it never
 * makes an acceptance group pass: it is one ordinary local lane, not a group, and the group's chunked
 * boundary, duplicate-credential and scoped-audit-outage schedules stay unrun. What it covers is the
 * mounted half of one case — a conversation whose issuance ended before its first provider claim —
 * which the programmatic drivers can only observe from inside the process they compose.
 *
 * What one run proves, on one disposable migrated loopback database, its own ledger database, the
 * compiled listener and the installed client:
 *
 *   1. **The genuine predecessor is seeded, never written by hand.** The already trusted
 *      `retention-prepared-issuance-acceptance.mjs` runs its own `--step start`, `--step accept` and
 *      `--step prepare` children here, at one explicit clock instant in the recent past: it
 *      provisions the existing fixture principal and kid through the production provisioner, publishes
 *      the tenant's trusted Guardrails revision, starts one conversation, admits one fixed safe text
 *      (`202`) and lets the ordinary maintenance cadence prepare exactly one issuance intent. No SQL
 *      statement of this driver writes a row, and the preparation process composes no issuance
 *      lifecycle at all — so the row it leaves behind is a genuine `prepared` intent of generation 0
 *      with no contacting, activation, prompt or terminal instant, and the provider was not called.
 *   2. **The expiry is the runtime's own trusted decision, before any provider contact.** The anchor
 *      is chosen so that the intent's immutable deadline (the published challenge lifetime) has
 *      already passed when the compiled listener boots, and the 24-hour retention cutoff of its
 *      receipt is still hours ahead. Nothing is back-dated: the seed is an ordinary sequence of
 *      explicit clock instants, all of them before that cutoff and none of them supplied to a
 *      request. The listener is the normal compiled entry (`apps/api/dist/main.js`) started as its own
 *      process with `CONCIERGE_CONVERSATIONS_API_ENABLED` explicitly on, so its ordinary maintenance
 *      cadence claims the candidate, finds the deadline passed and terminates it as `expired` — with
 *      one opaque withdrawal — without ever contacting the provider.
 *   3. **The exact old `M` recovers first.** This surface answers an existing message id from its own
 *      durable row before any new turn is judged, so re-sending the exact old `M` with its exact text
 *      replays the original `202` receipt at its original instant, even though the challenge that
 *      admission prepared has ended.
 *   4. **`GET State` reads the terminal issuance the database holds.** The mounted read answers `200`
 *      with `access` `locked`, `verificationState` `expired`, and no challenge (`H`) and no retry
 *      submission (`S`) — the terminal row that expired before it activated, never a stale `issuing`.
 *   5. **Two fresh, distinct, valid `M`s are refused exactly as the contract says.** One travels
 *      through the **installed SDK** and one through **`curl`**, on the same authorized credential and
 *      the same conversation. Each answers the route-validated `409 verification_unavailable` for
 *      `sendMessage` — the status, every required header and the closed error envelope are the
 *      installed artifact's own declared answer, and the body's `requestId` is the header's — and each
 *      leaves exactly one owned refusal audit on this case under its own guard decision. Nothing is
 *      admitted beside them: no receipt, no spent message id, no occupied turn, no intent, no held
 *      handle, no verification record, no reservation and no operation.
 *   6. **The admission, the receipt and the intent are read twice, independently.** This driver reads
 *      the application's own rows through its own PostgreSQL connection before and after the mounted
 *      requests, and the fixture **provider's own ledger database** — a different database — through a
 *      second connection: one admission, the same accepted receipt, the same single terminal intent,
 *      and zero invocations and zero acceptances for this tenant, before and after.
 *
 * What this run does **not** cover is stated, never implied: the mandatory retention group's other
 * schedules (cleanup raced with a retry or a send, a held or large candidate matrix, a stale cursor or
 * alias after retirement), the 24-hour disposal itself, the proof race matrix, an `active` or
 * `contacting` intent at expiry, and every adversarial or cross-owner check. It claims nothing about
 * any acceptance group's standing.
 *
 * ## Prerequisites, exactly
 *
 * The lane needs a compiled tree, two disposable loopback databases, an installed external consumer,
 * the offline interpreter the assistant and the contract reader both use, and `curl`:
 *
 *   pnpm build                                     # the compiled listener and provisioner
 *   export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_prepared_mount
 *   export CONVERSATIONS_FIXTURE_LEDGER_DSN=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_prepared_mount_ledger
 *   pnpm db:migrate:deploy                         # this lane migrates nothing itself
 *   psql "$CONVERSATIONS_FIXTURE_LEDGER_DSN" -v ON_ERROR_STOP=1 \
 *     -f tests/acceptance/conversations/fixture-issuance-ledger.sql
 *
 *   export CONVERSATIONS_HTTP_PYTHON=/abs/python              # uvicorn, fastapi and PyYAML
 *   export CONVERSATIONS_HTTP_CONSUMER_DIR=/abs/consumer      # an installation of @teekirol/conversations
 *
 * The installation is resolved exactly as the mounted HTTP driver resolves it: the external project's
 * own `node_modules/@teekirol/conversations`, canonicalized and contained, then that package's own
 * `openapi/v1.yaml`, proved byte for byte the checked-in candidate. Every answer below is held
 * against **those** bytes, and the run prints the artifact's SHA-256 as evidence. The two databases
 * must be different databases of one literal numeric loopback address, the application database must
 * be freshly migrated and empty for this tenant, and it must carry the `ConversationHttpBudget`
 * migration — the compiled listener refuses to mount without it. The lane names two further ports,
 * `CONVERSATIONS_PREPARED_APP_PORT` (default `16482`) and `CONVERSATIONS_PREPARED_AI_PORT` (default
 * `16481`), and refuses a port that already answers rather than sharing a listener.
 *
 * An installed consumer is obtained with the repository's own offline helper, exactly as the other
 * mounted units do it (`bash offline-consumer.sh`), which needs `npm` and a standalone `tsc` that
 * resolves outside this checkout.
 *
 * Run it — no root script wraps this driver, so these are the whole command lines:
 *
 *   node --check tests/acceptance/conversations/http-prepared-recovery-acceptance.mjs   # syntax
 *
 *   node tests/acceptance/conversations/http-prepared-recovery-acceptance.mjs
 *
 * A reviewer's own independent counts beside it, on the same two databases:
 *
 *   psql "$DATABASE_URL" -At -c 'SELECT "state", "generation", "contactingAt", "activatedAt",
 *     "terminalAt", "expiresAt" FROM "ConversationIssuanceIntent"'
 *   psql "$DATABASE_URL" -At -c 'SELECT "state", "acceptedAt", "disposedAt" FROM "ConversationReceipt"'
 *   psql "$DATABASE_URL" -At -c 'SELECT "outcome", "winningRule", "occurredAt" FROM "GuardDecisionRecord"
 *     WHERE "stage" = '"'"'intake'"'"' ORDER BY "occurredAt"'
 *   psql "$CONVERSATIONS_FIXTURE_LEDGER_DSN" -At -c \
 *     'SELECT count(*) FROM conversations_fixture.issuance_invocation'
 *
 * Exit `0` means every assertion passed, `1` means one failed, and `2` means a precondition is
 * missing (a compiled artifact, a loopback DSN pair, the interpreter, the installation, `curl`, a
 * busy port or an unprepared database). No text, credential, DSN, key, handle or row value is
 * printed: reports carry counts, enum members, booleans, instants and short digests only.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { contractShapeIssues, declaredAnswer, requiredHeaderNames } from './lib/contract-answers.mjs';
import { readContractArtifact } from './lib/contract-artifact.mjs';
import {
  InstalledArtifactRefusal,
  resolveInstalledContractArtifact,
} from './lib/installed-artifact.mjs';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const API_DIR = join(ROOT, 'apps/api');
const AI_DIR = join(ROOT, 'apps/ai-service');
const CONVERSATIONS_DIR = join(ROOT, 'tests/acceptance/conversations');
const SEED_DRIVER = join(CONVERSATIONS_DIR, 'retention-prepared-issuance-acceptance.mjs');
const CANDIDATE_ARTIFACT = join(ROOT, 'packages/conversations/openapi/v1.yaml');
const apiRequire = createRequire(join(API_DIR, 'package.json'));

// ------------------------------------------------------------------- reporting and failures
const results = [];
let failed = 0;

function check(name, ok, detail = '') {
  results.push(Boolean(ok));
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === '' ? '' : `\n      ${detail}`}`);
}

/** A bounded, explicit note: what this run does not cover is stated, never implied. */
function note(name, detail = '') {
  console.log(`NOTE  ${name}${detail === '' ? '' : `\n      ${detail}`}`);
}

const fatal = (message) => {
  console.error(`mounted prepared recovery acceptance: ${message}`);
  process.exit(2);
};

/** A short digest of one bounded fact: enough to compare two reads, never the fact itself. */
function digest(value) {
  return createHash('sha256').update(`${value}`, 'utf8').digest('hex').slice(0, 12);
}

/** One bounded, redacted excerpt of a child's output, for a failure line only. */
function boundedOutput(output, status) {
  let text = `${output ?? ''}`.trim();
  if (text === '') return `status=${status}`;
  for (const pattern of [
    /postgres(?:ql)?:\/\/\S+/gi,
    /\b\w*(?:password|secret|token|key|dsn)\w*=\S+/gi,
    /\b[A-Za-z0-9+/=_-]{40,}\b/g,
  ]) {
    text = text.replace(pattern, '[redacted]');
  }
  const limit = 600;
  return text.length <= limit ? text : `…${text.slice(-limit)}`;
}

const isoOrNull = (value) =>
  value === null || value === undefined ? null : new Date(value).toISOString();

// ---------------------------------------------------------------------------------- artifacts

for (const [label, path] of [
  ['main', join(API_DIR, 'dist/main.js')],
  ['provision', join(API_DIR, 'dist/conversations/provision.js')],
  ['database-url', join(API_DIR, 'dist/conversations/database-url.js')],
]) {
  if (!existsSync(path)) fatal(`the compiled artifact ${label} is missing. Run \`pnpm build\` first.`);
}
if (!existsSync(SEED_DRIVER)) fatal('the trusted prepared-retention seed driver is missing from this checkout.');
if (!existsSync(CANDIDATE_ARTIFACT)) fatal('the checked-in Conversations OpenAPI artifact is missing from this checkout.');

/**
 * The shared loopback rule decides both connections before anything opens one.
 *
 * The application DSN is read through the *named* form of that rule, so the database it names comes
 * back with the URL and can be compared with the provider ledger's: two differently spelled
 * databases are one store, and this lane refuses that before a process starts rather than letting a
 * zero-provider claim rest on a ledger nobody wrote to.
 */
const { DATABASE_VARIABLE, checkLoopbackDatabaseUrlFor } = apiRequire(
  './dist/conversations/database-url.js',
);
const application = checkLoopbackDatabaseUrlFor(DATABASE_VARIABLE, process.env.DATABASE_URL ?? '');
if (!application.ok) fatal(application.issue);

/** The fixture provider's own ledger: a different database, checked before it is opened. */
const LEDGER_VARIABLE = 'CONVERSATIONS_FIXTURE_LEDGER_DSN';
const ledger = checkLoopbackDatabaseUrlFor(LEDGER_VARIABLE, process.env[LEDGER_VARIABLE] ?? '');
if (!ledger.ok) fatal(ledger.issue);
if (ledger.database === application.database) {
  fatal(`${LEDGER_VARIABLE} must name a database other than the application's: the fixture provider owns its own ledger.`);
}
const APPLICATION_URL = application.url;
const LEDGER_URL = ledger.url;

/**
 * Both databases have to be spelled by a literal numeric loopback address.
 *
 * The compiled listener's own boot refuses anything else, because it resolves nothing on its behalf.
 * Checking it here, before a process starts, is what turns that refusal into this lane's own
 * precondition report instead of a boot diagnostic.
 */
for (const [variable, url] of [
  ['DATABASE_URL', APPLICATION_URL],
  [LEDGER_VARIABLE, LEDGER_URL],
]) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    host = null;
  }
  if (host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') {
    fatal(`${variable} must name a literal numeric loopback address (127.0.0.1 or ::1).`);
  }
}

// ------------------------------------------------------------------------------- preconditions

const HOST = '127.0.0.1';
const HTTP_TIMEOUT_MS = 20_000;
const READY_TIMEOUT_MS = 120_000;
const POLL_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 500;
const CAPTURE_LIMIT = 8 * 1024;
const SEED_TIMEOUT_MS = 180_000;
const CURL_TIMEOUT_SECONDS = 20;
const CURL_CHILD_BOUND_MS = (CURL_TIMEOUT_SECONDS + 10) * 1_000;

/** One number in the port range, read from an optional variable and otherwise its documented default. */
function literalPort(variable, fallback) {
  const raw = process.env[variable]?.trim() ?? '';
  if (raw === '') return fallback;
  if (!/^[0-9]{1,5}$/u.test(raw)) fatal(`${variable} must be a decimal port number.`);
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) {
    fatal(`${variable} must be a port a process may bind.`);
  }
  return port;
}

/** One required variable, refused by name and never by value. */
function requiredVariable(variable) {
  const value = process.env[variable]?.trim() ?? '';
  if (value === '') fatal(`${variable} is required.`);
  return value;
}

const APP_PORT = literalPort('CONVERSATIONS_PREPARED_APP_PORT', 16482);
const AI_PORT = literalPort('CONVERSATIONS_PREPARED_AI_PORT', 16481);
if (APP_PORT === AI_PORT) fatal('CONVERSATIONS_PREPARED_APP_PORT and CONVERSATIONS_PREPARED_AI_PORT must differ.');
const APP_ORIGIN = `http://${HOST}:${APP_PORT}`;
const AI_ORIGIN = `http://${HOST}:${AI_PORT}`;
const BASE_PATH = '/v1/conversations';

/** The one interpreter this lane runs the assistant and the contract reader with. */
const PYTHON = requiredVariable('CONVERSATIONS_HTTP_PYTHON');
if (!existsSync(PYTHON)) fatal('CONVERSATIONS_HTTP_PYTHON must name an existing interpreter.');

/**
 * The external project's installation, and the contract that installation really ships.
 *
 * The shared matcher resolves the published package inside the consumer's own install, then reads
 * that package's own `openapi/v1.yaml`, and refuses anything but the checked-in candidate before a
 * single fact is taken from it. What every mounted answer below is held against is therefore the
 * artifact a partner's install carries, not this checkout's copy.
 */
const CONSUMER_DIR = requiredVariable('CONVERSATIONS_HTTP_CONSUMER_DIR');
const INSTALLATION = (() => {
  try {
    return resolveInstalledContractArtifact({
      consumerDir: CONSUMER_DIR,
      repositoryRoot: ROOT,
      candidatePath: CANDIDATE_ARTIFACT,
    });
  } catch (error) {
    if (error instanceof InstalledArtifactRefusal) {
      return fatal(`the external installation is refused (${error.code}): ${error.message}.`);
    }
    return fatal(`the external installation could not be resolved (${error?.code ?? error?.name ?? 'error'}).`);
  }
})();

// ----------------------------------------------------------------------------------- fixtures

/**
 * One synthetic tenant, identical to the trusted seed's.
 *
 * Every value is a literal or derived from one: the seed driver provisions exactly this company,
 * principal, endpoint and kid, and this lane authenticates against what it provisioned. The operator
 * token is the seed's own literal because the admission's witness key is derived from it, so a
 * different one would be a different witness domain.
 */
const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const ENDPOINT = 'local.fixture.v1';
const PRINCIPAL_ID = '6d2a4c3e-1f10-4b22-8333-944455566677';
const KID_ID = '7e3b5d4f-2a21-4c33-8444-a55566677788';
const START_KEY = '11111111-1111-4111-8111-111111111111';
/** The predecessor's own message id and body: the one admission the seed made. */
const OLD_CLIENT_MESSAGE_ID = '22222222-2222-4222-8222-222222222222';
const OLD_TEXT = 'Synthetic smoke message: I would like to move my appointment.';
/** Two fresh, distinct, valid message ids: neither was ever admitted under this conversation. */
const SDK_FRESH_MESSAGE_ID = '44444444-4444-4444-8444-444444444401';
const CURL_FRESH_MESSAGE_ID = '44444444-4444-4444-8444-444444444402';
const SDK_FRESH_TEXT = 'Synthetic mounted recovery: could I move my appointment to Friday?';
const CURL_FRESH_TEXT = 'Synthetic mounted recovery: I would still like a later time.';
/** The four approved wire scopes: the mounted surface's own boot requires all of them. */
const SCOPES = Object.freeze([
  'conversations:start',
  'conversations:send',
  'conversations:read',
  'conversations:verify',
]);
const SUBJECT = 'synthetic-subject-0001';
const OPERATOR_ACTOR_ID = 'eeeeeeee-0000-4000-8000-000000000001';
/** The seed's literal operator token: the witness key of the admission is derived from it. */
const OPERATOR_TOKEN = 'synthetic-smoke-operator-token-0001';

/** The policy lifetime the published guard revision implies, and the receipt's own 24 hours. */
const CHALLENGE_LIFETIME_MS = 900 * 1_000;
const REPLAY_MS = 24 * 60 * 60 * 1_000;
/**
 * How far in the recent past the seed's admission instant sits.
 *
 * The intent's deadline is the challenge lifetime after that instant, so twenty minutes puts the
 * deadline five minutes behind the listener's own wall clock while the receipt's 24-hour cutoff
 * stays hours ahead of it. Nothing is configured and nothing is supplied to a request: this is the
 * anchor of the seed's explicit clock, chosen once from the wall clock before any process starts.
 */
const RECENT_PAST_MS = 20 * 60_000;

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The seed's own key domains, reproduced here so this lane can hold the same credential. */
const keyMaterial = (label) =>
  createHash('sha256').update(`teekirol/synthetic/conversations/${label}`).digest().toString('base64url');
const KID_SECRET = keyMaterial('credential-secret/v1');
const BEARER = `tkc_${KID_ID}.${KID_SECRET}`;
const CREDENTIAL_KEYS = `v1=${keyMaterial('credential-keyring/v1')}`;
const SUBJECT_KEYS = `v1=${keyMaterial('subject-keyring/v1')}`;
/** The fixture provider's handle key and the attached read's cursor key: two independent domains. */
const HANDLE_KEY = keyMaterial('mounted-recovery-handle/v1');
const CURSOR_KEY = keyMaterial('mounted-recovery-cursor/v1');

/** The fixture material the compiled listener's composed stages require. */
const AI_SERVICE_TOKEN = `synthetic-mounted-assistant-${createHash('sha256')
  .update('teekirol/mounted-prepared-recovery/assistant-token/v1')
  .digest('hex')
  .slice(0, 32)}`;
const VERIFICATION_CODE = '246813';
const VERIFICATION_CONTACT = '+61412345678';

/** One private directory under this run's scratch root. */
const RUN_ROOT = mkdtempSync(join(tmpdir(), 'teekirol-mounted-prepared-recovery-'));

function privateDir(prefix) {
  const dir = mkdtempSync(join(RUN_ROOT, prefix));
  chmodSync(dir, 0o700);
  return dir;
}

// ------------------------------------------------------------------------------ child processes

/**
 * One bounded capture of a child's output: the tail is kept, nothing is ever printed raw.
 *
 * `input` is how a child that reads a request body receives it: the bytes travel over the child's
 * own stdin and are never an argument of the command that runs it.
 */
function captureProcess({ label, command, args, env, cwd, input = null }) {
  const child = spawn(command, args, { env, cwd, stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
  const state = { label, child, stdout: '', stderr: '', code: undefined, signal: undefined };
  const append = (text, into) => (into + text).slice(-CAPTURE_LIMIT);
  child.stdout?.on('data', (chunk) => {
    state.stdout = append(chunk.toString('utf8'), state.stdout);
  });
  child.stderr?.on('data', (chunk) => {
    state.stderr = append(chunk.toString('utf8'), state.stderr);
  });
  if (input !== null) child.stdin?.end(input);
  state.exited = new Promise((settle) => {
    child.once('exit', (code, signal) => {
      state.code = code;
      state.signal = signal;
      settle({ code, signal });
    });
  });
  return state;
}

/** One bounded delay this driver can cancel, so a guarded race never holds the event loop open. */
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

/** Wait for one loopback health answer, or refuse the boot with its bounded exit state. */
async function waitForHealth(state, origin) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    if (state.code !== undefined) {
      fatal(`${state.label} exited before it was ready (code=${state.code ?? 'signal'}): ${boundedOutput(state.stderr, state.code)}`);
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

// ------------------------------------------------------------------------------------- seeding

const SEED_REPORT = 'PREPARED_RETENTION_REPORT ';

/**
 * Run one of the trusted seed driver's own steps, in its own process, at one explicit instant.
 *
 * The environment is rebuilt for every child and inherits nothing of this process: the checked
 * application DSN, that child's clock, its own `TMPDIR`, the ceiling this lane provisioned and, after
 * the first step, the opaque conversation id. The ledger is not part of it — none of these steps
 * composes the provider's seams, which is why the intent they leave is still `prepared`.
 */
function runSeedStep(step, clock, conversationId = null) {
  const env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    TMPDIR: tmpdir(),
    DATABASE_URL: APPLICATION_URL,
    WORKER_CLOCK: clock,
    WORKER_SCOPE_CEILING: SCOPES.join(','),
  };
  if (conversationId !== null) env.WORKER_CONVERSATION_ID = conversationId;
  const state = captureProcess({
    label: `seed-${step}`,
    command: process.execPath,
    args: [SEED_DRIVER, '--step', step],
    env,
    cwd: ROOT,
  });
  return new Promise((settle) => {
    const bound = boundedDelay(SEED_TIMEOUT_MS);
    let settled = false;
    state.exited.then((exit) => {
      if (settled) return;
      settled = true;
      bound.clear();
      const line = state.stdout.split('\n').find((entry) => entry.startsWith(SEED_REPORT));
      if (exit.code !== 0 || line === undefined) {
        settle({
          ok: false,
          report: null,
          output: boundedOutput(`${state.stdout}${state.stderr}`, exit.code),
        });
        return;
      }
      settle({ ok: true, report: JSON.parse(line.slice(SEED_REPORT.length)), output: '' });
    });
    bound.promise.then(async (timedOut) => {
      if (timedOut === null || settled) return;
      settled = true;
      await stopProcess(state);
      settle({ ok: false, report: null, output: `the seed step ${step} did not settle within its bound` });
    });
  });
}

/**
 * The seed sequence: one conversation, one admitted message, one prepared intent — at one instant.
 *
 * Each step is a fresh process of the trusted driver, so the `prepared` row the last of them leaves
 * behind is exactly the row a process that stopped after preparation leaves.
 */
async function seedPredecessor(anchor) {
  const started = await runSeedStep('start', anchor);
  check('the seed start process completed and reported its step', started.ok, started.output);
  if (!started.ok) return null;
  const startedOutcome = started.report.started;
  check(
    'the seed provisioned this tenant through the production provisioner, published one Guardrails revision and started one canonical conversation at the anchor',
    started.report.clock === anchor &&
      started.report.provisioned === true &&
      started.report.guardPublished === 'published' &&
      Number.isInteger(started.report.guardRevision) &&
      started.report.challengeLifetimeSeconds * 1_000 === CHALLENGE_LIFETIME_MS &&
      startedOutcome?.ok === true &&
      startedOutcome.status === 201 &&
      startedOutcome.disposition === 'created' &&
      startedOutcome.createdAt === anchor &&
      CANONICAL_UUID.test(startedOutcome.conversationId ?? ''),
    JSON.stringify({ clock: started.report.clock, started: startedOutcome }),
  );
  const conversationId = startedOutcome?.conversationId ?? null;
  if (conversationId === null) return null;
  console.log(`synthetic C=${conversationId} anchor=${anchor}`);

  const accepted = await runSeedStep('accept', anchor, conversationId);
  check('the seed accept process completed and reported its step', accepted.ok, accepted.output);
  if (!accepted.ok) return null;
  check(
    'the seed admitted the fixed safe text as one pre-case 202 receipt at the anchor',
    accepted.report.clock === anchor &&
      accepted.report.accepted?.ok === true &&
      accepted.report.accepted.status === 202 &&
      accepted.report.accepted.receipt?.conversationId === conversationId &&
      accepted.report.accepted.receipt?.clientMessageId === OLD_CLIENT_MESSAGE_ID &&
      accepted.report.accepted.receipt?.status === 'accepted' &&
      accepted.report.accepted.receipt?.acceptedAt === anchor,
    JSON.stringify(accepted.report.accepted),
  );

  const prepared = await runSeedStep('prepare', anchor, conversationId);
  check('the seed prepare process completed and reported its step', prepared.ok, prepared.output);
  if (!prepared.ok) return null;
  check(
    'the ordinary cadence prepared exactly one intent and composed no issuance lifecycle, so the seed itself contacted no provider',
    prepared.report.clock === anchor &&
      prepared.report.errors === 0 &&
      prepared.report.work?.scanned === 1 &&
      prepared.report.work?.prepared === 1 &&
      prepared.report.work?.awaiting === 1 &&
      prepared.report.issuanceLifecycleComposed === false &&
      prepared.report.proofComposed === false,
    JSON.stringify({ work: prepared.report.work, lifecycle: prepared.report.issuanceLifecycleComposed }),
  );
  return { conversationId };
}

// ------------------------------------------------------------------------ independent readback

/**
 * The application's own facts, read with this driver's own PostgreSQL connection.
 *
 * Nothing here is the composition's opinion: the rows are read through the generated client this
 * driver opens itself, and every field is a count, an enum member, a boolean, an instant or a short
 * digest. The admission, the receipt, the intent and the case are read twice — before and after the
 * mounted requests — so "nothing else changed" is an equality of reads and not a claim.
 */
async function readApplicationFacts() {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: APPLICATION_URL });
  try {
    const conversations = await prisma.conversation.findMany({ where: { companyId: COMPANY_ID } });
    const conversation = conversations[0] ?? null;
    const receipts = await prisma.conversationReceipt.findMany({ where: { companyId: COMPANY_ID } });
    const receipt = receipts[0] ?? null;
    const intents = await prisma.conversationIssuanceIntent.findMany({ where: { companyId: COMPANY_ID } });
    const intent = intents[0] ?? null;
    const cases = await prisma.serviceCase.findMany({ where: { companyId: COMPANY_ID } });
    const serviceCase = cases[0] ?? null;
    const origin =
      serviceCase === null
        ? null
        : await prisma.caseOriginRecord.findUnique({
            where: { companyId_caseId: { companyId: COMPANY_ID, caseId: serviceCase.caseId } },
          });
    const withdrawals =
      serviceCase === null
        ? []
        : await prisma.auditEventRecord.findMany({
            where: { companyId: COMPANY_ID, caseId: serviceCase.caseId, kind: 'verification_withheld' },
            orderBy: [{ occurredAt: 'asc' }],
            select: { details: true, occurredAt: true },
          });
    // Every owned refusal this tenant's intake recorded, in the order it recorded them: a run that
    // wrote two has two, and neither can be picked to stand for both. The admission's own allow
    // decision is counted beside them, so the two lists can never be confused.
    const refusals = await prisma.guardDecisionRecord.findMany({
      where: { companyId: COMPANY_ID, stage: 'intake', outcome: 'block' },
      orderBy: [{ occurredAt: 'asc' }, { decisionId: 'asc' }],
      select: { stage: true, outcome: true, winningRule: true, caseId: true, occurredAt: true },
    });
    const intakeDecisionRows = await prisma.guardDecisionRecord.count({
      where: { companyId: COMPANY_ID, stage: 'intake' },
    });
    const checkpointRows =
      receipt?.checkpointId === null || receipt?.checkpointId === undefined
        ? null
        : await prisma.guardInboxCheckpoint.count({
            where: { companyId: COMPANY_ID, checkpointId: receipt.checkpointId },
          });
    const decision =
      receipt?.decisionId === null || receipt?.decisionId === undefined
        ? null
        : await prisma.guardDecisionRecord.findUnique({
            where: { companyId_decisionId: { companyId: COMPANY_ID, decisionId: receipt.decisionId } },
          });
    const intakeFingerprintRows =
      decision === null
        ? null
        : await prisma.guardReplayFingerprint.count({
            where: { companyId: COMPANY_ID, logicalRequestId: decision.logicalRequestId, stage: 'intake' },
          });
    return {
      conversationCount: conversations.length,
      conversation:
        conversation === null
          ? null
          : {
              createdAt: isoOrNull(conversation.createdAt),
              admissionCounter: conversation.admissionCounter.toString(),
              caseIdPresent: conversation.caseId !== null,
              caseIdMatches: conversation.caseId === serviceCase?.caseId,
              retiredAt: isoOrNull(conversation.retiredAt),
              startKeyMatches: conversation.startKey === START_KEY,
            },
      case: {
        count: cases.length,
        origin: origin?.origin ?? null,
        classification: origin?.classification ?? null,
        capability: origin?.capability ?? null,
        status: serviceCase?.status ?? null,
        ownerKind: serviceCase?.ownerKind ?? null,
      },
      receiptCount: receipts.length,
      receipt:
        receipt === null
          ? null
          : {
              state: receipt.state,
              acceptedAt: isoOrNull(receipt.acceptedAt),
              replayExpiresAt: isoOrNull(receipt.replayExpiresAt),
              disposedAt: isoOrNull(receipt.disposedAt),
              witnessDigestPresent: receipt.witnessDigest !== null,
              witnessKeyVersion: receipt.witnessKeyVersion,
              witnessExpiresAt: isoOrNull(receipt.witnessExpiresAt),
              checkpointIdPresent: receipt.checkpointId !== null,
              eligibleKidIdPresent: receipt.eligibleKidId !== null,
              admittingKidIdMatches: receipt.admittingKidId === KID_ID,
              admissionOrdinal:
                receipt.admissionOrdinal === null ? null : receipt.admissionOrdinal.toString(),
              messageIdDigest: receipt.messageId === null ? null : digest(receipt.messageId),
              clientMessageIdMatches: receipt.clientMessageId === OLD_CLIENT_MESSAGE_ID,
            },
      intentCount: intents.length,
      intent:
        intent === null
          ? null
          : {
              intentIdDigest: digest(intent.intentId),
              state: intent.state,
              generation: intent.generation,
              startedAt: isoOrNull(intent.startedAt),
              preparedAt: isoOrNull(intent.preparedAt),
              expiresAt: isoOrNull(intent.expiresAt),
              terminalAt: isoOrNull(intent.terminalAt),
              contactingAt: isoOrNull(intent.contactingAt),
              activatedAt: isoOrNull(intent.activatedAt),
              promptedAt: isoOrNull(intent.promptedAt),
              conversationIdMatches: intent.conversationId === conversation?.conversationId,
              clientMessageIdMatches: intent.clientMessageId === OLD_CLIENT_MESSAGE_ID,
              caseIdMatches: intent.caseId === serviceCase?.caseId,
              settingsRevision: intent.settingsRevision,
              attemptLimit: intent.attemptLimit,
              resourceType: intent.resourceType,
              action: intent.action,
            },
      checkpointRows,
      intakeFingerprintRows,
      turnCount: await prisma.conversationTurn.count({ where: { companyId: COMPANY_ID } }),
      receiptAuthorityCount: await prisma.conversationReceiptAuthority.count({
        where: { companyId: COMPANY_ID },
      }),
      caseMessageCount: await prisma.caseMessage.count({ where: { companyId: COMPANY_ID } }),
      operationCount: await prisma.operation.count({ where: { companyId: COMPANY_ID } }),
      handleRows:
        intent === null
          ? 0
          : await prisma.conversationIssuanceHandle.count({ where: { intentId: intent.intentId } }),
      verificationRows: await prisma.verificationRecord.count({ where: { companyId: COMPANY_ID } }),
      attemptReservationRows: await prisma.verificationAttemptReservation.count({
        where: { companyId: COMPANY_ID },
      }),
      continuationRows: await prisma.conversationContinuation.count({ where: { companyId: COMPANY_ID } }),
      completionRows: await prisma.conversationProofCompletion.count({ where: { companyId: COMPANY_ID } }),
      withdrawals: withdrawals.map((row) => ({
        terminal: row.details?.terminal ?? null,
        occurredAt: isoOrNull(row.occurredAt),
      })),
      intakeDecisionRows,
      refusals: refusals.map((row) => ({
        stage: row.stage,
        outcome: row.outcome,
        winningRule: row.winningRule,
        caseIdMatches: serviceCase !== null && row.caseId === serviceCase.caseId,
        occurredAt: isoOrNull(row.occurredAt),
      })),
      receiptsForFreshMessages: await prisma.conversationReceipt.count({
        where: {
          companyId: COMPANY_ID,
          clientMessageId: { in: [SDK_FRESH_MESSAGE_ID, CURL_FRESH_MESSAGE_ID] },
        },
      }),
      intentsForFreshMessages: await prisma.conversationIssuanceIntent.count({
        where: {
          companyId: COMPANY_ID,
          clientMessageId: { in: [SDK_FRESH_MESSAGE_ID, CURL_FRESH_MESSAGE_ID] },
        },
      }),
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/** The fixture provider's own ledger, counted for exactly this tenant on its own connection. */
async function readProviderLedger() {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: LEDGER_URL });
  try {
    const invocations = await prisma.$queryRaw`
      SELECT count(*)::int AS count FROM conversations_fixture.issuance_invocation
      WHERE company_id = ${COMPANY_ID}::uuid`;
    const acceptances = await prisma.$queryRaw`
      SELECT count(*)::int AS count FROM conversations_fixture.issuance_acceptance
      WHERE company_id = ${COMPANY_ID}::uuid`;
    return {
      invocations: invocations[0]?.count ?? 0,
      acceptances: acceptances[0]?.count ?? 0,
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/** The application database has to be this fixture's own, already migrated and empty one. */
async function requireFreshApplicationDatabase() {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const client = new PrismaClient({ datasourceUrl: APPLICATION_URL });
  try {
    const rows = await client.$queryRawUnsafe(
      'SELECT count(*)::int AS count FROM "ConversationKid" WHERE "companyId" = $1::uuid',
      COMPANY_ID,
    );
    if (Number(rows[0]?.count ?? 0) !== 0) {
      fatal('DATABASE_URL already holds a provisioned kid: run this lane against a fresh migrated database.');
    }
    const budget = await client.$queryRawUnsafe(`
      SELECT to_regclass('"ConversationHttpBudget"') IS NOT NULL AS "table",
             EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ConversationHttpBucketGroup') AS "group"`);
    if (budget[0]?.table !== true || budget[0]?.group !== true) {
      fatal('DATABASE_URL does not carry the Conversations HTTP budget migration: migrate it first.');
    }
  } catch {
    fatal('DATABASE_URL could not be read: it must be the migrated application database.');
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * The provider ledger's four tables, proved present on a read-only connection.
 *
 * The DDL is the operator's own setup step — `psql ... -f fixture-issuance-ledger.sql` — so this
 * driver applies no schema of its own and writes nothing to the ledger. A missing table is a
 * precondition, not a finding.
 */
async function requireProviderLedgerTables() {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const client = new PrismaClient({ datasourceUrl: LEDGER_URL });
  try {
    const rows = await client.$queryRawUnsafe(`
      SELECT to_regclass('conversations_fixture.issuance_invocation') IS NOT NULL AS "issuanceInvocation",
             to_regclass('conversations_fixture.issuance_acceptance') IS NOT NULL AS "issuanceAcceptance",
             to_regclass('conversations_fixture.proof_check_invocation') IS NOT NULL AS "proofInvocation",
             to_regclass('conversations_fixture.proof_check_result') IS NOT NULL AS "proofResult"`);
    const row = rows[0] ?? {};
    const present =
      row.issuanceInvocation === true &&
      row.issuanceAcceptance === true &&
      row.proofInvocation === true &&
      row.proofResult === true;
    if (!present) {
      fatal(`${LEDGER_VARIABLE} has no four fixture tables: apply fixture-issuance-ledger.sql with psql first.`);
    }
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/** Refuse a port that already answers: what this lane starts has to be its own listener. */
async function requireFreePorts() {
  for (const [label, port] of [
    ['application', APP_PORT],
    ['assistant', AI_PORT],
  ]) {
    let listening = false;
    try {
      await httpJson(`http://${HOST}:${port}/health`);
      listening = true;
    } catch {
      listening = false;
    }
    if (listening) fatal(`the ${label} port ${port} already answers: stop that process or name another port.`);
  }
}

// --------------------------------------------------------------------------------- the mount

/** The manifest the compiled listener re-reads: private, `0600`, inside this run's scratch root. */
const MANIFEST_PATH = join(privateDir('manifest-'), 'provisioning.json');

/**
 * The one manifest that describes what the seed provisioned.
 *
 * The compiled listener never provisions: it reads this explicit document, proves it names this
 * composition's company, endpoint and ceiling, and then proves a live kid for its exact principal.
 * The kid, its scopes and its secret are the seed's own — derived from the same fixed label the seed
 * derives them from — so the credential this lane presents is the one really in the database.
 */
function writeProvisioningManifest() {
  const document = {
    posture: 'local_fixture',
    principalId: PRINCIPAL_ID,
    companyId: COMPANY_ID,
    endpoint: ENDPOINT,
    scopeCeiling: [...SCOPES],
    kids: [{ kid: KID_ID, secret: KID_SECRET, scopes: [...SCOPES], expiresAt: null }],
  };
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(document, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  chmodSync(MANIFEST_PATH, 0o600);
  return statSync(MANIFEST_PATH).mode & 0o777;
}

/** The explicit environment of one deterministic assistant: no live setting is inherited. */
function assistantEnv() {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    TMPDIR: tmpdir(),
    PYTHONDONTWRITEBYTECODE: '1',
    TEEKIROL_AI_PROVIDER: 'deterministic',
    TEEKIROL_AI_HELD_REPLY_FIXTURE: 'true',
    TEEKIROL_AI_SERVICE_TOKEN: AI_SERVICE_TOKEN,
    TEEKIROL_AI_COMPANY_ID: COMPANY_ID,
  };
}

/**
 * The fixture configuration every compiled process of this run shares.
 *
 * The tenant, the endpoint, both keyrings, the operator token the witness key is derived from, the
 * ledger and the manifest are the values the seed used, so what the mounted surface answers is a
 * statement about the predecessor the seed committed rather than about a second fixture.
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
    CONCIERGE_OPERATOR_ID: OPERATOR_ACTOR_ID,
    CONCIERGE_OPERATOR_NAME: 'Synthetic mounted recovery operator',
    CONCIERGE_VERIFICATION_CODE: VERIFICATION_CODE,
    CONCIERGE_VERIFICATION_CONTACT: VERIFICATION_CONTACT,
    CONCIERGE_RECOVERY_INTERVAL_MS: '1000',
    DATABASE_URL: APPLICATION_URL,
    CONVERSATIONS_FIXTURE_LEDGER_DSN: LEDGER_URL,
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

/** One compiled process's explicit environment: its own private fixture directory, nothing inherited. */
function appEnv() {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    TMPDIR: tmpdir(),
    PORT: String(APP_PORT),
    CONCIERGE_FIXTURE_DIR: privateDir('fixture-'),
    CONCIERGE_CONVERSATIONS_API_ENABLED: 'true',
    ...conversationFixtureEnv(),
  };
}

// ------------------------------------------------------------------------ installed SDK answers

/**
 * One answer the installed SDK really received, recorded for the contract to judge.
 *
 * The observing Fetch addresses the one literal loopback origin this run checked and then hands the
 * request to the runtime's real native Fetch, so the wire is genuinely travelled. The lane declares
 * what each request owes *before* it is made, so an expectation is never read back off the answer it
 * judges.
 */
function createObservingLane(expected) {
  const records = [];
  const observing = async (input, init) => {
    const url = new URL(input);
    if (url.protocol !== 'http:' || url.hostname !== HOST || Number(url.port) !== APP_PORT) {
      throw new TypeError('the SDK addressed an origin outside the checked loopback surface');
    }
    const method = String(init?.method ?? 'GET').toUpperCase();
    const operation = method === 'GET' ? READ_OPERATION : method === 'POST' ? SEND_OPERATION : null;
    const response = await fetch(input, init);
    const text = await response.clone().text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    records.push({
      operation,
      method,
      status: response.status,
      expected: expected[records.length] ?? null,
      headers: response.headers,
      body,
    });
    return response;
  };
  return { fetch: observing, records };
}

/** Read one response header through either transport this lane uses. */
function headerReader(headers) {
  return (name) =>
    typeof headers.get === 'function' ? headers.get(name) : (headers[String(name).toLowerCase()] ?? null);
}

/**
 * The declared answer of one operation for one status, or for the status of one contract code.
 *
 * Statuses are never inferred here: the caller names the status a success lane expects or the code a
 * refusal exercises, and the artifact's own response for that operation is the whole expectation.
 */
function declaredFor(operation, { status = null, code = null } = {}) {
  return declaredAnswer(CONTRACT, operation, { status, code });
}

/** The published `operationId` of one method and its exact path suffixes, read from the artifact. */
function operationIdFor(method, suffixes) {
  for (const [operationId, declared] of Object.entries(CONTRACT.operations)) {
    if (declared.method !== method) continue;
    const segments = String(declared.path).split('/').slice(1);
    if (segments.length !== suffixes.length + 2) continue;
    if (segments[0] !== 'v1' || segments[1] !== 'conversations') continue;
    const named = suffixes.every((suffix, index) =>
      suffix === null ? /^\{[A-Za-z]+\}$/u.test(segments[index + 2]) : segments[index + 2] === suffix,
    );
    if (named) return operationId;
  }
  return null;
}

/**
 * One answer, held against the response its own operation declares for it.
 *
 * The status, every required header name and the body — its `$ref`s and `allOf` intersections
 * included — come from the installed artifact. Nothing here carries a table of its own.
 */
function checkDeclaredAnswer(label, answer, { operation, status = null, code = null, headers }) {
  const declared = declaredFor(operation, { status, code });
  if (declared === null) {
    check(`${label} names an answer the installed artifact declares for ${operation}`, false, String(status ?? code));
    return null;
  }
  const readHeader = headerReader(headers);
  check(
    `${label} answers the ${declared.status} ${operation} declares`,
    answer.status === declared.status,
    `status=${answer.status}`,
  );
  const missing = requiredHeaderNames(declared).filter((name) => (readHeader(name) ?? '') === '');
  check(`${label} carries every header ${operation} requires of that answer`, missing.length === 0, missing.join(','));
  const issues = declared.schema === null
    ? [`${operation} declares no body for its ${declared.status}`]
    : contractShapeIssues(CONTRACT, answer.body, declared.schema);
  check(`${label} answers exactly the body ${operation} declares`, issues.length === 0, issues.join(';'));
  return declared;
}

/** One success answer: the declared status and body, JSON, never cached, one canonical request id. */
function checkDeclaredSuccess(label, answer, { operation, headers }) {
  const declared = checkDeclaredAnswer(label, answer, {
    operation,
    status: CONTRACT.operations[operation]?.successStatus ?? null,
    headers,
  });
  if (declared === null) return;
  const readHeader = headerReader(headers);
  check(
    `${label} is JSON`,
    (readHeader('Content-Type') ?? '').startsWith('application/json'),
    readHeader('Content-Type') ?? 'absent',
  );
  check(`${label} is never cached`, readHeader('Cache-Control') === 'no-store', readHeader('Cache-Control') ?? 'absent');
  const requestId = readHeader('X-Request-Id');
  check(`${label} carries a canonical request id`, typeof requestId === 'string' && CANONICAL_UUID.test(requestId));
}

/** One refusal answer: the declared code, the canonical request id in both places, and no caching. */
function checkDeclaredRefusal(label, answer, { operation, code, headers }) {
  const declared = checkDeclaredAnswer(label, answer, { operation, code, headers });
  if (declared === null) return;
  const readHeader = headerReader(headers);
  check(
    `${label} answers the contract code ${code}`,
    answer.body?.error?.code === code,
    answer.body?.error?.code ?? 'no_body',
  );
  const requestId = readHeader('X-Request-Id');
  check(`${label} carries a canonical request id`, typeof requestId === 'string' && CANONICAL_UUID.test(requestId));
  check(`${label} repeats that exact request id in its envelope`, answer.body?.error?.requestId === requestId);
  check(`${label} is never cached`, readHeader('Cache-Control') === 'no-store', readHeader('Cache-Control') ?? 'absent');
  check(
    `${label} is JSON`,
    (readHeader('Content-Type') ?? '').startsWith('application/json'),
    readHeader('Content-Type') ?? 'absent',
  );
}

// -------------------------------------------------------------------------------- curl answers

/** One quoted `curl` configuration value, escaped as `curl` reads it back. */
function curlConfigValue(value) {
  return `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/** The last header block one `curl --dump-header` wrote, as lowercase names and their values. */
function curlAnswerHeaders(headerText) {
  const headers = {};
  for (const block of String(headerText).split(/\r?\n\r?\n/u)) {
    const lines = block.split(/\r?\n/u).filter((line) => line !== '');
    if (lines.length === 0 || !/^HTTP\//u.test(lines[0])) continue;
    for (const line of lines.slice(1)) {
      const colon = line.indexOf(':');
      if (colon === -1) continue;
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
  }
  return headers;
}

/**
 * One ordinary `curl` request to the loopback listener, as a child process of its own.
 *
 * The URL, the method and every header — the authorization included — live in a private `0600`
 * configuration file; the body travels over the child's stdin, named there as `@-`, so no text or
 * credential is ever an argument. The answer is written to private files this process reads back,
 * and the child is bounded twice: `--max-time` on the wire and a bound on the process itself.
 */
async function curlRequest({ label, method, path, headers = [], body = null }) {
  const dir = privateDir('curl-');
  const configPath = join(dir, 'request.conf');
  const headerPath = join(dir, 'answer.headers');
  const bodyPath = join(dir, 'answer.body');
  const config = [
    `url = ${curlConfigValue(`${APP_ORIGIN}${path}`)}`,
    `request = ${curlConfigValue(method)}`,
    ...headers.map(([name, value]) => `header = ${curlConfigValue(`${name}: ${value}`)}`),
    ...(body === null ? [] : ['data-binary = "@-"']),
  ];
  writeFileSync(configPath, `${config.join('\n')}\n`, { mode: 0o600 });
  chmodSync(configPath, 0o600);
  const state = captureProcess({
    label: `curl ${label}`,
    command: 'curl',
    args: [
      '--config', configPath,
      '--silent', '--show-error',
      '--max-time', String(CURL_TIMEOUT_SECONDS),
      '--dump-header', headerPath,
      '--output', bodyPath,
      '--write-out', '%{http_code}',
    ],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmpdir() },
    cwd: dir,
    input: body,
  });
  const bound = boundedDelay(CURL_CHILD_BOUND_MS);
  const exit = await Promise.race([state.exited, bound.promise]);
  bound.clear();
  if (exit === null) {
    await stopProcess(state);
    rmSync(dir, { recursive: true, force: true });
    return { label, ok: false, status: 0, headers: {}, text: '', body: undefined, exitCode: null };
  }
  let headerText = '';
  let text = '';
  try {
    headerText = readFileSync(headerPath, 'utf8');
  } catch {
    headerText = '';
  }
  try {
    text = readFileSync(bodyPath, 'utf8');
  } catch {
    text = '';
  }
  rmSync(dir, { recursive: true, force: true });
  const reported = String(state.stdout).trim();
  let parsed;
  try {
    parsed = text === '' ? undefined : JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return {
    label,
    ok: exit.code === 0,
    exitCode: exit.code,
    status: /^\d{3}$/u.test(reported) ? Number(reported) : 0,
    headers: curlAnswerHeaders(headerText),
    text,
    body: parsed,
  };
}

// ---------------------------------------------------------------------------------- lifecycle

/** Everything this run started, so a failure at any point still closes it. */
const started = { assistants: [], applications: [] };

// ------------------------------------------------------------------------------------- driver

/** The installed SDK, imported from the consumer's own resolution. */
async function loadConsumerSdk() {
  const sdk = await import(pathToFileURL(INSTALLATION.entry).href);
  if (typeof sdk.ConversationsClient !== 'function') {
    return fatal('the consumer install does not export ConversationsClient.');
  }
  return sdk;
}

/** The one authorized header set every ordinary request of this lane presents. */
const AUTHORIZED = Object.freeze({
  authorization: `Bearer ${BEARER}`,
  'x-teekirol-subject': SUBJECT,
});

async function drive() {
  // The contract first: what every mounted answer is held against has to be the installed artifact,
  // proved the checked-in candidate byte for byte, before a listener exists.
  check(
    'the contract this run holds is the installed artifact, not the checkout copy',
    INSTALLATION.artifactPath !== CANDIDATE_ARTIFACT &&
      INSTALLATION.digest === INSTALLATION.candidateDigest &&
      Object.keys(CONTRACT.operations).length > 0,
    `operations=${Object.keys(CONTRACT.operations).length}`,
  );
  console.log(
    `contract  installed=true bytes=${INSTALLATION.size} sha256=${INSTALLATION.digest} candidate_sha256=${INSTALLATION.candidateDigest}`,
  );
  check(
    'the artifact declares the read and send operations this lane routes to, by their own paths',
    typeof READ_OPERATION === 'string' && typeof SEND_OPERATION === 'string',
    `${READ_OPERATION ?? 'none'}/${SEND_OPERATION ?? 'none'}`,
  );
  if (READ_OPERATION === null || SEND_OPERATION === null) return;
  const declaredRefusal = declaredFor(SEND_OPERATION, { code: 'verification_unavailable' });
  check(
    'the artifact declares the 409 verification_unavailable this lane asserts, requiring both headers every answer carries',
    declaredRefusal !== null &&
      declaredRefusal.status === 409 &&
      requiredHeaderNames(declaredRefusal).includes('Cache-Control') &&
      requiredHeaderNames(declaredRefusal).includes('X-Request-Id'),
    declaredRefusal === null ? 'no_declared_answer' : requiredHeaderNames(declaredRefusal).join(','),
  );

  // The interpreter runs the assistant and loads the artifact: proved here, before any listener.
  const pythonProbe = captureProcess({
    label: 'python-probe',
    command: PYTHON,
    args: ['-c', 'import uvicorn, fastapi, yaml'],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmpdir(), PYTHONDONTWRITEBYTECODE: '1' },
    cwd: AI_DIR,
  });
  const pythonExit = await pythonProbe.exited;
  check(
    'the configured interpreter can run the assistant and read the artifact',
    pythonExit.code === 0,
    `code=${pythonExit.code ?? 'signal'}`,
  );

  const curlProbe = captureProcess({
    label: 'curl-probe',
    command: 'curl',
    args: ['--version'],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmpdir() },
    cwd: ROOT,
  });
  const curlExit = await curlProbe.exited;
  if (curlExit.code !== 0) fatal('curl is required by the wire lane of this driver and is not installed.');
  check('curl is installed for the wire lane', curlExit.code === 0);

  check('the application DSN and the provider ledger are two databases', application.database !== ledger.database);
  await requireFreePorts();
  await requireFreshApplicationDatabase();
  await requireProviderLedgerTables();

  // ---- the empty predecessor, then the genuine seed of one prepared intent in the recent past.
  const empty = await readApplicationFacts();
  check(
    'the migrated database is empty for this company before the first step',
    empty.conversationCount === 0 &&
      empty.receiptCount === 0 &&
      empty.intentCount === 0 &&
      empty.case.count === 0 &&
      empty.turnCount === 0 &&
      empty.operationCount === 0,
    JSON.stringify({
      conversations: empty.conversationCount,
      receipts: empty.receiptCount,
      intents: empty.intentCount,
      cases: empty.case.count,
    }),
  );
  if (empty.conversationCount !== 0 || empty.intentCount !== 0) return;
  const ledgerBefore = await readProviderLedger();
  check(
    'the fixture provider’s own ledger database holds no invocation and no acceptance for this tenant before the run',
    ledgerBefore.invocations === 0 && ledgerBefore.acceptances === 0,
    JSON.stringify(ledgerBefore),
  );

  const anchor = new Date(Math.floor((Date.now() - RECENT_PAST_MS) / 60_000) * 60_000).toISOString();
  const intentDeadline = new Date(Date.parse(anchor) + CHALLENGE_LIFETIME_MS).toISOString();
  const replayCutoff = new Date(Date.parse(anchor) + REPLAY_MS).toISOString();
  console.log(`anchor  ${JSON.stringify({ anchor, intentDeadline, replayCutoff })}`);
  const seeded = await seedPredecessor(anchor);
  if (seeded === null) return;
  const conversationId = seeded.conversationId;
  check(
    'the seed is anchored so its immutable intent deadline has already passed while its 24-hour cutoff is still ahead of the listener’s own wall clock',
    Date.parse(intentDeadline) < Date.now() && Date.parse(replayCutoff) > Date.now(),
    JSON.stringify({ anchor, intentDeadline, replayCutoff }),
  );

  const prepared = await readApplicationFacts();
  check(
    'the seed’s predecessor is one pre-case admission: one accepted receipt at the anchor with its witness and checkpoint, one occupied turn and one bound case',
    prepared.conversationCount === 1 &&
      prepared.conversation?.createdAt === anchor &&
      prepared.conversation?.admissionCounter === '1' &&
      prepared.conversation?.caseIdPresent === true &&
      prepared.conversation?.retiredAt === null &&
      prepared.receiptCount === 1 &&
      prepared.receipt?.state === 'accepted' &&
      prepared.receipt?.acceptedAt === anchor &&
      prepared.receipt?.replayExpiresAt === replayCutoff &&
      prepared.receipt?.disposedAt === null &&
      prepared.receipt?.witnessDigestPresent === true &&
      prepared.receipt?.checkpointIdPresent === true &&
      prepared.receipt?.clientMessageIdMatches === true &&
      prepared.checkpointRows === 1 &&
      prepared.intakeFingerprintRows !== null &&
      prepared.intakeFingerprintRows >= 1 &&
      prepared.turnCount === 1 &&
      prepared.case.count === 1 &&
      prepared.case.origin === 'conversations_v1' &&
      prepared.case.classification === 'proven' &&
      prepared.case.capability === 'read_and_handoff' &&
      prepared.case.ownerKind === 'automation',
    JSON.stringify({ conversation: prepared.conversation, receipt: prepared.receipt, case: prepared.case }),
  );
  check(
    'the prepared intent is the schema’s never-contacted shape: generation 0, no contacting, activation, prompt or terminal instant, and its deadline is the policy lifetime from the anchor',
    prepared.intentCount === 1 &&
      prepared.intent?.state === 'prepared' &&
      prepared.intent?.generation === 0 &&
      prepared.intent?.startedAt === anchor &&
      prepared.intent?.preparedAt === anchor &&
      prepared.intent?.expiresAt === intentDeadline &&
      prepared.intent?.terminalAt === null &&
      prepared.intent?.contactingAt === null &&
      prepared.intent?.activatedAt === null &&
      prepared.intent?.promptedAt === null &&
      prepared.intent?.conversationIdMatches === true &&
      prepared.intent?.clientMessageIdMatches === true &&
      prepared.intent?.caseIdMatches === true &&
      prepared.intent?.resourceType === 'booking' &&
      prepared.intent?.action === 'booking.update',
    JSON.stringify(prepared.intent),
  );
  check(
    'no provider path exists yet: no held handle, no verification record, no attempt reservation, no completion, no continuation, no operation and no audit of any kind',
    prepared.handleRows === 0 &&
      prepared.verificationRows === 0 &&
      prepared.attemptReservationRows === 0 &&
      prepared.completionRows === 0 &&
      prepared.continuationRows === 0 &&
      prepared.operationCount === 0 &&
      prepared.withdrawals.length === 0 &&
      prepared.refusals.length === 0,
    JSON.stringify({
      handles: prepared.handleRows,
      verifications: prepared.verificationRows,
      reservations: prepared.attemptReservationRows,
      completions: prepared.completionRows,
      withdrawals: prepared.withdrawals.length,
      refusals: prepared.refusals.length,
    }),
  );
  const preparedLedger = await readProviderLedger();
  check(
    'the fixture provider’s own ledger still holds no invocation and no acceptance for this tenant after the seed',
    preparedLedger.invocations === 0 && preparedLedger.acceptances === 0,
    JSON.stringify(preparedLedger),
  );

  // ---- the deterministic assistant the listener's readiness read requires, then the compiled
  // listener itself, as its own process, with the flag explicitly on.
  const mode = writeProvisioningManifest();
  check('the provisioning manifest the listener re-reads is private 0600', mode === 0o600, `mode=${mode.toString(8)}`);

  const assistant = captureProcess({
    label: 'assistant',
    command: PYTHON,
    args: ['-m', 'uvicorn', 'app.main:app', '--host', HOST, '--port', String(AI_PORT)],
    env: assistantEnv(),
    cwd: AI_DIR,
  });
  started.assistants.push(assistant);
  await waitForHealth(assistant, AI_ORIGIN);
  check('the deterministic assistant answers health', true);

  const mountedAt = Date.now();
  const app = captureProcess({
    label: 'compiled-flag-on',
    command: process.execPath,
    args: [join(API_DIR, 'dist/main.js')],
    env: appEnv(),
    cwd: ROOT,
  });
  started.applications.push(app);
  await waitForHealth(app, APP_ORIGIN);
  check(
    'the compiled listener reported the enabled surface’s readiness line with the flag explicitly on',
    app.stdout.includes('conversations api: listening'),
    `stdout_digest=${digest(app.stdout)}`,
  );

  // ---- the runtime's own trusted expiry, before any provider contact: the ordinary cadence claims
  // the candidate, finds its immutable deadline passed and terminates it as expired. The read is
  // bounded and every attempt is recorded, so a surface that never reaches the terminal state is
  // reported as this lane's failing observation rather than as a missing precondition.
  let terminalState = null;
  const stateDeadline = Date.now() + POLL_TIMEOUT_MS;
  for (;;) {
    const answer = await httpJson(`${APP_ORIGIN}${BASE_PATH}/${conversationId}`, { headers: AUTHORIZED }).catch(
      () => null,
    );
    if (answer !== null) {
      terminalState = answer;
      if (answer.status === 200 && answer.body?.verificationState === 'expired') break;
    }
    if (Date.now() >= stateDeadline) break;
    await new Promise((settle) => setTimeout(settle, POLL_INTERVAL_MS));
  }
  check(
    'the compiled listener’s own cadence ended the never-claimed intent as expired and no longer reports it as issuing',
    terminalState !== null &&
      terminalState.status === 200 &&
      terminalState.body?.access === 'locked' &&
      terminalState.body?.verificationState === 'expired' &&
      terminalState.body?.conversationId === conversationId,
    JSON.stringify({
      status: terminalState?.status ?? null,
      access: terminalState?.body?.access ?? null,
      verificationState: terminalState?.body?.verificationState ?? null,
    }),
  );
  if (terminalState === null || terminalState.body?.verificationState !== 'expired') return;

  const terminal = await readApplicationFacts();
  check(
    'the terminal intent is the schema’s never-contacted terminal shape: expired at or after its own deadline, generation 0, and no contacting, activation or prompt instant',
    terminal.intentCount === 1 &&
      terminal.intent?.state === 'expired' &&
      terminal.intent?.generation === 0 &&
      terminal.intent?.contactingAt === null &&
      terminal.intent?.activatedAt === null &&
      terminal.intent?.promptedAt === null &&
      terminal.intent?.terminalAt !== null &&
      Date.parse(terminal.intent?.terminalAt ?? '') >= Date.parse(intentDeadline) &&
      terminal.intent?.expiresAt === intentDeadline &&
      terminal.intent?.intentIdDigest === prepared.intent?.intentIdDigest,
    JSON.stringify(terminal.intent),
  );
  check(
    'the expiry wrote exactly one opaque withdrawal for this case and released the occupied turn, leaving the receipt itself unspent and recoverable',
    terminal.withdrawals.length === 1 &&
      terminal.withdrawals[0]?.terminal === 'expired' &&
      Date.parse(terminal.withdrawals[0]?.occurredAt ?? '') >= mountedAt &&
      terminal.turnCount === 0 &&
      terminal.receiptCount === 1 &&
      terminal.receipt?.state === 'accepted' &&
      terminal.receipt?.disposedAt === null &&
      terminal.receipt?.witnessDigestPresent === true &&
      terminal.receipt?.checkpointIdPresent === true &&
      terminal.checkpointRows === 1 &&
      terminal.intakeFingerprintRows === prepared.intakeFingerprintRows &&
      terminal.refusals.length === 0,
    JSON.stringify({
      withdrawals: terminal.withdrawals,
      turns: terminal.turnCount,
      receipt: terminal.receipt,
      refusals: terminal.refusals.length,
    }),
  );
  const terminalLedger = await readProviderLedger();
  check(
    'the expiry contacted no provider: the fixture provider’s own ledger still holds zero invocations and zero acceptances for this tenant',
    terminalLedger.invocations === 0 && terminalLedger.acceptances === 0,
    JSON.stringify(terminalLedger),
  );

  // ---- the installed SDK's own answers, on the same credential and the same conversation.
  const sdk = await loadConsumerSdk();
  check('the installed package is the published client', typeof sdk.ConversationsClient === 'function');
  const successStatus = {
    read: CONTRACT.operations[READ_OPERATION]?.successStatus ?? null,
    send: CONTRACT.operations[SEND_OPERATION]?.successStatus ?? null,
  };
  const sdkLane = createObservingLane([
    { operation: READ_OPERATION, status: successStatus.read, code: null },
    { operation: SEND_OPERATION, status: successStatus.send, code: null },
    { operation: SEND_OPERATION, status: 409, code: 'verification_unavailable' },
  ]);
  const client = new sdk.ConversationsClient({
    baseUrl: APP_ORIGIN,
    token: BEARER,
    subject: SUBJECT,
    fetch: sdkLane.fetch,
  });

  const state = await client.getConversation({ conversationId });
  const stateAnswer = sdkLane.records[0] ?? { status: 0, body: undefined, headers: new Headers() };
  checkDeclaredSuccess('the mounted State read', { status: stateAnswer.status, body: stateAnswer.body }, {
    operation: READ_OPERATION,
    headers: stateAnswer.headers,
  });
  check(
    'the mounted State read reports the terminal issuance the database holds: expired, no challenge to answer and no retry submission to present',
    state.conversationId === conversationId &&
      state.access === 'locked' &&
      state.verificationState === 'expired' &&
      state.challenge === null &&
      state.retrySubmissionId === null &&
      state.handoff === null,
    JSON.stringify({
      access: state.access,
      verificationState: state.verificationState,
      challenge: state.challenge === null ? 'none' : 'present',
      retrySubmissionId: state.retrySubmissionId === null ? 'none' : 'present',
    }),
  );

  const replayed = await client.sendMessage({
    conversationId,
    clientMessageId: OLD_CLIENT_MESSAGE_ID,
    text: OLD_TEXT,
  });
  const replayAnswer = sdkLane.records[1] ?? { status: 0, body: undefined, headers: new Headers() };
  checkDeclaredSuccess('the exact old M’s replay', { status: replayAnswer.status, body: replayAnswer.body }, {
    operation: SEND_OPERATION,
    headers: replayAnswer.headers,
  });
  check(
    'the exact old M recovers first, from its own row: the identical 202 receipt and message identity at its original instant, although the challenge that admission prepared has ended',
    replayed.conversationId === conversationId &&
      replayed.clientMessageId === OLD_CLIENT_MESSAGE_ID &&
      replayed.acceptedAt === anchor &&
      replayed.status === 'accepted' &&
      digest(replayed.messageId) === prepared.receipt?.messageIdDigest,
    JSON.stringify({ acceptedAt: replayed.acceptedAt, status: replayed.status }),
  );

  let sdkRefusal = null;
  try {
    await client.sendMessage({
      conversationId,
      clientMessageId: SDK_FRESH_MESSAGE_ID,
      text: SDK_FRESH_TEXT,
    });
  } catch (error) {
    sdkRefusal = error;
  }
  const sdkRefusalAnswer = sdkLane.records[2] ?? { status: 0, body: undefined, headers: new Headers() };
  check(
    'the installed SDK’s fresh valid M is refused as the contract’s 409 verification_unavailable',
    sdkRefusal !== null && sdkRefusal.status === 409 && sdkRefusal.code === 'verification_unavailable',
    `${sdkRefusal?.status ?? 0}:${sdkRefusal?.code ?? 'no_failure'}`,
  );
  checkDeclaredRefusal(
    'the installed SDK’s refusal',
    { status: sdkRefusalAnswer.status, body: sdkRefusalAnswer.body },
    { operation: SEND_OPERATION, code: 'verification_unavailable', headers: sdkRefusalAnswer.headers },
  );
  check(
    'that refusal is one attributed send answer bearing the request id its envelope repeats',
    sdkLane.records.length === 3 &&
      sdkLane.records[2].operation === SEND_OPERATION &&
      typeof sdkRefusal?.requestId === 'string' &&
      sdkRefusal.requestId === sdkRefusalAnswer.body?.error?.requestId,
    sdkLane.records.map((record) => `${record.method}:${record.operation}:${record.status}`).join(','),
  );
  check(
    'every answer this SDK lane received is the one it declared before the request was made',
    sdkLane.records.length === 3 &&
      sdkLane.records.every((record) => record.expected !== null && record.status === record.expected.status),
    sdkLane.records.map((record) => `${record.method}:${record.status}/${record.expected?.status ?? 'none'}`).join(','),
  );

  // ---- the same refusal over an ordinary `curl` shell, on a second fresh message id.
  const curlRefusal = await curlRequest({
    label: 'fresh-send',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/messages`,
    headers: [
      ['authorization', `Bearer ${BEARER}`],
      ['x-teekirol-subject', SUBJECT],
      ['content-type', 'application/json'],
    ],
    body: JSON.stringify({ clientMessageId: CURL_FRESH_MESSAGE_ID, text: CURL_FRESH_TEXT }),
  });
  check('an ordinary curl request reaches the compiled loopback listener', curlRefusal.ok, `exit=${curlRefusal.exitCode ?? 'none'}`);
  checkDeclaredRefusal('the curl refusal', curlRefusal, {
    operation: SEND_OPERATION,
    code: 'verification_unavailable',
    headers: curlRefusal.headers,
  });

  // ---- the independent readback after both refusals, and the provider's own ledger, separately.
  const after = await readApplicationFacts();
  check(
    'the two fresh deliveries admitted nothing: still one receipt, no receipt or intent of either fresh M, no occupied turn and the same admission ordinal',
    after.receiptCount === 1 &&
      after.receipt?.state === 'accepted' &&
      after.receipt?.messageIdDigest === terminal.receipt?.messageIdDigest &&
      after.receipt?.replayExpiresAt === terminal.receipt?.replayExpiresAt &&
      after.receiptsForFreshMessages === 0 &&
      after.intentsForFreshMessages === 0 &&
      after.intentCount === 1 &&
      after.turnCount === 0 &&
      after.conversation?.admissionCounter === '1' &&
      after.caseMessageCount === terminal.caseMessageCount,
    JSON.stringify({
      receipts: after.receiptCount,
      freshReceipts: after.receiptsForFreshMessages,
      freshIntents: after.intentsForFreshMessages,
      turns: after.turnCount,
      admissionCounter: after.conversation?.admissionCounter,
    }),
  );
  check(
    'each refusal left exactly one owned audit on this case: two intake blocks under the expired challenge, each at the listener’s own instant',
    after.refusals.length === 2 &&
      after.intakeDecisionRows === terminal.intakeDecisionRows + 2 &&
      after.refusals.every(
        (row) =>
          row.stage === 'intake' &&
          row.outcome === 'block' &&
          row.winningRule === 'challenge_expired' &&
          row.caseIdMatches === true &&
          Date.parse(row.occurredAt ?? '') >= mountedAt &&
          Date.parse(row.occurredAt ?? '') <= Date.now(),
      ),
    JSON.stringify({ refusals: after.refusals, rows: after.intakeDecisionRows }),
  );
  check(
    'nothing was issued, held, reserved or spent for the refusals: no handle, no verification record, no reservation, no completion, no operation and the same claim generation',
    after.handleRows === 0 &&
      after.verificationRows === 0 &&
      after.attemptReservationRows === 0 &&
      after.completionRows === 0 &&
      after.continuationRows === 0 &&
      after.operationCount === 0 &&
      after.intent?.generation === 0 &&
      after.intent?.state === 'expired',
    JSON.stringify({
      handles: after.handleRows,
      verifications: after.verificationRows,
      reservations: after.attemptReservationRows,
      completions: after.completionRows,
      operations: after.operationCount,
      intent: after.intent?.state,
    }),
  );
  check(
    'the admission itself is untouched: the same conversation, case, receipt, checkpoint, fingerprints, withdrawal and intent identity the terminal read recorded',
    after.conversationCount === 1 &&
      after.conversation?.retiredAt === null &&
      after.conversation?.startKeyMatches === true &&
      after.case.count === 1 &&
      after.case.origin === 'conversations_v1' &&
      after.checkpointRows === terminal.checkpointRows &&
      after.intakeFingerprintRows === terminal.intakeFingerprintRows &&
      after.receiptAuthorityCount === terminal.receiptAuthorityCount &&
      JSON.stringify(after.withdrawals) === JSON.stringify(terminal.withdrawals) &&
      after.intent?.intentIdDigest === terminal.intent?.intentIdDigest &&
      after.intent?.terminalAt === terminal.intent?.terminalAt &&
      after.intent?.terminalAt !== null &&
      after.intent?.expiresAt === intentDeadline,
    JSON.stringify({ conversation: after.conversation, withdrawals: after.withdrawals, intent: after.intent }),
  );
  const afterLedger = await readProviderLedger();
  check(
    'the whole run contacted no provider: the fixture provider’s own ledger holds zero invocations and zero acceptances for this tenant',
    afterLedger.invocations === 0 && afterLedger.acceptances === 0,
    JSON.stringify(afterLedger),
  );

  console.log(
    `\nmounted prepared recovery journey: C=${digest(conversationId)} anchor=${anchor} intentDeadline=${intentDeadline} replayCutoff=${replayCutoff} providerInvocations=0`,
  );
}

// ----------------------------------------------------------------------------- contract facts

/** The installed contract, loaded from the artifact the installation really ships. */
const CONTRACT = (() => {
  try {
    return readContractArtifact({ path: INSTALLATION.artifactPath, interpreter: PYTHON });
  } catch (error) {
    return fatal(`the installed artifact could not be read as the contract (${error?.code ?? error?.name ?? 'error'}).`);
  }
})();

/**
 * The two operations this lane routes to, named by the artifact rather than by a table here.
 *
 * `operationIdFor` matches the suffixes that follow `/v1/conversations`, so the conversation the
 * lane already holds is one parameter segment (`null`) on both paths: the State read is
 * `/v1/conversations/{conversationId}` and the send is
 * `/v1/conversations/{conversationId}/messages`.
 */
const READ_OPERATION = operationIdFor('GET', [null]);
const SEND_OPERATION = operationIdFor('POST', [null, 'messages']);

// -------------------------------------------------------------------------------------- entry

function reportOptionalEntry() {
  console.log('OPTIONAL_ENTRY  http-prepared-recovery-acceptance.mjs');
  console.log(
    'COVERAGE  one pre-activation terminal predecessor over the compiled mounted surface only; no acceptance group becomes passing and the mandatory retention schedules stay unrun',
  );
  note(
    'explicit optional mounted lane: one prepared-issuance predecessor, its trusted expiry and its mounted answers',
    'It is not wired into `pnpm test`, `tests/acceptance/run.mjs` or any CI gate. It claims nothing about the 24-hour disposal, a `contacting` or `active` intent at expiry, the proof race matrix, cleanup raced with a retry or a send, a held or large candidate matrix, a stale cursor or alias after retirement, or any adversarial or cross-owner check.',
  );
}

try {
  await drive();
} catch (error) {
  check(
    'the mounted prepared recovery lane completed',
    false,
    `an unexpected failure stopped the run (${error instanceof Error ? error.name : typeof error})`,
  );
} finally {
  for (const application_ of started.applications) await stopProcess(application_);
  for (const assistant of started.assistants) await stopProcess(assistant);
  // A private manifest is a credential-bearing file: it does not outlive the run that made it.
  rmSync(MANIFEST_PATH, { force: true });
  rmSync(RUN_ROOT, { recursive: true, force: true });
}

reportOptionalEntry();
console.log(
  `\nmounted prepared recovery acceptance: ${results.filter(Boolean).length}/${results.length} checks passed (optional entry; one mounted pre-activation terminal predecessor)`,
);
process.exitCode = failed === 0 ? 0 : 1;
