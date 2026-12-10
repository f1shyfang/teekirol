#!/usr/bin/env node
/**
 * Conversations fixture read acceptance: the ordinary State and Page of one attached case.
 *
 * One default run, on one migrated scratch application database and the existing fixture provider's
 * own ledger, does what a deployment does — and nothing else:
 *
 *   1. the trusted application-boundary smoke admits one conversation with `--verify`, so its manifest
 *      is provisioned with the proof scope and the conversation is bound to its first case;
 *   2. a read process composes the compiled Nest context and asks the *pre-case* State and Page of
 *      that conversation: the ordinary `access: 'empty'`, `verificationState: 'none'` and empty page;
 *   3. the existing issuance driver prepares the intent and issues, activates and publishes the
 *      challenge through the fixture provider;
 *   4. a read process asks the attached State and Page before any proof: `access: 'locked'` and
 *      `verificationState: 'answerable'` with the answerable `H` hint, while the Page is refused
 *      `403 verification_required` and the two guarded turns are read as persisted rows instead;
 *   5. the existing proof driver offers the matching code and completes the grant;
 *   6. a fresh read process (a new process, after the restart) asks the State of the verified case;
 *   7. a first page of size one is walked before the held reply exists, so its cursor captures the
 *      committed high water of that instant;
 *   8. one ordinary maintenance child composes the same foundation with the explicit held-reply
 *      option — `conversationsHeldReply: { model: { draft(view) } }` — drafts from exactly the proved
 *      view with a short deterministic in-process model and publishes the reply through the guard;
 *   9. the same page cursor is continued after that publication: the reply committed above the
 *      captured high water is excluded, a repeated cursor answers the same position, and a fresh walk
 *      sees the reply;
 *  10. a second walk of size one proves the continuation inherits the size it was started with, and
 *      the same cursor at its own absolute deadline is refused `400 invalid_cursor`/`cursor_expired`.
 *
 * Every child is a separate short-lived ordinary process on the same synthetic tenant, endpoint, key
 * material and clock as the existing proof driver; every instant is injected and no wall clock decides
 * anything; nothing is mounted, listened on or sent anywhere. The parent re-reads the application's own
 * rows and the provider's own ledger on its own connections and compares bounded facts. No page text,
 * token, DSN, proof or key is printed: children report counts, enum members, digests and booleans only.
 *
 * Usage (a reviewer provisions and migrates the scratch application database and applies
 * `fixture-issuance-ledger.sql` to the existing ledger):
 *
 *   pnpm build
 *   export CONVERSATIONS_OFFLINE_CONSUMER_DIR=/abs/offline-consumer
 *   export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_read
 *   export CONVERSATIONS_FIXTURE_LEDGER_DSN=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_fixture_ledger
 *   node tests/acceptance/conversations/fixture-read-acceptance.mjs
 *
 * Exit `0` means every check passed, `1` means one did not, `2` means a precondition is missing.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const API_DIR = join(ROOT, 'apps/api');
const apiRequire = createRequire(join(API_DIR, 'package.json'));
const SELF = fileURLToPath(import.meta.url);
const ADMISSION_SMOKE = join(ROOT, 'tests/acceptance/conversations/application-boundary-smoke.mjs');
const ISSUANCE_DRIVER = join(ROOT, 'tests/acceptance/conversations/fixture-issuance-acceptance.mjs');
const PROOF_DRIVER = join(ROOT, 'tests/acceptance/conversations/fixture-proof-acceptance.mjs');

// ------------------------------------------------------------------- reporting and failures
const results = [];
let failed = 0;

function check(name, ok, detail = '') {
  results.push(ok);
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === '' ? '' : `\n      ${detail}`}`);
}

/** A bounded, explicit note: a check this run could not make, or one that has nothing to assert yet. */
function note(name, detail = '') {
  console.log(`NOTE  ${name}${detail === '' ? '' : `\n      ${detail}`}`);
}

const fatal = (message) => {
  console.error(`fixture read acceptance: ${message}`);
  process.exit(2);
};

/** The bounded report of one guarded answer: a verdict, a state, a page, or a typed refusal. */
function compact(outcome) {
  if (outcome === null || typeof outcome !== 'object') return { ok: false, code: 'no_outcome' };
  if (outcome.ok !== true) {
    const report = { ok: false, code: typeof outcome.code === 'string' ? outcome.code : 'unknown_failure' };
    if (typeof outcome.status === 'number') report.status = outcome.status;
    if (typeof outcome.reason === 'string') report.reason = outcome.reason;
    return report;
  }
  const report = { ok: true, kind: outcome.kind ?? null };
  if (typeof outcome.status === 'number') report.status = outcome.status;
  return report;
}

/** A short digest of one bounded fact: enough to compare two answers, never the fact itself. */
function digest(value) {
  return createHash('sha256').update(`${value}`, 'utf8').digest('hex').slice(0, 12);
}

/**
 * Where a failure that stopped the journey was thrown: its exception class and the first stack frame
 * inside this repository, and nothing else.
 *
 * An exception's own message can quote a row, a DSN or a proof, so no value is ever reported. The class
 * and the file and line are what make an early stop diagnosable at all, and both are fixture source, not
 * product or tenant data: the frame is reduced to a path relative to this checkout and a line, and a
 * frame outside the checkout is not reported at all.
 */
function boundedWhere(error) {
  const name = error instanceof Error ? error.name : typeof error;
  const stack = error instanceof Error && typeof error.stack === 'string' ? error.stack : '';
  for (const line of stack.split('\n').slice(1)) {
    const frame = /(?:\(|at\s+)([^\s()]+):(\d+):(\d+)\)?$/.exec(line.trim());
    if (frame === null) continue;
    const path = frame[1].startsWith('file://') ? fileURLToPath(frame[1]) : frame[1];
    if (!path.startsWith(ROOT)) continue;
    return ` (${name} at ${path.slice(ROOT.length)}:${frame[2]})`;
  }
  return ` (${name})`;
}

// --------------------------------------------------------------------------------- fixtures

/** The one synthetic tenant, identical to the admission smoke and the proof driver: one C, one case. */
const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const ENDPOINT = 'local.fixture.v1';
const KID_ID = '7e3b5d4f-2a21-4c33-8444-a55566677788';
const SUBJECT = 'synthetic-subject-0001';
const OPERATOR_ACTOR_ID = 'eeeeeeee-0000-4000-8000-000000000001';
const AI_ORIGIN = 'http://127.0.0.1:18000';
const SCOPES = ['conversations:start', 'conversations:send', 'conversations:read', 'conversations:verify'];

