#!/usr/bin/env node
/**
 * Conversations retention acceptance: one **never-contacted prepared issuance** across its deadline.
 *
 * This is one ordinary command of the mandatory `retention` group in
 * `tests/acceptance/conversations/run.mjs`, on its own migrated application database and its own
 * provider ledger, and it is the only unit that maps it. Running it never makes that group pass: the
 * group's other ordinary schedules (cleanup raced with a retry or a send, a held or large candidate
 * matrix, a contacting or active intent at its own cutoff, a stale cursor or alias after retirement)
 * are not run here. A run therefore reports this one case's result only, and the group stays
 * nonpassing until those schedules are each run as evidence. This file deliberately claims nothing
 * about them, and nothing about a `contacting` or `active` intent at expiry.
 *
 * Why the case exists: preparation commits an intent and stops. A process that prepared work and then
 * stopped before the first issue claim leaves a `prepared` row — generation 0, no contacting,
 * activation or prompt instant — and the 24-hour disposal has to end exactly that row and physically
 * spend the admission it belongs to. The other retention driver covers a pre-case admission, which has
 * no intent at all; this one covers the intent a real preparation leaves behind.
 *
 * What one default run proves, on one disposable migrated loopback database, with no listener, no
 * mounted route, no request header, no provider and no wall clock:
 *
 *   1. `--step start` composes the ordinary production composition (the same `ensureCompany`, the real
 *      provisioner, a published trusted tenant guard revision and the compiled Nest DI foundation),
 *      starts one conversation at the injected clock `2030-01-01T00:00:00.000Z`, and `--step accept`
 *      is a *fresh* process on that database that submits one fixed safe text and receives the
 *      ordinary pre-case `202` receipt: one occupied turn, one pending checkpoint, no case.
 *   2. `--step prepare` is another fresh process at the same instant. It runs the ordinary
 *      `composition.runMaintenance()` cadence, whose Conversations stage drains the admitted turn
 *      through the first-case bind into one prepared issuance intent and contacts nothing. The process
 *      reports that the fixture issuance lifecycle was **not** composed at all, and its own private
 *      booking fixture shows no effect.
 *   3. The parent reads the application's own rows with its own PostgreSQL client (not the
 *      composition): the intent is `prepared` at generation 0 with no contacting, activation, terminal
 *      or prompt instant, its deadline is the policy lifetime from the admission instant, the case is
 *      bound with a proven `conversations_v1` origin, the turn is still occupied and the checkpoint
 *      still pending — and there is no verification record, no protected provider handle, no
 *      continuation and no audit of a withholding.
 *   4. `--step expire` is a fresh process at exactly the 24-hour deadline
 *      `2030-01-02T00:00:00.000Z`. The same ordinary cadence runs the retention pass first, which
 *      terminates the never-claimed intent at its own (earlier) deadline, writes its one opaque
 *      withdrawal, releases the occupied turn and then spends the admission: the witness material and
 *      the checkpoint pointer are cleared, the checkpoint row and that decision's intake fingerprints
 *      are deleted. This is the case the terminal row decoder has to admit; a refusal there rolls the
 *      whole disposal back and the same due receipt, witness, checkpoint and slot survive every pass.
 *      That process — the one child whose composition carries the attached read, the provider's proof
 *      seam and the held-reply seam the intake's case directory is the same directory as — then reads the
 *      compiled attached State, whose value is now the terminal one the database implies —
 *      `verificationState` `expired`, from the conversation's own terminal issuance, never still
 *      `issuing` — and delivers one genuinely fresh valid `M` on the same authorized credential: the
 *      contract's `409 verification_unavailable`, whose whole effect is one owned refusal audit, with
 *      nothing admitted, issued, held or spent beside it.
 *   5. `--step restart` is another fresh process at the same deadline: the pass finds no candidate,
 *      writes nothing, and no durable fact changes. Restart idempotence is the equality of the parent's
 *      own before/after readback, not the process's report alone.
 *   6. Independent readback after both processes proves the intent is unchanged except for its terminal
 *      stage and instant, exactly one `M` is spent, the turn is released, the exact replay payload is
 *      gone, the decision and the required audit survive, the fresh delivery left exactly one owned
 *      refusal audit and nothing else, and — on the fixture **provider's own
 *      ledger database**, a different database from the application's — there is no invocation and no
 *      acceptance for this tenant: nothing ever contacted a provider.
 *
 * Every child process is short-lived, is given an explicit environment (never this process's
 * environment), composes the compiled foundation from `apps/api/dist`, and receives only the injected
 * clock and the opaque conversation id the parent passes along. The one exception is the expiry/read
 * child, which is also handed the fixture provider's ledger DSN because it is the only process whose
 * composition carries the provider's seams: the attached read, the proof seam and the held-reply seam
 * the intake proves a new message of an attached case against. That is why the provider's own ledger is
 * counted before and after the run rather than assumed. No text, credential, DSN, key, token or row
 * value is printed: reports carry counts, enum members, booleans, instants and short digests of opaque
 * identities only.
 *
 * Setup, with the repository's existing scripts, on two disposable loopback databases:
 *
 *   pnpm build                                     # built API artifacts this driver loads
 *   export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_prepared
 *   export CONVERSATIONS_FIXTURE_LEDGER_DSN=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_prepared_ledger
 *   pnpm db:migrate:deploy                         # explicit migration of the application database
 *   psql "$CONVERSATIONS_FIXTURE_LEDGER_DSN" -v ON_ERROR_STOP=1 \
 *     -f tests/acceptance/conversations/fixture-issuance-ledger.sql
 *
 * Run it — no root script wraps this driver, so these are the whole command lines:
 *
 *   node --check tests/acceptance/conversations/retention-prepared-issuance-acceptance.mjs   # syntax
 *
 *   node tests/acceptance/conversations/retention-prepared-issuance-acceptance.mjs
 *
 * A reviewer's own independent counts beside it:
 *
 *   psql "$DATABASE_URL" -At -c 'SELECT "state", "generation", "contactingAt", "activatedAt",
 *     "terminalAt" FROM "ConversationIssuanceIntent"'
 *   psql "$DATABASE_URL" -At -c 'SELECT "state", "disposedAt" FROM "ConversationReceipt"'
 *   psql "$CONVERSATIONS_FIXTURE_LEDGER_DSN" -At -c \
 *     'SELECT count(*) FROM conversations_fixture.issuance_invocation'
 *
 * The ledger is required, not optional: the fixture provider owns its own database, so the
 * zero-provider claim is read where the provider would have recorded it, not inferred from the
 * application's rows.
 *
 * The same `--step start`, `--step accept` and `--step prepare` children are the trusted seed of the
 * mounted lane in `http-prepared-recovery-acceptance.mjs`: that driver hands them one explicit
 * `WORKER_CLOCK` in the recent past and the opt-in `WORKER_SCOPE_CEILING` naming the four approved
 * wire scopes (this file's own journey states no such variable and provisions the three scopes
 * above), then mounts the compiled listener over the predecessor they leave behind. Nothing of this
 * file's own parent journey is invoked there, and nothing of that lane runs here.
 *
 * Exit `0` means every assertion passed, `1` means one failed (including a database that is not empty
 * for this company), `2` means a precondition is missing (a build artifact, a loopback DSN, two
 * distinct databases, or an uninitialized ledger). The databases are never created, migrated or dropped
 * here; the operator names two that are already prepared and disposable.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const API_DIR = join(ROOT, 'apps/api');
const apiRequire = createRequire(join(API_DIR, 'package.json'));
const SELF = fileURLToPath(import.meta.url);

// ------------------------------------------------------------------- reporting and failures
const results = [];
let failed = 0;

function check(name, ok, detail = '') {
  results.push(ok);
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === '' ? '' : `\n      ${detail}`}`);
}

/** A bounded, explicit note: what this run does not cover is stated, never implied. */
function note(name, detail = '') {
  console.log(`NOTE  ${name}${detail === '' ? '' : `\n      ${detail}`}`);
}

const fatal = (message) => {
  console.error(`prepared issuance retention acceptance: ${message}`);
  process.exit(2);
};

// ---------------------------------------------------------------------------------- artifacts

/**
 * The five ordinary steps this file also serves as its own children. Each one is one process.
 *
 * The role is decided before any configuration is read: a child is handed its application DSN and its
 * clock by the parent and reads nothing else, so the parent's provider-ledger requirement below is
 * never a precondition of a child that has no provider path to reach.
 */
const STEPS = ['start', 'accept', 'prepare', 'expire', 'restart'];
const argv = process.argv.slice(2);
const stepIndex = argv.indexOf('--step');
const STEP = stepIndex === -1 ? null : argv[stepIndex + 1];
const isChild = STEP !== null;
if (isChild && !STEPS.includes(STEP)) {
  fatal(`--step must name one of ${STEPS.join(', ')}.`);
}

/**
 * The compiled artifacts both roles load: the composition, its Nest module, the fixture config, the
 * foundation, the production provisioner, the shared loopback database rule and the guardrails
 * settings contract. A stale tree is refused whole, never half-loaded.
 */
for (const artifact of [
  'concierge/composition.js',
  'concierge/config.js',
  'concierge/module.js',
  'conversations/config.js',
  'conversations/database-url.js',
  'conversations/foundation.js',
  'conversations/provision.js',
]) {
  if (!existsSync(join(API_DIR, 'dist', artifact))) {
    fatal(`${artifact} is missing. Run \`pnpm build\` first.`);
  }
}

