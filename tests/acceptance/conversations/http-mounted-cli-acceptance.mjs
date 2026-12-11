#!/usr/bin/env node
/**
 * Conversations mounted CLI mode: **the installed quickstart against the real compiled listener**.
 *
 * This is one ordinary command of the mandatory `offline-consumer` group in
 * `tests/acceptance/conversations/run.mjs`, on a fresh application database and a fresh provider
 * ledger of its own. It is the mounted half of that group: the earlier unit drives the same
 * executable against a scripted loopback peer it composes in memory, so the service that really
 * commits is never contacted; here the peer is the normal compiled application and nothing is
 * scripted or read in-process.
 *
 * The one selectable mode is named explicitly on the command line — `--mounted-cli` — so this file
 * never runs implicitly and a later lane can be added beside it rather than instead of it. One run
 * proves, in order:
 *
 *   1. **Preconditions it refuses to guess.** The compiled listener and provisioner exist; the
 *      external offline installation resolves the published package inside its own `node_modules`
 *      and exposes the packaged binary; the configured interpreter can run the deterministic
 *      assistant; the two DSNs name two different literal-loopback databases, the application one
 *      freshly migrated and empty for this tenant and the ledger one carrying its own four tables;
 *      and the three literal loopback ports this run binds do not already answer.
 *   2. **The ordinary mounted composition.** The flag-off compiled process answers health and the
 *      Guardrails default revision is published through the ordinary operator route; the compiled
 *      provisioner provisions this fixture's principal and kid from a private `0600` manifest; the
 *      deterministic assistant runs with its held-reply fixture on its own port; and the flag-on
 *      compiled process reports its readiness line. Nothing of that composition is composed here.
 *   3. **A fixed trusted loopback response observer between the binary and that listener.** It is a
 *      small `node:http` server on a literal loopback port of its own. It forwards *only* this
 *      synthetic fixture's own ordinary v1 requests — its exact bearer, its exact subject and one of
 *      the eight declared route shapes — to the known loopback listener, and refuses anything else
 *      locally without forwarding it. A request body and a response entity travel as opaque bytes:
 *      it never records, parses or prints either one.
 *   4. **Real response loss, never a replaced backend status.** The observer reads one *normal
 *      committed success answer* of start, of send and of the trusted proof to the last byte — so
 *      the listener really committed — and then closes the socket with no answer at all. Nothing is
 *      synthesised, re-timed or re-statused: the caller's own view is "no response", which is the
 *      ambiguous POST outcome the quickstart pauses on (`status commit-unknown`, exit 75).
 *   5. **Durable resumption with the exact same identifiers.** Each pause is resumed by a *fresh*
 *      process: the identical start key replays the same conversation, and the saved message and
 *      proof are resumed by their bodyless retries only — no admitted text and no proof code is
 *      presented a second time. The journal is read between processes: `0600`, only the documented
 *      fields, no temporary file beside it, and the same K/C/M/H/S throughout.
 *   6. **One legitimate typed `429` from the backend.** In a dedicated disposable fixture the
 *      principal's own proof bucket is at its real ceiling in the window in force — one persisted,
 *      fully valid budget row, read from the library's actual ceilings, with no load traffic, no
 *      parser evasion, no invalid database state and no application configuration change. The
 *      ordinary bodyless proof retry of a second conversation therefore meets the backend's own `429`
 *      with `Retry-After`; the run reads the actual budget values, proves the refusal wrote no new
 *      admission and no new proof, waits boundedly for the next normal window, and finishes the same
 *      journal with one fresh resume.
 *   7. **Independent readback.** The application's own rows and the fixture provider's own ledger are
 *      read over separate connections: exactly one admitted inbound per conversation, one accepted
 *      receipt per `(C, M)`, one challenge scope naming the journal's `H`, one `verified` verdict, one
 *      reservation naming the journal's `S` whose own outcome is the settlement's `matched` slot, and
 *      — counted separately — the provider's pre-dedup invocation count beside its realised effect
 *      count, each exactly one per ordinary issue and per ordinary proof. No proof value, text, token
 *      or subject is read, compared or printed.
 *   8. **One ordinary send that never reaches the backend, and the definitive negative it leaves.** In
 *      a third dedicated journey the observer holds this fixture's own single normal send — its whole
 *      entity read, this run's own credential, subject and route confirmed — and neither forwards it
 *      nor writes anything back, so the transfer is lost in front of the service and no status is
 *      substituted for it. The quickstart's own 60-second invocation budget aborts that request, which
 *      is the ambiguous write it pauses on with the conversation and message id it had already saved.
 *      That saved id is then resumed bodylessly, which is the only recovery the contract documents for
 *      it: the backend spends it as a content-free negative tombstone and answers the definitive `409
 *      intake_not_committed`, the quickstart reads the state, retires the id and saves fresh-input
 *      work, and a resume with no value supplied asks for that input and writes nothing. One further
 *      resume with the fresh text commits a genuinely new message under a new client message id, so
 *      the tombstone still stands, the retired id carries no admission, scope, verdict or slot, and the
 *      old body is never presented a second time. Nothing is submitted for the fresh challenge, so it
 *      owns no scope, verdict or slot yet either; the proof row a submission would eventually write is
 *      created lazily, so what is read instead is the challenge's own issuance intent — one activated
 *      and prompted intent for the fresh message id, naming exactly the journal's `H`, and none for
 *      the retired id.
 *
 * Observations are deliberately scoped: a request count is what this observer saw the listener
 * answer (one exact app exchange each), a durable count is one exact row the application wrote, and
 * a provider count is either the pre-dedup entry count or the realised effect count — never one
 * number standing for both. The two settlement vocabularies are never exchanged either: the verdict's
 * own `ConversationProofResult` member is `verified`, while the reservation slot it settled is
 * `matched`.
 *
 * A stage that does not hold ends the run at that stage, so no later step is assumed to have happened
 * and a failed first lane never reaches the second lane's budget row. The held-transfer lane is last
 * for the same reason: its one hold is bounded by the quickstart's own budget and it stands on nothing
 * the earlier lanes left.
 *
 * Output is read as it streams, never as a suffix. Every child of this run — each quickstart process
 * from its first chunk until both of its streams have closed, the compiled provisioner, the compiled
 * listener and the assistant — is captured by `lib/child-stream-capture.mjs`: each stream is decoded
 * streaming, scanned chunk by chunk on its own, and holds one boolean per sentinel and one per fixed
 * output line, so a value that appeared long before the end still counts and one stream can never
 * satisfy the check for the other. Only a bounded tail of each stream is retained, and only for the
 * fixed lines a legitimate assertion reads (`status commit-unknown`, the receipt line, `kid=…`, the
 * readiness line). No concatenated stream is ever searched, and no captured text reaches a report: a
 * diagnostic is a static stage, an exit status and a bounded count, and nothing of it is printed even
 * when the assertion that failed was the one forbidding a secret.
 *
 * A claim about that output is made for a **complete** capture only: the child's own `close` arrived
 * inside the bound that waited for it, and every pipe it was given reached a clean readable end. A
 * shutdown whose final close went unconfirmed, a stream that errored (even after its own clean end, as
 * long as the child had not closed), a close before a stream's end, and an invocation that timed out and
 * was stopped without a confirmed drain are all the one fixed `incomplete_capture` stage — reported as
 * that literal, never as the text or the error that caused it — and the completion claim that rests on
 * them is then not made. A timed-out invocation still records its own bound assertion as that assertion,
 * so the two reasons a lane stopped are never merged into one sentence.
 *
 * What this run does **not** cover is stated, never implied: the group's broader matrix, the
 * operator-provisioned `--cli` stage of the offline helper and every acceptance group's standing
 * stay exactly as they are.
 *
 * ## Prerequisites, exactly
 *
 *   pnpm build                                     # the compiled listener and provisioner
 *   export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_mounted_cli
 *   export CONVERSATIONS_FIXTURE_LEDGER_DSN=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_mounted_cli_ledger
 *   pnpm db:migrate:deploy                         # including the Conversations HTTP budget migration
 *   psql "$CONVERSATIONS_FIXTURE_LEDGER_DSN" -v ON_ERROR_STOP=1 \
 *     -f tests/acceptance/conversations/fixture-issuance-ledger.sql
 *   export CONVERSATIONS_HTTP_PYTHON=/abs/python             # uvicorn, fastapi and PyYAML
 *   export CONVERSATIONS_OFFLINE_CONSUMER_DIR=/abs/consumer  # `bash offline-consumer.sh` prints one
 *   node tests/acceptance/conversations/http-mounted-cli-acceptance.mjs --mounted-cli
 *
 * Optional, non-secret controls: `CONVERSATIONS_CLI_APP_PORT` (16492), `CONVERSATIONS_CLI_AI_PORT`
 * (16491) and `CONVERSATIONS_CLI_OBSERVER_PORT` (16493). The run refuses a port that already answers
 * rather than sharing a listener, and the observer port is never the application's.
 *
 * Exit `0` means every assertion passed, `1` means one failed, and `2` means a precondition is
 * missing. No text, code, credential, DSN, key or proof value is printed: reports carry static stages,
 * statuses, enum members, instants and bounded counts only, and neither the captured output of a child
 * nor a value the run's journal holds is ever one of them.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveInstalledPackage } from './lib/installed-artifact.mjs';
import {
  DEFAULT_TAIL_CHARS,
  attachChildCapture,
  boundedDelay,
  captureIsComplete,
  stopCapturedChild,
} from './lib/child-stream-capture.mjs';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const API_DIR = join(ROOT, 'apps/api');
const AI_DIR = join(ROOT, 'apps/ai-service');
const apiRequire = createRequire(join(API_DIR, 'package.json'));

// ------------------------------------------------------------------ reporting and bounded failure

const results = [];
let failed = 0;
let preconditionMissing = false;

/**
 * One assertion, its name and its detail both written by this file.
 *
 * A detail is a static label plus an explicit safe value: an exit code, an HTTP status, an enum member
 * this file compares against, or a bounded count. Nothing here filters, trims or redacts — a shape test
 * over the text would accept any short token a child happened to print, so a call site that hands over
 * captured output, a journal phase value or a raw header would be the defect rather than a disclosure
 * this function could prevent. Every call site is therefore held to labels and numbers only.
 */
function check(name, ok, detail = '') {
  results.push(ok === true);
  if (ok !== true) failed += 1;
  console.log(`${ok === true ? 'PASS' : 'FAIL'}  ${name}${ok === true || detail === '' ? '' : ` (${detail})`}`);
}

/**
 * A stage that did not hold.
 *
 * It is recorded as the failure it is and then ends the run: every later stage of these lanes assumes
 * the one before it reached the state it left. Nothing is claimed about a surface on the far side of a
 * stage that never held — in particular, a failed first lane never goes on to record the second lane's
 * budget row, so a broken journey can never seed an unrelated throttle.
 */
class PhaseFailure extends Error {}

/**
 * One gating assertion: reported exactly like `check`, and the run stops when it does not hold.
 *
 * `phase` is for the stages the rest of a lane stands on. Observations that only describe a state
 * already reached — counts, enum members, absence of a secret — stay `check`, so one broken count does
 * not hide the other evidence of the same stage.
 */
function phase(name, ok, detail = '') {
  check(name, ok, detail);
  // The name is a literal of this file, so it is carried verbatim: nothing read from a child
  // can reach it, and the stop report then names the one stage that did not hold.
  if (ok !== true) throw new PhaseFailure(name);
}

/**
 * One lane's own boundary: a lane that recorded any failure ends the run when it returns.
 *
 * The stages inside a lane stop it at the first one that does not hold; this closes the same door
 * behind a lane whose observations failed after every stage of it held, so the next lane — which
 * writes a durable budget row and waits for a window — is never reached on a broken journey.
 */
function laneBoundary(label, failedBefore) {
  if (failed > failedBefore) throw new PhaseFailure(`the ${label} lane did not hold`);
}

/** A missing precondition: reported, given its own exit code, and never a claim about the surface. */
class Precondition extends Error {}

function fatal(message) {
  // A precondition sentence is a literal of this file, naming a variable and never its value.
  throw new Precondition(message);
}

// ---------------------------------------------------------------------------------- run material