/** The proof driver's own instants, so both drivers describe one fixture on one clock. */
const ADMISSION_CLOCK = '2030-01-01T00:00:00.000Z';
const at = (offsetSeconds) => new Date(Date.parse(ADMISSION_CLOCK) + offsetSeconds * 1000).toISOString();
const PREPARE_CLOCK = ADMISSION_CLOCK;
const ISSUE_CLOCK = at(30);
const BEFORE_PROOF_CLOCK = at(45);
const MATCH_CLOCK = at(90);
const COMPLETE_CLOCK = at(150);
const AFTER_PROOF_CLOCK = at(180);
const FIRST_PAGE_CLOCK = at(240);
const HELD_REPLY_CLOCK = at(300);
const CONTINUE_CLOCK = at(330);
const REPEAT_CLOCK = at(345);
const SECOND_WALK_CLOCK = at(360);
const SECOND_CONTINUE_CLOCK = at(375);
const SECOND_REPLY_CLOCK = at(390);
/** The first walk's absolute deadline: its own encoding instant plus the fixed fifteen minutes. */
const CURSOR_DEADLINE_CLOCK = new Date(Date.parse(SECOND_WALK_CLOCK) + 15 * 60 * 1000).toISOString();

/** Two fixed submission identities: the mismatching one is not part of this run. */
const SUBMISSION_MATCH = '44444444-4444-4444-8444-444444444444';

/** The admitted text the smoke sends, and the short reply this run's acceptance model drafts. */
const CUSTOMER_TEXT = 'Synthetic smoke message: I would like to move my appointment.';
const HELD_REPLY_TEXT = 'Synthetic acceptance reply: thank you, your request has been recorded here.';

/** The fixture handle key material the two provider ports of one composition share. */
const HANDLE_KEY = {
  keyVersion: 'fixture-issuance-handle.v1',
  secret: createHash('sha256')
    .update('teekirol/synthetic/conversations/issuance-handle/v1')
    .digest()
    .toString('base64url'),
};

const keyMaterial = (label) =>
  createHash('sha256').update(`teekirol/synthetic/conversations/${label}`).digest().toString('base64url');
const secret = keyMaterial('credential-secret/v1');
/**
 * `tkc_<kid>.<secret>`: the published bearer token the admission smoke's provisioner installed, derived
 * here from the same synthetic kid, secret and subject key material. Never logged.
 */
const TOKEN = `tkc_${KID_ID}.${secret}`;
const AUTHORIZATION = `Bearer ${TOKEN}`;
/**
 * The attached read's own 32 independent bytes.
 *
 * It is derived from its own literal label, so it is reproducible, and it repeats no credential key,
 * subject key or guard fingerprint: the composition compares it with every one of them and refuses a
 * cursor key that is one of them in disguise.
 */
const CURSOR_KEY = createHash('sha256')
  .update('teekirol/synthetic/conversations/transcript-cursor/v1')
  .digest();

/**
 * One explicit, local, synthetic environment for this process's own composition.
 *
 * Nothing of the caller's environment is carried into it: the only values taken from the process are
 * the two checked DSNs and the offline consumer directory the admission step needs.
 */
function fixtureEnv(databaseUrl, fixtureDir) {
  return {
    CONCIERGE_MODE: 'fixture',
    CONCIERGE_PILOT_COMPANY_ID: COMPANY_ID,
    DATABASE_URL: databaseUrl,
    CONCIERGE_AI_URL: AI_ORIGIN,
    CONCIERGE_VERIFICATION_CODE: '246813',
    CONCIERGE_VERIFICATION_CONTACT: '+61412345678',
    CONCIERGE_OPERATOR_TOKEN: 'synthetic-smoke-operator-token-0001',
    CONCIERGE_OPERATOR_ID: OPERATOR_ACTOR_ID,
    CONCIERGE_OPERATOR_NAME: 'Synthetic smoke operator',
    CONCIERGE_FIXTURE_DIR: fixtureDir,
    CONVERSATIONS_FIXTURE_POSTURE: 'local_fixture',
    CONVERSATIONS_FIXTURE_ENDPOINT: ENDPOINT,
    CONVERSATIONS_FIXTURE_COMPANY_ID: COMPANY_ID,
    CONVERSATIONS_FIXTURE_SCOPE_CEILING: SCOPES.join(','),
    CONVERSATIONS_CREDENTIAL_DIGEST_KEYS: `v1=${keyMaterial('credential-keyring/v1')}`,
    CONVERSATIONS_CREDENTIAL_DIGEST_CURRENT: 'v1',
    CONVERSATIONS_SUBJECT_KEYS: `v1=${keyMaterial('subject-keyring/v1')}`,
    CONVERSATIONS_SUBJECT_CURRENT: 'v1',
    CONVERSATIONS_START_RETRY_LIMIT: '3',
  };
}

// --------------------------------------------------------------------- preconditions and roles

const argv = process.argv.slice(2);

/** The read roles this file also serves as its own children. Each one is one ordinary process. */
const ROLE = ['--state', '--page', '--maintain'].find((flag) => argv.includes(flag)) ?? null;
const isChild = ROLE !== null;

/**
 * The compiled artifacts this file loads in either mode: a stale tree is refused, not half-loaded.
 *
 * Both roles load the same two: the database rule each one checks its DSNs with, and the read service
 * whose own fixed withholding sentence the parent compares a child's page against. A parent copy of
 * either would be a second implementation of a product rule, so neither is redefined here.
 */
for (const artifact of ['conversations/database-url.js', 'conversations/read-service.js']) {
  if (!existsSync(join(API_DIR, 'dist', artifact))) fatal(`${artifact} is missing. Run \`pnpm build\` first.`);
}
if (isChild) {
  for (const artifact of [
    'concierge/composition.js',
    'concierge/module.js',
    'conversations/config.js',
    'conversations/foundation.js',
  ]) {
    if (!existsSync(join(API_DIR, 'dist', artifact))) fatal(`${artifact} is missing. Run \`pnpm build\` first.`);
  }
}

const { checkLoopbackDatabaseUrlFor } = apiRequire('./dist/conversations/database-url.js');
/** The compiled product's own fixed withholding sentence, in both roles. */
const { WITHHELD_MESSAGE_TEXT } = apiRequire('./dist/conversations/read-service.js');

/** One DSN, checked with the rule the process under test applies, and never echoed. */
function checkedDsn(variable, raw = process.env[variable] ?? '') {
  const checked = checkLoopbackDatabaseUrlFor(variable, raw);
  if (!checked.ok) fatal(checked.issue);
  return checked;
}

/** The two stores of one pair are never the same database: the provider's rows stay separate. */
function distinctStores(application, ledger) {
  if (application.database === ledger.database) {
    fatal('the application database and the fixture ledger must be two different databases.');
  }
}

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function clockFromEnv() {
  const clock = process.env.WORKER_CLOCK?.trim() || ADMISSION_CLOCK;
  if (Number.isNaN(Date.parse(clock))) fatal('WORKER_CLOCK must be an ISO instant.');
  return clock;
}