/** The shared loopback rule decides the application connection before anything opens one. */
const { checkLoopbackDatabaseUrl, checkLoopbackDatabaseUrlFor } = apiRequire(
  './dist/conversations/database-url.js',
);
const loopback = checkLoopbackDatabaseUrl(process.env.DATABASE_URL ?? '');
if (!loopback.ok) fatal(loopback.issue);
const DATABASE_URL = loopback.url;

/**
 * The fixture provider's own ledger: a separate database, checked before it is opened.
 *
 * The parent reads it, and it is the whole provider evidence of this run. Only the expiry/read child
 * is handed it, because that child is the one composition here that carries the seams the attached
 * State and the case's own answer need — and those seams hang off the provider's proof fixture. Every
 * other child composes none of them, and the counts below prove the provider was never called by any
 * process: zero invocations and zero acceptances for this tenant, before and after.
 */
const LEDGER_VARIABLE = 'CONVERSATIONS_FIXTURE_LEDGER_DSN';
let LEDGER_URL = null;
if (!isChild) {
  const providerLedger = checkLoopbackDatabaseUrlFor(LEDGER_VARIABLE, process.env[LEDGER_VARIABLE] ?? '');
  if (!providerLedger.ok) fatal(providerLedger.issue);
  if (providerLedger.database === loopback.database) {
    fatal(`${LEDGER_VARIABLE} must name a database other than the application's: the fixture provider owns its own ledger.`);
  }
  LEDGER_URL = providerLedger.url;
}

/**
 * The ledger the parent hands the one child that composes the provider's seams.
 *
 * It is checked here exactly as the parent checked it: a plain literal-loopback URL naming a database
 * other than the application's, so a child cannot compose a provider whose calls nobody could count.
 */
function childLedgerUrl() {
  const providerLedger = checkLoopbackDatabaseUrlFor(
    LEDGER_VARIABLE,
    process.env.WORKER_LEDGER_DSN?.trim() ?? '',
  );
  if (!providerLedger.ok) fatal(providerLedger.issue);
  if (providerLedger.database === loopback.database) {
    fatal(`${LEDGER_VARIABLE} must name a database other than the application's: the fixture provider owns its own ledger.`);
  }
  return providerLedger.url;
}

// ----------------------------------------------------------------------------------- fixtures

/**
 * One synthetic tenant, identical to the admission smoke and the other Conversations drivers.
 *
 * Every value is a literal or derived from one: nothing is read from the caller's environment except
 * the two explicit database DSNs.
 */
const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const ENDPOINT = 'local.fixture.v1';
const PRINCIPAL_ID = '6d2a4c3e-1f10-4b22-8333-944455566677';
const KID_ID = '7e3b5d4f-2a21-4c33-8444-a55566677788';
const START_KEY = '11111111-1111-4111-8111-111111111111';
const CLIENT_MESSAGE_ID = '22222222-2222-4222-8222-222222222222';
/**
 * A second, fresh `M`: valid, never admitted and never spent, delivered after the database holds only
 * the terminal issuance. It is the delivery a customer could send next, so it is the one that proves
 * what a challenge that ended before it activated answers.
 */
const FRESH_CLIENT_MESSAGE_ID = '33333333-3333-4333-8333-333333333333';
/** The smoke's own `standard` safe text: fixed here, never supplied as an argument. */
const MESSAGE_TEXT = 'Synthetic smoke message: I would like to move my appointment.';
/** The three scopes an admission and its bodyless retry need: no proof scope is installed. */
const DEFAULT_SCOPES = Object.freeze(['conversations:start', 'conversations:send', 'conversations:read']);

/**
 * The scope ceiling this run provisions, and the one bounded way another lane may widen it.
 *
 * The default is the three scopes above and nothing else, so this file's own journey is unchanged.
 * The mounted-regression lane (`http-prepared-recovery-acceptance.mjs`) seeds its predecessor here
 * and then mounts the compiled listener, and that listener's own boot refuses a ceiling that does
 * not approve every scope its eight declared operations need — `conversations:verify` included. So
 * the ceiling is opt-in through one explicit variable naming an exact subset of the four approved
 * wire scopes: a value outside that set, an empty value or a duplicate is refused before anything
 * is provisioned, and no other value of this process's environment is read.
 */
const APPROVED_SCOPES = Object.freeze([...DEFAULT_SCOPES, 'conversations:verify']);
const SCOPES = (() => {
  const raw = process.env.WORKER_SCOPE_CEILING?.trim() ?? '';
  if (raw === '') return [...DEFAULT_SCOPES];
  const wanted = raw.split(',').map((scope) => scope.trim());
  if (
    wanted.some((scope) => scope === '' || !APPROVED_SCOPES.includes(scope)) ||
    new Set(wanted).size !== wanted.length
  ) {
    fatal(
      `WORKER_SCOPE_CEILING must be a comma-separated subset of ${APPROVED_SCOPES.join(', ')} with no duplicates.`,
    );
  }
  return wanted;
})();
const SUBJECT = 'synthetic-subject-0001';
const OPERATOR_ACTOR_ID = 'eeeeeeee-0000-4000-8000-000000000001';
const AI_ORIGIN = 'http://127.0.0.1:18000';

/** The admission instant every creating process resolves; no wall clock is consulted. */
const ADMISSION_CLOCK = '2030-01-01T00:00:00.000Z';
const REPLAY_MS = 24 * 60 * 60 * 1_000;
/** The effective challenge lifetime the default published guard revision implies. */
const CHALLENGE_LIFETIME_MS = 900 * 1_000;
const at = (offsetMs) => new Date(Date.parse(ADMISSION_CLOCK) + offsetMs).toISOString();
/** The prepared intent's own immutable deadline: the policy lifetime from the admission instant. */
const INTENT_DEADLINE = at(CHALLENGE_LIFETIME_MS);
/** Exactly the 24-hour replay deadline the admission itself recorded. */
const REPLAY_DEADLINE = at(REPLAY_MS);

const CANONICAL_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const keyMaterial = (label) =>
  createHash('sha256').update(`teekirol/synthetic/conversations/${label}`).digest().toString('base64url');
const secret = keyMaterial('credential-secret/v1');
/** `tkc_<kid>.<secret>`: the published bearer shape the provisioner installs. Never logged. */
const AUTHORIZATION = `Bearer tkc_${KID_ID}.${secret}`;

/**
 * The fixture provider's handle key: one domain of its own, in the shape the issuance fixture demands.
 *
 * The expiry/read child composes the provider's seams because the attached State and the case's own
 * answer hang off them. Nothing in this run claims an issue, so no acceptance handle is ever derived
 * from it — and the ledger counts below are what proves that.
 */
const HANDLE_KEY = {
  keyVersion: 'fixture-issuance-handle.v1',
  secret: keyMaterial('retention-issuance-handle/v1'),
};

/**
 * The attached read's own 32 independent bytes, from their own literal label.
 *
 * The composition compares it against the guard fingerprint key and every credential and subject key
 * version and refuses a cursor key that is one of them in disguise; a digest of its own domain is none
 * of them, and it is reproducible from this file alone.
 */
const CURSOR_KEY = createHash('sha256').update('teekirol/synthetic/conversations/retention-cursor/v1').digest();

/**
 * The in-process model the held-reply seam requires and this run never calls.
 *
 * The seam is composed only because the intake proves a new message of an attached case against the
 * same trusted directory the held turn is answered from; nothing here settles a proof, so no view is
 * ever drafted and no reply is ever published.
 */
const HELD_REPLY_MODEL = {
  draft: async () => ({
    kind: 'declined_change',
    text: 'Synthetic fixture reply: that change needs a person.',
  }),
};

/** A short digest of one bounded fact: enough to compare two reads, never the fact itself. */
function digest(value) {
  return createHash('sha256').update(`${value}`, 'utf8').digest('hex').slice(0, 12);
}

const isoOrNull = (value) => (value === null || value === undefined ? null : new Date(value).toISOString());

/**
 * One explicit, local, synthetic environment: nothing is inherited from the caller's shell.
 *
 * The only values taken from this process are the checked application DSN and the child's own private
 * fixture directory. The provisioning manifest is named only by the child that provisions. The
 * provider ledger is not part of this environment at all: the one child that composes the provider's
 * seams is handed its DSN in its own explicit variable, and every other child composes no issuance
 * lifecycle and therefore has no provider to reach.
 */
function fixtureEnv(databaseUrl, fixtureDir, provisioningFile = null) {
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
    // The background maintenance timer is disabled in the child's composition object
    // (`recoveryIntervalMs: 0`), never through this environment: every pass this run makes is one the
    // driver asks for, at one clock instant, so a tick can never arrive from a timer.
    CONVERSATIONS_FIXTURE_POSTURE: 'local_fixture',
    CONVERSATIONS_FIXTURE_ENDPOINT: ENDPOINT,
    CONVERSATIONS_FIXTURE_COMPANY_ID: COMPANY_ID,
    CONVERSATIONS_FIXTURE_SCOPE_CEILING: SCOPES.join(','),
    CONVERSATIONS_CREDENTIAL_DIGEST_KEYS: `v1=${keyMaterial('credential-keyring/v1')}`,
    CONVERSATIONS_CREDENTIAL_DIGEST_CURRENT: 'v1',
    CONVERSATIONS_SUBJECT_KEYS: `v1=${keyMaterial('subject-keyring/v1')}`,
    CONVERSATIONS_SUBJECT_CURRENT: 'v1',
    CONVERSATIONS_START_RETRY_LIMIT: '3',
    ...(provisioningFile === null ? {} : { CONVERSATIONS_PROVISIONING_FILE: provisioningFile }),
  };
}