/** The one selectable mode of this file, named on the command line. */
const MODE = '--mounted-cli';
const argv = process.argv.slice(2);
if (argv.length !== 1 || argv[0] !== MODE) {
  console.error(`mounted cli acceptance: pass exactly one mode: ${MODE}`);
  process.exit(2);
}

const HOST = '127.0.0.1';
const HEALTH_TIMEOUT_MS = 2_000;
const READY_TIMEOUT_MS = 120_000;
const REQUEST_TIMEOUT_MS = 20_000;
const INVOCATION_BOUND_MS = 120_000;
/** The bounded tail of one stream this run keeps for its own fixed output assertions. */
const CAPTURE_LIMIT = DEFAULT_TAIL_CHARS;
/**
 * The one fixed diagnostic a completion claim carries when its capture was not complete.
 *
 * A check that reads a child's output says nothing at all unless that child's close arrived and every
 * pipe it was given reached a clean readable end: this literal names that fact, so a report never has to
 * carry the captured text, the error or the state that was missing.
 */
const INCOMPLETE_CAPTURE = 'incomplete_capture';
/** The one fixed diagnostic a publication check carries: the revision it refused is never interpolated. */
const UNEXPECTED_REVISION = 'unexpected_revision';
/** One entity this observer ever buffers: a request or an answer of this surface is far smaller. */
const ENTITY_LIMIT = 64 * 1024;
/** The journal is a few hundred bytes of identifiers; the quickstart writes nothing else. */
const JOURNAL_MAX_BYTES = 1_024;
const JOURNAL_KEYS = ['origin', 'phase', 'k', 'c', 'm', 'h', 's'];
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/**
 * The fixed synthetic identities of this mode.
 *
 * One tenant, one principal, one kid carrying the whole scope ceiling, one configured endpoint and
 * one scoped subject, all of them literals so two runs compare the same names. The bearer secret,
 * the operator and service tokens and the verification code are generated per run and travel only in
 * a child's environment, a request header and a private `0600` input file.
 */
const COMPANY_ID = '3c9d1e2f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const PRINCIPAL_ID = '5d0e2f3a-6b7c-4d8e-9f0a-1b2c3d4e5f60';
const KID_ID = '6e1f3a4b-7c8d-4e9f-8a1b-2c3d4e5f6071';
const OPERATOR_ID = 'e5c0ffee-0000-4000-8000-00000000c11a';
const ENDPOINT = 'local.fixture.mounted-cli';
const SUBJECT = 'synthetic-mounted-cli-subject-0001';
const SCOPES = ['conversations:start', 'conversations:send', 'conversations:read', 'conversations:verify'];
/**
 * The predetermined synthetic text of every lane.
 *
 * It is the mounted SDK fixture's own approved appointment text, unchanged: an ordinary first turn
 * about the booking this composition serves, so the admitted message genuinely opens a case of it, the
 * backend issues that case's challenge, exactly one proof settles against it and the ordinary verified
 * read completes. A text of this file's own invention would prove only that some message was accepted.
 * Nothing of it is looked up — the case, its booking and its scope are the composition's own — and it
 * is asserted by absence only, never printed.
 */
const LANE_TEXT = 'Synthetic mounted recovery: could I move my appointment to Friday?';
const KID_SECRET = randomBytes(32).toString('base64url');
const OPERATOR_TOKEN = `synthetic-mounted-cli-operator-${randomBytes(16).toString('hex')}`;
const AI_SERVICE_TOKEN = `synthetic-mounted-cli-assistant-${randomBytes(16).toString('hex')}`;
const VERIFICATION_CODE = String(100_000 + (randomBytes(4).readUInt32BE(0) % 900_000));
const BEARER = `tkc_${KID_ID}.${KID_SECRET}`;
/** Everything no output, journal or captured log of this run may carry. */
const SECRETS = [
  ['message text', LANE_TEXT],
  ['verification code', VERIFICATION_CODE],
  ['bearer token', BEARER],
  ['kid secret', KID_SECRET],
  ['subject', SUBJECT],
  ['operator token', OPERATOR_TOKEN],
  ['service token', AI_SERVICE_TOKEN],
];
/**
 * The one table the compiled provisioner is scanned with: the values above, plus this run's own DSN
 * prefixes, because that process is the one whose output the "no database URL" claim is about. It is
 * passed to that command alone and adds no claim to any other.
 */
const PROVISIONING_SENTINELS = [...SECRETS, ['database url', 'postgresql://']];

function literalPort(variable, fallback) {
  const raw = process.env[variable]?.trim() ?? '';
  if (raw === '') return fallback;
  if (!/^[0-9]{1,5}$/u.test(raw)) fatal(`${variable} must be a decimal port number.`);
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) fatal(`${variable} must be a port a process may bind.`);
  return port;
}

function requiredVariable(variable) {
  const value = process.env[variable]?.trim() ?? '';
  if (value === '') fatal(`${variable} is required.`);
  return value;
}

const APP_PORT = literalPort('CONVERSATIONS_CLI_APP_PORT', 16492);
const AI_PORT = literalPort('CONVERSATIONS_CLI_AI_PORT', 16491);
const OBSERVER_PORT = literalPort('CONVERSATIONS_CLI_OBSERVER_PORT', 16493);
if (new Set([APP_PORT, AI_PORT, OBSERVER_PORT]).size !== 3) {
  fatal('the application, assistant and observer ports must be three different ports.');
}
const APP_ORIGIN = `http://${HOST}:${APP_PORT}`;
const AI_ORIGIN = `http://${HOST}:${AI_PORT}`;
const OBSERVER_ORIGIN = `http://${HOST}:${OBSERVER_PORT}`;
const BASE_PATH = '/v1/conversations';

// ------------------------------------------------------------------------------------ preconditions

const { checkLoopbackDatabaseUrlFor } = apiRequire('./dist/conversations/database-url.js');
const { DEFAULT_GUARD_SETTINGS } = apiRequire('@teekirol/guardrails');
const { HTTP_BUDGET_CEILINGS, HTTP_BUDGET_WINDOW_MS, PrismaClient } = apiRequire('@teekirol/db');

/** One configured DSN, checked by the rule the compiled process itself will apply to it. */
function checkedDsn(variable) {
  const checked = checkLoopbackDatabaseUrlFor(variable, process.env[variable] ?? '');
  if (!checked.ok) fatal(checked.issue);
  let host;
  try {
    host = new URL(checked.url).hostname;
  } catch {
    host = fatal(`${variable} must be a PostgreSQL URL.`);
  }
  if (host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') {
    fatal(`${variable} must name a literal numeric loopback address.`);
  }
  return checked;
}

/**
 * The configured inputs, resolved once before anything is started.
 *
 * These are decided at the top of the file, so a missing precondition is reported as exactly that —
 * one bounded sentence and the documented exit code — and never as an exception from a run that had
 * already begun. Nothing is spawned, created or written before this block succeeds.
 */
const { APPLICATION, LEDGER, PYTHON, INSTALLATION } = (() => {
  try {
    const application = checkedDsn('DATABASE_URL');
    const ledger = checkedDsn('CONVERSATIONS_FIXTURE_LEDGER_DSN');
    if (application.database === ledger.database) {
      fatal('DATABASE_URL and CONVERSATIONS_FIXTURE_LEDGER_DSN must name two different databases.');
    }
    const python = requiredVariable('CONVERSATIONS_HTTP_PYTHON');
    if (!existsSync(python)) fatal('CONVERSATIONS_HTTP_PYTHON must be an existing absolute interpreter path.');

    // The external offline installation, and the packaged binary inside it.
    const consumerDir = requiredVariable('CONVERSATIONS_OFFLINE_CONSUMER_DIR');
    let resolved;
    try {
      resolved = resolveInstalledPackage({ consumerDir, repositoryRoot: ROOT });
    } catch (error) {
      fatal(`the external offline installation is not usable: ${error?.code ?? 'refused'}`);
    }
    const packaged = join(resolved.consumerRoot, 'node_modules', '.bin', 'teekirol-conversations-quickstart');
    const declared = join(resolved.installedRoot, 'dist', 'cli', 'main.js');
    const present = [packaged, declared].filter((path) => existsSync(path));
    if (present.length === 0) {
      fatal('the external offline installation exposes no quickstart binary: run the offline helper first.');
    }
    return {
      APPLICATION: application,
      LEDGER: ledger,
      PYTHON: python,
      INSTALLATION: { entry: declared, command: present[0] },
    };
  } catch (error) {
    if (!(error instanceof Precondition)) throw error;
    console.error(`mounted cli acceptance: ${error.message}`);
    process.exit(2);
  }
})();