/** The one conversation this child reads; the parent hands it over explicitly. */
function expectedConversation() {
  const conversationId = process.env.WORKER_CONVERSATION_ID?.trim() ?? '';
  if (!CANONICAL_UUID.test(conversationId)) fatal('WORKER_CONVERSATION_ID must be a canonical UUID.');
  return conversationId;
}

// ------------------------------------------------------------------------------- child roles

/**
 * Compose the one fixture composition a read role needs, through the compiled Nest context.
 *
 * The attached read is the composition's own explicit option and carries only this run's independent
 * cursor key: the shared case authority, the current-revision projection and the guard are composed by
 * the composition itself. `--maintain` additionally passes the explicit held-reply option, which
 * carries only the model port — the guarded writer, the projection and the trusted directory stay the
 * composition's own. No route is mounted and no listener is opened in either case.
 */
async function composeReadFoundation({ databaseUrl, ledgerDsn, clock, fixtureDir, heldReply }) {
  const { createConciergeComposition } = apiRequire('./dist/concierge/composition.js');
  const { ConciergeModule } = apiRequire('./dist/concierge/module.js');
  const { CONVERSATION_FOUNDATION } = apiRequire('./dist/conversations/foundation.js');
  const { loadConversationFixtureConfig } = apiRequire('./dist/conversations/config.js');
  const localConfig = apiRequire('./dist/concierge/config.js');
  const { NestFactory } = apiRequire('@nestjs/core');

  const env = fixtureEnv(databaseUrl, fixtureDir);
  const config = { ...localConfig.loadConciergeConfig(env), recoveryIntervalMs: 0 };
  const conversationsConfig = loadConversationFixtureConfig(env);
  const provider = { ledgerDsn, handleKey: HANDLE_KEY };
  const composition = await createConciergeComposition({
    config,
    conversations: conversationsConfig,
    conversationsIssuance: provider,
    conversationsProof: provider,
    // The attached read's whole option: one independent 32-byte cursor key.
    conversationsAttachedRead: { cursorKey: CURSOR_KEY },
    ...(heldReply === null ? {} : { conversationsHeldReply: { model: heldReply } }),
    clock: { now: () => clock },
    log: () => {},
  });
  const app = await NestFactory.createApplicationContext(ConciergeModule.register(composition), {
    logger: false,
  });
  return { app, composition, config, foundation: app.get(CONVERSATION_FOUNDATION) };
}

/** The bounded facts of one State answer: enum members, booleans and the public hint's own values. */
function stateReport(outcome, conversationId) {
  if (outcome === null || typeof outcome !== 'object') return { ok: false, code: 'no_outcome' };
  if (outcome.ok !== true || outcome.kind !== 'state') return compact(outcome);
  const state = outcome.state;
  return {
    ok: true,
    kind: 'state',
    status: outcome.status,
    access: state.access,
    verificationState: state.verificationState,
    conversationMatches: state.conversationId === conversationId,
    createdAt: state.createdAt,
    challengePresent: state.challenge !== null,
    challengeAliasDigest: state.challenge === null ? null : digest(state.challenge.challengeId),
    challengeExpiresAt: state.challenge === null ? null : state.challenge.expiresAt,
    // The public `S` a state may report is the exact binding a slot stored for itself, and it is
    // reported with the `checking` state alone; these answers are `empty`, `answerable` and `verified`,
    // so the field is present and null on every one of them.
    retrySubmissionIdPresent: state.retrySubmissionId !== null,
    handoffPresent: state.handoff !== null,
  };
}

/**
 * The bounded facts of one Page answer.
 *
 * The page's own text never leaves this process: what the parent compares is the count, the projection's
 * own role enum, whether the one fixed withholding sentence was used, a digest of the message identities
 * (so two walks can be compared without naming a row), and — for the two texts this run expects — a
 * boolean that it was admitted exactly as written.
 */
function pageReport(outcome) {
  if (outcome === null || typeof outcome !== 'object') return { ok: false, code: 'no_outcome' };
  if (outcome.ok !== true || outcome.kind !== 'page') return compact(outcome);
  const page = outcome.page;
  const texts = page.messages.map((message) => message.text);
  return {
    ok: true,
    kind: 'page',
    status: outcome.status,
    count: page.messages.length,
    roles: page.messages.map((message) => message.role),
    idDigest: digest(page.messages.map((message) => message.messageId).join(':')),
    withheld: texts.filter((text) => text === WITHHELD_MESSAGE_TEXT).length,
    customerTextMatches: texts.filter((text) => text === CUSTOMER_TEXT).length,
    replyTextMatches: texts.filter((text) => text === HELD_REPLY_TEXT).length,
    nextCursor: page.nextCursor,
  };
}

/** The read request both roles send: the credential the smoke installed, its subject, and one C. */
function readRequest(conversationId) {
  return { authorization: AUTHORIZATION, subject: SUBJECT, conversationId };
}