// ------------------------------------------------------------------------------------ roles

/** The clock a child resolves: the parent's explicit instant, never a default read here. */
function childClock() {
  const raw = process.env.WORKER_CLOCK?.trim() ?? '';
  if (raw === '' || Number.isNaN(Date.parse(raw))) fatal('WORKER_CLOCK must be an ISO instant.');
  return raw;
}

/** The one conversation this child works on; the parent hands it over explicitly. */
function childConversationId() {
  const raw = process.env.WORKER_CONVERSATION_ID?.trim() ?? '';
  if (!CANONICAL_UUID.test(raw)) fatal('WORKER_CONVERSATION_ID must be a canonical UUID.');
  return raw;
}

/** This child's own fresh private fixture directory, removed when the child exits. */
function privateFixtureDir() {
  return mkdtempSync(join(tmpdir(), 'teekirol-conversations-prepared-retention-'));
}

/**
 * Compose the ordinary production composition on one injected instant.
 *
 * It is the same `createConciergeComposition` the API boots, with `recoveryIntervalMs: 0` so no timer
 * can make a pass, and one fixed clock every service below reads. The fixture directory is this
 * process's own, so any local fixture effect would be this run's and an absent one proves none was
 * made.
 *
 * `readClaims` composes the four programmatic fixture options the case-answer path needs and nothing
 * else: the attached read (whose own 32-byte cursor key is required even for a State), the provider's
 * issuance and proof seams, and the held-reply seam the intake's case directory is the same trusted
 * directory as. Only the expiry/read child asks for them; every other child composes exactly the
 * preparation-only foundation it had before, so the intent's `prepared` row is still the proof that no
 * issue call was ever made by them.
 */
async function composeFixture(clock, fixtureDir, provisioningFile = null, readClaims = false) {
  apiRequire('reflect-metadata');
  const { createConciergeComposition } = apiRequire('./dist/concierge/composition.js');
  const { loadConversationFixtureConfig } = apiRequire('./dist/conversations/config.js');
  const localConfig = apiRequire('./dist/concierge/config.js');

  const env = fixtureEnv(DATABASE_URL, fixtureDir, provisioningFile);
  const config = { ...localConfig.loadConciergeConfig(env), recoveryIntervalMs: 0 };
  const conversationsConfig = loadConversationFixtureConfig(env);
  const provider = readClaims ? { ledgerDsn: childLedgerUrl(), handleKey: HANDLE_KEY } : null;
  const composition = await createConciergeComposition({
    config,
    conversations: conversationsConfig,
    ...(provider === null
      ? {}
      : {
          conversationsIssuance: provider,
          conversationsProof: provider,
          conversationsAttachedRead: { cursorKey: CURSOR_KEY },
          conversationsHeldReply: { model: HELD_REPLY_MODEL },
        }),
    clock: { now: () => clock },
    log: () => {},
  });
  return { composition, config, env };
}

/** The compiled Nest DI context the API mounts, so the foundation under test is the DI one. */
async function resolveFoundation(composition) {
  const { ConciergeModule } = apiRequire('./dist/concierge/module.js');
  const { CONVERSATION_FOUNDATION } = apiRequire('./dist/conversations/foundation.js');
  const { NestFactory } = apiRequire('@nestjs/core');
  const app = await NestFactory.createApplicationContext(ConciergeModule.register(composition), {
    logger: false,
  });
  const foundation = app.get(CONVERSATION_FOUNDATION);
  if (typeof foundation?.start?.start !== 'function') {
    throw new Error('the Conversations foundation did not resolve from DI');
  }
  return { app, foundation };
}

/** Close both layers on every path; a close failure is never the result of the step. */
async function closeComposed({ app, composition }) {
  if (app !== null) await app.close().catch(() => undefined);
  if (composition !== null) await composition.stop().catch(() => undefined);
}

/**
 * The bounded report of one guarded outcome.
 *
 * A failure reports its typed code, status and bounded reason; an accepted receipt reports the
 * receipt's wire fields with its message identity reduced to a digest. Text, tokens and paths never
 * travel: nothing here is a value a caller could resubmit.
 */
function compactOutcome(outcome) {
  if (outcome === null || typeof outcome !== 'object') return { ok: false, code: 'no_outcome' };
  if (outcome.ok !== true) {
    const report = { ok: false, code: typeof outcome.code === 'string' ? outcome.code : 'unknown_failure' };
    if (typeof outcome.status === 'number') report.status = outcome.status;
    if (typeof outcome.reason === 'string') report.reason = outcome.reason;
    return report;
  }
  const report = { ok: true, status: outcome.status ?? null, kind: outcome.kind ?? null };
  if (outcome.receipt !== undefined && outcome.receipt !== null) {
    report.receipt = {
      conversationId: outcome.receipt.conversationId,
      clientMessageId: outcome.receipt.clientMessageId,
      messageIdDigest: digest(outcome.receipt.messageId),
      acceptedAt: outcome.receipt.acceptedAt,
      status: outcome.receipt.status,
    };
  }
  if (outcome.conversationId !== undefined) report.conversationId = outcome.conversationId;
  if (outcome.disposition !== undefined) report.disposition = outcome.disposition;
  if (outcome.createdAt !== undefined) report.createdAt = outcome.createdAt;
  if (outcome.location !== undefined) {
    report.locationMatches =
      typeof outcome.conversationId === 'string' &&
      outcome.location === `/v1/conversations/${outcome.conversationId}`;
  }
  return report;
}

/** The bounded facts of one State answer: enum members, booleans and the public instant only. */
function stateReport(outcome, conversationId) {
  const report = compactOutcome(outcome);
  if (report.ok === true && outcome.kind === 'state') {
    report.access = outcome.state.access;
    report.verificationState = outcome.state.verificationState;
    report.conversationMatches = outcome.state.conversationId === conversationId;
    report.challengePresent = outcome.state.challenge !== null;
    report.retrySubmissionPresent = outcome.state.retrySubmissionId !== null;
    report.handoffPresent = outcome.state.handoff !== null;
  }
  return report;
}

/** The retention pass's counts only, as its own summary states them. */
function retentionReport(summary) {
  if (summary === null || typeof summary !== 'object') return null;
  return {
    scannedReplay: summary.scannedReplay,
    spent: summary.spent,
    released: summary.released,
    withheld: summary.withheld,
    deferred: summary.deferred,
    replayed: summary.replayed,
    paused: summary.paused,
    scannedRetirements: summary.scannedRetirements,
    retired: summary.retired,
    retirementsReplayed: summary.retirementsReplayed,
    retirementsPaused: summary.retirementsPaused,
  };
}

/** The work pass's counts only; the outcome list is reduced to counts and persistent ids. */
function workReport(summary) {
  if (summary === null || typeof summary !== 'object') return null;
  return {
    scanned: summary.scanned,
    prepared: summary.prepared,
    replayed: summary.replayed,
    paused: summary.paused,
    stale: summary.stale,
    failed: summary.failed,
    awaiting: summary.outcomes.filter((outcome) => outcome.kind === 'awaiting_verification').length,
    caseIds: summary.outcomes
      .filter((outcome) => outcome.kind === 'awaiting_verification')
      .map((outcome) => outcome.caseId),
  };
}

/**
 * What this process's own local booking fixture shows: an absent snapshot is a positive claim that
 * this run made no effect, and a present one is counted only through arrays, so a malformed snapshot
 * reports `null` rather than a claimed zero.
 */
function bookingReport(config) {
  const snapshotPath = config.files.bookingFixture;
  if (!existsSync(snapshotPath)) return { snapshot: 'absent', operations: 0, bookings: 0 };
  const snapshot = JSON.parse(readFileSync(snapshotPath, 'utf8'));
  return {
    snapshot: 'present',
    operations: Array.isArray(snapshot?.operations) ? snapshot.operations.length : null,
    bookings: Array.isArray(snapshot?.bookings) ? snapshot.bookings.length : null,
  };
}

/**
 * `--step start`: provision, publish the trusted tenant revision, and start one conversation.
 *
 * The composition boots first, so its own `ensureCompany` writes the Company prerequisite in an empty
 * migrated database. The production provisioner then installs the protected local manifest, the tenant
 * Guardrails revision is published, and the compiled foundation starts one conversation on the
 * injected instant.
 */