/** One bounded health read of one loopback origin. */
async function health(origin) {
  const response = await fetch(`${origin}/health`, { redirect: 'error', signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: response.status, body };
}

/** A port that already answers belongs to another process, so it is refused rather than shared. */
async function requireFreePorts() {
  for (const [label, port] of [['application', APP_PORT], ['assistant', AI_PORT], ['observer', OBSERVER_PORT]]) {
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

async function withClient(url, work) {
  const client = new PrismaClient({ datasourceUrl: url });
  try {
    return await work(client);
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * The application database has to be this fixture's own, empty one.
 *
 * Provisioning is immutable by design, so a database that already holds a provisioned kid for this
 * company can only answer a new manifest with a refusal. That is a precondition, not a finding.
 */
async function requireFreshApplicationDatabase() {
  try {
    const rows = await withClient(APPLICATION.url, (client) =>
      client.$queryRawUnsafe(
        'SELECT count(*)::int AS count FROM "ConversationKid" WHERE "companyId" = $1::uuid',
        COMPANY_ID,
      ),
    );
    if (Number(rows[0]?.count ?? 0) !== 0) {
      fatal('DATABASE_URL already holds a provisioned kid: run this mode against a fresh migrated database.');
    }
  } catch (error) {
    if (error instanceof Precondition) throw error;
    fatal('DATABASE_URL could not be read: it must be the migrated application database.');
  }
}

/** The provider ledger's four tables, proved present on a read-only connection. */
async function requireProviderLedgerTables() {
  try {
    const rows = await withClient(LEDGER.url, (client) =>
      client.$queryRawUnsafe(`
        SELECT to_regclass('conversations_fixture.issuance_invocation') IS NOT NULL AS "issuanceInvocation",
               to_regclass('conversations_fixture.issuance_acceptance') IS NOT NULL AS "issuanceAcceptance",
               to_regclass('conversations_fixture.proof_check_invocation') IS NOT NULL AS "proofInvocation",
               to_regclass('conversations_fixture.proof_check_result') IS NOT NULL AS "proofResult"
      `),
    );
    const row = rows[0] ?? {};
    const present = row.issuanceInvocation === true && row.issuanceAcceptance === true
      && row.proofInvocation === true && row.proofResult === true;
    if (!present) {
      fatal('CONVERSATIONS_FIXTURE_LEDGER_DSN has no four fixture tables: apply fixture-issuance-ledger.sql first.');
    }
    check('the provider ledger carries its own four tables, read only', present);
  } catch (error) {
    if (error instanceof Precondition) throw error;
    fatal('CONVERSATIONS_FIXTURE_LEDGER_DSN could not be read: it must be the dedicated ledger database.');
  }
}
// --------------------------------------------------------------------------------- child processes

/**
 * One child, its bounded per-stream capture, and its own exit facts.
 *
 * `input` is how a child that reads protected input receives it: the bytes are the child's own
 * standard input descriptor and never an argument of the command that runs it.
 *
 * Both streams are captured from the moment they start until they have closed
 * (`lib/child-stream-capture.mjs`): each chunk is decoded streaming and scanned on its own, one boolean
 * per sentinel and one per fixed output line, and only a bounded tail is retained for the legitimate
 * fixed-line assertions. `exited` settles on the child's own `close` — after its stdio has closed and
 * the capture has drained — so no caller can read a tail or a match while bytes are still arriving. A
 * spawn that never started is an ordinary exit fact here (`code -2`, stdio drained) rather than an
 * unhandled `error` event.
 */
function captureProcess({ label, command, args, env, cwd, input = null, sentinels = SECRETS, needles = [] }) {
  const descriptor = input === null ? 'ignore' : openSync(input, 'r');
  let child;
  try {
    child = spawn(command, args, { env, cwd, stdio: [descriptor, 'pipe', 'pipe'] });
  } finally {
    if (input !== null) closeSync(descriptor);
  }
  const attached = attachChildCapture(child, { sentinels, needles, tailChars: CAPTURE_LIMIT });
  const state = {
    label,
    child,
    capture: attached.capture,
    drained: attached.drained,
    code: undefined,
    signal: undefined,
    spawnFailed: false,
  };
  child.once('error', () => {
    // A process that could not be started still closes its stdio and reports its own exit fact; the
    // listener keeps this run from crashing on the event, and nothing of the error is ever printed.
    state.spawnFailed = true;
  });
  state.exited = new Promise((settle) => {
    child.once('close', (code, signal) => {
      state.code = code;
      state.signal = signal;
      // `close` already follows the closed stdio; awaiting the capture makes the ordering explicit and
      // is what "confirmed only after the streams have drained" means for every tail read below.
      state.drained.then(() => settle({ code, signal }));
    });
  });
  return state;
}

/** One ordinary bounded wait a loop keeps: the clearable variant lives beside the capture library. */
function sleep(milliseconds) {
  return new Promise((settle) => setTimeout(settle, milliseconds));
}

// --------------------------------------------------------------------------------- the composition

const RUN_ROOT = mkdtempSync(join(tmpdir(), 'teekirol-mounted-cli-'));
chmodSync(RUN_ROOT, 0o700);
/** Every process this run owns, and every application's captured output, kept for the last check. */
const started = { applications: [], assistants: [], logs: [] };

function privateDir(prefix) {
  const path = mkdtempSync(join(RUN_ROOT, prefix));
  chmodSync(path, 0o700);
  return path;
}

/** The manifest the compiled offline provisioner reads: private, `0600`, inside this run's root. */
const MANIFEST_PATH = join(privateDir('manifest-'), 'provisioning.json');

/**
 * The one keyring set of this run, generated once and shared by every process of it.
 *
 * A per-process value would be a different keyring on each side of the flag: the provisioner would
 * store one digest and the enabled listener would verify against another, so the credential, the
 * scoped subject and the budget's subject digests would all be about different material. These four
 * are therefore resolved exactly once, here, and never re-derived.
 */
const CREDENTIAL_KEYS = `v1=${randomBytes(32).toString('base64url')}`;
const SUBJECT_KEYS = `v1=${randomBytes(32).toString('base64url')}`;
const HANDLE_KEY = randomBytes(32).toString('base64url');
const CURSOR_KEY = randomBytes(32).toString('base64url');

/**
 * The fixture configuration every compiled process of this run shares.
 *
 * The tenant, the keyrings, the two databases, the manifest and the assistant's signing token are
 * identical on both sides of the flag, so what a later process answers is the earlier one's durable
 * state. This is the documented fixture posture unchanged: no setting of this composition is
 * retyped, relaxed or overridden for the lanes below.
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

/** One compiled process's explicit environment: its own trusted private fixture directory. */
function appEnv({ flag }) {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    TMPDIR: tmpdir(),
    PORT: String(APP_PORT),
    CONCIERGE_FIXTURE_DIR: privateDir('fixture-'),
    CONCIERGE_CONVERSATIONS_API_ENABLED: flag,
    ...conversationFixtureEnv(),
  };
}

/**
 * The fixed sentences the enabled boot may print, and the stage each one names.
 *
 * The enabled path is held to a closed vocabulary, so a refused boot is recognised by one of these
 * literals and reported as the stage it refused at. Each sentence is a needle of the child's own
 * per-stream capture, which records that it appeared without retaining the text it appeared in: a stage
 * is never inferred from, and no output is ever printed from, whatever else a child wrote.
 */
const READINESS_LINE = 'conversations api: listening';
const STARTUP_STAGES = [
  ['mode', 'conversations api: the enabled surface is a local fixture only'],
  ['config', 'conversations api: the enabled fixture configuration was refused'],
  ['compose', 'conversations api: the enabled fixture composition was refused'],
  ['readiness', 'conversations api: the mount readiness checks did not pass'],
  ['mount', 'conversations api: the mounted surface could not be started'],
];
/** Every fixed sentence a compiled listener of this run may be recognised by, as capture needles. */
const STARTUP_MARKERS = [READINESS_LINE, ...STARTUP_STAGES.map(([, sentence]) => sentence)];

/**
 * The one fixed startup stage this process refused at, or `null` while it has refused nothing.
 *
 * Each stream is asked on its own: the sentences are whole lines a child writes to one stream or the
 * other, and the two streams are never concatenated into a text that was never printed.
 */
function startupStage(state) {
  if (state === null || state === undefined) return null;
  for (const [stage, sentence] of STARTUP_STAGES) {
    if (state.capture.needleFound('stdout', sentence) || state.capture.needleFound('stderr', sentence)) {
      return stage;
    }
  }
  return null;
}

/** A bounded wait for one process's own readiness line, ended early by a refusal or an exit. */
async function waitForStartupLine(state, marker) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    if (state.capture.needleFound('stdout', marker)) return { ready: true, stage: null };
    const stage = startupStage(state);
    if (stage !== null) return { ready: false, stage };
    if (state.code !== undefined) return { ready: false, stage: null };
    if (Date.now() >= deadline) return { ready: false, stage: null };
    await sleep(100);
  }
}

async function waitForHealth(state, origin, label) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    if (state.code !== undefined) {
      const stage = startupStage(state);
      // A process that never started has its own stage; a bounded exit status is all a report carries.
      fatal(
        `${label} exited before it was ready (code=${state.code ?? 'signal'}`
          + `${state.spawnFailed ? ', stage=spawn' : stage === null ? '' : `, stage=${stage}`}).`,
      );
    }
    try {
      const answer = await health(origin);
      if (answer.status === 200 && answer.body?.status === 'ok') return;
    } catch {
      // Not listening yet: the next attempt after the interval.
    }
    if (Date.now() >= deadline) fatal(`${label} did not answer its health route within its bound.`);
    await sleep(250);
  }
}

async function startApplication({ label, flag }) {
  const state = captureProcess({
    label,
    command: process.execPath,
    args: [join(API_DIR, 'dist/main.js')],
    env: appEnv({ flag }),
    cwd: ROOT,
    needles: STARTUP_MARKERS,
  });
  started.applications.push(state);
  started.logs.push(state);
  await waitForHealth(state, APP_ORIGIN, label);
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
    sentinels: PROVISIONING_SENTINELS,
    needles: [`kid=${KID_ID}`],
  });
  const { code } = await state.exited;
  phase('offline provisioning succeeds', code === 0, `code=${code ?? 'signal'}`);
  // Its own lines are evidence only if the capture that holds them is whole: the provisioner closed and
  // both of its pipes reached a clean readable end.
  phase(
    'the offline provisioning capture is complete',
    captureIsComplete(state),
    `stage=${INCOMPLETE_CAPTURE}`,
  );
  // The line it must carry is a needle of the stream, so it is found wherever it was printed; a
  // failure names the stage and the bounded sizes of the two streams, never the text of either.
  phase(
    'offline provisioning reports this manifest kid',
    state.capture.needleFound('stdout', `kid=${KID_ID}`),
    `stdout_bytes=${state.capture.bytes('stdout')} stderr_bytes=${state.capture.bytes('stderr')}`,
  );
  check(
    'offline provisioning printed no secret, code or DSN',
    !state.capture.matched('stdout') && !state.capture.matched('stderr'),
    `stdout=${state.capture.matchedLabels('stdout').length}`
      + ` stderr=${state.capture.matchedLabels('stderr').length}`,
  );
}

/** The real Guardrails default revision, as the ordinary operator route publishes it. */
function defaultRevisionBody() {
  return {
    expectedRevision: null,
    limits: DEFAULT_GUARD_SETTINGS.limits,
    pii: Object.entries(DEFAULT_GUARD_SETTINGS.pii).flatMap(([direction, rules]) =>
      Object.entries(rules).map(([piiClass, handling]) => ({ direction, piiClass, handling })),
    ),
  };
}

/** The flag-off process publishes the first revision the enabled surface's readiness requires. */
async function publishDefaultRevision() {
  const response = await fetch(`${APP_ORIGIN}/guard-settings/versions`, {
    method: 'PUT',
    redirect: 'error',
    headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(defaultRevisionBody()),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  phase('the Guardrails default revision publishes', response.status === 200, `status=${response.status}`);
  // The check constrains the value; the detail must not restate it. A body of any shape is the child's
  // own answer, so a failed comparison reports the fixed label rather than the revision it refused.
  const revision = body?.revision?.revision;
  phase('the published revision is the first one', revision === 1, `stage=${UNEXPECTED_REVISION}`);
}

function startAssistant() {
  const state = captureProcess({
    label: 'assistant',
    command: PYTHON,
    args: ['-m', 'uvicorn', 'app.main:app', '--host', HOST, '--port', String(AI_PORT)],
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      TMPDIR: tmpdir(),
      PYTHONDONTWRITEBYTECODE: '1',
      TEEKIROL_AI_PROVIDER: 'deterministic',
      TEEKIROL_AI_HELD_REPLY_FIXTURE: 'true',
      TEEKIROL_AI_SERVICE_TOKEN: AI_SERVICE_TOKEN,
      TEEKIROL_AI_COMPANY_ID: COMPANY_ID,
    },
    cwd: AI_DIR,
  });
  started.assistants.push(state);
  return state;
}

// ----------------------------------------------------------------------------- the response observer

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const route = (suffix) => new RegExp(`^${BASE_PATH}${suffix}$`, 'u');

/** The headers one hop never relays: they describe the connection this observer itself holds. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'proxy-authorization',
  'proxy-connection',
  'content-length',
  'host',
]);

/**
 * The eight declared route shapes of this surface, matched on the method that was actually sent.
 *
 * A method or a shape outside this list is not this fixture's ordinary request: the observer refuses
 * it locally and never forwards it to the listener. `POST …/messages` is the send and
 * `GET …/messages` the page; neither retry suffix is the submission it retries.
 */
const ROUTES = [
  ['verify_retry', 'POST', route(`/(${UUID})/verification/(${UUID})/submissions/(${UUID})/retry`)],
  ['send_retry', 'POST', route(`/(${UUID})/messages/(${UUID})/retry`)],
  ['handoff', 'POST', route(`/(${UUID})/handoff`)],
  ['verification', 'POST', route(`/(${UUID})/verification`)],
  ['send', 'POST', route(`/(${UUID})/messages`)],
  ['start', 'POST', route('')],
  ['page', 'GET', route(`/(${UUID})/messages`)],
  ['state', 'GET', route(`/(${UUID})`)],
];

function classify(method, pathname) {
  for (const [operation, expected, pattern] of ROUTES) {
    if (method === expected && pattern.test(pathname)) return operation;
  }
  return 'other';
}

/** One request entity, bounded, as opaque bytes: this observer never records or prints its content. */
function collectEntity(request) {
  return new Promise((settle, fail) => {
    const chunks = [];
    let bytes = 0;
    request.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes <= ENTITY_LIMIT) chunks.push(chunk);
    });
    request.on('end', () => settle({ bytes, entity: Buffer.concat(chunks), overflow: bytes > ENTITY_LIMIT }));
    request.on('error', fail);
  });
}

/**
 * The fixed trusted loopback response observer between the packaged binary and the compiled listener.
 *
 * It knows exactly one origin (the listener it forwards to), one bearer and one subject (this
 * fixture's) and a bounded list of answers to discard. The one header it states for itself is the
 * surface's normal `Authorization: Bearer <secret>` — the same credential its own admission check
 * proved, in the scheme that check read — beside this fixture's subject. An ordinary request is
 * forwarded unchanged and the listener's own answer is relayed unchanged; an answer selected for loss
 * is read to its last byte and then the socket is closed with nothing written, which is a genuinely
 * lost response and not a substituted status; a request selected for a hold is read to its last byte
 * and then neither forwarded nor answered, which is a genuinely lost transfer. Each exchange is
 * recorded as a method, a path, an entity size, the listener's own status and whether that answer was
 * delivered — never a header value, a body or a proof value.
 */