/** `--state`: the caller's own State and the first page, before and after the proof and the reply. */
async function runStateChild() {
  apiRequire('reflect-metadata');
  const application = checkedDsn('DATABASE_URL');
  const ledger = checkedDsn('WORKER_FIXTURE_LEDGER_DSN');
  distinctStores(application, ledger);
  const clock = clockFromEnv();
  const phase = process.env.WORKER_PHASE?.trim() || 'unspecified';
  const conversationId = expectedConversation();
  const fixtureDir = mkdtempSync(join(tmpdir(), 'teekirol-conversations-read-'));

  try {
    const composed = await composeReadFoundation({
      databaseUrl: application.url,
      ledgerDsn: ledger.url,
      clock,
      fixtureDir,
      heldReply: null,
    });
    try {
      const read = composed.foundation?.read ?? null;
      if (read === null || typeof read.readState !== 'function' || typeof read.readMessages !== 'function') {
        throw new Error('the guarded read service did not resolve from DI');
      }
      const state = await read.readState(readRequest(conversationId));
      const page = await read.readMessages(readRequest(conversationId));
      console.log(
        `READ_STATE ${JSON.stringify({
          role: ROLE,
          phase,
          clock,
          state: stateReport(state, conversationId),
          page: pageReport(page),
        })}`,
      );
    } finally {
      await composed.app.close().catch(() => undefined);
      await composed.composition.stop().catch(() => undefined);
    }
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}

/** `--page`: one page of C, either the first page of a walk or the continuation of a presented cursor. */
async function runPageChild() {
  apiRequire('reflect-metadata');
  const application = checkedDsn('DATABASE_URL');
  const ledger = checkedDsn('WORKER_FIXTURE_LEDGER_DSN');
  distinctStores(application, ledger);
  const clock = clockFromEnv();
  const conversationId = expectedConversation();
  const cursor = process.env.WORKER_CURSOR?.trim() || null;
  const rawLimit = process.env.WORKER_PAGE_LIMIT?.trim() ?? '';
  const limit = rawLimit === '' ? null : Number(rawLimit);
  if (limit !== null && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
    fatal('WORKER_PAGE_LIMIT must be 1-100 when it is set.');
  }
  const fixtureDir = mkdtempSync(join(tmpdir(), 'teekirol-conversations-read-'));

  try {
    const composed = await composeReadFoundation({
      databaseUrl: application.url,
      ledgerDsn: ledger.url,
      clock,
      fixtureDir,
      heldReply: null,
    });
    try {
      const read = composed.foundation?.read ?? null;
      if (read === null || typeof read.readMessages !== 'function') {
        throw new Error('the guarded read service did not resolve from DI');
      }
      const page = await read.readMessages({
        ...readRequest(conversationId),
        cursor,
        limit,
      });
      console.log(
        `READ_PAGE ${JSON.stringify({
          role: ROLE,
          clock,
          requestedLimit: limit,
          continued: cursor !== null,
          page: pageReport(page),
        })}`,
      );
    } finally {
      await composed.app.close().catch(() => undefined);
      await composed.composition.stop().catch(() => undefined);
    }
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}

/**
 * `--maintain`: one ordinary maintenance pass of the same composition, with the held reply composed.
 *
 * The model port is this acceptance run's own short deterministic in-process function: it is handed one
 * proved view, it records the exact fields it was given (names and bounded comparisons only, never the
 * text), and it returns one bounded reply that names no booking, handoff, adviser, release or claim. The
 * guard still decides the text at publication, and the writer, the stamp, the finished continuation and
 * the released hold all remain the composition's own.
 */
async function runMaintenanceChild() {
  apiRequire('reflect-metadata');
  const application = checkedDsn('DATABASE_URL');
  const ledger = checkedDsn('WORKER_FIXTURE_LEDGER_DSN');
  distinctStores(application, ledger);
  const clock = clockFromEnv();
  const conversationId = expectedConversation();
  const fixtureDir = mkdtempSync(join(tmpdir(), 'teekirol-conversations-held-'));

  /** What the model was handed, reduced to the facts this run compares. No text is kept or printed. */
  const view = { calls: 0, fields: null, view: null };
  const model = {
    async draft(heldView) {
      view.calls += 1;
      view.fields = Object.keys(heldView).sort();
      view.view = {
        channel: heldView.channel,
        caseIdDigest: digest(heldView.caseId),
        conversationMatches: heldView.conversationId === conversationId,
        messageIdDigest: digest(heldView.messageId),
        requestedAt: heldView.requestedAt,
        textLength: heldView.text.length,
        textMatchesCustomer: heldView.text === CUSTOMER_TEXT,
        summaryPresent: heldView.requestSummary !== null,
        summaryMatchesCustomer: heldView.requestSummary === CUSTOMER_TEXT,
      };
      return { kind: 'reply', text: HELD_REPLY_TEXT };
    },
  };

  try {
    const composed = await composeReadFoundation({
      databaseUrl: application.url,
      ledgerDsn: ledger.url,
      clock,
      fixtureDir,
      heldReply: model,
    });
    try {
      // This process's own booking fixture: a fresh directory means any effect would be this run's.
      const maintenance = await composed.composition.runMaintenance();
      const bookingFixture = composed.config.files.bookingFixture;
      let booking = { snapshot: 'absent', operations: 0, bookings: 0 };
      if (existsSync(bookingFixture)) {
        const snapshot = JSON.parse(readFileSync(bookingFixture, 'utf8'));
        booking = {
          snapshot: 'present',
          operations: Array.isArray(snapshot?.operations) ? snapshot.operations.length : null,
          bookings: Array.isArray(snapshot?.bookings) ? snapshot.bookings.length : null,
        };
      }
      console.log(`HELD_VIEW ${JSON.stringify({ clock, ...view })}`);
      console.log(
        `MAINTENANCE_REPORT ${JSON.stringify({
          role: ROLE,
          clock,
          proof: maintenance.conversationsProof,
          expiry: maintenance.conversationsProofExpiry,
          repair: maintenance.conversationsProofRepair,
          booking,
          errors: maintenance.errors,
        })}`,
      );
    } finally {
      await composed.app.close().catch(() => undefined);
      await composed.composition.stop().catch(() => undefined);
    }
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}

// ------------------------------------------------------------------ parent: child processes

/** A bounded, redacted excerpt of a child's output, for a failure line only. */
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
  return text.length <= 400 ? text : `…${text.slice(-400)}`;
}

/** The one explicit environment a child is given: `PATH`, an explicit `TMPDIR`, and its own inputs. */
function childEnv(values) {
  const env = { PATH: process.env.PATH ?? '', TMPDIR: tmpdir() };
  for (const [key, value] of Object.entries(values)) {
    if (value !== null && value !== undefined && value !== '') env[key] = value;
  }
  return env;
}

function runNode(script, args, env) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: ROOT, encoding: 'utf8', env });
  const stdout = result.stdout ?? '';
  return {
    status: result.status,
    output: `${stdout}${result.stderr ?? ''}`,
    line: (prefix) => stdout.split('\n').find((entry) => entry.startsWith(prefix)) ?? null,
    json: (prefix) => {
      const line = stdout.split('\n').find((entry) => entry.startsWith(prefix)) ?? null;
      return line === null ? null : JSON.parse(line.slice(prefix.length));
    },
  };
}

/** The previous executable smoke, run as its own process to admit the conversation with `--verify`. */
function runAdmission(databaseUrl) {
  const consumerDir = process.env.CONVERSATIONS_OFFLINE_CONSUMER_DIR?.trim() ?? '';
  if (consumerDir === '') {
    fatal('CONVERSATIONS_OFFLINE_CONSUMER_DIR is required: it is the provisioner the admission smoke installs.');
  }
  const run = runNode(
    ADMISSION_SMOKE,
    ['--verify'],
    childEnv({ DATABASE_URL: databaseUrl, CONVERSATIONS_OFFLINE_CONSUMER_DIR: consumerDir }),
  );
  const admitted = /synthetic C=([0-9a-f-]{36})/.exec(`${run.output}`);
  const summary = `${run.output}`.split('\n').find((line) => line.startsWith('application-boundary smoke:'));
  return {
    ok: run.status === 0,
    conversationId: admitted === null ? null : admitted[1],
    summary: summary ?? `status=${run.status}`,
    output: boundedOutput(run.output, run.status),
  };
}

