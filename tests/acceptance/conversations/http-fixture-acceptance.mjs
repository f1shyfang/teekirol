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
 *      interpreter can import its assistant service and its own PyYAML (the `yaml` the repository's
 *      `uvicorn[standard]` requirement supplies, which loads the checked-in contract), and both DSNs
 *      name a literal numeric loopback address and two different databases. The operator applies the
 *      provider ledger's own existing DDL (`fixture-issuance-ledger.sql`) with `psql` — see Setup —
 *      and this driver then only *reads* that ledger to prove its four tables are there, so it never
 *      grows a second schema path. The application database is the operator's already migrated one.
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
 *      - the durable initial send, whose own 202 is *dropped* on a lane of its own: no caller there
 *        ever re-sends its text,
 *      - a restart of the compiled process while the admitted turn's pending work is still running,
 *        the exact bodyless receipt retry across that restart (the only recovery, which answers the
 *        same receipt) and the challenge polled afterwards on the restarted process,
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
 *   8. The same surface over ordinary `curl`, on the restarted listener: a second conversation of this
 *      same tenant, credential and subject — with its own caller-chosen start key, message and
 *      submission identities, so nothing of the SDK lane is overwritten — walks start and its
 *      identical replay, send, the exact zero-byte retry, State, the state-dependent page refusal
 *      before the proof, an ordinary correct proof and its exact zero-byte retry, the verified State
 *      and page, and the explicit adviser request with its idempotent replay. Each child `curl` reads
 *      its authorization header from a private `0600` config file and its body bytes from stdin, so
 *      no secret, proof or sent text is ever an argument or an output line. Every answer's status,
 *      declared headers, DTO names, allowed values and error envelope are compared with the checked-in
 *      `packages/conversations/openapi/v1.yaml`, which that same interpreter loads through PyYAML's
 *      safe loader in `lib/contract-artifact.mjs`; the routine refusals that lane also makes are the
 *      missing credential with its Bearer challenge, an insufficient scope, an absent subject, a
 *      wrong media type, malformed JSON, an undeclared field, a body on a bodyless request and an
 *      absent conversation.
 *   9. A read-only observation of the database this run wrote, so a coordinator has independent
 *      counts (transcript roles and provenance, the case's adviser request, the released turn). When a
 *      private retained root is named, the fixture provider's own booking ledger is pointed at a file
 *      in that root and its absence is reported as the truthful record that this run realized no
 *      booking write.
 *
 * Setup, with the repository's own commands. The operator provisions one dedicated, migrated
 * application database and one empty provider ledger database, applies the provider's own ledger DDL
 * to the second with `psql`, installs the packed SDK into an external project, and points the driver
 * at a Python environment that can run the assistant:
 *
 *   pnpm build
 *   DATABASE_URL=postgresql://...@127.0.0.1:5432/teekirol_conversations_http \
 *     pnpm db:migrate:deploy
 *   psql "postgresql://...@127.0.0.1:5432/teekirol_provider" -v ON_ERROR_STOP=1 \
 *     -f tests/acceptance/conversations/fixture-issuance-ledger.sql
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
 * That interpreter is the one `apps/ai-service/requirements.txt` describes — `uvicorn[standard]`,
 * `fastapi` and the PyYAML (`yaml`) it supplies — so one environment both runs the assistant and
 * loads the contract.
 *
 * Documented knobs, all optional except the four above:
 *
 *   CONVERSATIONS_HTTP_APP_PORT        the compiled application's literal loopback port (16472)
 *   CONVERSATIONS_HTTP_AI_PORT         the assistant's literal loopback port (16471)
 *   CONVERSATIONS_HTTP_FIXTURE_ROOT    an existing private directory to keep this run's bounded
 *                                      observation file in, and the named booking ledger the fixture
 *                                      provider is pointed at; it is never created or emptied here
 *
 * A third loopback port is chosen by this file for the refusal's assistant origin, and it is never
 * either of the two above: the refused boot must reach an assistant of its own, not a listener this
 * run already answers on.
 *
 * Everything else is fixed by this file: one synthetic tenant, one principal and its two kids (one
 * carrying the whole scope ceiling, one read-only so an insufficient scope is a real refusal of this
 * surface), one operator session, one company GoKeyring set and one provider ledger, identical
 * across the restart. The bearer secrets, the operator and service tokens and the verification code
 * are generated per run, travel only in child environments, request headers, a private `0600` curl
 * config file and a child's stdin, and are never a command-line argument, a URL or an output line.
 * Requests are addressed only to the literal loopback port this file checked; the SDK is given an
 * observing Fetch that refuses any other origin and hands every request to the real native Fetch,
 * and every `curl` child is a separate process bounded in time.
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

import { readContractArtifact } from './lib/contract-artifact.mjs';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const API_DIR = join(ROOT, 'apps/api');
const AI_DIR = join(ROOT, 'apps/ai-service');
const LEDGER_DDL = join(ROOT, 'tests/acceptance/conversations/fixture-issuance-ledger.sql');
const CONTRACT_ARTIFACT = join(ROOT, 'packages/conversations/openapi/v1.yaml');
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
/**
 * A second kid of the same principal, granted this surface's read scope only.
 *
 * A scope refusal has to be the surface's own `403 insufficient_scope`, so it is made with a real
 * credential of this fixture that genuinely lacks the scope: this kid is provisioned from the same
 * offline manifest and can never pass a start, send, proof or handoff route scope.
 */
const READ_ONLY_KID_ID = '8f4c6e5a-3b32-4d44-9555-b66677788899';
const READ_ONLY_SCOPES = ['conversations:read'];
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

/**
 * The caller-chosen identities of the separate `curl` lane.
 *
 * The lane is a second conversation of this same tenant, credential and subject — one the operator's
 * own shell would start — so it carries identities of its own and can never replay, retry or prove
 * anything of the SDK lane above.
 */
const CURL_START_KEY = '55555555-5555-4555-8555-555555555555';
const CURL_MESSAGE = '66666666-6666-4666-8666-666666666666';
const CURL_SUBMISSION = '77777777-7777-4777-8777-777777777777';

// ------------------------------------------------------------------------------ run configuration

const HOST = '127.0.0.1';
const HTTP_TIMEOUT_MS = 20_000;
const READY_TIMEOUT_MS = 120_000;
const POLL_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 500;
const CAPTURE_LIMIT = 8 * 1024;

/** One `curl` child's bound on the wire, and the bound on the child itself, which is longer. */
const CURL_TIMEOUT_SECONDS = 20;
const CURL_CHILD_BOUND_MS = (CURL_TIMEOUT_SECONDS + 10) * 1_000;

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
const READ_ONLY_KID_SECRET = randomBytes(32).toString('base64url');
const OPERATOR_TOKEN = `synthetic-http-operator-${randomBytes(16).toString('hex')}`;
const AI_SERVICE_TOKEN = `synthetic-http-assistant-${randomBytes(16).toString('hex')}`;
const VERIFICATION_CODE = String(100_000 + (randomBytes(4).readUInt32BE(0) % 900_000));
const BEARER = `tkc_${KID_ID}.${KID_SECRET}`;
const READ_ONLY_BEARER = `tkc_${READ_ONLY_KID_ID}.${READ_ONLY_KID_SECRET}`;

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

/**
 * The name of the fixture provider's own booking ledger inside a retained root.
 *
 * The composed application already reads `CONCIERGE_BOOKING_FIXTURE_FILE`, and its default lives in
 * the per-process `CONCIERGE_FIXTURE_DIR` this run deletes. When an operator names a private retained
 * root, that root is where the ledger belongs: it is outside the transient credential scratch, so a
 * coordinator can read the realized booking effects after both journeys.
 */
const BOOKING_FIXTURE_NAME = 'booking-fixture.json';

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
if (!existsSync(CONTRACT_ARTIFACT)) fatal('the checked-in Conversations OpenAPI artifact is missing from this checkout.');

/**
 * The interpreter this run's assistant is started with, and the one that loads the artifact below.
 *
 * It is required here, before the contract, because the same interpreter does both: its own PyYAML
 * (supplied by the repository's `uvicorn[standard]` requirement) loads the checked-in artifact, so
 * no YAML grammar is carried in this driver.
 */
const PYTHON = requiredVariable('CONVERSATIONS_HTTP_PYTHON');
if (!existsSync(PYTHON)) fatal('CONVERSATIONS_HTTP_PYTHON must name an existing interpreter.');

/**
 * The contract this run holds its own answers against, read once before anything starts.
 *
 * The facts come from the checked-in artifact (`packages/conversations/openapi/v1.yaml`), loaded by
 * the configured interpreter's own safe YAML loader, so the expected statuses, response header
 * names, DTO names and allowed values are the published ones rather than a second table kept beside
 * them. A loader that cannot place the artifact refuses here: a parity check against a half-read
 * contract would only prove itself.
 */
const CONTRACT = (() => {
  try {
    return readContractArtifact({ path: CONTRACT_ARTIFACT, interpreter: PYTHON });
  } catch {
    return fatal('the checked-in Conversations OpenAPI artifact could not be read by CONVERSATIONS_HTTP_PYTHON.');
  }
})();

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

/**
 * The provider ledger's four tables, proved present on a read-only connection.
 *
 * The DDL itself is the operator's own setup step — `psql ... -f fixture-issuance-ledger.sql`, which
 * that file documents — so this driver applies no schema of its own, splits no SQL and writes
 * nothing to the ledger. What it does is what an operator can check afterwards: the four tables the
 * fixture provider writes into are there in *this* database, before anything of this run is asked of
 * it. A missing table is a precondition, not a finding.
 */
async function requireProviderLedgerTables() {
  const client = new PrismaClient({ datasourceUrl: LEDGER.url });
  try {
    const rows = await client.$queryRawUnsafe(`
      SELECT to_regclass('conversations_fixture.issuance_invocation') IS NOT NULL AS "issuanceInvocation",
             to_regclass('conversations_fixture.issuance_acceptance') IS NOT NULL AS "issuanceAcceptance",
             to_regclass('conversations_fixture.proof_check_invocation') IS NOT NULL AS "proofInvocation",
             to_regclass('conversations_fixture.proof_check_result') IS NOT NULL AS "proofResult"
    `);
    const row = rows[0] ?? {};
    const present = row.issuanceInvocation === true && row.issuanceAcceptance === true
      && row.proofInvocation === true && row.proofResult === true;
    if (!present) {
      fatal('the provider ledger DSN has no four fixture tables: apply fixture-issuance-ledger.sql with psql first.');
    }
    check('the provider ledger carries its own four tables, read only', present);
  } catch {
    fatal('the provider ledger DSN could not be read: it must be the dedicated, empty ledger database.');
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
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
    // The provider's own booking ledger is named only when a private root is retained, and this file
    // never creates it: an absent ledger is the truthful record that this run realized no booking
    // write, and a present one is the fixture's own evidence a coordinator reads afterwards.
    ...(RETAINED_ROOT === null ? {} : { CONCIERGE_BOOKING_FIXTURE_FILE: join(RETAINED_ROOT, BOOKING_FIXTURE_NAME) }),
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
    kids: [
      { kid: KID_ID, secret: KID_SECRET, scopes: SCOPES, expiresAt: null },
      // The read-only kid exists so an insufficient scope is a refusal of this surface with a real
      // credential of this fixture, not a claim about one.
      { kid: READ_ONLY_KID_ID, secret: READ_ONLY_KID_SECRET, scopes: READ_ONLY_SCOPES, expiresAt: null },
    ],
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
  const leaked = [KID_SECRET, READ_ONLY_KID_SECRET, VERIFICATION_CODE, OPERATOR_TOKEN, AI_SERVICE_TOKEN, 'postgresql://']
    .filter((value) => state.stdout.includes(value) || state.stderr.includes(value));
  check('offline provisioning prints no secret, code or DSN', leaked.length === 0, `leaks=${leaked.length}`);
  check(
    'offline provisioning reports both manifest kids',
    state.stdout.includes(`kid=${KID_ID}`) && state.stdout.includes(`kid=${READ_ONLY_KID_ID}`),
    `stdout_digest=${digest(state.stdout)}`,
  );
}

// ------------------------------------------------------------------------------- wire assertions

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * One v1 answer from this driver's own Fetch, judged by the response its own operation declares.
 *
 * `status` names the success a lane expects, `code` the refusal it exercises; the artifact answers
 * which status, which required headers and which body that is. The transport facts every answer of
 * this surface carries are asserted beside them.
 */
function checkWire(label, answer, { operation, status = null, code = null }) {
  const declared = checkDeclaredAnswer(label, answer, {
    operation,
    status,
    code,
    readHeader: (name) => answer.headers.get(name),
  });
  if (declared === null) return;
  const requestId = answer.headers.get('x-request-id');
  check(`${label} carries a canonical request id`, requestId !== null && UUID.test(requestId));
  check(`${label} is never cached`, answer.headers.get('cache-control') === 'no-store');
  check(`${label} is JSON`, (answer.headers.get('content-type') ?? '').startsWith('application/json'));
  if (code !== null) {
    check(`${label} answers the contract code ${code}`, answer.body?.error?.code === code, answer.body?.error?.code ?? 'no_body');
    check(`${label} repeats that request id in its envelope`, answer.body?.error?.requestId === requestId);
  }
}

/**
 * One answer that is not one of the eight operations at all, so no operation contract applies.
 *
 * A path under the base path that the surface does not route on is answered by the framework's own
 * router, past the closed table. What is asserted is the transport half — status, request id, no
 * caching, JSON — and the caller adds that the answer claims no conversation state.
 */
function checkUnrouted(label, answer) {
  check(`${label} answers 404`, answer.status === 404, `status=${answer.status}`);
  const requestId = answer.headers.get('x-request-id');
  check(`${label} carries a canonical request id`, requestId !== null && UUID.test(requestId));
  check(`${label} is never cached`, answer.headers.get('cache-control') === 'no-store');
  check(`${label} is JSON`, (answer.headers.get('content-type') ?? '').startsWith('application/json'));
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

// ---------------------------------------------------------------------- cursor query components

/** The bytes one component leaves unescaped: ASCII unreserved only. */
const UNRESERVED_COMPONENT = /^[A-Za-z0-9._~-]$/u;

/** One `%`-escape of the query component grammar. */
const HEX_ESCAPE = /^[0-9A-Fa-f]{2}$/u;

/** The UTF-8 bytes of one Unicode scalar value. */
function utf8ScalarBytes(code) {
  if (code < 0x80) return [code];
  if (code < 0x800) return [0xc0 | (code >> 6), 0x80 | (code & 0x3f)];
  if (code < 0x10000) return [0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f)];
  return [0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f)];
}

/**
 * One escape run's strict UTF-8 decoding, or null when the bytes are not one scalar sequence.
 *
 * Overlong forms, surrogate code points and code points above U+10FFFF are refused, so an escape is
 * never replaced rather than read, and a string a second decode would change can never pass here.
 */
function decodeUtf8Scalars(bytes) {
  let out = '';
  let index = 0;
  while (index < bytes.length) {
    const lead = bytes[index];
    let width;
    let code;
    if (lead < 0x80) {
      width = 1;
      code = lead;
    } else if (lead >= 0xc2 && lead <= 0xdf) {
      width = 2;
      code = lead & 0x1f;
    } else if (lead >= 0xe0 && lead <= 0xef) {
      width = 3;
      code = lead & 0x0f;
    } else if (lead >= 0xf0 && lead <= 0xf4) {
      width = 4;
      code = lead & 0x07;
    } else {
      return null;
    }
    if (index + width > bytes.length) return null;
    for (let offset = 1; offset < width; offset += 1) {
      const next = bytes[index + offset];
      if (next === undefined || next < 0x80 || next > 0xbf) return null;
      code = (code << 6) | (next & 0x3f);
    }
    if (width === 3 && (code < 0x800 || (code >= 0xd800 && code <= 0xdfff))) return null;
    if (width === 4 && (code < 0x10000 || code > 0x10ffff)) return null;
    out += String.fromCodePoint(code);
    index += width;
  }
  return out;
}

/**
 * The query-component grammar this driver reads, spelled here rather than borrowed.
 *
 * It is deliberately independent of both clients and of the surface's own module: exactly one
 * percent-decode, every escape a two-digit hexadecimal UTF-8 byte, and `+` the literal character it
 * is. This surface declares no form encoding, so translating a plus into a space would change a
 * cursor's alphabet; a truncated, non-hexadecimal or non-UTF-8 escape is refused, never replaced.
 */
function parseQueryComponent(raw) {
  if (typeof raw !== 'string') return null;
  let out = '';
  let index = 0;
  while (index < raw.length) {
    const character = raw[index];
    if (character !== '%') {
      out += character;
      index += 1;
      continue;
    }
    const bytes = [];
    while (raw[index] === '%') {
      const escape = raw.slice(index + 1, index + 3);
      if (!HEX_ESCAPE.test(escape)) return null;
      bytes.push(Number.parseInt(escape, 16));
      index += 3;
    }
    const decoded = decodeUtf8Scalars(bytes);
    if (decoded === null) return null;
    out += decoded;
  }
  return out;
}

/**
 * The same grammar written out: every byte outside ASCII unreserved escaped, uppercase `%HH`.
 *
 * A lone surrogate is not a Unicode scalar value, so it is refused instead of being replaced — the
 * formatter only ever writes values this surface would accept.
 */
function formatQueryComponent(value) {
  if (typeof value !== 'string' || value === '') return null;
  let out = '';
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code >= 0xd800 && code <= 0xdfff) return null;
    if (UNRESERVED_COMPONENT.test(character)) {
      out += character;
      continue;
    }
    for (const byte of utf8ScalarBytes(code)) {
      out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return out;
}

/**
 * The independent component grammar, checked on its own before a request depends on it.
 *
 * These are the ordinary distinctions the wire's one decode makes — a literal plus, a `%2B` plus, a
 * `%20` space and a double-escaped `%252B` that decodes once only — plus the identity of the form this
 * driver compares a prepared Fetch target against. A rich synthetic cursor string is deliberately not
 * used here: the mounted surface only ever issues and receives tokens of its own, and the encoding
 * cases that need such a string stay in the SDK package's transport tests.
 */
function checkQueryComponentGrammar() {
  check('the independent parser keeps a literal plus', parseQueryComponent('ab+cd') === 'ab+cd');
  check('the independent parser decodes %2B once to a plus', parseQueryComponent('ab%2Bcd') === 'ab+cd');
  check('the independent parser decodes %20 once to a space', parseQueryComponent('ab%20cd') === 'ab cd');
  check('the independent parser decodes %252B exactly once', parseQueryComponent('ab%252Bcd') === 'ab%2Bcd');
  check('the independent formatter writes a plus as %2B', formatQueryComponent('ab+cd') === 'ab%2Bcd');
  check('the independent formatter writes a space as %20', formatQueryComponent('ab cd') === 'ab%20cd');
  const token = 'v1.k7Qm2c9Rw1sT4bY8nH0pLzXe5VgA3dF6jU';
  check(
    'the formatter leaves a token alphabet untouched and the parser reads it back',
    formatQueryComponent(token) === token && parseQueryComponent(token) === token,
  );
}

// ------------------------------------------------------------------------- contract parity

/** The published `operationId` of each of the eight operations this driver names. */
const CONTRACT_OPERATION = {
  start: 'startConversation',
  send: 'sendMessage',
  send_retry: 'retryMessage',
  read: 'getConversation',
  read_messages: 'listMessages',
  verify: 'submitVerification',
  verify_retry: 'retryVerification',
  handoff: 'requestHandoff',
};

/**
 * Every failure this run asserts, by the operation that answers it and its own contract code.
 *
 * No status is attached here: a refusal's status is the status of the response whose own inline code
 * enum names that code *for that operation*, read from the artifact when it is needed. A code one
 * operation does not declare — `invalid_cursor` on a start, say — is therefore a finding about this
 * file or the artifact, never a lookup answered by the artifact's global code map.
 */
const WIRE_FAILURES = Object.freeze([
  { operation: 'start', code: 'invalid_request' },
  { operation: 'start', code: 'invalid_credential' },
  { operation: 'start', code: 'insufficient_scope' },
  { operation: 'start', code: 'unsupported_media_type' },
  { operation: 'send', code: 'intake_not_committed' },
  { operation: 'send', code: 'verification_unavailable' },
  { operation: 'send_retry', code: 'invalid_request' },
  { operation: 'send_retry', code: 'intake_not_committed' },
  { operation: 'read', code: 'invalid_request' },
  { operation: 'read', code: 'invalid_credential' },
  { operation: 'read', code: 'not_found' },
  { operation: 'read_messages', code: 'invalid_request' },
  { operation: 'read_messages', code: 'invalid_cursor' },
  { operation: 'read_messages', code: 'verification_required' },
  { operation: 'read_messages', code: 'not_found' },
  { operation: 'verify', code: 'verification_unavailable' },
  { operation: 'handoff', code: 'not_found' },
]);

function isContractObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The declared answer of one operation for one status, or for the status of one contract code.
 *
 * The status of a refusal is the status of the response whose own inline code enum names that code
 * for that operation; nothing here falls back to the artifact's global code map, because a code an
 * operation does not declare is a finding about the route rather than a lookup that can be answered.
 */
function declaredResponse(operation, { status = null, code = null } = {}) {
  const operationId = CONTRACT_OPERATION[operation];
  if (operationId === undefined) return null;
  return code === null ? CONTRACT.response(operationId, status) : CONTRACT.responseForCode(operationId, code);
}

/** Whether the artifact's own path template is the method-and-suffixes shape this driver routes on. */
function pathMatchesTemplate(path, suffixes) {
  const segments = String(path).split('/').slice(1);
  if (segments.length !== suffixes.length + 2) return false;
  if (segments[0] !== 'v1' || segments[1] !== 'conversations') return false;
  return suffixes.every((suffix, index) => {
    const segment = segments[index + 2];
    return TEMPLATE_SLOTS.has(suffix) ? /^\{[A-Za-z]+\}$/u.test(segment) : segment === suffix;
  });
}

/**
 * Compare this driver's own expectations with the checked-in artifact before any request is made.
 *
 * The driver spells the eight operations out for its own routing and observation; the artifact
 * spells the published contract out for a partner. These checks are where the two have to agree —
 * method, success status, path template, the two headers every declared answer requires, the
 * `Location` of the start receipt, one declared DTO per body, and the response each asserted refusal
 * is declared by. The artifact's global code map is compared too, but only as a consistency check
 * beside the route-local answer each refusal already owes. A divergence is a finding about the
 * artifact or about this file, and it is reported before a listener exists.
 */
function checkContractParity() {
  const declared = WIRE_OPERATIONS.filter(
    (entry) => CONTRACT.operations[CONTRACT_OPERATION[entry.operation]] !== undefined,
  );
  check(
    'the artifact declares all eight operations this run names',
    declared.length === WIRE_OPERATIONS.length,
    `declared=${declared.length}`,
  );
  const mistyped = WIRE_OPERATIONS.filter((entry) => {
    const operation = CONTRACT.operations[CONTRACT_OPERATION[entry.operation]];
    return operation === undefined || operation.method !== entry.method || operation.successStatus !== entry.status;
  });
  check(
    'the artifact declares the method and success status of every operation',
    mistyped.length === 0,
    mistyped.map((entry) => entry.operation).join(','),
  );
  const untemplated = WIRE_OPERATIONS.filter((entry) => {
    const operation = CONTRACT.operations[CONTRACT_OPERATION[entry.operation]];
    return operation === undefined || !pathMatchesTemplate(operation.path, entry.suffixes);
  });
  check(
    'the artifact declares the path template of every operation',
    untemplated.length === 0,
    untemplated.map((entry) => entry.operation).join(','),
  );
  const headerless = WIRE_OPERATIONS.filter((entry) => {
    const operation = CONTRACT.operations[CONTRACT_OPERATION[entry.operation]];
    return operation === undefined
      || !operation.headers.includes('Cache-Control')
      || !operation.headers.includes('X-Request-Id');
  });
  check(
    'the artifact declares the two headers every answer carries',
    headerless.length === 0,
    headerless.map((entry) => entry.operation).join(','),
  );
  check(
    'the artifact declares the Location header of the start receipt',
    CONTRACT.operations.startConversation?.headers.includes('Location') === true,
  );
  const bodiless = WIRE_OPERATIONS.filter((entry) => {
    const operation = CONTRACT.operations[CONTRACT_OPERATION[entry.operation]];
    return operation === undefined
      || operation.bodySchema === null
      || CONTRACT.schema(operation.bodySchema) === null;
  });
  check(
    'the artifact declares the DTO of every operation body',
    bodiless.length === 0,
    bodiless.map((entry) => entry.operation).join(','),
  );
  const unrequiring = WIRE_OPERATIONS.flatMap((entry) => {
    const operation = CONTRACT.operations[CONTRACT_OPERATION[entry.operation]];
    if (operation === undefined) return [`${entry.operation}:absent`];
    return Object.values(operation.responses)
      .filter((response) => !response.requiredHeaders.includes('Cache-Control')
        || !response.requiredHeaders.includes('X-Request-Id'))
      .map((response) => `${entry.operation}:${response.status}`);
  });
  check(
    'every declared answer of the eight operations requires the two headers this driver reads',
    unrequiring.length === 0,
    unrequiring.join(','),
  );
  const unlocalized = WIRE_FAILURES.filter(({ operation, code }) => declaredResponse(operation, { code }) === null);
  check(
    'every failure this run asserts is declared by its own operation, with its own status',
    unlocalized.length === 0,
    unlocalized.map(({ operation, code }) => `${operation}:${code}`).join(','),
  );
  // The global map is only a consistency check now: what each answer owes is its own operation's
  // declared response, and the map has to agree with that rather than stand in for it.
  const inconsistent = WIRE_FAILURES
    .map(({ operation, code }) => ({ operation, code, declared: declaredResponse(operation, { code }) }))
    .filter(({ code, declared }) => declared !== null && CONTRACT.errorCodeStatus[code] !== declared.status);
  check(
    'the artifact maps every asserted refusal to the same status its own operation declares',
    inconsistent.length === 0,
    inconsistent.map(({ operation, code }) => `${operation}:${code}`).join(','),
  );
}

/**
 * Every way one answer body departs from the schema the artifact declares for it.
 *
 * A required name must be there, no name may appear that the artifact does not declare for the DTO
 * (a compatible optional addition has to be published first), and every value is walked through its
 * own `$ref`, `allOf` intersection, `anyOf` branch, array item, `enum`, `const` and `pattern`.
 *
 * The first branch of an intersection is the schema the answer really is, so it is walked as the
 * closed shape it declares. A later branch only adds constraints — the refusal responses intersect
 * the closed error envelope with the codes that response allows — so it may name fewer members than
 * the answer carries and is walked as the constraint it is. Nothing is loosened: the envelope's own
 * closure is still enforced by the branch that states it. The walk answers the findings as bounded
 * text; the caller decides which check reports them.
 */
function contractShapeIssues(value, node, where = 'body', { closed = true } = {}) {
  if (!isContractObject(node)) return [`${where} has no declared schema`];
  let resolved;
  try {
    resolved = CONTRACT.resolve(node);
  } catch {
    return [`${where} names a schema the artifact does not declare`];
  }
  if (!isContractObject(resolved)) return [`${where} names no schema object`];
  if (Array.isArray(resolved.allOf)) {
    return resolved.allOf.flatMap((branch, index) =>
      contractShapeIssues(value, branch, where, { closed: closed && index === 0 }),
    );
  }
  if (Array.isArray(resolved.anyOf)) {
    const branches = resolved.anyOf.map((branch) => contractShapeIssues(value, branch, where, { closed }));
    return branches.some((issues) => issues.length === 0) ? [] : branches[0];
  }
  const types = Array.isArray(resolved.type)
    ? resolved.type
    : resolved.type === undefined ? [] : [resolved.type];
  if (value === null) {
    return types.length === 0 || types.includes('null')
      ? []
      : [`${where} is null where the artifact declares ${types.join('|')}`];
  }
  if (types.includes('object') || isContractObject(resolved.properties)) {
    if (!isContractObject(value)) return [`${where} is not an object`];
    const required = Array.isArray(resolved.required) ? resolved.required : [];
    const declaredNames = isContractObject(resolved.properties) ? Object.keys(resolved.properties) : [];
    const issues = [];
    for (const name of required) {
      if (!Object.hasOwn(value, name)) issues.push(`${where} misses ${name}`);
    }
    for (const name of Object.keys(value)) {
      if (closed && !declaredNames.includes(name)) issues.push(`${where} declares no ${name}`);
    }
    for (const name of declaredNames) {
      if (!Object.hasOwn(value, name)) continue;
      issues.push(...contractShapeIssues(value[name], resolved.properties[name], `${where}.${name}`, { closed }));
    }
    return issues;
  }
  if (types.includes('array')) {
    if (!Array.isArray(value)) return [`${where} is not an array`];
    return value.flatMap((item, index) =>
      contractShapeIssues(item, resolved.items, `${where}[${index}]`, { closed }));
  }
  const issues = [];
  if (types.includes('string') && typeof value !== 'string') issues.push(`${where} is not a string`);
  if ((types.includes('integer') || types.includes('number')) && typeof value !== 'number') {
    issues.push(`${where} is not a number`);
  }
  if (types.includes('boolean') && typeof value !== 'boolean') issues.push(`${where} is not a boolean`);
  if (typeof value === 'string' && Array.isArray(resolved.enum) && !resolved.enum.includes(value)) {
    issues.push(`${where} is not one of the declared values`);
  }
  if (Object.hasOwn(resolved, 'const') && value !== resolved.const) {
    issues.push(`${where} is not the declared constant`);
  }
  if (typeof value === 'string' && typeof resolved.pattern === 'string') {
    let pattern;
    try {
      pattern = new RegExp(resolved.pattern, 'u');
    } catch {
      return [`${where} declares a pattern that cannot be read`];
    }
    if (!pattern.test(value)) issues.push(`${where} does not match the declared pattern`);
  }
  if (
    typeof value === 'string'
    && typeof resolved.minLength === 'number'
    && [...value].length < resolved.minLength
  ) {
    // `minLength` counts Unicode code points, so it is measured over the string's scalars rather
    // than its UTF-16 units. This is how the artifact's own nonempty `Cursor` is held.
    issues.push(`${where} is shorter than the declared ${resolved.minLength} characters`);
  }
  return issues;
}

// ------------------------------------------------------------------------------- curl wire lane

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
 * Three things are kept out of the command line: the URL, the method and every header — the
 * authorization included — live in a private `0600` configuration file; the request body travels
 * over the child's stdin, named in that file as `@-`, so a proof code or the text a caller sent is
 * never an argument; and the answer is written by `curl` to a private file this process reads back.
 * The directory is removed once the answer is in memory, and the child is bounded twice: `--max-time`
 * on the wire and a bound on the process itself, so a listener that stopped answering cannot hold
 * the run open. Nothing about the request is printed, by this file or by `curl` (`--silent`), except
 * one `--show-error` line on a transport failure, which is never echoed raw.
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

/**
 * One answer, held against the response its own operation declares for it.
 *
 * The status, the required header names, the body schema — its `$ref`s and `allOf` intersections
 * included — and every inline code enum come from that operation's declared response. The caller
 * names the operation and either the status a success lane expects or the code a refusal exercises,
 * and reads headers the way its own transport carries them.
 */
function checkDeclaredAnswer(label, answer, { operation, status = null, code = null, readHeader }) {
  const declared = declaredResponse(operation, { status, code });
  if (declared === null) {
    check(`${label} names an answer the artifact declares for ${operation}`, false, String(status ?? code));
    return null;
  }
  check(
    `${label} answers the ${declared.status} ${operation} declares`,
    answer.status === declared.status,
    `status=${answer.status}`,
  );
  const required = declared.headers.filter((header) => header.required);
  const missing = required.filter((header) => (readHeader(header.name) ?? '') === '');
  check(
    `${label} carries every header ${operation} requires of that answer`,
    missing.length === 0,
    missing.map((header) => header.name).join(','),
  );
  const issues = declared.schema === null
    ? [`${operation} declares no body for its ${declared.status}`]
    : contractShapeIssues(answer.body, declared.schema);
  check(`${label} answers exactly the body ${operation} declares`, issues.length === 0, issues.join(';'));
  return declared;
}

/**
 * One `curl` success, judged against the success answer the artifact declares for it.
 *
 * The status, the required response headers and the body are the operation's own declared success
 * response; the transport facts this driver also asserts stay beside them.
 */
function checkCurlSuccess(label, answer, operation) {
  const declared = CONTRACT.operations[CONTRACT_OPERATION[operation]];
  if (declared === undefined) {
    check(`${label} names an operation the artifact declares`, false, operation);
    return;
  }
  const answerContract = checkDeclaredAnswer(label, answer, {
    operation,
    status: declared.successStatus,
    readHeader: (name) => answer.headers[String(name).toLowerCase()] ?? null,
  });
  if (answerContract === null) return;
  check(`${label} is JSON`, (answer.headers['content-type'] ?? '').startsWith('application/json'));
  check(`${label} is never cached`, answer.headers['cache-control'] === 'no-store');
  const requestId = answer.headers['x-request-id'];
  check(`${label} carries a canonical request id`, typeof requestId === 'string' && UUID.test(requestId));
}

/**
 * One `curl` failure, judged against the answer its own operation declares for that code.
 *
 * The status and the allowed code are the response whose inline enum names the code for this
 * operation; the artifact's global map is not consulted. The envelope is closed at both levels by
 * that response's own schema, and the request id in the body has to be the same server-generated
 * value as the response header.
 */
function checkCurlFailure(label, answer, { operation, code }) {
  const declared = checkDeclaredAnswer(label, answer, {
    operation,
    code,
    readHeader: (name) => answer.headers[String(name).toLowerCase()] ?? null,
  });
  if (declared === null) return;
  check(`${label} answers the contract code ${code}`, answer.body?.error?.code === code, answer.body?.error?.code ?? 'no_body');
  const requestId = answer.headers['x-request-id'];
  check(`${label} carries a canonical request id`, typeof requestId === 'string' && UUID.test(requestId));
  check(`${label} repeats that exact request id in its envelope`, answer.body?.error?.requestId === requestId);
  check(`${label} is never cached`, answer.headers['cache-control'] === 'no-store');
  check(`${label} is JSON`, (answer.headers['content-type'] ?? '').startsWith('application/json'));
}

/**
 * Phase: the whole surface over ordinary `curl`, on a second conversation of this same fixture.
 *
 * The lane shares the tenant, the credential and the subject of the SDK journey, and nothing else:
 * its own start key, message, submission and therefore its own conversation, so no answer of the SDK
 * lane is replayed, retried or overwritten. What it walks is what an operator's shell would: start
 * and its identical replay, one durable send, the exact zero-byte retry of that send, the State, the
 * page refused while the case is unproved, one correct proof and its exact zero-byte retry, the
 * verified State and page, and the explicit adviser request with its own idempotent replay. Then the
 * routine refusals this surface has to make: no credential, a credential without the route scope, no
 * subject, the wrong media type, malformed JSON, an undeclared field, bytes on a bodyless request and
 * a conversation this caller never started.
 */
async function runCurlWireLane() {
  const authorization = ['authorization', `Bearer ${BEARER}`];
  const subject = ['x-teekirol-subject', SUBJECT];
  const media = ['content-type', 'application/json'];

  // ---- start, and the identical replay of the same scoped key.
  const startHeaders = [authorization, subject, media, ['idempotency-key', CURL_START_KEY]];
  const started = await curlRequest({ label: 'start', method: 'POST', path: BASE_PATH, headers: startHeaders, body: '{}' });
  check('an ordinary curl request reaches the loopback listener', started.ok, `exit=${started.exitCode ?? 'none'}`);
  checkCurlSuccess('the curl start', started, 'start');
  const conversationId = started.body?.conversationId;
  check('the curl start receipt names a canonical conversation', typeof conversationId === 'string' && UUID.test(conversationId));
  if (typeof conversationId !== 'string' || !UUID.test(conversationId)) {
    // Nothing below can be attributed to a conversation, and this lane does not guess one.
    return { conversationId: null };
  }
  check(
    'the curl start carries its canonical Location',
    started.headers.location === startLocation(conversationId),
    started.headers.location ?? 'no_location',
  );

  const replayed = await curlRequest({ label: 'start-replay', method: 'POST', path: BASE_PATH, headers: startHeaders, body: '{}' });
  checkCurlSuccess('the replayed curl start', replayed, 'start');
  check('the same scoped start key answers the identical receipt', replayed.text === started.text);
  check('the same scoped start key answers the identical Location', replayed.headers.location === started.headers.location);
  check(
    'the replay is a second answer with its own request id',
    replayed.headers['x-request-id'] !== started.headers['x-request-id'],
  );

  // ---- one durable send, and its exact zero-byte retry.
  const sent = await curlRequest({
    label: 'send',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/messages`,
    headers: [authorization, subject, media],
    body: JSON.stringify({ clientMessageId: CURL_MESSAGE, text: M1_TEXT }),
  });
  checkCurlSuccess('the curl send', sent, 'send');
  check(
    'the send receipt acknowledges this caller and this message',
    sent.body?.conversationId === conversationId && sent.body?.clientMessageId === CURL_MESSAGE,
  );
  check('the send receipt was admitted', sent.body?.status === 'accepted', sent.body?.status ?? 'no_status');

  const retried = await curlRequest({
    label: 'send-retry',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/messages/${CURL_MESSAGE}/retry`,
    headers: [authorization, subject],
  });
  checkCurlSuccess('the curl zero-byte send retry', retried, 'send_retry');
  check('the zero-byte retry answers the identical receipt', retried.text === sent.text);
  check(
    'the zero-byte retry is a second answer',
    retried.headers['x-request-id'] !== sent.headers['x-request-id'],
  );

  // ---- the State, and the page refused while the case is unproved.
  const stateBeforeProof = await waitFor('the curl conversation to expose its challenge', async () => {
    const answer = await curlRequest({
      label: 'state-before-proof',
      method: 'GET',
      path: `${BASE_PATH}/${conversationId}`,
      headers: [authorization, subject],
    });
    return answer.body?.challenge === null || answer.body?.challenge === undefined ? null : answer;
  });
  checkCurlSuccess('the curl State before the proof', stateBeforeProof, 'read');
  check(
    'the unproved case is locked to this caller',
    stateBeforeProof.body?.access === 'locked',
    stateBeforeProof.body?.access ?? 'no_access',
  );
  check(
    'the unproved case is answerable',
    stateBeforeProof.body?.verificationState === 'answerable',
    stateBeforeProof.body?.verificationState ?? 'no_state',
  );
  const challengeId = stateBeforeProof.body?.challenge?.challengeId;
  check('the State exposes the public challenge handle', typeof challengeId === 'string' && UUID.test(challengeId));

  const refusedPage = await curlRequest({
    label: 'page-before-proof',
    method: 'GET',
    path: `${BASE_PATH}/${conversationId}/messages?limit=10`,
    headers: [authorization, subject],
  });
  checkCurlFailure('the page before the proof', refusedPage, { operation: 'read_messages', code: 'verification_required' });

  // ---- one ordinary correct proof, and its exact zero-byte retry.
  const proof = await curlRequest({
    label: 'proof',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/verification`,
    headers: [authorization, subject, media],
    body: JSON.stringify({ challengeId, submissionId: CURL_SUBMISSION, code: VERIFICATION_CODE }),
  });
  checkCurlSuccess('the curl proof', proof, 'verify');
  check('the correct code settles as a completed proof', proof.body?.outcome === 'verified', proof.body?.outcome ?? 'no_outcome');

  const proofRetry = await curlRequest({
    label: 'proof-retry',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/verification/${challengeId}/submissions/${CURL_SUBMISSION}/retry`,
    headers: [authorization, subject],
  });
  checkCurlSuccess('the curl zero-byte proof retry', proofRetry, 'verify_retry');
  check('the zero-byte proof retry answers the same verdict', proofRetry.text === proof.text);
  check(
    'the zero-byte proof retry is a second answer',
    proofRetry.headers['x-request-id'] !== proof.headers['x-request-id'],
  );

  // ---- the proved State, and the protected page with its guarded reply.
  const proved = await waitFor('the curl case to be proved', async () => {
    const answer = await curlRequest({
      label: 'state-after-proof',
      method: 'GET',
      path: `${BASE_PATH}/${conversationId}`,
      headers: [authorization, subject],
    });
    return answer.body?.access === 'verified' ? answer : null;
  });
  checkCurlSuccess('the curl State after the proof', proved, 'read');
  check('the proved case reports its committed state', proved.body?.verificationState === 'verified');
  check('a proved State no longer exposes a challenge', proved.body?.challenge === null);

  const page = await waitFor('the curl page to hold its guarded reply', async () => {
    const answer = await curlRequest({
      label: 'page',
      method: 'GET',
      path: `${BASE_PATH}/${conversationId}/messages?limit=50`,
      headers: [authorization, subject],
    });
    const messages = Array.isArray(answer.body?.messages) ? answer.body.messages : [];
    return messages.filter((message) => message.role !== 'customer').length >= 2 ? answer : null;
  });
  checkCurlSuccess('the curl page after the proof', page, 'read_messages');
  check(
    'the page holds the one admitted inbound',
    (page.body?.messages ?? []).filter((message) => message.role === 'customer').length === 1,
    `messages=${(page.body?.messages ?? []).length}`,
  );

  // ---- the explicit adviser request, and its own idempotent replay.
  const handoffHeaders = [authorization, subject, media];
  const requested = await curlRequest({
    label: 'handoff',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/handoff`,
    headers: handoffHeaders,
    body: '{}',
  });
  checkCurlSuccess('the curl explicit handoff', requested, 'handoff');
  check(
    'the adviser request reports the status this case really has',
    requested.body?.status === 'requested',
    requested.body?.status ?? 'no_status',
  );
  const requestedAgain = await curlRequest({
    label: 'handoff-replay',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/handoff`,
    headers: handoffHeaders,
    body: '{}',
  });
  checkCurlSuccess('the replayed curl explicit handoff', requestedAgain, 'handoff');
  check('the replayed request answers the same open request', requestedAgain.text === requested.text);
  const stateAfterHandoff = await curlRequest({
    label: 'state-after-handoff',
    method: 'GET',
    path: `${BASE_PATH}/${conversationId}`,
    headers: [authorization, subject],
  });
  checkCurlSuccess('the curl State after the handoff', stateAfterHandoff, 'read');
  check(
    'the State reports the queued request, not a transfer',
    stateAfterHandoff.body?.handoff?.status === 'requested',
    stateAfterHandoff.body?.handoff?.status ?? 'no_handoff',
  );
  check('the State keeps the proved case authority', stateAfterHandoff.body?.access === 'verified');

  // ---- the refusals this surface has to make, all of them ordinary requests.
  const unauthenticated = await curlRequest({
    label: 'no-credential',
    method: 'GET',
    path: `${BASE_PATH}/${conversationId}`,
    headers: [subject],
  });
  checkCurlFailure('a request with no credential', unauthenticated, { operation: 'read', code: 'invalid_credential' });
  check(
    'a refused credential carries the bare Bearer challenge',
    unauthenticated.headers['www-authenticate'] === 'Bearer',
    unauthenticated.headers['www-authenticate'] ?? 'no_challenge',
  );

  const unscoped = await curlRequest({
    label: 'insufficient-scope',
    method: 'POST',
    path: BASE_PATH,
    headers: [['authorization', `Bearer ${READ_ONLY_BEARER}`], subject, media, ['idempotency-key', randomUUID()]],
    body: '{}',
  });
  checkCurlFailure('a read-only credential asking to start', unscoped, { operation: 'start', code: 'insufficient_scope' });

  const noSubject = await curlRequest({
    label: 'no-subject',
    method: 'GET',
    path: `${BASE_PATH}/${conversationId}`,
    headers: [authorization],
  });
  checkCurlFailure('a request with no subject', noSubject, { operation: 'read', code: 'invalid_request' });

  const wrongMedia = await curlRequest({
    label: 'wrong-media',
    method: 'POST',
    path: BASE_PATH,
    headers: [authorization, subject, ['content-type', 'text/plain'], ['idempotency-key', randomUUID()]],
    body: '{}',
  });
  checkCurlFailure('a start with a wrong media type', wrongMedia, { operation: 'start', code: 'unsupported_media_type' });

  const malformed = await curlRequest({
    label: 'malformed-json',
    method: 'POST',
    path: BASE_PATH,
    headers: [authorization, subject, media, ['idempotency-key', randomUUID()]],
    body: '{"text":',
  });
  checkCurlFailure('a start with malformed JSON', malformed, { operation: 'start', code: 'invalid_request' });

  const undeclared = await curlRequest({
    label: 'undeclared-field',
    method: 'POST',
    path: BASE_PATH,
    headers: [authorization, subject, media, ['idempotency-key', randomUUID()]],
    body: '{"limit":1}',
  });
  checkCurlFailure('a start with an undeclared field', undeclared, { operation: 'start', code: 'invalid_request' });

  const bytesOnRead = await curlRequest({
    label: 'bytes-on-read',
    method: 'GET',
    path: `${BASE_PATH}/${conversationId}/messages`,
    headers: [authorization, subject],
    body: '{}',
  });
  checkCurlFailure('a page request that carries bytes', bytesOnRead, { operation: 'read_messages', code: 'invalid_request' });

  const bytesOnRetry = await curlRequest({
    label: 'bytes-on-retry',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/messages/${CURL_MESSAGE}/retry`,
    headers: [authorization, subject, media],
    body: '{}',
  });
  checkCurlFailure('a body on a bodyless retry', bytesOnRetry, { operation: 'send_retry', code: 'invalid_request' });

  const absent = await curlRequest({
    label: 'absent-conversation',
    method: 'GET',
    path: `${BASE_PATH}/${randomUUID()}`,
    headers: [authorization, subject],
  });
  checkCurlFailure('a conversation this caller never started', absent, { operation: 'read', code: 'not_found' });

  return { conversationId };
}

// ------------------------------------------------------------------------------ SDK observation

/**
 * What each operation owes on an ordinary lane: its declared success status, and no failure code.
 *
 * A lane that deliberately observes a refusal declares that answer for the operation instead, before
 * any answer exists, so an expectation is never read back off the response it judges.
 */
const DEFAULT_EXPECTED = Object.freeze(
  Object.fromEntries(Object.entries(CONTRACT_STATUS).map(([operation, status]) => [operation, { status, code: null }])),
);

/**
 * The observing Fetch this driver gives the real installed SDK.
 *
 * Three jobs, all in the caller's lane and none of them a server behaviour:
 *
 *  * every request is addressed to the one literal loopback origin this run checked, and is then
 *    handed to the runtime's real native Fetch, so the wire is genuinely travelled;
 *  * one chosen normal answer may be *dropped*: the response the server already committed is read
 *    into this process's memory and the caller sees a transport failure, exactly as a lost answer
 *    looks. What the drop kept is returned only for an equality assertion against the recovery;
 *  * the exact request target is kept, so the bytes the installed SDK prepared are compared with
 *    fixed bytes this driver computes itself rather than with the SDK's own encoding.
 *
 * Each record also carries the operation the request's own method and suffixes name, the answer that
 * operation owes on *this* lane (declared here, before any answer exists), whether the request
 * travelled bodyless and the response headers themselves, so attribution, the expected answer and
 * the required headers are all facts rather than readings of the body.
 */
function createObservingFetch({ dropOperation = null, expectedResponses = DEFAULT_EXPECTED } = {}) {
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
      expected: expectedResponses[operation],
      bodyless: init?.body === undefined || init?.body === null,
      requestId: response.headers.get('x-request-id'),
      location: response.headers.get('location'),
      cacheControl: response.headers.get('cache-control'),
      headers: response.headers,
      target: String(input),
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
 * Every way one observed SDK answer departs from the response its own operation declares for it.
 *
 * The status, the required header names and the body — `$ref`s, `allOf` intersections and inline
 * code enums included — are the artifact's answer for that operation; the lane's own declaration
 * says only which answer this request was expected to receive.
 */
function sdkContractIssues(record) {
  const declared = declaredResponse(record.operation, record.expected ?? {});
  if (declared === null) return [`${record.operation}: no declared answer`];
  const issues = [];
  if (record.status !== declared.status) issues.push(`status=${record.status}`);
  for (const header of declared.headers) {
    if (!header.required) continue;
    if ((record.headers.get(header.name) ?? '') === '') issues.push(`header=${header.name}`);
  }
  issues.push(...contractShapeIssues(record.body, declared.schema));
  return issues.map((issue) => `${record.method}:${record.operation}: ${issue}`);
}

/** One lane's observed answers, each held against its own operation's declared response. */
function checkSdkLaneContract(label, records) {
  const failing = records
    .map((record) => ({ record, issues: sdkContractIssues(record) }))
    .filter((entry) => entry.issues.length > 0);
  check(
    `${label} satisfies the response its own operation declares`,
    failing.length === 0,
    failing.map((entry) => entry.issues[0]).join(','),
  );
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

  // ---- the durable initial send: its 202 is dropped in a lane of its own, and the exact bodyless
  // retry across the restart below is the only recovery. Nothing is re-sent with its text.
  const sendLane = createObservingFetch({ dropOperation: 'send' });
  const sendClient = new sdk.ConversationsClient({
    baseUrl: APP_ORIGIN,
    token: BEARER,
    subject: SUBJECT,
    fetch: sendLane.fetch,
  });
  let sendFailure = null;
  try {
    await sendClient.sendMessage({ conversationId, clientMessageId: M1, text: M1_TEXT });
  } catch (error) {
    sendFailure = error;
  }
  const droppedSend = sendLane.takeDropped();
  check(
    'a dropped send answer is a network failure with a possibly committed write',
    sendFailure !== null && sendFailure.name === 'ConversationsNetworkError' && sendFailure.commitUnknown === true,
    sendFailure?.name ?? 'no_failure',
  );
  check(
    'the dropped send answer had already served 202',
    droppedSend?.status === 202,
    `status=${droppedSend?.status ?? 'none'}`,
  );
  check(
    'the send lane is that one body-carrying request',
    sendLane.records.length === 1
      && sendLane.records[0].operation === 'send'
      && sendLane.records[0].bodyless === false,
    sendLane.records.map((record) => `${record.method}:${record.operation}:${record.bodyless}`).join(','),
  );
  const send = droppedSend?.body ?? {};
  check('the initial message is admitted with a receipt', send.status === 'accepted' && send.conversationId === conversationId);
  check('the receipt names the message this caller sent', send.clientMessageId === M1);
  check('the receipt carries a server message id', UUID.test(send.messageId ?? ''));
  check('the receipt carries an RFC 3339 instant', Number.isFinite(Date.parse(send.acceptedAt ?? '')));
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
  const lockedLane = createObservingFetch({
    expectedResponses: { ...DEFAULT_EXPECTED, read_messages: { status: 403, code: 'verification_required' } },
  });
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
  const cursorBytes = typeof firstPage.nextCursor === 'string' ? formatQueryComponent(firstPage.nextCursor) : null;
  check(
    'the issued token needs no escaping, and the independent formatter leaves it as it is',
    cursorBytes !== null,
    'unformattable_token',
  );
  const beforeContinuation = startLane.records.length;
  const continuation = await client.listMessages({ conversationId, cursor: firstPage.nextCursor });
  const continuationRecord = startLane.records[beforeContinuation];
  check(
    'the inheritance prepared the exact target bytes, with no limit added',
    continuationRecord?.target === `${APP_ORIGIN}${BASE_PATH}/${conversationId}/messages?cursor=${cursorBytes}`,
    continuationRecord?.target === undefined ? 'no_request' : digest(continuationRecord.target),
  );
  check(
    'the independent parser reads the prepared cursor back as the issued token',
    parseQueryComponent(String(continuationRecord?.target ?? '').split('cursor=')[1] ?? '') === firstPage.nextCursor,
  );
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

  // ---- a page that names both: the prepared bytes keep limit before cursor, and the same tuple
  // answers the same page as the continuation that omitted it.
  const beforePaired = startLane.records.length;
  const paired = await client.listMessages({ conversationId, limit: 1, cursor: firstPage.nextCursor });
  const pairedRecord = startLane.records[beforePaired];
  check(
    'a page naming both prepared limit before cursor',
    pairedRecord?.target === `${APP_ORIGIN}${BASE_PATH}/${conversationId}/messages?limit=1&cursor=${cursorBytes}`,
    pairedRecord?.target === undefined ? 'no_request' : digest(pairedRecord.target),
  );
  check(
    'the named continuation answers the page the inherited one did',
    JSON.stringify(paired.messages.map((message) => message.messageId))
      === JSON.stringify(continuation.messages.map((message) => message.messageId)),
  );

  // ---- the genuine token walk: the token this surface issued, followed until it answers null.
  const walked = [];
  let walkToken = firstPage.nextCursor;
  let walkSteps = 0;
  let walkTargetMismatches = 0;
  while (typeof walkToken === 'string' && walkSteps < 8) {
    const before = startLane.records.length;
    const page = await client.listMessages({ conversationId, cursor: walkToken });
    const record = startLane.records[before];
    const expected = `${APP_ORIGIN}${BASE_PATH}/${conversationId}/messages?cursor=${formatQueryComponent(walkToken)}`;
    if (record?.target !== expected) walkTargetMismatches += 1;
    walked.push(...page.messages);
    walkToken = page.nextCursor;
    walkSteps += 1;
  }
  check(
    'every continued page prepared its own token bytes',
    walkTargetMismatches === 0,
    `mismatches=${walkTargetMismatches}`,
  );
  check(
    'the genuine token walk reaches its null end',
    walkToken === null,
    `end=${walkToken === undefined ? 'absent' : typeof walkToken}`,
  );
  check(
    'the walk reports exactly the transcript the single page reports',
    JSON.stringify([...firstPage.messages, ...walked].map((message) => message.messageId))
      === JSON.stringify(beforeSecond.map((message) => message.messageId)),
    `walked=${walked.length + firstPage.messages.length} page=${beforeSecond.length}`,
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
    expectedResponses: {
      ...DEFAULT_EXPECTED,
      read: { status: 404, code: 'not_found' },
      read_messages: { status: 404, code: 'not_found' },
      handoff: { status: 404, code: 'not_found' },
    },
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
  // The lanes are kept apart: the ordinary ones (the start and its replay, the one send, the proof and
  // its retry, the rest of the walk) owe the contract's success statuses, the locked read owes the 403
  // it declared, and the second subject's three reads owe a 404 each. Every record is attributed by
  // the method and suffixes its own request carried, and compared against the status its lane
  // declared before the answer arrived.
  const successLane = [...startLane.records, ...sendLane.records, ...proofLane.records];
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
  const mistimed = successLane.filter((record) => record.status !== record.expected?.status);
  check(
    'every answered operation reports the status its own contract declares',
    mistimed.length === 0,
    mistimed.map((record) => `${record.method}:${record.operation}:${record.status}:${record.expected?.status}`).join(','),
  );
  const misrefused = refusalLane.filter((record) => record.status !== record.expected?.status);
  check(
    'every refused read answers the status its own lane declared',
    misrefused.length === 0,
    misrefused.map((record) => `${record.method}:${record.operation}:${record.status}:${record.expected?.status}`).join(','),
  );
  // Every answer is also held against its own operation's declared response — the required headers,
  // the body schema with its intersections, and the codes that response allows — so a refusal is
  // never judged by its status alone.
  checkSdkLaneContract('the ordinary SDK lane', successLane);
  checkSdkLaneContract('the refused SDK lane', refusalLane);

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
  checkWire('an authorized read', valid, { operation: 'read', status: 200 });
  check('the authorized read reports the verified projection', valid.body?.access === 'verified');

  const media = await httpJson(`${APP_ORIGIN}${BASE_PATH}`, {
    method: 'POST',
    headers: { ...authorized, 'idempotency-key': randomUUID(), 'content-type': 'text/plain' },
    body: '{}',
  });
  checkWire('a wrong media type', media, { operation: 'start', code: 'unsupported_media_type' });

  const syntax = await httpJson(`${APP_ORIGIN}${BASE_PATH}`, {
    method: 'POST',
    headers: { ...authorized, 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
    body: '{"text":',
  });
  checkWire('a malformed JSON body', syntax, { operation: 'start', code: 'invalid_request' });

  const unknownField = await httpJson(`${APP_ORIGIN}${BASE_PATH}`, {
    method: 'POST',
    headers: { ...authorized, 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
    body: '{"limit":1}',
  });
  checkWire('an undeclared body field', unknownField, { operation: 'start', code: 'invalid_request' });

  const notBodyless = await httpJson(`${APP_ORIGIN}${BASE_PATH}/${conversationId}/messages/${M1}/retry`, {
    method: 'POST',
    headers: { ...authorized, 'content-type': 'application/json' },
    body: '{}',
  });
  checkWire('a body on a bodyless retry', notBodyless, { operation: 'send_retry', code: 'invalid_request' });

  const unauthenticated = await httpJson(`${APP_ORIGIN}${BASE_PATH}/${conversationId}`, {
    headers: { 'x-teekirol-subject': SUBJECT },
  });
  checkWire('a request with no credential', unauthenticated, { operation: 'read', code: 'invalid_credential' });
  check('a refused credential carries the bare challenge', unauthenticated.headers.get('www-authenticate') === 'Bearer');

  // A path under the base path that is not one of the eight: the pre-parser adapter stamps this
  // request before any route decision, and the framework's router is what answers it, so what is
  // asserted is the transport half and the absence of any state.
  const unrouted = await httpJson(`${APP_ORIGIN}${BASE_PATH}/${conversationId}/transfers`, { headers: authorized });
  checkUnrouted('a path outside the eight operations', unrouted);
  check(
    'a path outside the eight operations claims no conversation state',
    unrouted.body?.conversationId === undefined && unrouted.body?.access === undefined
      && unrouted.body?.verificationState === undefined,
  );

  const absent = await httpJson(`${APP_ORIGIN}${BASE_PATH}/${randomUUID()}`, { headers: authorized });
  checkWire('a conversation this caller never started', absent, { operation: 'read', code: 'not_found' });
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

/**
 * What the fixture provider's own booking ledger holds, as a bounded observation.
 *
 * This file is the composed application's, not this driver's: it is written only when a booking
 * operation is realized, and this run never creates, seeds or empties it. With a private retained
 * root named, the fixture provider writes it there — outside the transient credential scratch — so a
 * coordinator can read the same effects after both journeys. What comes back is a bounded fact
 * (named, present, one digest), never the ledger's content.
 */
function readBookingLedger() {
  if (RETAINED_ROOT === null) return { named: false, present: false };
  const path = join(RETAINED_ROOT, BOOKING_FIXTURE_NAME);
  if (!existsSync(path)) return { named: true, present: false };
  try {
    const text = readFileSync(path, 'utf8');
    return { named: true, present: true, bytes: Buffer.byteLength(text, 'utf8'), digest: digest(text) };
  } catch {
    return { named: true, present: true, unreadable: true };
  }
}

async function main() {
  const sdk = await loadConsumerSdk();
  check('the consumer resolves the installed package inside its own node_modules', existsSync(CONSUMER_ENTRY));
  check('the installed package is the published client', typeof sdk.ConversationsClient === 'function');

  // The artifact is the expectation of the lane below, so it is compared with this file before a
  // listener exists rather than after a request has been made.
  checkContractParity();

  // The interpreter runs the assistant and loads the artifact, so its assistant service and its own
  // PyYAML (`yaml`, which the repository's `uvicorn[standard]` requirement supplies) are both proved
  // here, before a listener exists.
  const pythonProbe = captureProcess({
    label: 'python-probe',
    command: PYTHON,
    args: ['-c', 'import uvicorn, fastapi, yaml'],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmpdir(), PYTHONDONTWRITEBYTECODE: '1' },
    cwd: AI_DIR,
  });
  const pythonExit = await pythonProbe.exited;
  check('the configured interpreter can run the assistant', pythonExit.code === 0, `code=${pythonExit.code ?? 'signal'}`);

  // The ordinary command an operator's shell would use, proved present before it is relied on. A
  // missing `curl` is a missing precondition, not a failure of the surface.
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

  check('the application DSN and the provider ledger are two databases', APPLICATION.database !== LEDGER.database);
  await requireFreePorts();
  await requireFreshApplicationDatabase();
  await requireProviderLedgerTables();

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

  // ---- phase 7: the same surface over ordinary curl, on a second conversation of this fixture.
  const curlLane = await runCurlWireLane();

  // ---- phase 8: the read-only observation of what these requests wrote.
  const observation = await readObservation(journey.conversationId);
  const curlObservation = curlLane.conversationId === null ? null : await readObservation(curlLane.conversationId);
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
    // Two conversations really were started by this run: the SDK lane's, and the curl lane's own. The
    // count is the whole tenant, so it is also the fact that nothing else of it was written.
    check(
      'this run wrote exactly the two conversations it started',
      observation.conversations === 2 && curlLane.conversationId !== null,
      `conversations=${observation.conversations}`,
    );
    if (curlObservation === null) {
      check('the curl lane conversation can be observed', false, 'observation_unavailable');
    } else {
      const curlRoles = curlObservation.transcript.map((row) => `${row.role}:${row.provenance}`).sort();
      check(
        'the curl conversation holds its admitted inbound, its prompt and its guarded reply',
        curlObservation.transcript
          .filter((row) => row.provenance === 'receipt_linked_inbound')
          .reduce((total, row) => total + row.count, 0) === 1
          && curlObservation.transcript.some((row) => row.provenance === 'issued_prompt' && row.count === 1)
          && curlObservation.transcript
            .filter((row) => row.provenance === 'model_reply')
            .reduce((total, row) => total + row.count, 0) === 1,
        curlRoles.join(','),
      );
      check(
        'the curl conversation holds its one adviser request and no pending turn',
        curlObservation.handoffs === 1 && curlObservation.pendingTurns === 0,
        `handoffs=${curlObservation.handoffs} turns=${curlObservation.pendingTurns}`,
      );
    }

    // The fixture provider's own booking ledger, read and never written here: an absent file is the
    // truthful record that this normal fixture realized no booking write.
    const bookingLedger = readBookingLedger();
    check(
      'the normal fixture realized no booking write',
      bookingLedger.present === false,
      `digest=${bookingLedger.digest ?? 'none'}`,
    );

    const path = writeObservationFile({
      label: 'conversations-http-fixture',
      statuses: {
        flagOffRoute: 404,
        start: 201,
        send: 202,
        proof: 200,
        read: 200,
        handoff: 200,
        curl: { start: 201, send: 202, retry: 202, proof: 200, page: 200, handoff: 200, refusedPage: 403 },
      },
      digests: {
        conversation: digest(journey.conversationId),
        firstMessage: digest(journey.beforeSecond[0]?.messageId ?? ''),
        prompt: digest(journey.beforeSecond[1]?.messageId ?? ''),
        reply: digest(journey.requested.page.messages.at(-1)?.messageId ?? ''),
        curlConversation: digest(curlLane.conversationId ?? ''),
      },
      counts: {
        transcript: observation.transcript,
        handoffs: observation.handoffs,
        pendingTurns: observation.pendingTurns,
        conversations: observation.conversations,
        guardrailsRevision: observation.guardrailsRevision,
      },
      effects: {
        bookingLedger: bookingLedger.named ? (bookingLedger.present ? 'present' : 'absent') : 'not_named',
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