function createObserver() {
  const records = [];
  const dropNext = new Map();
  const holdNext = new Map();

  const forward = (incoming, outgoing, operation, record, entity) => {
    // Every ordinary header the caller sent is carried through, apart from the connection-level ones
    // and the three this hop states for itself: the credential and subject it has already proved are
    // this fixture's, and the length is the entity it actually holds.
    const headers = {};
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (HOP_BY_HOP.has(name) || name === 'authorization' || name === 'x-teekirol-subject') continue;
      if (typeof value === 'string') headers[name] = value;
    }
    headers.accept = headers.accept ?? 'application/json';
    // The normal header the surface authenticates with, exactly as the caller proved it above: the
    // scheme and the secret, never the bare secret, which no listener reads as an `Authorization`.
    headers.authorization = `Bearer ${BEARER}`;
    headers['x-teekirol-subject'] = SUBJECT;
    headers['content-length'] = String(entity.length);
    const upstream = httpRequest(
      {
        host: HOST,
        port: APP_PORT,
        method: incoming.method,
        path: `${record.path}${record.query}`,
        headers,
      },
      (answer) => {
        const chunks = [];
        let size = 0;
        answer.on('data', (chunk) => {
          size += chunk.length;
          if (size <= ENTITY_LIMIT) chunks.push(chunk);
        });
        answer.on('error', () => outgoing.destroy());
        answer.on('end', () => {
          const payload = Buffer.concat(chunks);
          record.forwarded = true;
          record.backendStatus = answer.statusCode ?? 0;
          const retryAfter = answer.headers['retry-after'];
          record.retryAfter = typeof retryAfter === 'string' ? retryAfter : null;
          const selected = (dropNext.get(operation) ?? 0) > 0;
          if (selected && record.backendStatus >= 200 && record.backendStatus < 300) {
            // The listener committed and answered; that answer is discarded here. No status, header or
            // entity is invented in its place, so the caller sees no response at all.
            dropNext.set(operation, (dropNext.get(operation) ?? 1) - 1);
            record.delivered = false;
            incoming.socket?.destroy();
            return;
          }
          const relayed = {};
          for (const [name, value] of Object.entries(answer.headers)) {
            if (HOP_BY_HOP.has(name)) continue;
            if (typeof value === 'string') relayed[name] = value;
          }
          relayed['content-length'] = String(payload.length);
          record.delivered = true;
          outgoing.writeHead(record.backendStatus, relayed);
          outgoing.end(payload);
        });
      },
    );
    upstream.setTimeout(REQUEST_TIMEOUT_MS, () => upstream.destroy(new Error('bound')));
    upstream.on('error', () => outgoing.destroy());
    upstream.end(entity);
  };

  const server = createServer((incoming, outgoing) => {
    const url = new URL(incoming.url ?? '/', 'http://127.0.0.1');
    const operation = classify(incoming.method ?? '', url.pathname);
    const record = {
      operation,
      method: incoming.method ?? '',
      path: url.pathname,
      query: url.search,
      bodyBytes: 0,
      idempotencyKey: typeof incoming.headers['idempotency-key'] === 'string'
        ? incoming.headers['idempotency-key']
        : '',
      forwarded: false,
      delivered: false,
      backendStatus: null,
      retryAfter: null,
      refused: false,
      held: false,
      heldMs: null,
      heldReleased: false,
    };
    records.push(record);
    collectEntity(incoming)
      .then(({ bytes, entity, overflow }) => {
        record.bodyBytes = bytes;
        // Only this synthetic fixture's own ordinary request is ever forwarded.
        if (
          operation === 'other'
          || overflow
          || incoming.headers.authorization !== `Bearer ${BEARER}`
          || (incoming.headers['x-teekirol-subject'] ?? '') !== SUBJECT
        ) {
          record.refused = true;
          outgoing.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          outgoing.end('');
          return;
        }
        // A selected request of this fixture's own is held where it is: this hop never forwards it,
        // invents no answer and writes nothing back, so the caller's own invocation budget is what
        // ends the wait. The connection is only watched, so the relay can report when that happened.
        if ((holdNext.get(operation) ?? 0) > 0) {
          holdNext.set(operation, (holdNext.get(operation) ?? 1) - 1);
          record.held = true;
          record.heldAt = Date.now();
          const released = () => {
            if (record.heldReleased) return;
            record.heldReleased = true;
            record.heldMs = Date.now() - record.heldAt;
          };
          // The request object's own close is the end of the message, not of the connection, so the
          // hold is watched on the answer and on the socket: whichever ends first is the caller
          // going away from a request this hop never answered.
          outgoing.once('close', released);
          incoming.socket?.once('close', released);
          incoming.on('error', () => undefined);
          outgoing.on('error', () => undefined);
          return;
        }
        forward(incoming, outgoing, operation, record, entity);
      })
      .catch(() => outgoing.destroy());
  });

  return new Promise((settle, fail) => {
    server.once('error', fail);
    server.listen(OBSERVER_PORT, HOST, () => {
      server.removeListener('error', fail);
      settle({
        records,
        /** Select this operation's next normal success answer to be lost, once. */
        drop(operation) {
          dropNext.set(operation, (dropNext.get(operation) ?? 0) + 1);
        },
        /**
         * Select this operation's next request of this fixture's own to be held, once.
         *
         * It is a transfer that never reaches the listener at all — the entity is read here and then
         * nothing is forwarded and nothing is written — so what the caller sees is its own budget
         * ending an unanswered request, never a substituted answer.
         */
        hold(operation) {
          holdNext.set(operation, (holdNext.get(operation) ?? 0) + 1);
        },
        close: () =>
          new Promise((closed) => {
            server.closeAllConnections();
            server.close(() => closed());
          }),
      });
    });
  });
}

// --------------------------------------------------------------------------------- the quickstart

/**
 * One journey's own private journal directory and its protected inputs.
 *
 * The quickstart consumes one line per prompt in the order it prompts, and a resumed process starts
 * its reader at the first line again, so each invocation is given exactly the lines it will ask for:
 * the text alone, the code alone, the text and then the code, or one blank line, which the contract
 * reads as no value supplied. Every file is `0600` inside this
 * run's own private tree, and the code is only ever in a file whose whole purpose is that one
 * prompt — never beside the text it does not belong with.
 */