/** One of the existing issuance driver's ordinary roles, on this pair. */
function runIssuanceRole(role, databaseUrl, ledgerDsn, clock) {
  const run = runNode(
    ISSUANCE_DRIVER,
    [role],
    childEnv({ DATABASE_URL: databaseUrl, WORKER_FIXTURE_LEDGER_DSN: ledgerDsn, WORKER_CLOCK: clock }),
  );
  return {
    ok: run.status === 0,
    report: run.json('ISSUANCE_REPORT '),
    output: boundedOutput(run.output, run.status),
  };
}

/** One of the existing proof driver's ordinary roles, on this pair and at this run's instants. */
function runProofRole(operation, databaseUrl, ledgerDsn, clock, extra = {}) {
  const run = runNode(
    PROOF_DRIVER,
    [operation],
    childEnv({
      DATABASE_URL: databaseUrl,
      WORKER_FIXTURE_LEDGER_DSN: ledgerDsn,
      WORKER_CLOCK: clock,
      WORKER_PROOF_SUBMISSION_ID: extra.submissionId ?? null,
    }),
  );
  return {
    ok: run.status === 0,
    report: run.json('PROOF_REPORT '),
    tuple: run.json('PROOF_TUPLE '),
    output: boundedOutput(run.output, run.status),
  };
}

/** One read role of this file, on the same pair, with this run's explicit inputs. */
function runReadRole(role, databaseUrl, ledgerDsn, clock, extra = {}) {
  const run = runNode(
    SELF,
    [role],
    childEnv({
      DATABASE_URL: databaseUrl,
      WORKER_FIXTURE_LEDGER_DSN: ledgerDsn,
      WORKER_CLOCK: clock,
      WORKER_CONVERSATION_ID: extra.conversationId,
      WORKER_PHASE: extra.phase ?? null,
      WORKER_CURSOR: extra.cursor ?? null,
      WORKER_PAGE_LIMIT: extra.limit === undefined || extra.limit === null ? null : `${extra.limit}`,
    }),
  );
  const prefix = role === '--page' ? 'READ_PAGE ' : 'READ_STATE ';
  return {
    ok: run.status === 0,
    report: run.json(prefix),
    heldView: run.json('HELD_VIEW '),
    maintenance: run.json('MAINTENANCE_REPORT '),
    output: boundedOutput(run.output, run.status),
  };
}

// ------------------------------------------------------------------- parent: independent readback

const isoOrNull = (value) => (value === null || value === undefined ? null : new Date(value).toISOString());

/**
 * The application's own rows, read on this driver's own connection and reduced to bounded facts.
 *
 * The parent never composes the application: what it compares is the committed transcript index (its
 * order, roles and provenance), the two decisions the reply owes (its finished continuation and its
 * released hold), the proof's own rows and the events, and the booking-shaped writes that must not
 * exist. No message text, address, handle, proof or credential is read or printed.
 */