async function runStartChild() {
  apiRequire('reflect-metadata');
  const { runConversationProvisioning } = apiRequire('./dist/conversations/provision.js');
  const { DEFAULT_GUARD_SETTINGS } = apiRequire('@teekirol/guardrails');
  const clock = childClock();
  const fixtureDir = privateFixtureDir();
  const provisioningFile = join(fixtureDir, 'conversations-provisioning.json');
  let composition = null;
  let app = null;
  try {
    const composed = await composeFixture(clock, fixtureDir, provisioningFile);
    composition = composed.composition;
    // The production provisioner, on this process's own manifest file (mode 0600, private dir).
    const manifest = {
      posture: 'local_fixture',
      principalId: PRINCIPAL_ID,
      companyId: COMPANY_ID,
      endpoint: ENDPOINT,
      scopeCeiling: SCOPES,
      kids: [{ kid: KID_ID, secret, scopes: SCOPES, expiresAt: null }],
    };
    writeFileSync(provisioningFile, `${JSON.stringify(manifest, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    const provisioningCode = await runConversationProvisioning(composed.env, {
      log: () => {},
      fail: () => {},
    });
    if (provisioningCode !== 0) throw new Error('the production provisioner refused this manifest');
    // One trusted tenant revision, published before the first admission.
    const limits = DEFAULT_GUARD_SETTINGS.limits;
    const pii = Object.entries(DEFAULT_GUARD_SETTINGS.pii).flatMap(([direction, rules]) =>
      Object.entries(rules).map(([piiClass, handling]) => ({ direction, piiClass, handling })),
    );
    const published = await composition.guardrails.settings.publish({
      companyId: COMPANY_ID,
      expectedRevision: null,
      actorId: OPERATOR_ACTOR_ID,
      limits,
      pii,
    });
    const active = await composition.guardrails.settings.active(COMPANY_ID);
    const guardRevision = active?.revision ?? null;
    if (guardRevision === null) throw new Error('the tenant guard revision is not in force');

    const resolved = await resolveFoundation(composition);
    app = resolved.app;
    const started = await resolved.foundation.start.start({
      authorization: AUTHORIZATION,
      subject: SUBJECT,
      idempotencyKey: START_KEY,
    });
    console.log(
      `PREPARED_RETENTION_REPORT ${JSON.stringify({
        step: 'start',
        clock,
        provisioned: true,
        guardPublished: published.kind,
        guardRevision,
        challengeLifetimeSeconds: limits.challengeLifetimeSeconds,
        started: compactOutcome(started),
      })}`,
    );
  } finally {
    await closeComposed({ app, composition });
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}

/**
 * `--step accept`: a fresh process submits the fixed safe text to the conversation it is handed.
 *
 * It composes the same foundation at the same instant; the conversation, owner, credential and guard
 * revision are durable rows the start process already committed, so nothing is provisioned twice and
 * no pass runs.
 */
async function runAcceptChild() {
  apiRequire('reflect-metadata');
  const clock = childClock();
  const conversationId = childConversationId();
  const fixtureDir = privateFixtureDir();
  let composition = null;
  let app = null;
  try {
    const composed = await composeFixture(clock, fixtureDir);
    composition = composed.composition;
    const resolved = await resolveFoundation(composition);
    app = resolved.app;
    const accepted = await resolved.foundation.send.send({
      authorization: AUTHORIZATION,
      subject: SUBJECT,
      conversationId,
      clientMessageId: CLIENT_MESSAGE_ID,
      text: MESSAGE_TEXT,
    });
    console.log(
      `PREPARED_RETENTION_REPORT ${JSON.stringify({
        step: 'accept',
        clock,
        accepted: compactOutcome(accepted),
      })}`,
    );
  } finally {
    await closeComposed({ app, composition });
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}

/**
 * `--step prepare`: one ordinary maintenance cadence at the admission instant, which prepares the
 * intent and reaches no provider.
 *
 * The cadence is the only thing that opts the Conversations work pass in. This composition has no
 * fixture issuance lifecycle option, so its report says so: there is no configured issue call for
 * these processes to make, and an intent that is still `prepared` is the durable proof that none was
 * made. The retention pass runs first in the same cadence and finds nothing due.
 */
async function runPrepareChild() {
  apiRequire('reflect-metadata');
  const clock = childClock();
  const conversationId = childConversationId();
  const fixtureDir = privateFixtureDir();
  let composition = null;
  let app = null;
  try {
    const composed = await composeFixture(clock, fixtureDir);
    composition = composed.composition;
    const resolved = await resolveFoundation(composition);
    app = resolved.app;
    const maintenance = await composition.runMaintenance();
    const state = await resolved.foundation.read.readState({
      authorization: AUTHORIZATION,
      subject: SUBJECT,
      conversationId,
    });
    console.log(
      `PREPARED_RETENTION_REPORT ${JSON.stringify({
        step: 'prepare',
        clock,
        errors: maintenance.errors.length,
        retention: retentionReport(maintenance.conversationsRetention),
        work: workReport(maintenance.conversations),
        issuanceLifecycleComposed: maintenance.conversationsIssuance !== null,
        proofComposed: maintenance.conversationsProofRepair !== null,
        booking: bookingReport(composed.config),
        state: stateReport(state, conversationId),
      })}`,
    );
  } finally {
    await closeComposed({ app, composition });
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}

/**
 * `--step expire` / `--step restart`: one ordinary maintenance cadence at the 24-hour deadline.
 *
 * The cadence runs the retention pass ahead of the work drain, exactly as production does, and in the
 * expiry process the same cadence carries the provider's own seams. That process then makes the spent
 * retry, reads the compiled attached State the database now implies, and delivers one genuinely fresh
 * valid `M`; the restart process composes the preparation-only foundation again, must find nothing
 * left to do and delivers nothing.
 */
async function runMaintenanceChild(step) {
  apiRequire('reflect-metadata');
  const clock = childClock();
  const conversationId = childConversationId();
  const fixtureDir = privateFixtureDir();
  // The one child whose composition carries the attached read and the case-answer seams.
  const readClaims = step === 'expire';
  let composition = null;
  let app = null;
  try {
    const composed = await composeFixture(clock, fixtureDir, null, readClaims);
    composition = composed.composition;
    const resolved = await resolveFoundation(composition);
    app = resolved.app;
    const maintenance = await composition.runMaintenance();
    const retried = await resolved.foundation.send.retry({
      authorization: AUTHORIZATION,
      subject: SUBJECT,
      conversationId,
      clientMessageId: CLIENT_MESSAGE_ID,
    });
    // The State is read from the compiled foundation *after* the disposal committed, so its value is
    // the one the database now implies rather than the one the predecessor had. It is reported, not
    // asserted, here: the parent compares it against its own readback.
    const state = await resolved.foundation.read.readState({
      authorization: AUTHORIZATION,
      subject: SUBJECT,
      conversationId,
    });
    // The expiry process is also the one that delivers the fresh valid `M` of this same authorized
    // credential. Nothing was admitted under it, the one turn is released and the case is still bound
    // with its proven origin, so it reaches the case's own answer — and the issuance that ended before
    // it activated can request no fresh proof. The restart process repeats only the ordinary cadence.
    const fresh =
      step === 'expire'
        ? await resolved.foundation.send.send({
            authorization: AUTHORIZATION,
            subject: SUBJECT,
            conversationId,
            clientMessageId: FRESH_CLIENT_MESSAGE_ID,
            text: MESSAGE_TEXT,
          })
        : null;
    const report = {
      step,
      clock,
      errors: maintenance.errors.length,
      retention: retentionReport(maintenance.conversationsRetention),
      work: workReport(maintenance.conversations),
      issuanceLifecycleComposed: maintenance.conversationsIssuance !== null,
      proofComposed: maintenance.conversationsProofRepair !== null,
      booking: bookingReport(composed.config),
      retried: compactOutcome(retried),
      state: stateReport(state, conversationId),
    };
    if (fresh !== null) report.fresh = compactOutcome(fresh);
    console.log(`PREPARED_RETENTION_REPORT ${JSON.stringify(report)}`);
  } finally {
    await closeComposed({ app, composition });
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}

async function runChildRole() {
  switch (STEP) {
    case 'start':
      return runStartChild();
    case 'accept':
      return runAcceptChild();
    case 'prepare':
      return runPrepareChild();
    case 'expire':
    case 'restart':
      return runMaintenanceChild(STEP);
    default:
      return fatal(`unknown child step ${STEP}`);
  }
}

// ------------------------------------------------------------------ parent: child processes

/**
 * A bounded, redacted excerpt of a child's output, for a failure line only.
 *
 * A failing child can print a DSN or a credential, so only the tail is kept and credential-shaped
 * spans are replaced. Nothing else this driver prints may carry a value.
 */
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

/**
 * Run one child step in its own process on the same database.
 *
 * The environment is rebuilt for every child: `PATH`, the one checked application DSN, that child's
 * fixed clock, its own explicit `TMPDIR` and — after the first step — the opaque conversation id. The
 * expiry/read child is the only one also handed the fixture provider's ledger, in its own variable,
 * because it is the only composition carrying the provider's seams; no other value of this process is
 * inherited. The child's report line is parsed; anything else it printed is shown, bounded and
 * redacted, only when it failed.
 */
function runStep(step, clock, conversationId = null, ledgerDsn = null) {
  const env = {
    PATH: process.env.PATH ?? '',
    DATABASE_URL,
    WORKER_CLOCK: clock,
    TMPDIR: tmpdir(),
  };
  if (conversationId !== null) env.WORKER_CONVERSATION_ID = conversationId;
  if (ledgerDsn !== null) env.WORKER_LEDGER_DSN = ledgerDsn;
  const result = spawnSync(process.execPath, [SELF, '--step', step], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
  });
  if (result.status !== 0) {
    return {
      ok: false,
      report: null,
      output: boundedOutput(`${result.stdout ?? ''}${result.stderr ?? ''}`, result.status),
    };
  }
  const line = `${result.stdout ?? ''}`
    .split('\n')
    .find((entry) => entry.startsWith('PREPARED_RETENTION_REPORT '));
  if (line === undefined) return { ok: false, report: null, output: 'the child printed no report' };
  return { ok: true, report: JSON.parse(line.slice('PREPARED_RETENTION_REPORT '.length)), output: '' };
}

// ---------------------------------------------------------------- parent: independent readback

/**
 * The durable facts, read with this driver's own PostgreSQL client rather than the composition.
 *
 * `known` carries the admission's checkpoint and decision identities in this process's memory only, so
 * a later read can count the checkpoint's row and the fingerprints that decision originated after the
 * receipt pointer has been cleared. No identity is printed: every field below is a count, an enum
 * member, a boolean, an instant or a short digest.
 */
async function readDurableFacts(known = {}) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: DATABASE_URL });
  try {
    const conversations = await prisma.conversation.findMany({ where: { companyId: COMPANY_ID } });
    const conversation = conversations[0] ?? null;
    const receipts = await prisma.conversationReceipt.findMany({ where: { companyId: COMPANY_ID } });
    const receipt = receipts[0] ?? null;
    const intents = await prisma.conversationIssuanceIntent.findMany({
      where: { companyId: COMPANY_ID },
    });
    const intent = intents[0] ?? null;
    const cases = await prisma.serviceCase.findMany({ where: { companyId: COMPANY_ID } });
    const serviceCase = cases[0] ?? null;
    const origin =
      serviceCase === null
        ? null
        : await prisma.caseOriginRecord.findUnique({
            where: { companyId_caseId: { companyId: COMPANY_ID, caseId: serviceCase.caseId } },
          });
    const decision =
      receipt?.decisionId === null || receipt?.decisionId === undefined
        ? null
        : await prisma.guardDecisionRecord.findUnique({
            where: { companyId_decisionId: { companyId: COMPANY_ID, decisionId: receipt.decisionId } },
          });
    const resolved = {
      checkpointId: known.checkpointId ?? receipt?.checkpointId ?? null,
      decisionId: known.decisionId ?? receipt?.decisionId ?? null,
      logicalRequestId: known.logicalRequestId ?? decision?.logicalRequestId ?? null,
    };
    const checkpointRows =
      resolved.checkpointId === null
        ? null
        : await prisma.guardInboxCheckpoint.count({
            where: { companyId: COMPANY_ID, checkpointId: resolved.checkpointId },
          });
    const fingerprintRows =
      resolved.logicalRequestId === null
        ? null
        : await prisma.guardReplayFingerprint.count({
            where: {
              companyId: COMPANY_ID,
              logicalRequestId: resolved.logicalRequestId,
              stage: 'intake',
            },
          });
    const withholdingAudits =
      serviceCase === null
        ? []
        : await prisma.auditEventRecord.findMany({
            where: {
              companyId: COMPANY_ID,
              caseId: serviceCase.caseId,
              kind: 'verification_withheld',
            },
          });
    const auditDetails = withholdingAudits[0]?.details ?? null;
    // Every owned refusal this company's intake recorded, whatever wrote it: the block decisions of
    // this tenant's own guard ledger. They are counted rather than named, so a run that wrote one has
    // one and a run that wrote two cannot pass by picking either.
    const refusalAudits = await prisma.guardDecisionRecord.findMany({
      where: { companyId: COMPANY_ID, stage: 'intake', outcome: 'block' },
      orderBy: [{ occurredAt: 'asc' }, { decisionId: 'asc' }],
    });
    const refusalAudit = refusalAudits[0] ?? null;
    const facts = {
      conversationCount: conversations.length,
      conversation:
        conversation === null
          ? null
          : {
              caseIdPresent: conversation.caseId !== null,
              caseIdMatches: conversation.caseId === serviceCase?.caseId,
              retiredAt: isoOrNull(conversation.retiredAt),
              retireAt: isoOrNull(conversation.retireAt),
              createdAt: isoOrNull(conversation.createdAt),
              startKeyMatches: conversation.startKey === START_KEY,
              admissionCounter: conversation.admissionCounter.toString(),
            },
      case: {
        count: cases.length,
        status: serviceCase?.status ?? null,
        workflow: serviceCase?.workflow ?? null,
        ownerKind: serviceCase?.ownerKind ?? null,
        verificationStatus: serviceCase?.verificationStatus ?? null,
        origin: origin?.origin ?? null,
        classification: origin?.classification ?? null,
        capability: origin?.capability ?? null,
      },
      receiptCount: receipts.length,
      receipt:
        receipt === null
          ? null
          : {
              state: receipt.state,
              disposedAt: isoOrNull(receipt.disposedAt),
              replayExpiresAt: isoOrNull(receipt.replayExpiresAt),
              acceptedAt: isoOrNull(receipt.acceptedAt),
              messageIdDigest: receipt.messageId === null ? null : digest(receipt.messageId),
              inboundRefDigest: receipt.inboundRef === null ? null : digest(receipt.inboundRef),
              admissionOrdinal:
                receipt.admissionOrdinal === null ? null : receipt.admissionOrdinal.toString(),
              admittingKidIdMatches: receipt.admittingKidId === KID_ID,
              eligibleKidIdPresent: receipt.eligibleKidId !== null,
              witnessDigestPresent: receipt.witnessDigest !== null,
              witnessKeyVersionPresent: receipt.witnessKeyVersion !== null,
              witnessExpiresAt: isoOrNull(receipt.witnessExpiresAt),
              checkpointIdPresent: receipt.checkpointId !== null,
              decisionIdPresent: receipt.decisionId !== null,
            },
      intentCount: intents.length,
      intent:
        intent === null
          ? null
          : {
              companyIdMatches: intent.companyId === COMPANY_ID,
              principalIdMatches: intent.principalId === PRINCIPAL_ID,
              conversationIdMatches: intent.conversationId === conversation?.conversationId,
              clientMessageIdMatches: intent.clientMessageId === CLIENT_MESSAGE_ID,
              caseIdMatches: intent.caseId === serviceCase?.caseId,
              state: intent.state,
              generation: intent.generation,
              contactingAt: isoOrNull(intent.contactingAt),
              activatedAt: isoOrNull(intent.activatedAt),
              terminalAt: isoOrNull(intent.terminalAt),
              promptedAt: isoOrNull(intent.promptedAt),
              startedAt: isoOrNull(intent.startedAt),
              preparedAt: isoOrNull(intent.preparedAt),
              expiresAt: isoOrNull(intent.expiresAt),
              settingsRevision: intent.settingsRevision,
              attemptLimit: intent.attemptLimit,
              resourceType: intent.resourceType,
              action: intent.action,
              connectorIdPresent: intent.connectorId.length > 0,
              contactRefLength: intent.contactRef.length,
              identities: {
                intentId: intent.intentId,
                verificationId: intent.verificationId,
                challengeAlias: intent.challengeAlias,
                issueKey: intent.issueKey,
                resourceId: intent.resourceId,
                subjectActorId: intent.subjectActorId,
                contactRef: intent.contactRef,
                contactKeyVersion: intent.contactKeyVersion,
                connectorId: intent.connectorId,
              },
            },
      handleRows:
        intent === null
          ? 0
          : await prisma.conversationIssuanceHandle.count({ where: { intentId: intent.intentId } }),
      verificationRows: await prisma.verificationRecord.count({ where: { companyId: COMPANY_ID } }),
      attemptReservationRows: await prisma.verificationAttemptReservation.count({
        where: { companyId: COMPANY_ID },
      }),
      continuationRows: await prisma.conversationContinuation.count({
        where: { companyId: COMPANY_ID },
      }),
      completionRows: await prisma.conversationProofCompletion.count({
        where: { companyId: COMPANY_ID },
      }),
      withholdingAuditRows: withholdingAudits.length,
      refusalAuditRows: refusalAudits.length,
      refusalAudit:
        refusalAudit === null
          ? null
          : {
              companyIdMatches: refusalAudit.companyId === COMPANY_ID,
              caseIdMatches:
                serviceCase !== null && refusalAudit.caseId === serviceCase.caseId,
              stage: refusalAudit.stage,
              outcome: refusalAudit.outcome,
              winningRule: refusalAudit.winningRule,
              reasonCodes: refusalAudit.reasonCodes,
              actorKind: refusalAudit.actorKind,
              occurredAt: isoOrNull(refusalAudit.occurredAt),
            },
      withholdingTerminal:
        auditDetails !== null && typeof auditDetails === 'object' && !Array.isArray(auditDetails)
          ? (auditDetails.terminal ?? null)
          : null,
      withholdingOccurredAt: isoOrNull(withholdingAudits[0]?.occurredAt),
      checkpointRows,
      intakeDecisionRows:
        resolved.decisionId === null
          ? null
          : await prisma.guardDecisionRecord.count({
              where: { companyId: COMPANY_ID, decisionId: resolved.decisionId },
            }),
      intakeFingerprintRows: fingerprintRows,
      turnCount: await prisma.conversationTurn.count({ where: { companyId: COMPANY_ID } }),
      receiptAuthorityCount: await prisma.conversationReceiptAuthority.count({
        where: { companyId: COMPANY_ID },
      }),
      caseMessageCount: await prisma.caseMessage.count({ where: { companyId: COMPANY_ID } }),
      operationCount: await prisma.operation.count({ where: { companyId: COMPANY_ID } }),
    };
    return { facts, resolved };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/** The empty predecessor: no conversation, receipt, case, intent or operation of this company. */
async function readCompanyCounts() {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: DATABASE_URL });
  try {
    return {
      conversations: await prisma.conversation.count({ where: { companyId: COMPANY_ID } }),
      receipts: await prisma.conversationReceipt.count({ where: { companyId: COMPANY_ID } }),
      intents: await prisma.conversationIssuanceIntent.count({ where: { companyId: COMPANY_ID } }),
      cases: await prisma.serviceCase.count({ where: { companyId: COMPANY_ID } }),
      turns: await prisma.conversationTurn.count({ where: { companyId: COMPANY_ID } }),
      operations: await prisma.operation.count({ where: { companyId: COMPANY_ID } }),
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/**
 * The provider's own ledger, counted for this tenant on this driver's own connection.
 *
 * The ledger is the fixture provider's database, created by the checked-in
 * `fixture-issuance-ledger.sql` and reached only through its own DSN. Several application fixtures may
 * share one isolated ledger, so exactly this tenant's rows are counted — a count of the whole table
 * would be somebody else's evidence. The read before the run already holds zero rows for this tenant,
 * which is what makes the same zero after it a claim about this run rather than about a database
 * nobody wrote to.
 */
async function readProviderLedger() {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: LEDGER_URL });
  try {
    const present = await prisma.$queryRaw`
      SELECT to_regclass('conversations_fixture.issuance_invocation') IS NOT NULL AS "present"`;
    if (present[0]?.present !== true) {
      fatal(
        `${LEDGER_VARIABLE} has no fixture ledger tables. Apply tests/acceptance/conversations/fixture-issuance-ledger.sql to it with psql first.`,
      );
    }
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

// ---------------------------------------------------------------------------------- parent

/** Structural equality of two bounded readbacks: the restart comparison. */
function sameFacts(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** The retention summary a 24-hour disposal of one prepared issuance must report. */
const EXPIRY_SUMMARY = Object.freeze({
  scannedReplay: 1,
  spent: 1,
  released: 1,
  withheld: 1,
  deferred: 0,
  replayed: 0,
  paused: 0,
  scannedRetirements: 0,
  retired: 0,
  retirementsReplayed: 0,
  retirementsPaused: 0,
});

/** The retention summary a restarted pass over already disposed work must report. */
const IDLE_SUMMARY = Object.freeze({
  scannedReplay: 0,
  spent: 0,
  released: 0,
  withheld: 0,
  deferred: 0,
  replayed: 0,
  paused: 0,
  scannedRetirements: 0,
  retired: 0,
  retirementsReplayed: 0,
  retirementsPaused: 0,
});

const sameSummary = (actual, expected) => actual !== null && sameFacts(actual, expected);

/** The work pass of every maintenance step must have nothing left to do once the slot is spent. */
const idleWork = (work) =>
  work !== null &&
  work.scanned === 0 &&
  work.prepared === 0 &&
  work.replayed === 0 &&
  work.paused === 0 &&
  work.stale === 0 &&
  work.failed === 0 &&
  work.awaiting === 0 &&
  work.caseIds.length === 0;

/** A child's own local booking fixture: no effect of any kind. */
const noBookingEffect = (booking) =>
  booking?.snapshot === 'absent' ||
  (booking?.snapshot === 'present' && booking.operations === 0 && booking.bookings === 0);

/** The immutable tuple and instant bounds: what the terminal transition may not move. */
function immutableIntent(intent) {
  if (intent === null) return null;
  return {
    identities: intent.identities,
    startedAt: intent.startedAt,
    preparedAt: intent.preparedAt,
    expiresAt: intent.expiresAt,
    settingsRevision: intent.settingsRevision,
    attemptLimit: intent.attemptLimit,
    resourceType: intent.resourceType,
    action: intent.action,
    companyIdMatches: intent.companyIdMatches,
    principalIdMatches: intent.principalIdMatches,
    clientMessageIdMatches: intent.clientMessageIdMatches,
    caseIdMatches: intent.caseIdMatches,
    connectorIdPresent: intent.connectorIdPresent,
    contactRefLength: intent.contactRefLength,
  };
}

async function drive() {
  // The predecessor: a fresh migrated database holds nothing of this company, so the first admission
  // below is the first write of its kind. The provider's ledger holds nothing for this tenant either,
  // which is what makes the same zero after the run a claim about this run.
  const empty = await readCompanyCounts();
  check(
    'the migrated database is empty for this company before the first step: no conversation, receipt, intent, case, turn or operation',
    empty.conversations === 0 &&
      empty.receipts === 0 &&
      empty.intents === 0 &&
      empty.cases === 0 &&
      empty.turns === 0 &&
      empty.operations === 0,
    JSON.stringify(empty),
  );
  if (empty.conversations !== 0 || empty.intents !== 0) return;
  const ledgerBefore = await readProviderLedger();
  check(
    'the fixture provider’s own ledger database holds no invocation and no acceptance for this tenant before the run',
    ledgerBefore.invocations === 0 && ledgerBefore.acceptances === 0,
    JSON.stringify(ledgerBefore),
  );

  // 1. The two short sequential processes that create the conversation.
  const started = runStep('start', ADMISSION_CLOCK);
  check('the start process completed and reported its step', started.ok, started.output);
  if (!started.ok) return;
  const startedOutcome = started.report.started;
  check(
    'the production composition provisioned the credential, published one tenant guard revision and started one canonical conversation at the injected clock',
    started.report.clock === ADMISSION_CLOCK &&
      started.report.provisioned === true &&
      started.report.guardPublished === 'published' &&
      Number.isInteger(started.report.guardRevision) &&
      started.report.challengeLifetimeSeconds * 1_000 === CHALLENGE_LIFETIME_MS &&
      startedOutcome?.ok === true &&
      startedOutcome.status === 201 &&
      startedOutcome.disposition === 'created' &&
      startedOutcome.createdAt === ADMISSION_CLOCK &&
      CANONICAL_UUID.test(startedOutcome.conversationId ?? '') &&
      startedOutcome.locationMatches === true,
    JSON.stringify({ clock: started.report.clock, started: startedOutcome }),
  );
  const conversationId = startedOutcome?.conversationId ?? null;
  if (conversationId === null) return;
  console.log(`synthetic C=${conversationId}`);

  const accepted = runStep('accept', ADMISSION_CLOCK, conversationId);
  check('the accept process completed and reported its step', accepted.ok, accepted.output);
  if (!accepted.ok) return;
  const acceptedOutcome = accepted.report.accepted;
  check(
    'a fresh process accepted the fixed safe text: one 202 receipt for this conversation and message id at the injected clock',
    accepted.report.clock === ADMISSION_CLOCK &&
      acceptedOutcome?.ok === true &&
      acceptedOutcome.status === 202 &&
      acceptedOutcome.receipt?.conversationId === conversationId &&
      acceptedOutcome.receipt?.clientMessageId === CLIENT_MESSAGE_ID &&
      acceptedOutcome.receipt?.status === 'accepted' &&
      acceptedOutcome.receipt?.acceptedAt === ADMISSION_CLOCK,
    JSON.stringify(acceptedOutcome),
  );

  const admittedRead = await readDurableFacts();
  let known = admittedRead.resolved;
  const admitted = admittedRead.facts;
  check(
    'the admitted predecessor is one pre-case conversation: one accepted receipt with its witness, checkpoint, fingerprints and occupied turn, and no case, intent, verification or handle',
    admitted.conversationCount === 1 &&
      admitted.conversation?.caseIdPresent === false &&
      admitted.receiptCount === 1 &&
      admitted.receipt?.state === 'accepted' &&
      admitted.receipt?.disposedAt === null &&
      admitted.receipt?.replayExpiresAt === REPLAY_DEADLINE &&
      admitted.receipt?.witnessDigestPresent === true &&
      admitted.receipt?.witnessExpiresAt === REPLAY_DEADLINE &&
      admitted.receipt?.checkpointIdPresent === true &&
      admitted.checkpointRows === 1 &&
      admitted.intakeFingerprintRows !== null &&
      admitted.intakeFingerprintRows >= 1 &&
      admitted.turnCount === 1 &&
      admitted.case.count === 0 &&
      admitted.intentCount === 0 &&
      admitted.verificationRows === 0 &&
      admitted.handleRows === 0 &&
      admitted.withholdingAuditRows === 0,
    JSON.stringify(admitted),
  );

  // 2. Preparation: the ordinary cadence binds the case and commits one intent, and reaches no provider.
  const preparedRun = runStep('prepare', ADMISSION_CLOCK, conversationId);
  check('the prepare process completed and reported its step', preparedRun.ok, preparedRun.output);
  if (!preparedRun.ok) return;
  check(
    'the ordinary maintenance cadence at the admission instant scanned the one admitted turn, prepared exactly one intent and reported no error',
    preparedRun.report.clock === ADMISSION_CLOCK &&
      preparedRun.report.errors === 0 &&
      preparedRun.report.work?.scanned === 1 &&
      preparedRun.report.work?.prepared === 1 &&
      preparedRun.report.work?.replayed === 0 &&
      preparedRun.report.work?.paused === 0 &&
      preparedRun.report.work?.awaiting === 1 &&
      sameSummary(preparedRun.report.retention, IDLE_SUMMARY),
    JSON.stringify({ work: preparedRun.report.work, retention: preparedRun.report.retention }),
  );
  check(
    'the preparation process composed no issuance lifecycle and no proof repair, and its own local booking fixture shows no effect',
    preparedRun.report.issuanceLifecycleComposed === false &&
      preparedRun.report.proofComposed === false &&
      noBookingEffect(preparedRun.report.booking),
    JSON.stringify({
      issuanceLifecycleComposed: preparedRun.report.issuanceLifecycleComposed,
      proofComposed: preparedRun.report.proofComposed,
      booking: preparedRun.report.booking,
    }),
  );

  const preparedRead = await readDurableFacts(known);
  known = preparedRead.resolved;
  const prepared = preparedRead.facts;
  check(
    'exactly one case is bound and carries the proven conversations_v1 read_and_handoff origin on an automation owner',
    prepared.case.count === 1 &&
      prepared.conversation?.caseIdPresent === true &&
      prepared.conversation?.caseIdMatches === true &&
      prepared.case.origin === 'conversations_v1' &&
      prepared.case.classification === 'proven' &&
      prepared.case.capability === 'read_and_handoff' &&
      prepared.case.ownerKind === 'automation',
    JSON.stringify(prepared.case),
  );
  check(
    'the prepared intent is one never-contacted row of this (C, M) at generation 0, with no contacting, activation, terminal or prompt instant',
    prepared.intentCount === 1 &&
      prepared.intent?.state === 'prepared' &&
      prepared.intent?.generation === 0 &&
      prepared.intent?.contactingAt === null &&
      prepared.intent?.activatedAt === null &&
      prepared.intent?.terminalAt === null &&
      prepared.intent?.promptedAt === null &&
      prepared.intent?.companyIdMatches === true &&
      prepared.intent?.principalIdMatches === true &&
      prepared.intent?.conversationIdMatches === true &&
      prepared.intent?.clientMessageIdMatches === true &&
      prepared.intent?.caseIdMatches === true &&
      prepared.intent?.settingsRevision >= 1 &&
      prepared.intent?.attemptLimit >= 1 &&
      prepared.intent?.attemptLimit <= 3 &&
      prepared.intent?.resourceType === 'booking' &&
      prepared.intent?.action === 'booking.update',
    JSON.stringify(prepared.intent),
  );
  check(
    'the prepared deadline is the policy lifetime from the admission instant and still inside the receipt and the conversation bounds',
    prepared.intent?.startedAt === ADMISSION_CLOCK &&
      prepared.intent?.preparedAt === ADMISSION_CLOCK &&
      prepared.intent?.expiresAt === INTENT_DEADLINE &&
      Date.parse(prepared.intent?.expiresAt ?? '') <= Date.parse(REPLAY_DEADLINE),
    JSON.stringify({ intent: prepared.intent, intentDeadline: INTENT_DEADLINE }),
  );
  check(
    'nothing contacted the provider: no protected handle, no verification record, no attempt reservation, no continuation, no completion and no withholding audit exists',
    prepared.handleRows === 0 &&
      prepared.verificationRows === 0 &&
      prepared.attemptReservationRows === 0 &&
      prepared.continuationRows === 0 &&
      prepared.completionRows === 0 &&
      prepared.withholdingAuditRows === 0 &&
      prepared.operationCount === 0,
    JSON.stringify({
      handles: prepared.handleRows,
      verifications: prepared.verificationRows,
      reservations: prepared.attemptReservationRows,
      continuations: prepared.continuationRows,
      completions: prepared.completionRows,
      audits: prepared.withholdingAuditRows,
    }),
  );
  check(
    'the admission itself is untouched by preparation: the receipt is still accepted with its witness, checkpoint pointer, fingerprints and occupied turn',
    prepared.receiptCount === 1 &&
      prepared.receipt?.state === 'accepted' &&
      prepared.receipt?.disposedAt === null &&
      prepared.receipt?.witnessDigestPresent === true &&
      prepared.receipt?.checkpointIdPresent === true &&
      prepared.checkpointRows === 1 &&
      prepared.intakeFingerprintRows === admitted.intakeFingerprintRows &&
      prepared.turnCount === 1 &&
      sameFacts(prepared.receipt?.messageIdDigest, admitted.receipt?.messageIdDigest),
    JSON.stringify({ receipt: prepared.receipt, turns: prepared.turnCount }),
  );
  const preparedLedger = await readProviderLedger();
  check(
    'the fixture provider’s own ledger still holds no invocation and no acceptance for this tenant after preparation',
    preparedLedger.invocations === 0 && preparedLedger.acceptances === 0,
    JSON.stringify(preparedLedger),
  );
  const preparedIntent = immutableIntent(prepared.intent);
  if (preparedIntent === null) return;

  // 3. At the deadline: one ordinary maintenance cadence ends the never-claimed intent and spends the
  //    admission physically.
  const expired = runStep('expire', REPLAY_DEADLINE, conversationId, LEDGER_URL);
  check('the expiry process completed and reported its step', expired.ok, expired.output);
  if (!expired.ok) return;
  check(
    'the ordinary maintenance cadence at exactly the 24-hour deadline spent the admission, withheld its never-claimed intent and released the turn, and reported no error',
    expired.report.clock === REPLAY_DEADLINE &&
      expired.report.errors === 0 &&
      sameSummary(expired.report.retention, EXPIRY_SUMMARY) &&
      idleWork(expired.report.work),
    JSON.stringify({ retention: expired.report.retention, work: expired.report.work }),
  );
  check(
    'the expiry process composed the attached read and the provider’s own seams, made no local booking fixture effect and answered the spent M with one ordinary 409 refusal',
    expired.report.issuanceLifecycleComposed === true &&
      expired.report.proofComposed === true &&
      noBookingEffect(expired.report.booking) &&
      expired.report.retried?.ok === false &&
      expired.report.retried?.status === 409,
    JSON.stringify({
      issuanceLifecycleComposed: expired.report.issuanceLifecycleComposed,
      proofComposed: expired.report.proofComposed,
      retried: expired.report.retried,
      booking: expired.report.booking,
    }),
  );
  note(
    `the spent M's refusal code here is ${JSON.stringify(expired.report.retried?.code ?? null)}`,
    'This fixture asserts only the 409 and the durable disposition. The exact intake code for a bodyless retry of a spent M in a case-bound conversation belongs to the intake refusal matrix, not to this retention case.',
  );
  check(
    'the compiled attached State reads the terminal value the database now holds: the expired challenge, no challenge to answer and no retry submission to present',
    expired.report.state?.ok === true &&
      expired.report.state.kind === 'state' &&
      expired.report.state.access === 'locked' &&
      expired.report.state.verificationState === 'expired' &&
      expired.report.state.conversationMatches === true &&
      expired.report.state.challengePresent === false &&
      expired.report.state.retrySubmissionPresent === false,
    JSON.stringify(expired.report.state),
  );
  check(
    'an authorized fresh valid M on that same conversation is refused as the contract’s 409 verification_unavailable, because an issuance that ended before it activated can request no fresh proof',
    expired.report.fresh?.ok === false &&
      expired.report.fresh.status === 409 &&
      expired.report.fresh.code === 'verification_unavailable' &&
      expired.report.fresh.reason === 'challenge_expired',
    JSON.stringify(expired.report.fresh),
  );

  const afterExpiryRead = await readDurableFacts(known);
  known = afterExpiryRead.resolved;
  const afterExpiry = afterExpiryRead.facts;
  check(
    'the intent the disposal wrote is the schema’s never-contacted terminal shape: expired at its own deadline, generation 0, and no contacting, activation or prompt instant',
    afterExpiry.intentCount === 1 &&
      afterExpiry.intent?.state === 'expired' &&
      afterExpiry.intent?.generation === 0 &&
      afterExpiry.intent?.contactingAt === null &&
      afterExpiry.intent?.activatedAt === null &&
      afterExpiry.intent?.promptedAt === null &&
      afterExpiry.intent?.terminalAt === REPLAY_DEADLINE &&
      Date.parse(afterExpiry.intent?.terminalAt ?? '') >= Date.parse(INTENT_DEADLINE),
    JSON.stringify(afterExpiry.intent),
  );
  check(
    'the intent moved nothing else: every identity, bound and instant is exactly the one preparation committed',
    sameFacts(immutableIntent(afterExpiry.intent), preparedIntent),
    JSON.stringify({ before: preparedIntent, after: immutableIntent(afterExpiry.intent) }),
  );
  check(
    'exactly one M is spent at the deadline and keeps its identity, order, decision, disposition and scoped inbound reference',
    afterExpiry.receiptCount === 1 &&
      afterExpiry.receipt?.state === 'spent' &&
      afterExpiry.receipt?.disposedAt === REPLAY_DEADLINE &&
      afterExpiry.receipt?.acceptedAt === ADMISSION_CLOCK &&
      sameFacts(afterExpiry.receipt?.messageIdDigest, prepared.receipt?.messageIdDigest) &&
      sameFacts(afterExpiry.receipt?.inboundRefDigest, admitted.receipt?.inboundRefDigest) &&
      sameFacts(afterExpiry.receipt?.replayExpiresAt, admitted.receipt?.replayExpiresAt) &&
      afterExpiry.receipt?.admissionOrdinal === '1' &&
      afterExpiry.receipt?.admittingKidIdMatches === true &&
      afterExpiry.receipt?.decisionIdPresent === true,
    JSON.stringify(afterExpiry.receipt),
  );
  check(
    'the exact replay payload is gone and no slot is occupied: witness, key version, deadline, checkpoint pointer and eligible kid cleared, the checkpoint row and the intake fingerprints deleted, and the turn released',
    afterExpiry.receipt?.witnessDigestPresent === false &&
      afterExpiry.receipt?.witnessKeyVersionPresent === false &&
      afterExpiry.receipt?.witnessExpiresAt === null &&
      afterExpiry.receipt?.checkpointIdPresent === false &&
      afterExpiry.receipt?.eligibleKidIdPresent === false &&
      afterExpiry.checkpointRows === 0 &&
      afterExpiry.intakeFingerprintRows === 0 &&
      afterExpiry.turnCount === 0 &&
      afterExpiry.continuationRows === 0,
    JSON.stringify({
      receipt: afterExpiry.receipt,
      checkpointRows: afterExpiry.checkpointRows,
      fingerprints: afterExpiry.intakeFingerprintRows,
      turns: afterExpiry.turnCount,
    }),
  );
  check(
    'the immutable disposition and the required audit survive: the intake decision and the retry-authority history are exactly as they stood, and exactly one opaque withdrawal records the terminal stage',
    afterExpiry.intakeDecisionRows === 1 &&
      afterExpiry.receiptAuthorityCount === prepared.receiptAuthorityCount &&
      afterExpiry.withholdingAuditRows === 1 &&
      afterExpiry.withholdingTerminal === 'expired' &&
      afterExpiry.withholdingOccurredAt === REPLAY_DEADLINE &&
      afterExpiry.case.count === 1 &&
      afterExpiry.case.origin === 'conversations_v1' &&
      afterExpiry.caseMessageCount >= 1,
    JSON.stringify({
      decisionRows: afterExpiry.intakeDecisionRows,
      authorityRows: afterExpiry.receiptAuthorityCount,
      audits: afterExpiry.withholdingAuditRows,
      terminal: afterExpiry.withholdingTerminal,
      occurredAt: afterExpiry.withholdingOccurredAt,
    }),
  );
  check(
    'the fresh delivery’s whole effect is exactly one owned refusal audit on this case: an intake block under the expired challenge, at the deadline, and nothing else',
    afterExpiry.refusalAuditRows === 1 &&
      afterExpiry.refusalAudit?.companyIdMatches === true &&
      afterExpiry.refusalAudit?.caseIdMatches === true &&
      afterExpiry.refusalAudit?.stage === 'intake' &&
      afterExpiry.refusalAudit?.outcome === 'block' &&
      afterExpiry.refusalAudit?.winningRule === 'challenge_expired' &&
      afterExpiry.refusalAudit?.occurredAt === REPLAY_DEADLINE,
    JSON.stringify({
      audits: afterExpiry.refusalAuditRows,
      refusal: afterExpiry.refusalAudit,
    }),
  );
  check(
    'the refused fresh delivery admitted nothing beside that audit: still one spent M and no receipt of its own, one terminal intent, no occupied turn, no new admission ordinal, no case message and no operation',
    afterExpiry.receiptCount === 1 &&
      afterExpiry.receipt?.state === 'spent' &&
      afterExpiry.intentCount === 1 &&
      afterExpiry.intent?.state === 'expired' &&
      afterExpiry.turnCount === 0 &&
      afterExpiry.conversation?.admissionCounter === '1' &&
      afterExpiry.caseMessageCount === prepared.caseMessageCount &&
      afterExpiry.operationCount === 0 &&
      afterExpiry.handleRows === 0,
    JSON.stringify({
      receipts: afterExpiry.receiptCount,
      intentCount: afterExpiry.intentCount,
      turns: afterExpiry.turnCount,
      admissionCounter: afterExpiry.conversation?.admissionCounter,
      caseMessages: afterExpiry.caseMessageCount,
      preparedCaseMessages: prepared.caseMessageCount,
      operations: afterExpiry.operationCount,
    }),
  );
  check(
    'the disposal contacted no provider: still no protected handle, no verification record, no attempt reservation and no completion, and the claim generation never moved',
    afterExpiry.handleRows === 0 &&
      afterExpiry.verificationRows === 0 &&
      afterExpiry.attemptReservationRows === 0 &&
      afterExpiry.completionRows === 0 &&
      afterExpiry.intent?.generation === 0,
    JSON.stringify({
      handles: afterExpiry.handleRows,
      verifications: afterExpiry.verificationRows,
      reservations: afterExpiry.attemptReservationRows,
      completions: afterExpiry.completionRows,
    }),
  );
  const expiredLedger = await readProviderLedger();
  check(
    'the fixture provider’s own ledger still holds no invocation and no acceptance for this tenant after the deadline — zero provider calls, although the expiry process had the provider composed',
    expiredLedger.invocations === 0 && expiredLedger.acceptances === 0,
    JSON.stringify(expiredLedger),
  );

  // 4. Another fresh process at the same deadline: a restarted pass writes nothing.
  const restarted = runStep('restart', REPLAY_DEADLINE, conversationId);
  check('the restart process completed and reported its step', restarted.ok, restarted.output);
  if (!restarted.ok) return;
  check(
    'a freshly restarted maintenance process at the same deadline finds no candidate and reports only zeroes and no error',
    restarted.report.clock === REPLAY_DEADLINE &&
      restarted.report.errors === 0 &&
      sameSummary(restarted.report.retention, IDLE_SUMMARY) &&
      idleWork(restarted.report.work) &&
      restarted.report.issuanceLifecycleComposed === false &&
      noBookingEffect(restarted.report.booking),
    JSON.stringify({ retention: restarted.report.retention, work: restarted.report.work }),
  );
  const afterRestartRead = await readDurableFacts(known);
  known = afterRestartRead.resolved;
  const afterRestart = afterRestartRead.facts;
  check(
    'the independent readback after the restart is identical to the one after the expiry: restart idempotence is the equality of every durable fact',
    sameFacts(afterRestart, afterExpiry),
    JSON.stringify(afterRestart),
  );
  const restartedLedger = await readProviderLedger();
  check(
    'the fixture provider’s own ledger is still empty for this tenant after the restart',
    restartedLedger.invocations === 0 && restartedLedger.acceptances === 0,
    JSON.stringify(restartedLedger),
  );
  check(
    'the conversation itself is neither retired nor reduced: one unretired row, its start key, its 30-day deadline and its case origin intact',
    afterRestart.conversationCount === 1 &&
      afterRestart.conversation?.retiredAt === null &&
      afterRestart.conversation?.startKeyMatches === true &&
      afterRestart.conversation?.createdAt === ADMISSION_CLOCK &&
      afterRestart.conversation?.admissionCounter === '1' &&
      afterRestart.case.count === 1,
    JSON.stringify(afterRestart.conversation),
  );

  console.log(
    `\nprepared issuance retention journey: C=${digest(conversationId)} admission=${ADMISSION_CLOCK} intentDeadline=${INTENT_DEADLINE} expiry=${REPLAY_DEADLINE} providerInvocations=0`,
  );
}

/** The one line this optional entry prints about the mandatory group it does not make pass. */
function reportOptionalEntry() {
  console.log('OPTIONAL_ENTRY  retention-prepared-issuance-acceptance.mjs');
  console.log(
    'COVERAGE  mandatory retention group: nonpassing; these results cover one never-contacted prepared issuance at its deadline only, and the other ordinary retention schedules are unrun',
  );
  note(
    'explicit optional acceptance entry: this run covers one prepared-issuance expiry journey only',
    'It is not wired into `pnpm test`, `tests/acceptance/run.mjs` or any CI gate. It claims nothing about a `contacting` or `active` intent at expiry, about cleanup raced with a retry or a send, about a held or large candidate matrix, or about a stale cursor or alias after retirement. The mandatory retention group stays nonpassing until those schedules are each run as evidence.',
  );
}

async function main() {
  if (isChild) {
    await runChildRole();
    return;
  }
  await drive();
}

try {
  await main();
} catch (error) {
  // A bounded line, never the exception: a driver or persistence error can carry a statement or a
  // value this driver must not print. Only the error's own class is reported.
  check(
    'the prepared issuance retention journey completed',
    false,
    `an unexpected failure stopped the run (${error instanceof Error ? error.name : typeof error})`,
  );
}
if (isChild) {
  // The child's own failure is reported by its nonzero exit; the parent prints a bounded excerpt.
  if (failed > 0) process.exitCode = 1;
} else {
  reportOptionalEntry();
  console.log(
    `\nprepared issuance retention acceptance: ${results.filter((ok) => ok).length}/${results.length} checks passed (optional entry; one prepared-issuance expiry)`,
  );
  if (failed > 0) process.exitCode = 1;
}