function journey(prefix) {
  const root = privateDir(`journey-${prefix}-`);
  const journalDirectory = join(root, 'journal');
  mkdirSync(journalDirectory, { mode: 0o700 });
  const protectedInput = (name, supplied) => {
    const path = join(root, name);
    writeFileSync(path, `${supplied.join('\n')}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
    return path;
  };
  return {
    journal: join(journalDirectory, 'attempt.json'),
    journalDirectory,
    textOnly: protectedInput('text.txt', [LANE_TEXT]),
    codeOnly: protectedInput('code.txt', [VERIFICATION_CODE]),
    textThenCode: protectedInput('input.txt', [LANE_TEXT, VERIFICATION_CODE]),
    blankOnly: protectedInput('blank.txt', ['']),
  };
}

/**
 * One invocation of the *installed* packaged binary, as a child of this ordinary process.
 *
 * The protected input travels as the child's standard input descriptor, so neither the text nor the
 * code is ever an argument or an environment value, and the origin the executable is given is the
 * observer — never the listener.
 */
async function runQuickstart(lane, mode, input) {
  const state = captureProcess({
    label: `quickstart-${mode}`,
    command: INSTALLATION.command,
    args: mode === 'state' ? ['--state', lane.journal] : ['--resume', lane.journal],
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: lane.journalDirectory,
      TMPDIR: lane.journalDirectory,
      TEEKIROL_URL: OBSERVER_ORIGIN,
      TEEKIROL_TOKEN: BEARER,
      TEEKIROL_SUBJECT: SUBJECT,
    },
    cwd: lane.journalDirectory,
    input,
  });
  const bound = boundedDelay(INVOCATION_BOUND_MS);
  const settled = await Promise.race([state.exited, bound.promise]);
  bound.clear();
  if (settled === null) {
    const shutdown = await stopCapturedChild(state);
    // A started run that never settles is a failure, not a missing precondition: nothing is claimed. Its
    // own timeout is the distinct assertion this path exists for, so it is recorded as itself, and the
    // shutdown that followed is reported for what it confirmed — a capture that never drained names the
    // one fixed stage instead of passing for a clean stop.
    check(`the ${mode} invocation finished inside its bound`, false);
    check(
      `the timed-out ${mode} invocation was stopped with a complete capture`,
      shutdown.complete,
      `stage=${INCOMPLETE_CAPTURE}`,
    );
    throw new Error('invocation bound');
  }
  // Everything read below is evidence of a complete capture only: the invocation exited by itself and
  // each of its pipes reached a clean readable end, rather than one of them erroring or closing early.
  phase(
    `the ${mode} invocation's capture is complete`,
    captureIsComplete(state),
    `stage=${INCOMPLETE_CAPTURE}`,
  );
  // `exited` settles only after the child's stdio closed and both streams drained, so what follows is
  // read from a complete capture: the bounded tail for this lane's fixed lines, and the per-stream
  // booleans for what the process must never have printed anywhere.
  const invocation = {
    mode,
    code: settled.code,
    signal: settled.signal,
    /** The bounded end of each stream, for the fixed output lines a lane legitimately asserts. */
    stdout: state.capture.tail('stdout'),
    stderr: state.capture.tail('stderr'),
  };
  check(
    `the ${mode} invocation exited by itself and carried no secret`,
    invocation.signal === null
      && !state.capture.matched('stdout')
      && !state.capture.matched('stderr'),
    `code=${invocation.code ?? 'signal'}`
      + ` stdout=${state.capture.matchedLabels('stdout').length}`
      + ` stderr=${state.capture.matchedLabels('stderr').length}`,
  );
  return invocation;
}

function lines(text) {
  return text.split('\n').filter((line) => line !== '');
}

/** The journal exactly as the quickstart may have written it: private, bounded and closed. */
function readJournal(lane) {
  const stats = statSync(lane.journal);
  const text = readFileSync(lane.journal, 'utf8');
  const journal = JSON.parse(text);
  const closed = readdirSync(lane.journalDirectory).sort();
  check(
    'the attempt journal is a private 0600 regular file of only the documented fields',
    stats.isFile()
      && (stats.mode & 0o777) === 0o600
      && Buffer.byteLength(text, 'utf8') <= JOURNAL_MAX_BYTES
      && Object.keys(journal).every((key) => JOURNAL_KEYS.includes(key))
      && journal.origin === OBSERVER_ORIGIN
      && SECRETS.every(([, value]) => !text.includes(value)),
    `mode=${(stats.mode & 0o777).toString(8)}`,
  );
  check('nothing was left beside the journal', closed.length === 1 && closed[0] === 'attempt.json', `files=${closed.length}`);
  return journal;
}

// ------------------------------------------------------------------------------- the database oracle

/**
 * What the application itself durably holds for one conversation and one admitted message.
 *
 * Only identifiers this run already published, enum members and counts leave this function: no text,
 * address, handle, digest or proof value is selected, so nothing of that kind can be printed. The
 * receipt's `messageId` is the server's own message identity, which is what the quickstart reports on
 * its `receipt` line — never the caller's client message id — so the reported line is compared with
 * this row and the journal's own `M` stays a separate fact.
 */
async function readApplicationFacts(conversationId, clientMessageId) {
  return await withClient(APPLICATION.url, async (client) => {
    const receipts = await client.$queryRawUnsafe(
      `SELECT "state"::text AS state, "admissionOrdinal"::int AS ordinal,
              "messageId"::text AS "messageId",
              ("messageId" IS NOT NULL) AS "hasMessageId"
         FROM "ConversationReceipt"
        WHERE "conversationId" = $1::uuid AND "clientMessageId" = $2::uuid`,
      conversationId,
      clientMessageId,
    );
    const admitted = await client.$queryRawUnsafe(
      `SELECT count(*)::int AS count FROM "ConversationReceipt" WHERE "conversationId" = $1::uuid`,
      conversationId,
    );
    const visibility = await client.$queryRawUnsafe(
      `SELECT count(*)::int AS count
         FROM "ConversationMessageVisibility"
        WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
          AND provenance = 'receipt_linked_inbound'`,
      COMPANY_ID,
      conversationId,
    );
    const scopes = await client.$queryRawUnsafe(
      `SELECT "challengeAlias"::text AS alias, "verificationId"::text AS verification
         FROM "ConversationProofScope"
        WHERE "conversationId" = $1::uuid AND "clientMessageId" = $2::uuid`,
      conversationId,
      clientMessageId,
    );
    const verdicts = await client.$queryRawUnsafe(
      `SELECT "result"::text AS result
         FROM "ConversationProofVerdict"
        WHERE "conversationId" = $1::uuid AND "clientMessageId" = $2::uuid`,
      conversationId,
      clientMessageId,
    );
    const slots = scopes.length === 0
      ? []
      : await client.$queryRawUnsafe(
        `SELECT "apiSubmissionId"::text AS submission, "outcome"::text AS outcome
           FROM "VerificationAttemptReservation"
          WHERE "companyId" = $1::uuid AND "verificationId" = $2::uuid
          ORDER BY "attemptNumber"`,
        COMPANY_ID,
        scopes[0].verification,
      );
    const conversations = await client.$queryRawUnsafe(
      'SELECT count(*)::int AS count FROM "Conversation" WHERE "companyId" = $1::uuid',
      COMPANY_ID,
    );
    return {
      receipt: receipts.length === 1
        ? {
          state: receipts[0].state,
          ordinal: Number(receipts[0].ordinal),
          messageId: receipts[0].messageId,
          hasMessageId: receipts[0].hasMessageId === true,
        }
        : null,
      receipts: receipts.length,
      admittedReceipts: Number(admitted[0]?.count ?? 0),
      admittedInbound: Number(visibility[0]?.count ?? 0),
      challenge: scopes.length === 1 ? scopes[0].alias : null,
      scopes: scopes.length,
      verdicts: verdicts.map((row) => row.result),
      submissions: slots.map((row) => row.submission),
      slotOutcomes: slots.map((row) => row.outcome),
      conversations: Number(conversations[0]?.count ?? 0),
    };
  });
}

/**
 * What the application durably holds for the whole conversation of the held-transfer lane.
 *
 * `saved` is the message id the quickstart had on disk when its send was held, so the tombstone the
 * bodyless retry spends is looked up by exactly that key, and `fresh` is the conversation's other
 * message id once a later send committed under it. Only counts, enum members and booleans leave this
 * function: no identifier, text, digest or instant is selected or printed.
 */
async function readHeldTransferFacts(conversationId, savedMessageId) {
  return await withClient(APPLICATION.url, async (client) => {
    const receipts = await client.$queryRawUnsafe(
      `SELECT "clientMessageId"::text AS "clientMessageId", "state"::text AS state,
              "messageId"::text AS "messageId",
              ("messageId" IS NOT NULL) AS "hasMessageId",
              ("admissionOrdinal" IS NOT NULL) AS "hasOrdinal"
         FROM "ConversationReceipt"
        WHERE "conversationId" = $1::uuid`,
      conversationId,
    );
    const visibility = await client.$queryRawUnsafe(
      `SELECT count(*)::int AS count
         FROM "ConversationMessageVisibility"
        WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
          AND provenance = 'receipt_linked_inbound'`,
      COMPANY_ID,
      conversationId,
    );
    const scopes = await client.$queryRawUnsafe(
      `SELECT "clientMessageId"::text AS "clientMessageId"
         FROM "ConversationProofScope"
        WHERE "conversationId" = $1::uuid`,
      conversationId,
    );
    const verdicts = await client.$queryRawUnsafe(
      'SELECT count(*)::int AS count FROM "ConversationProofVerdict" WHERE "conversationId" = $1::uuid',
      conversationId,
    );
    const slots = await client.$queryRawUnsafe(
      `SELECT count(*)::int AS count
         FROM "VerificationAttemptReservation" slot
         JOIN "ConversationProofScope" proofScope
           ON proofScope."companyId" = slot."companyId"
          AND proofScope."verificationId" = slot."verificationId"
        WHERE proofScope."conversationId" = $1::uuid`,
      conversationId,
    );
    const conversations = await client.$queryRawUnsafe(
      'SELECT count(*)::int AS count FROM "Conversation" WHERE "companyId" = $1::uuid',
      COMPANY_ID,
    );
    const one = (row) => ({
      state: row.state,
      messageId: row.messageId,
      hasMessageId: row.hasMessageId === true,
      hasOrdinal: row.hasOrdinal === true,
    });
    const saved = receipts.find((row) => row.clientMessageId === savedMessageId) ?? null;
    const others = receipts.filter((row) => row.clientMessageId !== savedMessageId);
    return {
      receipts: receipts.length,
      saved: saved === null ? null : one(saved),
      savedScopes: scopes.filter((row) => row.clientMessageId === savedMessageId).length,
      others: others.length,
      fresh: others.length === 1 ? one(others[0]) : null,
      admittedInbound: Number(visibility[0]?.count ?? 0),
      scopes: scopes.length,
      verdicts: Number(verdicts[0]?.count ?? 0),
      slots: Number(slots[0]?.count ?? 0),
      conversations: Number(conversations[0]?.count ?? 0),
    };
  });
}

/**
 * The challenge the held-transfer lane's fresh turn is holding, proved from its own issuance intent.
 *
 * The proof scope, its verdict and its slot are written only once something is submitted, so before a
 * proof exists the durable record of the fresh turn's challenge is the issuance intent the backend
 * prepared, activated and prompted for one admitted message id — this is the row the listener's own
 * challenge read is anchored on when it publishes `H`. This read is that binding and nothing wider:
 * the intent is joined to this conversation's own case and to the receipt of its own message id, so
 * neither the case nor the admitted turn can be borrowed from another conversation, and the journal's
 * own public alias and message id are compared inside the statement rather than by a later step. The
 * retired message id is asked for separately, so its absence is a fact about that id and not an
 * inference from the fresh one. Only counts, enum members and booleans leave this function.
 */
async function readHeldTransferIssuance(conversationId, retiredMessageId, freshMessageId, challengeAlias) {
  return await withClient(APPLICATION.url, async (client) => {
    const intents = await client.$queryRawUnsafe(
      `SELECT (intent."clientMessageId" = $2::uuid) AS "freshMessage",
              (intent."challengeAlias" = $3::uuid) AS "journalChallenge",
              intent."state"::text AS state,
              (intent."activatedAt" IS NOT NULL) AS activated,
              (intent."promptedAt" IS NOT NULL) AS prompted,
              receipt."state"::text AS "receiptState",
              (conversation."caseId" = intent."caseId") AS "caseBound"
         FROM "ConversationIssuanceIntent" intent
         JOIN "ConversationReceipt" receipt
           ON receipt."conversationId" = intent."conversationId"
          AND receipt."clientMessageId" = intent."clientMessageId"
         JOIN "Conversation" conversation
           ON conversation."companyId" = intent."companyId"
          AND conversation."conversationId" = intent."conversationId"
        WHERE intent."conversationId" = $1::uuid`,
      conversationId,
      freshMessageId,
      challengeAlias,
    );
    const retired = await client.$queryRawUnsafe(
      `SELECT count(*)::int AS count
         FROM "ConversationIssuanceIntent"
        WHERE "conversationId" = $1::uuid AND "clientMessageId" = $2::uuid`,
      conversationId,
      retiredMessageId,
    );
    const fresh = intents.find((row) => row.freshMessage === true) ?? null;
    return {
      intents: intents.length,
      fresh: fresh === null
        ? null
        : {
          journalChallenge: fresh.journalChallenge === true,
          state: fresh.state,
          activated: fresh.activated === true,
          prompted: fresh.prompted === true,
          receiptState: fresh.receiptState,
          caseBound: fresh.caseBound === true,
        },
      retired: Number(retired[0]?.count ?? 0),
    };
  });
}

/**
 * The budget state of one group as the application stores it.
 *
 * The ceilings themselves come from the library the listener enforces — never a number retyped here —
 * so the row this run records is this fixture's own consumption of a real ceiling.
 */
async function readBudget(group) {
  // Only the window in force is read: a retained prior window is a fact about the window it left, so
  // it is not what the next request will be decided against.
  const rows = await withClient(APPLICATION.url, (client) =>
    client.$queryRawUnsafe(
      `SELECT ("subjectDigest" = '') AS "principalBucket", "count"::int AS count,
              "windowStart"::text AS window
         FROM "ConversationHttpBudget"
        WHERE "companyId" = $1::uuid AND "principalId" = $2::uuid AND "endpoint" = $3
          AND "bucketGroup" = $4::"ConversationHttpBucketGroup"
          AND "windowStart" = date_trunc('minute', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
        ORDER BY "subjectDigest"`,
      COMPANY_ID,
      PRINCIPAL_ID,
      ENDPOINT,
      group,
    ),
  );
  const principal = rows.find((row) => row.principalBucket === true) ?? null;
  return {
    rows: rows.length,
    principalCount: principal === null ? 0 : Number(principal.count),
    window: principal === null ? null : principal.window,
  };
}

/**
 * Record the principal's own bucket of one group at its real ceiling in the window in force.
 *
 * This is the only write this driver makes, and it is a fully valid persisted row of the relation's
 * own shape: the principal scope it belongs to exists, the window is the exact UTC minute, the count is
 * the library's own ceiling, and the foreign key, digest, alignment and non-negative constraints all
 * hold. No traffic is generated, no request is shaped differently and no configuration changes.
 */
async function recordPrincipalCeiling(group) {
  const ceiling = HTTP_BUDGET_CEILINGS[group].principal;
  await withClient(APPLICATION.url, (client) =>
    client.$executeRawUnsafe(
      `INSERT INTO "ConversationHttpBudget"
         ("companyId", "principalId", "endpoint", "bucketGroup", "subjectDigest", "windowStart", "count", "updatedAt")
       VALUES ($1::uuid, $2::uuid, $3::varchar, $4::"ConversationHttpBucketGroup", '',
               date_trunc('minute', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', $5::int, now())
       ON CONFLICT ("companyId", "principalId", "endpoint", "bucketGroup", "subjectDigest", "windowStart")
       DO UPDATE SET "count" = EXCLUDED."count", "updatedAt" = EXCLUDED."updatedAt"`,
      COMPANY_ID,
      PRINCIPAL_ID,
      ENDPOINT,
      group,
      ceiling,
    ),
  );
  return ceiling;
}

/** The provider's own counts, read from its ledger: pre-dedup entries beside realised effects. */
async function readProviderCounts() {
  const rows = await withClient(LEDGER.url, (client) =>
    client.$queryRawUnsafe(`
      SELECT (SELECT count(*) FROM conversations_fixture.issuance_invocation)::int AS "issuanceInvocations",
             (SELECT count(*) FROM conversations_fixture.issuance_acceptance)::int AS "issuanceAcceptances",
             (SELECT count(*) FROM conversations_fixture.proof_check_invocation)::int AS "proofInvocations",
             (SELECT count(*) FROM conversations_fixture.proof_check_result)::int AS "proofResults"
    `),
  );
  const row = rows[0] ?? {};
  return {
    issuanceInvocations: Number(row.issuanceInvocations ?? 0),
    issuanceAcceptances: Number(row.issuanceAcceptances ?? 0),
    proofInvocations: Number(row.proofInvocations ?? 0),
    proofResults: Number(row.proofResults ?? 0),
  };
}

/** The provider's counts for one lane: what its requests added, not the run's running total. */
function providerDelta(before, after) {
  return {
    issuanceInvocations: after.issuanceInvocations - before.issuanceInvocations,
    issuanceAcceptances: after.issuanceAcceptances - before.issuanceAcceptances,
    proofInvocations: after.proofInvocations - before.proofInvocations,
    proofResults: after.proofResults - before.proofResults,
  };
}

// ----------------------------------------------------------------------------------- lane checks

/**
 * The count observations of one lane, scoped to what that lane's requests actually did.
 *
 * A request count is one exact exchange this observer saw the listener answer; a provider count is the
 * ledger's own pre-dedup entry count beside its realised effect count. The two are never exchanged.
 */
function checkLaneCounts(label, records, provider) {
  const of = (operation) => records.filter((record) => record.operation === operation);
  const bodies = (operation) => of(operation).map((record) => record.bodyBytes);
  check(
    `${label}: every request travelled with this fixture's own credential and subject`,
    records.every((record) => record.refused === false && record.forwarded === true),
    `refused=${records.filter((record) => record.refused === true).length}`,
  );
  check(
    `${label}: the admitted text travelled exactly once and every later attempt was bodyless`,
    bodies('send').length === 1 && bodies('send')[0] > 0 && bodies('send_retry').every((bytes) => bytes === 0),
    `send=${bodies('send').join(',')} retry=${bodies('send_retry').join(',')}`,
  );
  check(
    `${label}: the proof code travelled exactly once and every proof retry was bodyless`,
    bodies('verification').length === 1
      && bodies('verification')[0] > 0
      && bodies('verify_retry').every((bytes) => bytes === 0),
    `submit=${bodies('verification').join(',')} retry=${bodies('verify_retry').join(',')}`,
  );
  check(
    `${label}: no bodyless retry carried an idempotency key`,
    [...of('send_retry'), ...of('verify_retry')].every((record) => record.idempotencyKey === ''),
  );
  check(
    `${label}: the provider was entered once and realised exactly one effect on each side`,
    provider.issuanceInvocations === 1
      && provider.issuanceAcceptances === 1
      && provider.proofInvocations === 1
      && provider.proofResults === 1,
    `entered=${provider.issuanceInvocations},${provider.proofInvocations}`
      + ` effect=${provider.issuanceAcceptances},${provider.proofResults}`,
  );
}

/**
 * The durable resumption of one lane, read from the application's own rows.
 *
 * `settled` is the finished journal (K, C and M), and `proof` is the same journal as it stood in the
 * proof phase, the only moment it names `H` and `S`: the quickstart retires that pair the instant the
 * verdict is settled, so the settled file can never be the evidence for them.
 */
function checkLaneDurability(label, settled, proof, facts) {
  check(
    `${label}: this conversation holds one admitted receipt of the first order, accepted, with a message`,
    facts.receipts === 1 && facts.admittedReceipts === 1 && facts.receipt?.state === 'accepted'
      && facts.receipt?.hasMessageId === true && facts.receipt?.ordinal === 1,
    `receipts=${facts.admittedReceipts} state=${facts.receipt?.state ?? 'none'}`,
  );
  check(
    `${label}: the admitted inbound was written exactly once`,
    facts.admittedInbound === 1,
    `inbound=${facts.admittedInbound}`,
  );
  check(
    `${label}: the challenge scope names the journal's own H, once`,
    facts.scopes === 1 && facts.challenge === proof.h && UUID_V4.test(String(proof.h)),
    `scopes=${facts.scopes} match=${facts.challenge === proof.h}`,
  );
  check(
    `${label}: the verdict is the one verified settlement and no second slot was taken`,
    facts.verdicts.length === 1 && facts.verdicts[0] === 'verified' && facts.submissions.length === 1,
    `verdicts=${facts.verdicts.length} slots=${facts.submissions.length}`,
  );
  check(
    `${label}: the counted slot names the journal's own S and holds the matched outcome`,
    facts.submissions[0] === proof.s && UUID_V4.test(String(proof.s)) && facts.slotOutcomes[0] === 'matched',
    `match=${facts.submissions[0] === proof.s}`,
  );
  check(
    `${label}: the settled journal named the same conversation and client message`,
    settled.c !== undefined && proof.c === settled.c && proof.m === settled.m,
    `match=${proof.c === settled.c && proof.m === settled.m}`,
  );
}

// ---------------------------------------------------------------------------------------- the lanes

/**
 * Lane A: the installed binary's whole ordinary journey across three real response losses.
 *
 * Four fresh processes, each resuming the one journal: a lost start answer, a lost accepted-send
 * answer and a lost trusted proof answer. The only recovery used is the one the contract documents —
 * the identical start key and the two bodyless retries — so no admitted text and no proof code is ever
 * presented twice.
 *
 * Each process is also given exactly the protected lines it will prompt for: the second asks for the
 * fresh message text, and the third — resumed at the proof phase — asks for the code as the *first*
 * line of its own input, because the quickstart's reader starts at the beginning of the stream again.
 */
async function runResponseLossLane(observer, providerBefore) {
  const from = observer.records.length;
  const lane = journey('loss');

  observer.drop('start');
  const first = await runQuickstart(lane, 'state', lane.textThenCode);
  phase(
    'a lost start answer pauses as an ambiguous, resumable write',
    first.code === 75
      && lines(first.stdout).join('|') === 'status commit-unknown'
      && first.stderr.includes('paused: the start was not acknowledged'),
    `code=${first.code ?? 'none'} lines=${lines(first.stdout).length}`,
  );
  const afterStart = readJournal(lane);
  phase(
    'the paused journal names the start phase and only the start key',
    afterStart.phase === 'start' && UUID_V4.test(String(afterStart.k)) && afterStart.c === undefined,
  );

  // ---- the identical start key replays the same conversation; the accepted send answer is then lost.
  observer.drop('send');
  const second = await runQuickstart(lane, 'resume', lane.textOnly);
  phase(
    'the replayed start was the same conversation and the lost send answer paused its write',
    second.code === 75
      && lines(second.stdout).at(-1) === 'status commit-unknown'
      && second.stderr.includes('paused: sendMessage commit unknown'),
    `code=${second.code ?? 'none'} lines=${lines(second.stdout).length}`,
  );
  const afterSend = readJournal(lane);
  phase(
    'the lost send left the journal in the send phase with one conversation and one message',
    lines(second.stdout).join('|') === `conversation ${afterSend.c}|status commit-unknown`
      && afterSend.phase === 'send'
      && UUID_V4.test(String(afterSend.m))
      && afterSend.h === undefined
      && afterSend.s === undefined,
    `code=${second.code ?? 'none'}`,
  );
  phase(
    'the same start key was kept across the lost start answer',
    afterSend.k === afterStart.k && afterSend.c !== undefined,
    `match=${afterSend.k === afterStart.k}`,
  );

  // ---- the bodyless receipt retry, then the answerable challenge, then a lost proof answer.
  observer.drop('verification');
  const third = await runQuickstart(lane, 'resume', lane.codeOnly);
  phase(
    'the bodyless receipt retry was answered and the lost proof answer paused its write',
    third.code === 75
      && lines(third.stdout).at(-1) === 'status commit-unknown'
      && third.stderr.includes('paused: submitVerification commit unknown'),
    `code=${third.code ?? 'none'} lines=${lines(third.stdout).length}`,
  );
  const afterProof = readJournal(lane);
  // The quickstart's `receipt` line carries the server's message identity of the one admitted
  // receipt, not the journal's own client `M`; both are checked, each against its own source.
  const proofFacts = await readApplicationFacts(afterProof.c, afterProof.m);
  phase(
    'the lost proof answer left the journal in the proof phase naming this lane\'s own H and S',
    lines(third.stdout).join('|')
      === `conversation ${afterProof.c}|receipt ${proofFacts.receipt?.messageId} accepted|status commit-unknown`
      && proofFacts.receipts === 1
      && proofFacts.receipt?.state === 'accepted'
      && UUID_V4.test(String(proofFacts.receipt?.messageId))
      && afterProof.phase === 'proof'
      && afterProof.m === afterSend.m
      && UUID_V4.test(String(afterProof.m))
      && UUID_V4.test(String(afterProof.h))
      && UUID_V4.test(String(afterProof.s)),
    `code=${third.code ?? 'none'} lines=${lines(third.stdout).length}`,
  );

  // ---- the bodyless proof retry settles the verdict and the verified page ends the journey.
  const fourth = await runQuickstart(lane, 'resume', lane.textThenCode);
  const settled = readJournal(lane);
  const settledLines = lines(fourth.stdout);
  phase(
    'the bodyless proof retry settled the verdict and the verified page finished the journey',
    fourth.code === 0
      && settledLines[0] === `conversation ${settled.c}`
      && settledLines[1] === 'verification verified'
      && /^messages \d+$/u.test(settledLines[2] ?? '')
      && settledLines.length === 3,
    `code=${fourth.code ?? 'none'} lines=${settledLines.length}`,
  );
  phase(
    'the settled journal keeps the same K, C and M and retires H and S',
    settled.k === afterStart.k && settled.c === afterProof.c && settled.m === afterProof.m
      && settled.phase === 'read' && settled.h === undefined && settled.s === undefined,
  );

  const records = observer.records.slice(from);
  const of = (operation) => records.filter((record) => record.operation === operation);
  const shown = (operation) => of(operation).map((record) => `${record.backendStatus}/${record.delivered}`).join(',');
  check(
    "the lost answers were the listener's own committed successes, discarded without a substitute",
    of('start')[0]?.backendStatus === 201 && of('start')[0]?.delivered === false
      && of('start')[1]?.backendStatus === 201 && of('start')[1]?.delivered === true
      && of('send')[0]?.backendStatus === 202 && of('send')[0]?.delivered === false
      && of('verification')[0]?.backendStatus === 200 && of('verification')[0]?.delivered === false,
    `start=${shown('start')} send=${shown('send')} proof=${shown('verification')}`,
  );
  check(
    'the start was repeated under the identical key and nothing else was repeated',
    of('start').length === 2
      && of('start').every((record) => record.idempotencyKey === afterStart.k)
      && of('send').length === 1
      && of('send_retry').length === 1
      && of('verification').length === 1
      && of('verify_retry').length === 1
      && of('send_retry').every((record) => record.backendStatus === 202 && record.delivered === true),
    `start=${of('start').length} send=${of('send').length} retry=${of('send_retry').length}`
      + ` submit=${of('verification').length} proofretry=${of('verify_retry').length}`,
  );
  check(
    'every request after the start named the one conversation of this lane',
    records.filter((record) => record.operation !== 'start').every((record) => record.path.includes(settled.c)),
  );
  check(
    'the verified page was read once, with one bounded limit and no cursor',
    of('page').length === 1 && /^\?limit=\d+$/u.test(of('page')[0].query),
    `page=${of('page').length} query_chars=${of('page')[0]?.query.length ?? 0}`,
  );

  const facts = await readApplicationFacts(settled.c, settled.m);
  checkLaneDurability('response loss', settled, afterProof, facts);
  const provider = providerDelta(providerBefore, await readProviderCounts());
  checkLaneCounts('response loss', records, provider);
  return { journal: settled, facts, provider, requests: records.length };
}

/**
 * Lane B: one ordinary bodyless retry that the backend itself refuses with a typed `429`.
 *
 * The proof bucket of this principal is at its real ceiling in the window in force — one valid
 * persisted row and no traffic at all — so the retry is refused before any ownership or settlement
 * work. The refusal is proved to have written nothing at all, the run waits boundedly for the next
 * normal window, and the same journal then finishes with one fresh resume.
 */
async function runRateLimitLane(observer, providerBefore) {
  const from = observer.records.length;
  const lane = journey('limit');
  const ceiling = HTTP_BUDGET_CEILINGS.proof.principal;
  const windowMs = Number(HTTP_BUDGET_WINDOW_MS);

  // The trusted proof of this lane must commit first: only its bodyless retry meets the full bucket.
  observer.drop('verification');
  const first = await runQuickstart(lane, 'state', lane.textThenCode);
  phase(
    'a second conversation was admitted, proved and paused on its lost proof answer',
    first.code === 75
      && lines(first.stdout).at(-1) === 'status commit-unknown'
      && first.stderr.includes('paused: submitVerification commit unknown'),
    `code=${first.code ?? 'none'} lines=${lines(first.stdout).length}`,
  );
  const paused = readJournal(lane);
  // As in the first lane, the `receipt` line names the server's message identity of the one admitted
  // receipt, never the journal's own client `M`: each is checked against its own source, and this
  // read is the admission snapshot the refusal below is compared with.
  const beforeRefusal = await readApplicationFacts(paused.c, paused.m);
  phase(
    'that pause left the journal in the proof phase of this lane\'s own conversation and message',
    paused.phase === 'proof'
      && beforeRefusal.receipts === 1
      && beforeRefusal.receipt?.state === 'accepted'
      && UUID_V4.test(String(beforeRefusal.receipt?.messageId))
      && UUID_V4.test(String(paused.m))
      && lines(first.stdout).join('|')
        === `conversation ${paused.c}|receipt ${beforeRefusal.receipt?.messageId} accepted|status commit-unknown`,
    `code=${first.code ?? 'none'} lines=${lines(first.stdout).length}`,
  );

  // A whole window is left in front of the refusal, so the retry and the reset both fall inside it.
  const remaining = windowMs - (Date.now() % windowMs);
  if (remaining < 12_000) await sleep(remaining + 250);

  const before = await readBudget('proof');
  const recorded = await recordPrincipalCeiling('proof');
  const spent = await readBudget('proof');
  phase(
    "the proof bucket of this principal is at the library's real ceiling in the window in force",
    recorded === ceiling && spent.principalCount === ceiling && ceiling > 0 && spent.rows >= 1,
    `ceiling=${ceiling} count=${spent.principalCount} rows=${spent.rows}`,
  );
  phase(
    'the window began below that ceiling, so the full bucket is this run\'s own record',
    before.principalCount >= 0 && before.principalCount < ceiling && spent.window !== null && spent.rows >= 1,
    `before=${before.principalCount} after=${spent.principalCount} rows=${spent.rows}`,
  );

  const refused = await runQuickstart(lane, 'resume', lane.textThenCode);
  phase(
    "the ordinary bodyless proof retry met the backend's own typed 429 and paused its write",
    refused.code === 75
      && lines(refused.stdout).at(-1) === 'status paused'
      && refused.stderr.includes('paused: the service is rate limiting this client'),
    `code=${refused.code ?? 'none'} lines=${lines(refused.stdout).length}`,
  );
  const stillPaused = readJournal(lane);
  const attempt = observer.records
    .slice(from)
    .filter((record) => record.operation === 'verify_retry')
    .at(-1) ?? null;
  phase(
    'the refused resume left the journal exactly as the window opened it',
    lines(refused.stdout).join('|') === `conversation ${stillPaused.c}|status paused`
      && JSON.stringify(stillPaused) === JSON.stringify(paused),
    `code=${refused.code ?? 'none'} lines=${lines(refused.stdout).length}`,
  );
  check(
    "that answer was the listener's own rate-limited status, relayed with its Retry-After",
    attempt?.backendStatus === 429
      && attempt?.delivered === true
      && Number(attempt?.retryAfter) >= 1
      && Number(attempt?.retryAfter) <= windowMs / 1_000,
    `status=${attempt?.backendStatus ?? 'none'}`,
  );

  const afterRefusal = await readBudget('proof');
  const refusedFacts = await readApplicationFacts(stillPaused.c, stillPaused.m);
  check(
    'the refusal wrote no new admission: the one accepted receipt and admitted inbound are unchanged',
    afterRefusal.principalCount === ceiling
      && refusedFacts.receipts === 1
      && refusedFacts.admittedReceipts === beforeRefusal.admittedReceipts
      && refusedFacts.admittedInbound === beforeRefusal.admittedInbound
      && refusedFacts.admittedReceipts === 1
      && refusedFacts.admittedInbound === 1
      && refusedFacts.receipt?.state === 'accepted'
      && refusedFacts.receipt?.messageId === beforeRefusal.receipt?.messageId,
    `count=${afterRefusal.principalCount} receipts=${refusedFacts.admittedReceipts}`
      + ` inbound=${refusedFacts.admittedInbound}`,
  );
  check(
    'the refusal wrote no new proof: the one challenge, verdict and counted slot are unchanged',
    afterRefusal.principalCount === ceiling
      && refusedFacts.scopes === beforeRefusal.scopes
      && refusedFacts.scopes === 1
      && refusedFacts.verdicts.length === beforeRefusal.verdicts.length
      && refusedFacts.verdicts.length === 1
      && refusedFacts.submissions.length === beforeRefusal.submissions.length
      && refusedFacts.submissions.length === 1,
    `scopes=${refusedFacts.scopes} verdicts=${refusedFacts.verdicts.length}`
      + ` slots=${refusedFacts.submissions.length}`,
  );
  check(
    'the budget itself did not move, so the refusal was a pure read',
    afterRefusal.rows === spent.rows && afterRefusal.window === spent.window
      && afterRefusal.principalCount === spent.principalCount,
    `rows=${afterRefusal.rows} count=${afterRefusal.principalCount}`,
  );

  // ---- one bounded wait for the next normal window: a window is one whole UTC minute.
  const waited = windowMs - (Date.now() % windowMs) + 500;
  await sleep(waited);
  check(
    'the next normal window arrived inside the bounded wait',
    waited <= windowMs + 500 && windowMs - (Date.now() % windowMs) >= 1_000,
    `waited=${waited}`,
  );

  const finished = await runQuickstart(lane, 'resume', lane.textThenCode);
  const settled = readJournal(lane);
  const settledLines = lines(finished.stdout);
  phase(
    'the fresh resume settled the verdict in the next window and finished the verified page',
    finished.code === 0
      && settledLines[0] === `conversation ${settled.c}`
      && settledLines[1] === 'verification verified'
      && /^messages \d+$/u.test(settledLines[2] ?? '')
      && settledLines.length === 3,
    `code=${finished.code ?? 'none'} lines=${settledLines.length}`,
  );
  check(
    'the finished journal keeps the same K, C and M and retires H and S',
    settled.k === paused.k && settled.c === paused.c && settled.m === paused.m
      && settled.phase === 'read' && settled.h === undefined && settled.s === undefined,
  );

  const records = observer.records.slice(from);
  const of = (operation) => records.filter((record) => record.operation === operation);
  check(
    'the retry was made exactly twice — one 429 and then the settled verdict — and the proof once',
    of('verify_retry').length === 2
      && of('verify_retry')[0].backendStatus === 429
      && of('verify_retry')[1].backendStatus === 200
      && of('verification').length === 1
      && of('send_retry').length === 0
      && of('start').length === 1,
    `retry=${of('verify_retry').map((record) => record.backendStatus).join(',')}`
      + ` submit=${of('verification').length}`,
  );

  const facts = await readApplicationFacts(settled.c, settled.m);
  checkLaneDurability('rate limit', settled, paused, facts);
  const provider = providerDelta(providerBefore, await readProviderCounts());
  checkLaneCounts('rate limit', records, provider);
  return { journal: settled, facts, provider, requests: records.length, ceiling };
}

/**
 * Lane C: one ordinary send that never reaches the backend, and the definitive negative it leaves.
 *
 * The transfer itself is lost in front of the service rather than after it: the observer holds this
 * lane's one normal send — this fixture's own credential, subject and route, with its whole entity
 * read — and never forwards it, so the listener cannot have admitted anything and no answer is
 * invented in its place. The wait is the quickstart's own: its 60-second invocation budget aborts the
 * in-flight request, which is the ambiguous write it already pauses on, and the journal keeps exactly
 * the conversation and message id it had saved.
 *
 * Everything after that is the ordinary backend answering ordinary requests. The saved message id is
 * resumed bodylessly, which is the only recovery the contract documents for it, and the backend spends
 * that id as a content-free negative tombstone and answers the definitive `409 intake_not_committed`.
 * The quickstart's own handling of that answer is observed rather than assumed: it reads the state
 * first, retires the message id, saves the journal as fresh-input work and exits by itself. A resume
 * with no value supplied asks for that input and writes nothing at all, and one further resume with a
 * fresh text commits a genuinely new message under a new client message id — so the tombstone stands,
 * nothing of the old body is presented a second time and no prior proof exists to be reused.
 */
async function runHeldTransferLane(observer, providerBefore) {
  const from = observer.records.length;
  const lane = journey('held');
  const records = () => observer.records.slice(from);
  const of = (operation) => records().filter((record) => record.operation === operation);

  // ---- the loss: this lane's one normal send is held, never forwarded and never answered.
  observer.hold('send');
  const openedAt = Date.now();
  const first = await runQuickstart(lane, 'state', lane.textOnly);
  const waited = Date.now() - openedAt;
  phase(
    "the held send ended on the quickstart's own invocation budget as an ambiguous write",
    first.code === 75
      && lines(first.stdout).at(-1) === 'status commit-unknown'
      && first.stderr.includes('paused: sendMessage commit unknown')
      && waited >= 55_000,
    `code=${first.code ?? 'none'} waited=${waited} lines=${lines(first.stdout).length}`,
  );
  const paused = readJournal(lane);
  phase(
    'the paused journal names the send phase of one conversation and one message id',
    paused.phase === 'send'
      && UUID_V4.test(String(paused.k))
      && UUID_V4.test(String(paused.c))
      && UUID_V4.test(String(paused.m))
      && paused.h === undefined
      && paused.s === undefined,
  );

  const held = of('send');
  phase(
    "the one request held was this fixture's own valid send, and it was never forwarded",
    held.length === 1
      && held[0].refused === false
      && held[0].held === true
      && held[0].forwarded === false
      && held[0].backendStatus === null
      && held[0].delivered === false
      && held[0].bodyBytes > 0
      && held[0].path === `${BASE_PATH}/${paused.c}/messages`,
    `send=${held.length} held=${held[0]?.held === true} forwarded=${held[0]?.forwarded === true}`,
  );
  phase(
    'it was held until that budget ended the request, and nothing was written back to it',
    held[0].heldReleased === true
      && typeof held[0].heldMs === 'number'
      && held[0].heldMs >= 50_000
      && held[0].heldMs <= 70_000
      && held[0].backendStatus === null,
    `released=${held[0]?.heldReleased === true} held=${held[0]?.heldMs ?? 'none'}`,
  );

  const unseen = await readHeldTransferFacts(paused.c, paused.m);
  phase(
    'nothing of that transfer reached the backend: no receipt, admission or proof of any kind',
    unseen.receipts === 0
      && unseen.saved === null
      && unseen.admittedInbound === 0
      && unseen.scopes === 0
      && unseen.verdicts === 0
      && unseen.slots === 0,
    `receipts=${unseen.receipts} inbound=${unseen.admittedInbound} scopes=${unseen.scopes}`,
  );

  // ---- the definitive negative: the saved message id's own bodyless retry.
  const resumed = await runQuickstart(lane, 'resume', null);
  phase(
    'the bodyless resume of the saved message was answered the definitive 409 intake_not_committed',
    resumed.code === 2
      && lines(resumed.stdout).join('|') === `conversation ${paused.c}|status intake-not-committed`
      && resumed.stderr.includes('fresh message text and a new client message ID are required on --resume'),
    `code=${resumed.code ?? 'none'} lines=${lines(resumed.stdout).length}`,
  );
  const retired = readJournal(lane);
  phase(
    'that answer retired only M: the same K and C stay in a journal of fresh-input work',
    retired.k === paused.k
      && retired.c === paused.c
      && retired.m === undefined
      && retired.phase === 'read'
      && retired.h === undefined
      && retired.s === undefined,
  );

  const tombstone = await readHeldTransferFacts(retired.c, paused.m);
  phase(
    'the backend committed its negative tombstone for exactly that message id and admitted nothing',
    tombstone.receipts === 1
      && tombstone.saved?.state === 'negative'
      && tombstone.saved?.hasMessageId === false
      && tombstone.saved?.hasOrdinal === false
      && tombstone.admittedInbound === 0
      && tombstone.savedScopes === 0
      && tombstone.scopes === 0
      && tombstone.verdicts === 0
      && tombstone.slots === 0,
    `receipts=${tombstone.receipts} state=${tombstone.saved?.state ?? 'none'}`
      + ` inbound=${tombstone.admittedInbound} scopes=${tombstone.scopes}`,
  );

  const retried = of('send_retry');
  const stateReads = of('state');
  check(
    'the saved message was resumed bodylessly once and its old body was presented no second time',
    retried.length === 1
      && retried[0].bodyBytes === 0
      && retried[0].idempotencyKey === ''
      && retried[0].forwarded === true
      && retried[0].backendStatus === 409
      && of('send').length === 1,
    `retry=${retried.map((record) => `${record.backendStatus}/${record.bodyBytes}`).join(',')}`
      + ` send=${of('send').length}`,
  );
  check(
    'the refusal was followed by the one state read the contract requires before M is retired',
    stateReads.length === 1 && stateReads[0].forwarded === true && stateReads[0].backendStatus === 200,
    `state=${stateReads.map((record) => record.backendStatus).join(',')}`,
  );

  // ---- the contract's own fresh-input requirement: nothing is guessed and nothing is written.
  const beforeInput = observer.records.length;
  const asked = await runQuickstart(lane, 'resume', lane.blankOnly);
  phase(
    'a resume without a supplied value asks for fresh input and exits as documented',
    asked.code === 2
      && lines(asked.stdout).join('|') === `conversation ${retired.c}|status input-required`
      && asked.stderr.includes('fresh input is required: supply it on standard input and continue with --resume')
      && observer.records.length === beforeInput,
    `code=${asked.code ?? 'none'} lines=${lines(asked.stdout).length}`,
  );
  const unmoved = readJournal(lane);
  check(
    'that resume left the journal exactly as the definitive refusal left it',
    JSON.stringify(unmoved) === JSON.stringify(retired),
    'state_moved',
  );

  // ---- the fresh message: a new client message id carrying the fresh text, and nothing else.
  const fresh = await runQuickstart(lane, 'resume', lane.textOnly);
  const freshFacts = await readHeldTransferFacts(unmoved.c, paused.m);
  const freshLines = lines(fresh.stdout);
  phase(
    'a new client message id carried the fresh text, committed, and the next prompt ended the process',
    fresh.code === 2
      && freshLines[0] === `conversation ${unmoved.c}`
      && freshLines[1] === `receipt ${freshFacts.fresh?.messageId} accepted`
      && UUID_V4.test(String(freshFacts.fresh?.messageId))
      && freshLines.at(-1) === 'status input-required'
      && fresh.stderr.includes('fresh input is required')
      && freshFacts.receipts === 2
      && freshFacts.saved?.state === 'negative'
      && freshFacts.others === 1
      && freshFacts.fresh?.state === 'accepted'
      && freshFacts.fresh?.hasMessageId === true
      && freshFacts.fresh?.hasOrdinal === true
      && freshFacts.admittedInbound === 1
      && freshFacts.verdicts === 0
      && freshFacts.slots === 0,
    `code=${fresh.code ?? 'none'} lines=${freshLines.length} receipts=${freshFacts.receipts}`,
  );
  const afterFresh = readJournal(lane);
  check(
    'that send saved its own message id under the same K and C, and the fresh challenge is its own',
    afterFresh.k === retired.k
      && afterFresh.c === retired.c
      && afterFresh.m !== undefined
      && afterFresh.m !== paused.m
      && afterFresh.phase === 'proof'
      && UUID_V4.test(String(afterFresh.h))
      && UUID_V4.test(String(afterFresh.s)),
  );
  check(
    'no proof scope, verdict or slot of either message id exists to be reused',
    freshFacts.savedScopes === 0
      && freshFacts.scopes === 0
      && freshFacts.verdicts === 0
      && freshFacts.slots === 0,
    `saved=${freshFacts.savedScopes} scopes=${freshFacts.scopes}`
      + ` verdicts=${freshFacts.verdicts} slots=${freshFacts.slots}`,
  );
  // ---- the fresh challenge itself, read from the row it is durably anchored on rather than inferred.
  const issuance = await readHeldTransferIssuance(afterFresh.c, paused.m, afterFresh.m, afterFresh.h);
  check(
    "the journal's H is exactly the fresh message's own activated and prompted issuance intent",
    issuance.intents === 1
      && issuance.fresh !== null
      && issuance.fresh.journalChallenge === true
      && issuance.fresh.state === 'active'
      && issuance.fresh.activated === true
      && issuance.fresh.prompted === true
      && issuance.fresh.receiptState === 'accepted'
      && issuance.fresh.caseBound === true,
    `intents=${issuance.intents} state=${issuance.fresh?.state ?? 'none'}`
      + ` activated=${issuance.fresh?.activated === true}`
      + ` prompted=${issuance.fresh?.prompted === true}`
      + ` receipt=${issuance.fresh?.receiptState ?? 'none'}`
      + ` case=${issuance.fresh?.caseBound === true}`,
  );
  check(
    'the retired message id carries no issuance intent at all',
    issuance.retired === 0,
    `retired=${issuance.retired}`,
  );
  check(
    'the only body this lane ever forwarded once more was the fresh one',
    of('send').length === 2
      && of('send')[0].held === true
      && of('send')[0].forwarded === false
      && of('send')[0].bodyBytes > 0
      && of('send')[1].forwarded === true
      && of('send')[1].backendStatus === 202
      && of('send')[1].bodyBytes > 0
      && of('send_retry').length === 1
      && of('send_retry')[0].bodyBytes === 0,
    `send=${of('send').map((record) => `${record.backendStatus}/${record.bodyBytes}`).join(',')}`,
  );

  // ---- the counters of this lane: one admitted inbound, its one case issue, no proof at all.
  const provider = providerDelta(providerBefore, await readProviderCounts());
  check(
    'the refused and retired message ids entered the provider zero times and the admitted one once',
    provider.issuanceInvocations === 1
      && provider.issuanceAcceptances === 1
      && provider.proofInvocations === 0
      && provider.proofResults === 0,
    `entered=${provider.issuanceInvocations},${provider.proofInvocations}`
      + ` effect=${provider.issuanceAcceptances},${provider.proofResults}`,
  );
  return { journal: afterFresh, facts: freshFacts, provider, requests: records().length };
}

// ------------------------------------------------------------------------------------------ main

async function main() {
  for (const [label, path] of [
    ['the compiled listener', join(API_DIR, 'dist/main.js')],
    ['the compiled provisioner', join(API_DIR, 'dist/conversations/provision.js')],
  ]) {
    if (!existsSync(path)) fatal(`${label} is not built: run pnpm build first.`);
  }
  check('the compiled listener and provisioner exist', true);

  check(
    'the packaged quickstart of the external installation is executable',
    existsSync(INSTALLATION.entry)
      && (INSTALLATION.command === INSTALLATION.entry || (statSync(INSTALLATION.command).mode & 0o100) !== 0),
  );

  const probe = captureProcess({
    label: 'python-probe',
    command: PYTHON,
    args: ['-c', 'import uvicorn, fastapi, yaml'],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmpdir() },
    cwd: ROOT,
  });
  const probeExit = await probe.exited;
  if (probeExit.code !== 0) fatal('CONVERSATIONS_HTTP_PYTHON cannot import uvicorn, fastapi and yaml.');
  check('the configured interpreter can run the assistant', true);

  await requireFreePorts();
  await requireFreshApplicationDatabase();
  await requireProviderLedgerTables();

  // ---- the deterministic assistant with its held-reply fixture, on its own literal loopback port.
  const assistant = startAssistant();
  await waitForHealth(assistant, AI_ORIGIN, 'the deterministic assistant');
  check('the deterministic assistant answers health', true);

  // ---- the flag-off process: health, then the ordinary Guardrails publication it alone can make.
  const flagOff = await startApplication({ label: 'compiled-flag-off', flag: 'false' });
  phase('the flag-off process answers health', (await health(APP_ORIGIN)).status === 200);
  await publishDefaultRevision();
  // Its own shutdown is confirmed here, before anything of the enabled surface is booted: the success
  // path never stands on a process it asked to stop without knowing that it did.
  const flagOffShutdown = await stopCapturedChild(flagOff);
  phase(
    'the flag-off process closed with a complete capture',
    flagOffShutdown.complete,
    `stage=${INCOMPLETE_CAPTURE}`,
  );
  started.applications.splice(started.applications.indexOf(flagOff), 1);

  // ---- the trusted offline provisioning of this fixture's principal and kid.
  await runOfflineProvisioning();

  // ---- the enabled surface, its own fresh fixture directory and its bounded readiness line.
  const flagOn = await startApplication({ label: 'compiled-flag-on', flag: 'true' });
  const startup = await waitForStartupLine(flagOn, READINESS_LINE);
  phase(
    'the enabled surface reported its readiness line',
    startup.ready === true,
    `stage=${startup.stage ?? 'none'}`
      + ` stdout_bytes=${flagOn.capture.bytes('stdout')}`
      + ` stderr_bytes=${flagOn.capture.bytes('stderr')}`,
  );

  const observer = await createObserver();
  try {
    // Each lane stands on its own evidence: when anything of the first did not hold, the run stops
    // there, so a failed journey is never followed by the next lane's budget row.
    const lossBaseline = failed;
    const loss = await runResponseLossLane(observer, await readProviderCounts());
    laneBoundary('response loss', lossBaseline);
    const limitBaseline = failed;
    const limit = await runRateLimitLane(observer, await readProviderCounts());
    laneBoundary('rate limit', limitBaseline);
    // The held-transfer lane goes last: its one hold is bounded by the quickstart's own budget, and it
    // reads and writes nothing of the earlier lanes' evidence.
    const heldBaseline = failed;
    const held = await runHeldTransferLane(observer, await readProviderCounts());
    laneBoundary('held transfer', heldBaseline);
    const facts = await readApplicationFacts(loss.journal.c, loss.journal.m);
    check(
      'this run wrote exactly the three conversations its three lanes started',
      facts.conversations === 3,
      `conversations=${facts.conversations}`,
    );
    console.log(
      `observation  requests=${loss.requests + limit.requests + held.requests}`
        + ` conversations=${facts.conversations}`
        + ` provider.loss=${loss.provider.issuanceInvocations}/${loss.provider.issuanceAcceptances}`
        + `,${loss.provider.proofInvocations}/${loss.provider.proofResults}`
        + ` provider.limit=${limit.provider.issuanceInvocations}/${limit.provider.issuanceAcceptances}`
        + `,${limit.provider.proofInvocations}/${limit.provider.proofResults}`
        + ` provider.held=${held.provider.issuanceInvocations}/${held.provider.issuanceAcceptances}`
        + `,${held.provider.proofInvocations}/${held.provider.proofResults}`
        + ` ceiling=${limit.ceiling}`,
    );

    // The log claim is made about a finished run: the listener and the assistant are stopped first and
    // both streams of each drained, so what either writes while shutting down is scanned by the same
    // per-stream capture. Only then is the absence of every fixture value asserted, and only on the
    // journey whose three lanes held. A failure reports the two stream counts, nothing that was in them.
    const flagOnShutdown = await stopCapturedChild(flagOn);
    const assistantShutdown = await stopCapturedChild(assistant);
    // The claim below is about the streams of the processes this stage stopped, so their own shutdowns
    // are confirmed before it is made: a listener or assistant whose final close went unconfirmed could
    // still be writing, and a capture still arriving is no evidence of what was never printed.
    phase(
      'the listener and the assistant closed with a complete capture',
      flagOnShutdown.complete && assistantShutdown.complete,
      `stage=${INCOMPLETE_CAPTURE}`,
    );
    check(
      'no captured application log carried the text, the code, the token or the subject',
      started.logs.every(
        (state) => captureIsComplete(state)
          && !state.capture.matched('stdout')
          && !state.capture.matched('stderr'),
      ),
      `stage=${started.logs.every((state) => captureIsComplete(state)) ? 'none' : INCOMPLETE_CAPTURE}`
        + ` stdout=${started.logs.filter((state) => state.capture.matched('stdout')).length}`
        + ` stderr=${started.logs.filter((state) => state.capture.matched('stderr')).length}`,
    );
  } finally {
    await observer.close();
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof Precondition) {
    preconditionMissing = true;
    console.error(`mounted cli acceptance: ${error.message}`);
  } else if (error instanceof PhaseFailure) {
    // The failure itself was already reported as the assertion that did not hold. Nothing after it is
    // run and nothing is claimed about it, so the run says exactly where it stopped and why: the name
    // is a literal of this file, never a value read from a child.
    console.log(`mounted cli acceptance: stopped at ${error.message}`);
  } else {
    failed += 1;
    // Whatever went wrong, its own text is not this file's evidence and is never printed: the run
    // reports one static stage and leaves the rest where it was raised.
    console.log('FAIL  the journey stopped on an unexpected state (stage=unexpected)');
  }
} finally {
  // Outer cleanup is defensive and claims nothing: each remaining child is stopped inside its own two
  // bounds, and an outcome that does not confirm is simply left where it is — no stage of the run stands
  // on a process stopped here.
  for (const application of started.applications) await stopCapturedChild(application);
  for (const assistant of started.assistants) await stopCapturedChild(assistant);
  // A private manifest is a credential-bearing file: it does not outlive the run that made it.
  rmSync(MANIFEST_PATH, { force: true });
  rmSync(RUN_ROOT, { recursive: true, force: true });
}

console.log(
  `mounted cli acceptance: ${results.filter(Boolean).length}/${results.length} checks passed, ${failed} failed`,
);
process.exitCode = preconditionMissing ? 2 : failed === 0 ? 0 : 1;