async function readApplicationFacts(databaseUrl, challenge, conversationId) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const conversation = await prisma.conversation.findFirst({
      where: { companyId: COMPANY_ID, conversationId },
    });
    const members = await prisma.conversationMessageVisibility.findMany({
      where: { companyId: COMPANY_ID, conversationId },
      orderBy: { sequence: 'asc' },
    });
    const messages = await prisma.caseMessage.findMany({
      where: {
        companyId: COMPANY_ID,
        messageId: { in: members.map((member) => member.messageId) },
      },
      select: { messageId: true, direction: true, text: true, inReplyToMessageId: true, createdAt: true },
    });
    const byMessage = new Map(messages.map((message) => [message.messageId, message]));
    const continuations = await prisma.conversationContinuation.findMany({
      where: { companyId: COMPANY_ID, conversationId },
    });
    const completions = await prisma.conversationProofCompletion.findMany({
      where: { companyId: COMPANY_ID, conversationId },
    });
    const deliveries = await prisma.inboundDelivery.findMany({ where: { companyId: COMPANY_ID } });
    const turns = await prisma.conversationTurn.count({ where: { companyId: COMPANY_ID, conversationId } });
    const verdicts = await prisma.conversationProofVerdict.findMany({
      where: { companyId: COMPANY_ID, verificationId: challenge?.verificationId ?? undefined },
      orderBy: { attemptNumber: 'asc' },
    });
    const slots = await prisma.verificationAttemptReservation.findMany({
      where: { companyId: COMPANY_ID, verificationId: challenge?.verificationId ?? undefined },
      orderBy: { attemptNumber: 'asc' },
    });
    const reply = members.find((member) => member.provenance === 'model_reply');
    const replyMessage = reply === undefined ? null : byMessage.get(reply.messageId) ?? null;
    const heldLink = challenge === null
      ? deliveries.filter((delivery) => delivery.heldVerificationId !== null)
      : deliveries.filter((delivery) => delivery.heldVerificationId === challenge.verificationId);

    return {
      conversation:
        conversation === null
          ? null
          : {
              casePresent: conversation.caseId !== null,
              visibilityCounter: Number(conversation.visibilityCounter),
              admissionCounter: Number(conversation.admissionCounter),
            },
      members: members.map((member) => ({
        sequence: Number(member.sequence),
        role: member.role,
        provenance: member.provenance,
        createdAt: isoOrNull(member.createdAt),
        messageDigest: digest(member.messageId),
      })),
      /** The reply, reduced to the facts that prove it answers the held turn and nothing else. */
      reply:
        replyMessage === null
          ? null
          : {
              inReplyToMemberDigest:
                replyMessage.inReplyToMessageId === null ? null : digest(replyMessage.inReplyToMessageId),
              createdAt: isoOrNull(replyMessage.createdAt),
              textIsExpected: replyMessage.text === HELD_REPLY_TEXT,
              direction: replyMessage.direction,
            },
      customerDigest:
        members.length === 0 ? null : digest(members[0].messageId),
      promptDigest:
        members[1] === undefined ? null : digest(members[1].messageId),
      replyDigest: reply === undefined ? null : digest(reply.messageId),
      replyDigestPresent: reply !== undefined,
      continuations: continuations.map((row) => ({
        state: row.state,
        completedAt: isoOrNull(row.completedAt),
        retiredAt: isoOrNull(row.retiredAt),
      })),
      completions: completions.map((row) => ({ state: row.state, completedAt: isoOrNull(row.completedAt) })),
      heldLinks: heldLink.length,
      openTurns: turns,
      slots: slots.map((slot) => slot.outcome),
      /**
       * Whether each slot stored the public `S` it was counted for, and never the identity itself:
       * the value is the caller's own routing metadata and this log is bounded facts only.
       */
      slotSubmissionBindings: slots.map((slot) => (slot.apiSubmissionId === null ? 'none' : 'bound')),
      verdicts: verdicts.map((verdict) => verdict.result),
      identityVerifiedEvents: await prisma.auditEventRecord.count({
        where: { companyId: COMPANY_ID, kind: 'identity_verified' },
      }),
      withheldEvents: await prisma.auditEventRecord.count({
        where: { companyId: COMPANY_ID, kind: 'verification_withheld' },
      }),
      /** The booking-shaped writes this conversation's turn would leave behind: none is expected. */
      quoteBindings: await prisma.guardQuoteBinding.count({ where: { companyId: COMPANY_ID } }),
      caseQuarantines: await prisma.caseOriginQuarantine.count({ where: { companyId: COMPANY_ID } }),
      operations: await prisma.operation.count({ where: { companyId: COMPANY_ID } }),
      proposals: await prisma.actionProposalRecord.count({ where: { companyId: COMPANY_ID } }),
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/**
 * The provider's own ledger, counted strictly per this challenge, on this driver's own connection.
 *
 * One invocation is one actual check entry and one result is one realized verdict, so a reply that
 * published without a check, or a check that ran twice, is visible as a number.
 */
async function readProviderLedger(ledgerDsn, challenge) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: ledgerDsn });
  try {
    if (challenge === null || !CANONICAL_UUID.test(challenge.verificationId ?? '')) {
      return { invocations: 0, results: 0, outcomes: [] };
    }
    const invocations = await prisma.$queryRaw`
      SELECT count(*)::int AS count FROM conversations_fixture.proof_check_invocation
      WHERE company_id = ${COMPANY_ID}::uuid AND verification_id = ${challenge.verificationId}::uuid`;
    const results = await prisma.$queryRaw`
      SELECT outcome FROM conversations_fixture.proof_check_result
      WHERE company_id = ${COMPANY_ID}::uuid AND verification_id = ${challenge.verificationId}::uuid`;
    return {
      invocations: invocations[0]?.count ?? 0,
      results: results.length,
      outcomes: results.map((row) => row.outcome).sort(),
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

// ------------------------------------------------------------------------------------- main

async function main() {
  const application = checkedDsn('DATABASE_URL');
  const ledger = checkedDsn('CONVERSATIONS_FIXTURE_LEDGER_DSN');
  distinctStores(application, ledger);

  console.log(
    `fixture read acceptance: posture=local_fixture company=${COMPANY_ID} endpoint=${ENDPOINT} clock=${ADMISSION_CLOCK}`,
  );

  // 1. The ordinary admission: the smoke provisions the synthetic principal and kid and admits one turn.
  const admission = runAdmission(application.url);
  check('the trusted smoke admitted one conversation with the proof scope', admission.ok, admission.output);
  if (!admission.ok) return;
  const conversationId = admission.conversationId;
  if (conversationId === null) {
    check('the admitted conversation is named', false, 'the smoke printed no synthetic C');
    return;
  }
  console.log(`synthetic C=${conversationId}`);

  // 1b. First, the case-less read: this conversation has no case yet, so State is empty and the page is
  // empty with no cursor — the pre-case answer the composition has always given, unchanged.
  const preCase = runReadRole('--state', application.url, ledger.url, ADMISSION_CLOCK, {
    conversationId,
    phase: 'pre-case',
  });
  check(
    'before the first case is bound, State is the empty owned conversation and the page is empty with no cursor',
    preCase.ok &&
      preCase.report?.state?.ok === true &&
      preCase.report.state.access === 'empty' &&
      preCase.report.state.verificationState === 'none' &&
      preCase.report.state.challengePresent === false &&
      preCase.report.state.conversationMatches === true &&
      preCase.report.page?.ok === true &&
      preCase.report.page.kind === 'page' &&
      preCase.report.page.count === 0 &&
      preCase.report.page.nextCursor === null,
    preCase.output,
  );

  // 2. The existing issuance driver's own stages: prepare the intent, then issue, activate and prompt.
  const prepared = runIssuanceRole('--prepare', application.url, ledger.url, PREPARE_CLOCK);
  check(
    'a preparation-only process drained that turn into one prepared intent',
    prepared.ok && prepared.report?.work?.prepared === 1,
    prepared.output,
  );
  if (!prepared.ok) return;

  const issued = runIssuanceRole('--issue', application.url, ledger.url, ISSUE_CLOCK);
  check(
    'one lifecycle process accepted the issue and activated the challenge',
    issued.ok && (issued.report?.issuance?.activated ?? 0) >= 1,
    issued.output,
  );
  if (!issued.ok) return;

  const tuple = runProofRole('--tuple', application.url, ledger.url, ADMISSION_CLOCK);
  const challenge = tuple.tuple?.challenge ?? null;
  check(
    'the issued challenge is active and answerable, so its public H is available before any proof',
    tuple.ok && challenge !== null && typeof challenge.expiresAt === 'string',
    tuple.output,
  );
  if (challenge === null) return;

  // 3. The attached read before any proof: the case authority is locked and H is answerable, so the
  // State answers with the public hint while the Page refuses with the contract's own denial — an
  // unproven case authority discloses no turn at all.
  const beforeProof = runReadRole('--state', application.url, ledger.url, BEFORE_PROOF_CLOCK, {
    conversationId,
    phase: 'before-proof',
  });
  check(
    'before any proof the attached State is locked with an answerable challenge and the Page is denied `403 verification_required`',
    beforeProof.ok &&
      beforeProof.report?.state?.ok === true &&
      beforeProof.report.state.access === 'locked' &&
      beforeProof.report.state.verificationState === 'answerable' &&
      beforeProof.report.state.challengePresent === true &&
      beforeProof.report.state.challengeAliasDigest === digest(challenge.challengeAlias) &&
      beforeProof.report.state.challengeExpiresAt === new Date(challenge.expiresAt).toISOString() &&
      beforeProof.report.state.retrySubmissionIdPresent === false &&
      beforeProof.report.state.handoffPresent === false &&
      beforeProof.report.page?.ok === false &&
      beforeProof.report.page.status === 403 &&
      beforeProof.report.page.code === 'verification_required',
    beforeProof.output,
  );

  // The refused page cannot disclose the two guarded turns it holds, so they are read as rows: this
  // driver's own connection, the committed membership index at this instant, no authorized read.
  const beforeProofFacts = await readApplicationFacts(application.url, challenge, conversationId);
  const beforeProofMembers = beforeProofFacts.members.map(
    (member) => `${member.sequence}:${member.role}:${member.provenance}`,
  );
  check(
    'the persisted membership at that instant is the admitted customer turn and the issued prompt, with no reply',
    JSON.stringify(beforeProofMembers) ===
      JSON.stringify(['1:customer:receipt_linked_inbound', '2:assistant:issued_prompt']) &&
      beforeProofFacts.replyDigestPresent === false,
    JSON.stringify({ members: beforeProofMembers, replyDigestPresent: beforeProofFacts.replyDigestPresent }),
  );

  // 4. The ordinary proof: one matching submission settles the grant, and one completion owes the turn.
  const matched = runProofRole('--submit', application.url, ledger.url, MATCH_CLOCK, {
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'the matching submission is a typed verified verdict and grants the case',
    matched.ok && matched.report?.ok === true && matched.report.outcome === 'verified',
    matched.output,
  );
  if (matched.report?.outcome !== 'verified') return;

  const completed = runProofRole('--complete', application.url, ledger.url, COMPLETE_CLOCK, {
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'the completer finishes the grant and queues the one held continuation',
    completed.ok &&
      completed.report?.ok === true &&
      completed.report.kind === 'completed' &&
      completed.report.continuationQueued === true,
    completed.output,
  );

  // 5. A fresh process, after the restart: the verified State of the attached case.
  const afterProof = runReadRole('--state', application.url, ledger.url, AFTER_PROOF_CLOCK, {
    conversationId,
    phase: 'after-proof',
  });
  check(
    'a fresh read process answers the verified State of the attached case, with no challenge hint and no handoff',
    afterProof.ok &&
      afterProof.report?.state?.ok === true &&
      afterProof.report.state.access === 'verified' &&
      afterProof.report.state.verificationState === 'verified' &&
      afterProof.report.state.challengePresent === false &&
      afterProof.report.state.retrySubmissionIdPresent === false &&
      afterProof.report.state.handoffPresent === false &&
      afterProof.report.page?.ok === true &&
      afterProof.report.page.count === 2,
    afterProof.output,
  );

  // 6. The first page of a walk started before the held reply exists: size one, so its cursor captures
  // this instant's committed high water and names the size the walk inherits.
  const firstPage = runReadRole('--page', application.url, ledger.url, FIRST_PAGE_CLOCK, {
    conversationId,
    limit: 1,
  });
  const cursor = firstPage.report?.page?.nextCursor ?? null;
  check(
    'the first page is one guarded customer turn and hands out a cursor that captured the committed high water',
    firstPage.ok &&
      firstPage.report?.page?.ok === true &&
      firstPage.report.page.count === 1 &&
      JSON.stringify(firstPage.report.page.roles) === JSON.stringify(['customer']) &&
      firstPage.report.page.customerTextMatches === 1 &&
      typeof cursor === 'string',
    firstPage.output,
  );
  if (cursor === null) return;

  // The page's own text never reaches this log: the one explicitly configured withholding sentence is
  // the only text this run can name, and there is none while every stored turn is admissible.
  if (firstPage.report?.page?.withheld === 1) {
    check('the page reports exactly one withheld turn as the one fixed sentence', true);
  } else {
    note(
      'no withheld page text in this run: the admitted text, the issued prompt and the drafted reply are all admissible, and no ordinary guard option in this composition blocks a stored turn',
    );
  }

  // 7. The ordinary maintenance pass with the explicit held-reply option: the model drafts from one
  // proved view, the guard decides the reply, and the writer stamps, finishes and releases in one commit.
  const maintained = runReadRole('--maintain', application.url, ledger.url, HELD_REPLY_CLOCK, {
    conversationId,
  });
  const heldView = maintained.heldView;
  check(
    'the maintenance child drafted exactly one reply from exactly the allowlisted view fields',
    maintained.ok &&
      heldView?.calls === 1 &&
      JSON.stringify(heldView.fields) ===
        JSON.stringify(['caseId', 'channel', 'conversationId', 'messageId', 'requestSummary', 'requestedAt', 'text']) &&
      heldView.view?.channel === 'web_chat' &&
      heldView.view.conversationMatches === true &&
      heldView.view.textMatchesCustomer === true &&
      heldView.view.summaryPresent === true &&
      heldView.view.summaryMatchesCustomer === true &&
      heldView.view.requestedAt === HELD_REPLY_CLOCK,
    maintained.output,
  );
  check(
    'that one pass replied to the held turn and paused, withheld and retired nothing',
    maintained.ok &&
      maintained.maintenance?.errors?.length === 0 &&
      maintained.maintenance?.proof?.scanned === 1 &&
      maintained.maintenance.proof.replied === 1 &&
      maintained.maintenance.proof.withheld === 0 &&
      maintained.maintenance.proof.paused === 0,
    maintained.output,
  );
  check(
    'the reply drafted no booking, so this process wrote no booking row and kept no booking state',
    maintained.ok &&
      maintained.maintenance?.booking?.operations === 0 &&
      maintained.maintenance?.booking?.bookings === 0,
    maintained.output,
  );

  // 8. The reply the pass published, and the hold it released, read independently.
  const replyFacts = await readApplicationFacts(application.url, challenge, conversationId);
  const providerAfterReply = await readProviderLedger(ledger.url, challenge);
  check(
    'the reply is one assistant turn stamped by the model, after the issued prompt and answering the held turn',
    replyFacts.conversation?.casePresent === true &&
      replyFacts.conversation?.visibilityCounter === 3 &&
      replyFacts.members.length === 3 &&
      JSON.stringify(replyFacts.members.map((member) => `${member.sequence}:${member.role}:${member.provenance}`)) ===
        JSON.stringify([
          '1:customer:receipt_linked_inbound',
          '2:assistant:issued_prompt',
          '3:assistant:model_reply',
        ]) &&
      replyFacts.reply?.direction === 'outbound' &&
      replyFacts.reply.createdAt === HELD_REPLY_CLOCK &&
      replyFacts.reply.textIsExpected === true &&
      replyFacts.reply.inReplyToMemberDigest === replyFacts.customerDigest &&
      replyFacts.identityVerifiedEvents === 1 &&
      replyFacts.withheldEvents === 0,
    JSON.stringify(replyFacts),
  );
  check(
    'the continuation completed, the completion stands completed, the held link and the occupied turn are released',
    replyFacts.continuations.length === 1 &&
      replyFacts.continuations[0].state === 'completed' &&
      replyFacts.continuations[0].completedAt === HELD_REPLY_CLOCK &&
      replyFacts.continuations[0].retiredAt === null &&
      replyFacts.completions.length === 1 &&
      replyFacts.completions[0].state === 'completed' &&
      typeof replyFacts.completions[0].completedAt === 'string' &&
      replyFacts.heldLinks === 0 &&
      replyFacts.openTurns === 0,
    JSON.stringify(replyFacts),
  );
  check(
    'the reply published with exactly the one provider invocation the proof took, and no booking-shaped row',
    providerAfterReply.invocations === 1 &&
      providerAfterReply.results === 1 &&
      JSON.stringify(providerAfterReply.outcomes) === JSON.stringify(['matched']) &&
      JSON.stringify(replyFacts.verdicts) === JSON.stringify(['verified']) &&
      replyFacts.quoteBindings === 0 &&
      replyFacts.caseQuarantines === 0 &&
      replyFacts.operations === 0 &&
      replyFacts.proposals === 0,
    JSON.stringify({ ledger: providerAfterReply, facts: replyFacts }),
  );

  // 9. The same cursor, continued after the publication: the reply is above the captured high water, so
  // it is excluded, and the continuation inherits the walk's own size.
  const continued = runReadRole('--page', application.url, ledger.url, CONTINUE_CLOCK, {
    conversationId,
    cursor,
  });
  check(
    'the continued cursor excludes the later trusted publication: its one step is the issued prompt, not the reply, and it hands back no further cursor',
    continued.ok &&
      continued.report?.page?.ok === true &&
      continued.report.requestedLimit === null &&
      continued.report.page.count === 1 &&
      JSON.stringify(continued.report.page.roles) === JSON.stringify(['assistant']) &&
      continued.report.page.replyTextMatches === 0 &&
      continued.report.page.withheld === 0 &&
      continued.report.page.nextCursor === null,
    continued.output,
  );

  const repeated = runReadRole('--page', application.url, ledger.url, REPEAT_CLOCK, {
    conversationId,
    cursor,
  });
  check(
    'the repeated cursor answers the same position although the reply is now visible to a new walk',
    repeated.ok &&
      continued.report?.page?.ok === true &&
      repeated.report?.page?.ok === true &&
      repeated.report.page.idDigest === continued.report.page.idDigest &&
      repeated.report.page.count === continued.report.page.count &&
      JSON.stringify(repeated.report.page.roles) === JSON.stringify(['assistant']) &&
      repeated.report.page.customerTextMatches === 0 &&
      repeated.report.page.replyTextMatches === 0 &&
      repeated.report.page.nextCursor === null,
    repeated.output,
  );

  // 10. A fresh walk of the same size: it reaches the reply a page at a time, and a continuation without
  // a size of its own keeps the size the walk was started with.
  const secondWalk = runReadRole('--page', application.url, ledger.url, SECOND_WALK_CLOCK, {
    conversationId,
    limit: 1,
  });
  const secondCursor = secondWalk.report?.page?.nextCursor ?? null;
  check(
    'a fresh walk of size one starts at the customer turn and captures the high water that includes the reply',
    secondWalk.ok &&
      secondWalk.report?.page?.ok === true &&
      secondWalk.report.page.count === 1 &&
      JSON.stringify(secondWalk.report.page.roles) === JSON.stringify(['customer']) &&
      typeof secondCursor === 'string',
    secondWalk.output,
  );
  if (secondCursor === null) return;

  const secondContinue = runReadRole('--page', application.url, ledger.url, SECOND_CONTINUE_CLOCK, {
    conversationId,
    cursor: secondCursor,
  });
  const thirdCursor = secondContinue.report?.page?.nextCursor ?? null;
  check(
    'a continuation with no explicit size returns exactly one turn: the walk it continues keeps its own size',
    secondContinue.ok &&
      secondContinue.report?.page?.ok === true &&
      secondContinue.report.requestedLimit === null &&
      secondContinue.report.page.count === 1 &&
      JSON.stringify(secondContinue.report.page.roles) === JSON.stringify(['assistant']) &&
      secondContinue.report.page.replyTextMatches === 0 &&
      typeof thirdCursor === 'string',
    secondContinue.output,
  );

  const thirdPage = thirdCursor === null
    ? { ok: false, output: 'no third cursor was handed out' }
    : runReadRole('--page', application.url, ledger.url, SECOND_REPLY_CLOCK, {
        conversationId,
        cursor: thirdCursor,
      });
  check(
    'the next step of that walk is the guarded reply, the assistant turn stamped after the prompt',
    thirdPage.ok === true &&
      thirdPage.report?.page?.ok === true &&
      thirdPage.report.page.count === 1 &&
      JSON.stringify(thirdPage.report.page.roles) === JSON.stringify(['assistant']) &&
      thirdPage.report.page.replyTextMatches === 1 &&
      thirdPage.report.page.nextCursor === null,
    thirdPage.output,
  );

  // 11. The walk's own absolute deadline, judged on the injected clock: fifteen minutes after the first
  // page that started it, the same cursor is refused as the contract's own `400 invalid_cursor`.
  const expired = runReadRole('--page', application.url, ledger.url, CURSOR_DEADLINE_CLOCK, {
    conversationId,
    cursor: secondCursor,
  });
  check(
    'the same cursor at its own deterministic deadline is refused `400 invalid_cursor`/`cursor_expired`',
    expired.ok &&
      expired.report?.page?.ok === false &&
      expired.report.page.status === 400 &&
      expired.report.page.code === 'invalid_cursor' &&
      expired.report.page.reason === 'cursor_expired',
    expired.output,
  );

  // 12. The routing identities this run recorded and the ones it disclosed are the same facts: the
  // settled slot stored the public `S` its submission was addressed by, and no State answer of this run
  // reported an `S` at all, because none of them was the `checking` state that carries one.
  check(
    'the settled slot recorded the public S it was counted for, and no read of this run reported one',
    replyFacts.slotSubmissionBindings.length >= 1 &&
      replyFacts.slotSubmissionBindings.every((binding) => binding === 'bound') &&
      beforeProof.report?.state?.retrySubmissionIdPresent === false &&
      afterProof.report?.state?.retrySubmissionIdPresent === false,
    JSON.stringify({ bindings: replyFacts.slotSubmissionBindings }),
  );
  note(
    'no read of this run asked for a state while a slot was still being decided: `S` is reported with the `checking` state alone, so every State above reports `retrySubmissionId: null`',
  );
  note(
    'the SQL Seek demonstration over >200 synthetic members is not made here: every member is written by a trusted stamp-backed writer (the case bind, the issued prompt and the model reply), each of which needs a real admitted turn, and this run seeds no visibility row of its own',
  );
}

if (isChild) {
  const role = ROLE === '--page' ? runPageChild : ROLE === '--maintain' ? runMaintenanceChild : runStateChild;
  try {
    await role();
  } catch {
    // One fixed sentence: an exception's message can quote a row, a DSN or a proof, and this process's
    // output is bounded status only.
    console.error('fixture read child: the role did not run');
    process.exitCode = 1;
  }
} else {
  try {
    await main();
  } catch (error) {
    // One fixed sentence, plus the exception's class and the fixture line that threw it: a stopped
    // journey is diagnosable without any error value ever being printed.
    check(
      'the fixture read journey completed',
      false,
      `the driver stopped before its checks${boundedWhere(error)}`,
    );
  }
  console.log(`\nfixture read acceptance: ${results.filter((ok) => ok).length}/${results.length} checks passed`);
  if (failed > 0) process.exitCode = 1;
}
