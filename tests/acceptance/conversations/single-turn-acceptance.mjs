#!/usr/bin/env node
/**
 * Conversations single-turn acceptance: two concurrent deliveries, one occupied turn.
 *
 * This is one ordinary command of the mandatory `single-turn` group in
 * `tests/acceptance/conversations/run.mjs`, on its own migrated application database and its own
 * provider ledger. Running it never makes that group pass: the group's matrix also asks for the same
 * race *during held proof*, for an interrupted proof resumed twice, for one final reply, for the
 * winner released exactly once and for the losing `M` to be available for fresh input after that
 * release. None of those is run here, and this file deliberately claims nothing about them.
 *
 * Why the case exists: an admitted message occupies the conversation's one unresolved turn until the
 * ordinary cadence drains it. While that work is withheld — no maintenance pass is run and the
 * composition is the preparation-only one — a *different* message of the same authorized owner must be
 * refused as the contract's `turn_pending`, and the refusal must be audited. The plan's row names
 * exactly that observation for concurrent distinct messages before the drain.
 *
 * What one default run proves, on one disposable migrated loopback database, with no listener, no
 * mounted route, no request header, no provider and no wall clock:
 *
 *   1. `--step start` composes the ordinary production composition (the same `ensureCompany`, the real
 *      provisioner, a published trusted tenant guard revision and the compiled Nest DI foundation) and
 *      starts one conversation at the injected clock `2030-01-01T00:00:00.000Z`. Its own readback, made
 *      with this driver's PostgreSQL client rather than the composition, finds one pre-case
 *      conversation and no receipt, turn, checkpoint or guard decision at all.
 *   2. `--step present` is the ordinary prepared-foundation submitter: a fresh, short-lived compiled
 *      application process that composes the same foundation — no issuance lifecycle, no proof repair
 *      and no held-reply or attached-read seam — and submits one fixed valid delivery of the same
 *      authorized principal, with one fixed safe text and one predetermined distinct `M`. Two of
 *      these processes are started together, each in its own process with its own private fixture
 *      directory, and each writes through the real intake and the conversation's own session lock.
 *      Each announces `SINGLE_TURN_READY` once its foundation is composed and then waits for this
 *      driver's one explicit release; both are released in a single pass, with a bounded wait on both
 *      sides, so neither submits before the other is composed and neither can hang the run.
 *   3. Exactly one of the two answers `202` with the ordinary admission receipt, and exactly one
 *      answers the contract's `409 turn_pending` (`turn_occupied`). The refusal is audited: one
 *      intake block decision of this company records `turn_pending` at the injected clock. The losing
 *      `M` leaves no receipt, no turn, no checkpoint and no replay fingerprint of its own — it is not
 *      spent, which is what would let it be presented again once the turn is free.
 *   4. Independent readback proves the durable shape the two answers imply: exactly one receipt, for
 *      the winning `M` only; exactly one occupied `ConversationTurn`, owned by that same `M` and
 *      reserved at the injected clock; exactly one pending `GuardInboxCheckpoint` holding the winning
 *      work, bound to the receipt's own decision; the admission counter advanced exactly once; and no
 *      case, issuance intent, protected handle, verification, attempt reservation, continuation,
 *      completion, case message or operation.
 *   5. On the fixture provider's **own ledger database** — a different database from the
 *      application's — there is no invocation and no acceptance for this tenant before or after the
 *      race: no process here ever contacted a provider.
 *   6. `--step replay` is another fresh process at the same instant. It replays the exact winning
 *      `(C, M)` with the exact same text through the ordinary send path and receives the identical
 *      `202` receipt — the same conversation, message id, acceptance instant and `accepted` status.
 *      Because the replay is a read of the receipt's own tombstone, the independent readback after it
 *      is byte-identical to the one before it: no added admission, no second receipt, the same
 *      occupied turn and the same pending checkpoint. Restart idempotence is that equality, not the
 *      process's report alone.
 *
 * Every child process is short-lived, is given an explicit environment (never this process's
 * environment), composes the compiled foundation from `apps/api/dist`, and receives only the injected
 * clock, the opaque conversation id and the name of its fixed delivery. The text literal never
 * travels as an argument. No text, credential, DSN, key or row value is printed: reports carry
 * counts, enum members, booleans, instants and short digests of opaque identities only.
 *
 * Setup, with the repository's existing scripts, on two disposable loopback databases:
 *
 *   pnpm build                                     # built API artifacts this driver loads
 *   export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_single_turn
 *   export CONVERSATIONS_FIXTURE_LEDGER_DSN=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_single_turn_ledger
 *   pnpm db:migrate:deploy                         # explicit migration of the application database
 *   psql "$CONVERSATIONS_FIXTURE_LEDGER_DSN" -v ON_ERROR_STOP=1 \
 *     -f tests/acceptance/conversations/fixture-issuance-ledger.sql
 *
 * Run it:
 *
 *   node --check tests/acceptance/conversations/single-turn-acceptance.mjs   # syntax
 *
 *   node tests/acceptance/conversations/single-turn-acceptance.mjs
 *
 * A reviewer's own independent counts beside it:
 *
 *   psql "$DATABASE_URL" -At -c 'SELECT "clientMessageId", "state", "admissionOrdinal"
 *     FROM "ConversationReceipt"'
 *   psql "$DATABASE_URL" -At -c 'SELECT "clientMessageId", "reservedAt" FROM "ConversationTurn"'
 *   psql "$DATABASE_URL" -At -c 'SELECT "intakeStatus", "completedAt" FROM "GuardInboxCheckpoint"'
 *   psql "$CONVERSATIONS_FIXTURE_LEDGER_DSN" -At -c \
 *     'SELECT count(*) FROM conversations_fixture.issuance_invocation'
 *
 * The ledger is required, not optional: the fixture provider owns its own database, so the
 * zero-provider claim is read where the provider would have recorded it, not inferred from the
 * application's rows.
 *
 * Exit `0` means every assertion passed, `1` means one failed (including a database that is not empty
 * for this company), `2` means a precondition is missing (a build artifact, a loopback DSN, two
 * distinct databases, or an uninitialized ledger). The databases are never created, migrated or
 * dropped here; the operator names two that are already prepared and disposable.
 */
import { spawn, spawnSync } from 'node:child_process';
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
  console.error(`single-turn intake acceptance: ${message}`);
  process.exit(2);
};

// ---------------------------------------------------------------------------------- artifacts

/**
 * The three ordinary steps this file also serves as its own children. Each one is one process.
 *
 * The role is decided before any configuration is read: a child is handed its application DSN, its
 * clock and the name of its fixed delivery by the parent, and reads nothing else.
 */
const STEPS = ['start', 'present', 'replay'];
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

/**
 * The shared loopback rule decides the application connection before anything opens one.
 *
 * The named form is used here so the database this URL names comes back with it: the provider ledger
 * below has to be provably a different store, and an unnamed comparison could never prove that.
 */
const { checkLoopbackDatabaseUrlFor } = apiRequire('./dist/conversations/database-url.js');
const applicationDatabase = checkLoopbackDatabaseUrlFor('DATABASE_URL', process.env.DATABASE_URL ?? '');
if (!applicationDatabase.ok) fatal(applicationDatabase.issue);
const DATABASE_URL = applicationDatabase.url;

/**
 * The fixture provider's own ledger: a separate database, checked before it is opened.
 *
 * The parent reads it, and it is the whole provider evidence of this run. No child composes a
 * provider seam at all, which is why the counts below are a check on the composition as much as on
 * this run: zero invocations and zero acceptances for this tenant, before and after.
 */
const LEDGER_VARIABLE = 'CONVERSATIONS_FIXTURE_LEDGER_DSN';
let LEDGER_URL = null;
if (!isChild) {
  const providerLedger = checkLoopbackDatabaseUrlFor(LEDGER_VARIABLE, process.env[LEDGER_VARIABLE] ?? '');
  if (!providerLedger.ok) fatal(providerLedger.issue);
  if (providerLedger.database === applicationDatabase.database) {
    fatal(`${LEDGER_VARIABLE} must name a database other than the application's: the fixture provider owns its own ledger.`);
  }
  LEDGER_URL = providerLedger.url;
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

/**
 * The two predetermined deliveries of the race: one fixed valid `M` and one fixed safe text each.
 *
 * A child names one of them (`WORKER_SLOT`) and the parent names the winner to the replay child
 * (`WORKER_WINNER`); neither the identity nor the literal ever travels as an argument or is printed.
 * The `handoff` text is the other admitted text this repository's own read driver uses, so both are
 * known guard-admissible on this configured tenant.
 */
const SLOTS = Object.freeze({
  standard: Object.freeze({
    clientMessageId: '44444444-4444-4444-8444-444444444444',
    text: 'Synthetic smoke message: I would like to move my appointment.',
  }),
  handoff: Object.freeze({
    clientMessageId: '55555555-5555-4555-8555-555555555555',
    text: 'Could I speak to a real person, please?',
  }),
});
const SLOT_NAMES = Object.freeze(Object.keys(SLOTS));

/** The three scopes a start, an admission and its replay need: no proof scope is installed. */
const SCOPES = Object.freeze(['conversations:start', 'conversations:send', 'conversations:read']);
const SUBJECT = 'synthetic-subject-0001';
const OPERATOR_ACTOR_ID = 'eeeeeeee-0000-4000-8000-000000000001';
const AI_ORIGIN = 'http://127.0.0.1:18000';

/** The admission instant every process resolves; no wall clock is consulted. */
const ADMISSION_CLOCK = '2030-01-01T00:00:00.000Z';

const CANONICAL_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

const keyMaterial = (label) =>
  createHash('sha256').update(`teekirol/synthetic/conversations/${label}`).digest().toString('base64url');
const secret = keyMaterial('credential-secret/v1');
/** `tkc_<kid>.<secret>`: the published bearer shape the provisioner installs. Never logged. */
const AUTHORIZATION = `Bearer tkc_${KID_ID}.${secret}`;

/** A short digest of one bounded fact: enough to compare two reads, never the fact itself. */
function digest(value) {
  return createHash('sha256').update(`${value}`, 'utf8').digest('hex').slice(0, 12);
}

const isoOrNull = (value) => (value === null || value === undefined ? null : new Date(value).toISOString());

/**
 * One explicit, local, synthetic environment: nothing is inherited from the caller's shell.
 *
 * The only values taken from this process are the checked application DSN and the child's own private
 * fixture directory. The provisioning manifest is named only by the start child. The provider ledger
 * is not part of this environment at all, and no child composes an issuance lifecycle, a proof seam
 * or an attached read, so no child has a provider to reach.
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
    // (`recoveryIntervalMs: 0`), never through this environment: this run makes no pass at all.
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

/** The fixed delivery this presenter submits, named rather than passed as text. */
function childSlot() {
  const raw = process.env.WORKER_SLOT?.trim() ?? '';
  if (!SLOT_NAMES.includes(raw)) fatal(`WORKER_SLOT must name one of ${SLOT_NAMES.join(', ')}.`);
  return raw;
}

/** The fixed delivery the replay child replays, named by the parent after the race. */
function childWinner() {
  const raw = process.env.WORKER_WINNER?.trim() ?? '';
  if (!SLOT_NAMES.includes(raw)) fatal(`WORKER_WINNER must name one of ${SLOT_NAMES.join(', ')}.`);
  return raw;
}

/** This child's own fresh private fixture directory, removed when the child exits. */
function privateFixtureDir() {
  return mkdtempSync(join(tmpdir(), 'teekirol-conversations-single-turn-'));
}

/** The one line the parent writes to release a presenter, and the bound on waiting for it. */
const RELEASE_LINE = 'release\n';
const RELEASE_TIMEOUT_MS = 120_000;

/**
 * Wait for the parent's explicit release on stdin, with a bounded timer.
 *
 * A presenter announces `SINGLE_TURN_READY` once it has composed the ordinary foundation and is about
 * to submit; the parent releases both presenters in one pass after both announcements, so the two real
 * deliveries overlap because they were released together rather than because a delay stood in for a
 * signal. A parent that never releases, or that closes this pipe without releasing, fails this process
 * instead of leaving it waiting.
 */
function awaitRelease() {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.pause();
      process.stdin.removeAllListeners('data');
      process.stdin.removeAllListeners('end');
      if (error === null) resolve(undefined);
      else reject(error);
    };
    const timer = setTimeout(
      () => finish(new Error(`the parent did not release this presenter inside ${RELEASE_TIMEOUT_MS} ms`)),
      RELEASE_TIMEOUT_MS,
    );
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => {
      if (`${chunk}`.includes(RELEASE_LINE.trim())) finish(null);
    });
    process.stdin.on('end', () => finish(new Error('the parent closed this presenter without releasing it')));
    process.stdin.resume();
  });
}

/**
 * Compose the ordinary production composition on one injected instant.
 *
 * It is the same `createConciergeComposition` the API boots, with `recoveryIntervalMs: 0` so no timer
 * can make a pass, and one fixed clock every service below reads. The fixture directory is this
 * process's own, so any local fixture effect would be this run's and an absent one proves none was
 * made.
 *
 * This composition is deliberately the preparation-only foundation: no issuance lifecycle, no proof
 * repair, no attached read and no held-reply seam. Nothing here can contact a provider or answer a
 * held turn, which is exactly the state in which the plan's pre-drain race has to hold.
 */
async function composeFixture(clock, fixtureDir, provisioningFile = null) {
  apiRequire('reflect-metadata');
  const { createConciergeComposition } = apiRequire('./dist/concierge/composition.js');
  const { loadConversationFixtureConfig } = apiRequire('./dist/conversations/config.js');
  const localConfig = apiRequire('./dist/concierge/config.js');

  const env = fixtureEnv(DATABASE_URL, fixtureDir, provisioningFile);
  const config = { ...localConfig.loadConciergeConfig(env), recoveryIntervalMs: 0 };
  const conversationsConfig = loadConversationFixtureConfig(env);
  const composition = await createConciergeComposition({
    config,
    conversations: conversationsConfig,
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
      `SINGLE_TURN_REPORT ${JSON.stringify({
        step: 'start',
        clock,
        provisioned: true,
        guardPublished: published.kind,
        guardRevision,
        started: compactOutcome(started),
      })}`,
    );
  } finally {
    await closeComposed({ app, composition });
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}

/**
 * `--step present`: one fresh process submits its one fixed delivery to the conversation it is handed.
 *
 * It composes the same preparation-only foundation at the same instant; the conversation, owner,
 * credential and guard revision are durable rows the start process already committed, so nothing is
 * provisioned twice and no pass runs. The admission (or its `turn_pending` refusal) is the real
 * intake, under the conversation's own session lock. Two of these processes are started together by
 * the parent, which is the race this lane observes; each announces readiness and waits for the
 * parent's one explicit release, so both are composed before either submits.
 */
async function runPresentChild() {
  apiRequire('reflect-metadata');
  const clock = childClock();
  const conversationId = childConversationId();
  const slot = childSlot();
  const delivery = SLOTS[slot];
  const fixtureDir = privateFixtureDir();
  let composition = null;
  let app = null;
  try {
    const composed = await composeFixture(clock, fixtureDir);
    composition = composed.composition;
    const resolved = await resolveFoundation(composition);
    app = resolved.app;
    // Readiness first, then the parent's own release: two presenters are composed before either
    // submits, and both are released in one pass, so the two deliveries genuinely overlap. Nothing
    // is submitted before that signal, and neither wait is unbounded.
    process.stdout.write(`SINGLE_TURN_READY ${JSON.stringify({ step: 'present', slot, clock })}\n`);
    await awaitRelease();
    const presented = await resolved.foundation.send.send({
      authorization: AUTHORIZATION,
      subject: SUBJECT,
      conversationId,
      clientMessageId: delivery.clientMessageId,
      text: delivery.text,
    });
    console.log(
      `SINGLE_TURN_REPORT ${JSON.stringify({
        step: 'present',
        slot,
        clock,
        presented: compactOutcome(presented),
        booking: bookingReport(composed.config),
      })}`,
    );
  } finally {
    await closeComposed({ app, composition });
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}

/**
 * `--step replay`: another fresh process replays the exact winning `(C, M)` and text.
 *
 * Nothing is admitted: the receipt is its own tombstone, and the ordinary send path answers it from
 * the row under the same lock. The parent compares the answer with the first one and the database with
 * its own before/after readback, so restart idempotence is that equality rather than this report.
 */
async function runReplayChild() {
  apiRequire('reflect-metadata');
  const clock = childClock();
  const conversationId = childConversationId();
  const winner = childWinner();
  const delivery = SLOTS[winner];
  const fixtureDir = privateFixtureDir();
  let composition = null;
  let app = null;
  try {
    const composed = await composeFixture(clock, fixtureDir);
    composition = composed.composition;
    const resolved = await resolveFoundation(composition);
    app = resolved.app;
    const replayed = await resolved.foundation.send.send({
      authorization: AUTHORIZATION,
      subject: SUBJECT,
      conversationId,
      clientMessageId: delivery.clientMessageId,
      text: delivery.text,
    });
    console.log(
      `SINGLE_TURN_REPORT ${JSON.stringify({
        step: 'replay',
        winner,
        clock,
        replayed: compactOutcome(replayed),
        booking: bookingReport(composed.config),
      })}`,
    );
  } finally {
    await closeComposed({ app, composition });
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}

async function runChildRole() {
  switch (STEP) {
    case 'start':
      return runStartChild();
    case 'present':
      return runPresentChild();
    case 'replay':
      return runReplayChild();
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

/** The explicit environment one child is given: nothing of this process's own settings. */
function childEnv(clock, conversationId, extra) {
  const env = {
    PATH: process.env.PATH ?? '',
    DATABASE_URL,
    WORKER_CLOCK: clock,
    TMPDIR: tmpdir(),
  };
  if (conversationId !== null) env.WORKER_CONVERSATION_ID = conversationId;
  return { ...env, ...extra };
}

/** The one report line a child prints, parsed; anything else it printed is shown only on failure. */
function childReport(status, stdout, stderr) {
  if (status !== 0) {
    return { ok: false, report: null, output: boundedOutput(`${stdout ?? ''}${stderr ?? ''}`, status) };
  }
  const line = `${stdout ?? ''}`
    .split('\n')
    .find((entry) => entry.startsWith('SINGLE_TURN_REPORT '));
  if (line === undefined) return { ok: false, report: null, output: 'the child printed no report' };
  return { ok: true, report: JSON.parse(line.slice('SINGLE_TURN_REPORT '.length)), output: '' };
}

/**
 * Run one sequential child step in its own process on the same database.
 *
 * The environment is rebuilt for every child: `PATH`, the one checked application DSN, that child's
 * fixed clock, its own explicit `TMPDIR` and the opaque conversation id. No other value of this
 * process is inherited.
 */
function runStep(step, clock, conversationId, extra = {}) {
  const result = spawnSync(process.execPath, [SELF, '--step', step], {
    cwd: ROOT,
    encoding: 'utf8',
    env: childEnv(clock, conversationId, extra),
  });
  return childReport(result.status, result.stdout, result.stderr);
}

/** How long one presenter may take to compose its foundation and announce that it is ready. */
const READY_TIMEOUT_MS = 180_000;

/**
 * Start one presenter process without waiting for it, so both are alive at the same time.
 *
 * The child is a real, short-lived compiled application process of its own; `spawn` is used rather
 * than `spawnSync` precisely so the two submissions overlap. The presenter announces
 * `SINGLE_TURN_READY` once its foundation is composed and then blocks; `release` writes the one line
 * it is waiting for. Neither the announcement nor the release orders the two submissions by itself:
 * the parent releases both together, and the intake's own conversation row lock decides the race,
 * which is the observation.
 */
function startPresenter(slot, clock, conversationId) {
  const child = spawn(process.execPath, [SELF, '--step', 'present'], {
    cwd: ROOT,
    env: childEnv(clock, conversationId, { WORKER_SLOT: slot }),
  });
  let stdout = '';
  let stderr = '';
  let announced = false;
  let readyTimer = null;
  const ready = new Promise((resolveReady, rejectReady) => {
    const announce = (error) => {
      if (announced) return;
      announced = true;
      if (readyTimer !== null) clearTimeout(readyTimer);
      if (error === null) resolveReady(undefined);
      else rejectReady(error);
    };
    readyTimer = setTimeout(
      () => announce(new Error(`the ${slot} presenter did not announce readiness inside ${READY_TIMEOUT_MS} ms`)),
      READY_TIMEOUT_MS,
    );
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      if (stdout.includes('SINGLE_TURN_READY ')) announce(null);
    });
    child.on('close', (status) => {
      announce(
        status === 0 || status === null
          ? new Error(`the ${slot} presenter exited before announcing readiness`)
          : new Error(`the ${slot} presenter exited ${status} before announcing readiness`),
      );
    });
    child.on('error', (error) => announce(new Error(`the ${slot} presenter could not start (${error.name})`)));
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    stderr += chunk;
  });
  child.stdin.on('error', () => undefined);
  const done = new Promise((resolveReport) => {
    child.on('error', (error) => {
      resolveReport({ ok: false, report: null, output: boundedOutput(error.name, null) });
    });
    child.on('close', (status) => {
      resolveReport(childReport(status, stdout, stderr));
    });
  });
  return {
    ready,
    done,
    /** The one synchronous release: the line the presenter is waiting for, then a closed pipe. */
    release: () => {
      try {
        child.stdin.end(RELEASE_LINE);
      } catch {
        // A presenter that already exited has nothing to release; its own report is the failure.
      }
    },
    stop: () => {
      try {
        child.kill();
      } catch {
        // The process is already gone.
      }
    },
  };
}

/**
 * Both presenters at once, on the same conversation and instant, each in its own process.
 *
 * This parent waits until both have announced readiness — a bounded wait, so a presenter that never
 * announces is stopped rather than hanging the run — and only then releases them, writing to each
 * child's stdin in one synchronous pass. Every wait here is bounded on both sides: the presenter's own
 * release timer fails that child, and this driver's readiness timer fails the step.
 */
async function runPresenters(clock, conversationId) {
  const presenters = SLOT_NAMES.map((slot) => startPresenter(slot, clock, conversationId));
  let unready = null;
  try {
    await Promise.all(presenters.map((presenter) => presenter.ready));
  } catch (error) {
    unready = error instanceof Error ? error.message : 'a presenter was not ready';
  }
  if (unready !== null) {
    for (const presenter of presenters) presenter.stop();
    const stopped = await Promise.all(presenters.map((presenter) => presenter.done));
    return stopped.map((outcome) => ({
      ok: false,
      report: null,
      output: `${unready}${outcome.output === undefined || outcome.output === '' ? '' : `; ${outcome.output}`}`,
    }));
  }
  for (const presenter of presenters) presenter.release();
  return Promise.all(presenters.map((presenter) => presenter.done));
}

// ---------------------------------------------------------------- parent: independent readback

/**
 * The one preparation decision a guard-settings publication writes, as bounded facts.
 *
 * Publishing a trusted tenant revision is settings administration, not an admission: the store
 * attributes the revision it activated in the same transaction as its compare-and-swap, so exactly
 * one `preparation` decision of the operator actor appears — an `allow` whose winning rule is
 * `allowed` — and it names no case, no message, no proposal, no operation and no predecessor, and
 * carries no direction, action or channel. It is counted here so that this readback can distinguish
 * it from an intake decision instead of treating it as one; its instant is the publication row's own
 * database timestamp, which is why only its shape is asserted, never this run's injected clock.
 */
function boundedPreparation(decision) {
  if (decision === null) return null;
  const occurrence = isoOrNull(decision.occurredAt);
  return {
    stage: decision.stage,
    evaluationSequence: decision.evaluationSequence,
    actorKind: decision.actorKind,
    actorIdMatchesOperator: decision.actorId === OPERATOR_ACTOR_ID,
    outcome: decision.outcome,
    winningRule: decision.winningRule,
    reasonCodes: decision.reasonCodes,
    checkedRules: decision.checkedRules,
    settingsRevision: decision.settingsRevision,
    direction: decision.direction,
    action: decision.action,
    channel: decision.channel,
    caseIdPresent: decision.caseId !== null,
    messageIdPresent: decision.messageId !== null,
    proposalIdPresent: decision.proposalId !== null,
    operationIdPresent: decision.operationId !== null,
    previousDecisionIdPresent: decision.previousDecisionId !== null,
    businessDecisionIdPresent: decision.businessDecisionId !== null,
    occurredAtParses: occurrence !== null && !Number.isNaN(Date.parse(occurrence)),
  };
}

/** The company-scoped counts one fresh or just-started database must show. */
async function readCounts() {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: DATABASE_URL });
  try {
    return {
      conversations: await prisma.conversation.count({ where: { companyId: COMPANY_ID } }),
      receipts: await prisma.conversationReceipt.count({ where: { companyId: COMPANY_ID } }),
      turns: await prisma.conversationTurn.count({ where: { companyId: COMPANY_ID } }),
      checkpoints: await prisma.guardInboxCheckpoint.count({ where: { companyId: COMPANY_ID } }),
      decisions: await prisma.guardDecisionRecord.count({ where: { companyId: COMPANY_ID } }),
      preparationDecisions: await prisma.guardDecisionRecord.count({
        where: { companyId: COMPANY_ID, stage: 'preparation' },
      }),
      intakeDecisions: await prisma.guardDecisionRecord.count({
        where: { companyId: COMPANY_ID, stage: 'intake' },
      }),
      preparation: boundedPreparation(
        await prisma.guardDecisionRecord.findFirst({
          where: { companyId: COMPANY_ID, stage: 'preparation' },
          orderBy: [{ occurredAt: 'asc' }, { decisionId: 'asc' }],
        }),
      ),
      fingerprints: await prisma.guardReplayFingerprint.count({ where: { companyId: COMPANY_ID } }),
      cases: await prisma.serviceCase.count({ where: { companyId: COMPANY_ID } }),
      intents: await prisma.conversationIssuanceIntent.count({ where: { companyId: COMPANY_ID } }),
      operations: await prisma.operation.count({ where: { companyId: COMPANY_ID } }),
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/**
 * The durable facts, read with this driver's own PostgreSQL client rather than the composition.
 *
 * `winner` and `loser` are the two fixed slots of the race, named in this process's memory only; each
 * identity comparison below is a boolean, so no message id is printed. Every other field is a count,
 * an enum member, an instant or a short digest of an opaque identity.
 */
async function readDurableFacts(winner, loser) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: DATABASE_URL });
  const winnerId = winner === null ? null : SLOTS[winner].clientMessageId;
  const loserId = loser === null ? null : SLOTS[loser].clientMessageId;
  try {
    const conversations = await prisma.conversation.findMany({ where: { companyId: COMPANY_ID } });
    const conversation = conversations[0] ?? null;
    const conversationId = conversation?.conversationId ?? null;
    const scoped = conversationId === null ? { companyId: COMPANY_ID } : { companyId: COMPANY_ID, conversationId };
    const receipts = await prisma.conversationReceipt.findMany({ where: scoped });
    const receipt = receipts[0] ?? null;
    const turns = await prisma.conversationTurn.findMany({ where: scoped });
    const turn = turns[0] ?? null;
    const checkpoint =
      receipt?.checkpointId === null || receipt?.checkpointId === undefined
        ? null
        : await prisma.guardInboxCheckpoint.findUnique({
            where: {
              companyId_checkpointId: { companyId: COMPANY_ID, checkpointId: receipt.checkpointId },
            },
          });
    const decision =
      receipt?.decisionId === null || receipt?.decisionId === undefined
        ? null
        : await prisma.guardDecisionRecord.findUnique({
            where: { companyId_decisionId: { companyId: COMPANY_ID, decisionId: receipt.decisionId } },
          });
    const blockAudits = await prisma.guardDecisionRecord.findMany({
      where: { companyId: COMPANY_ID, stage: 'intake', outcome: 'block' },
      orderBy: [{ occurredAt: 'asc' }, { decisionId: 'asc' }],
    });
    const blockAudit = blockAudits[0] ?? null;
    // A protected handle is only reachable through its intent, so this tenant's intents are the whole
    // reachable set; with none, nothing of this company's had a handle at all.
    const intents = await prisma.conversationIssuanceIntent.findMany({
      where: { companyId: COMPANY_ID },
      select: { intentId: true },
    });
    return {
      conversationCount: conversations.length,
      conversation:
        conversation === null
          ? null
          : {
              caseIdPresent: conversation.caseId !== null,
              retiredAt: isoOrNull(conversation.retiredAt),
              retireAt: isoOrNull(conversation.retireAt),
              createdAt: isoOrNull(conversation.createdAt),
              startKeyMatches: conversation.startKey === START_KEY,
              admissionCounter: conversation.admissionCounter.toString(),
            },
      receiptCount: receipts.length,
      receipt:
        receipt === null
          ? null
          : {
              state: receipt.state,
              acceptedAt: isoOrNull(receipt.acceptedAt),
              disposedAt: isoOrNull(receipt.disposedAt),
              replayExpiresAt: isoOrNull(receipt.replayExpiresAt),
              clientMessageIdMatchesWinner:
                winnerId === null ? null : receipt.clientMessageId === winnerId,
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
      loserReceiptRows:
        conversationId === null || loserId === null
          ? null
          : await prisma.conversationReceipt.count({
              where: { companyId: COMPANY_ID, conversationId, clientMessageId: loserId },
            }),
      turnCount: turns.length,
      turn:
        turn === null
          ? null
          : {
              state: turn.state,
              clientMessageIdMatchesWinner:
                winnerId === null ? null : turn.clientMessageId === winnerId,
              reservedAt: isoOrNull(turn.reservedAt),
            },
      loserTurnRows:
        loserId === null
          ? null
          : await prisma.conversationTurn.count({
              where: { companyId: COMPANY_ID, clientMessageId: loserId },
            }),
      checkpoint:
        checkpoint === null
          ? null
          : {
              intakeStatus: checkpoint.intakeStatus,
              completedAt: isoOrNull(checkpoint.completedAt),
              createdAt: isoOrNull(checkpoint.createdAt),
              decisionIdMatchesReceipt:
                receipt === null ? null : checkpoint.decisionId === receipt.decisionId,
              bindingDigestPresent: checkpoint.bindingDigest.length > 0,
            },
      checkpointRows:
        receipt?.checkpointId === null || receipt?.checkpointId === undefined
          ? 0
          : await prisma.guardInboxCheckpoint.count({
              where: { companyId: COMPANY_ID, checkpointId: receipt.checkpointId },
            }),
      intakeDecisionRows:
        receipt?.decisionId === null || receipt?.decisionId === undefined
          ? null
          : await prisma.guardDecisionRecord.count({
              where: { companyId: COMPANY_ID, decisionId: receipt.decisionId },
            }),
      intakeDecision:
        decision === null
          ? null
          : {
              stage: decision.stage,
              outcome: decision.outcome,
              occurredAt: isoOrNull(decision.occurredAt),
            },
      blockAuditRows: blockAudits.length,
      blockAudit:
        blockAudit === null
          ? null
          : {
              companyIdMatches: blockAudit.companyId === COMPANY_ID,
              stage: blockAudit.stage,
              outcome: blockAudit.outcome,
              winningRule: blockAudit.winningRule,
              reasonCodes: blockAudit.reasonCodes,
              caseIdPresent: blockAudit.caseId !== null,
              occurrence: isoOrNull(blockAudit.occurredAt),
            },
      intakeFingerprintRows: await prisma.guardReplayFingerprint.count({
        where: { companyId: COMPANY_ID, stage: 'intake' },
      }),
      caseCount: await prisma.serviceCase.count({ where: { companyId: COMPANY_ID } }),
      intentCount: intents.length,
      handleRows:
        intents.length === 0
          ? 0
          : await prisma.conversationIssuanceHandle.count({
              where: { intentId: { in: intents.map((intent) => intent.intentId) } },
            }),
      verificationRows: await prisma.verificationRecord.count({ where: { companyId: COMPANY_ID } }),
      attemptReservationRows: await prisma.verificationAttemptReservation.count({
        where: { companyId: COMPANY_ID },
      }),
      continuationRows: await prisma.conversationContinuation.count({ where: { companyId: COMPANY_ID } }),
      completionRows: await prisma.conversationProofCompletion.count({ where: { companyId: COMPANY_ID } }),
      caseMessageCount: await prisma.caseMessage.count({ where: { companyId: COMPANY_ID } }),
      operationCount: await prisma.operation.count({ where: { companyId: COMPANY_ID } }),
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

/** Structural equality of two bounded readbacks: the replay comparison. */
const sameFacts = (left, right) => JSON.stringify(left) === JSON.stringify(right);

/** A child's own local booking fixture: no effect of any kind. */
const noBookingEffect = (booking) =>
  booking?.snapshot === 'absent' ||
  (booking?.snapshot === 'present' && booking.operations === 0 && booking.bookings === 0);

/** The one empty-database shape this run may begin from. */
const emptyDatabase = (counts) =>
  counts.conversations === 0 &&
  counts.receipts === 0 &&
  counts.turns === 0 &&
  counts.checkpoints === 0 &&
  counts.decisions === 0 &&
  counts.fingerprints === 0 &&
  counts.cases === 0 &&
  counts.intents === 0 &&
  counts.operations === 0;

/** A database holding only the started conversation, before either delivery arrives. */
const startedOnly = (counts) =>
  counts.conversations === 1 &&
  counts.receipts === 0 &&
  counts.turns === 0 &&
  counts.checkpoints === 0 &&
  counts.fingerprints === 0 &&
  counts.cases === 0 &&
  counts.intents === 0 &&
  counts.operations === 0;

/**
 * The one decision a start legitimately writes: its guard-settings publication, and no admission.
 *
 * The publication is settings administration and is asserted as exactly itself — one `preparation`
 * decision, operator actor, `allow`/`allowed`, first evaluation of revision 1, with no case, message,
 * proposal, operation or predecessor and no direction, action or channel — while the intake stage
 * holds no decision at all. Nothing here is read as an admission, and no admission is forgiven: a
 * second preparation, any intake decision or any extra decision of another stage fails this check.
 */
const publishedPreparationOnly = (counts) =>
  counts.decisions === 1 &&
  counts.preparationDecisions === 1 &&
  counts.intakeDecisions === 0 &&
  counts.preparation !== null &&
  counts.preparation.stage === 'preparation' &&
  counts.preparation.evaluationSequence === 1 &&
  counts.preparation.actorKind === 'operator' &&
  counts.preparation.actorIdMatchesOperator === true &&
  counts.preparation.outcome === 'allow' &&
  counts.preparation.winningRule === 'allowed' &&
  counts.preparation.reasonCodes?.length === 1 &&
  counts.preparation.reasonCodes?.[0] === 'allowed' &&
  counts.preparation.settingsRevision === 1 &&
  counts.preparation.direction === null &&
  counts.preparation.action === null &&
  counts.preparation.channel === null &&
  counts.preparation.caseIdPresent === false &&
  counts.preparation.messageIdPresent === false &&
  counts.preparation.proposalIdPresent === false &&
  counts.preparation.operationIdPresent === false &&
  counts.preparation.previousDecisionIdPresent === false &&
  counts.preparation.businessDecisionIdPresent === false &&
  counts.preparation.occurredAtParses === true;

async function drive() {
  // The predecessor: a fresh migrated database holds nothing of this company, so the start below is
  // the first write of its kind. The provider's ledger holds nothing for this tenant either, which is
  // what makes the same zero after the run a claim about this run.
  const empty = await readCounts();
  check(
    'the migrated database is empty for this company before the first step: no conversation, receipt, turn, checkpoint, decision, fingerprint, case, intent or operation',
    emptyDatabase(empty),
    JSON.stringify(empty),
  );
  if (!emptyDatabase(empty)) return;
  const ledgerBefore = await readProviderLedger();
  check(
    'the fixture provider’s own ledger database holds no invocation and no acceptance for this tenant before the run',
    ledgerBefore.invocations === 0 && ledgerBefore.acceptances === 0,
    JSON.stringify(ledgerBefore),
  );

  // 1. The one short process that creates the conversation.
  const started = runStep('start', ADMISSION_CLOCK, null);
  check('the start process completed and reported its step', started.ok, started.output);
  if (!started.ok) return;
  const startedOutcome = started.report.started;
  check(
    'the production composition provisioned the credential, published one tenant guard revision and started one canonical conversation at the injected clock',
    started.report.clock === ADMISSION_CLOCK &&
      started.report.provisioned === true &&
      started.report.guardPublished === 'published' &&
      Number.isInteger(started.report.guardRevision) &&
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

  const afterStart = await readCounts();
  check(
    'independent readback after the start finds one pre-case conversation and nothing admitted: no receipt, turn, checkpoint, fingerprint, case, intent or operation',
    startedOnly(afterStart),
    JSON.stringify(afterStart),
  );
  check(
    'the guard-settings publication wrote exactly one preparation decision of the operator — allow, allowed, revision 1, no case, no message, no direction, action, channel, proposal, operation or predecessor — and the intake stage holds no decision at all after the start',
    publishedPreparationOnly(afterStart),
    JSON.stringify({
      decisions: afterStart.decisions,
      preparations: afterStart.preparationDecisions,
      intakeDecisions: afterStart.intakeDecisions,
      preparation: afterStart.preparation,
    }),
  );
  if (!startedOnly(afterStart) || !publishedPreparationOnly(afterStart)) return;

  // 2. The race: two genuine separate short-lived compiled application processes, started together,
  //    each announcing readiness and then released together in one pass, each submitting its own
  //    predetermined valid delivery of the same authorized owner while no drain runs and the
  //    composition carries no provider seam.
  const presented = await runPresenters(ADMISSION_CLOCK, conversationId);
  check(
    'both presenter processes announced readiness, were released together by this driver and completed with their own report',
    presented.every((entry) => entry.ok),
    JSON.stringify(presented.map((entry) => ({ ok: entry.ok, output: entry.output }))),
  );
  if (!presented.every((entry) => entry.ok)) return;
  const raced = presented.map((entry, index) => ({ slot: SLOT_NAMES[index], report: entry.report }));
  const admitted = raced.filter((entry) => entry.report.presented?.ok === true);
  const refused = raced.filter((entry) => entry.report.presented?.ok === false);
  const winner = admitted.length === 1 ? admitted[0].slot : null;
  const loser = refused.length === 1 ? refused[0].slot : null;
  const winnerOutcome = winner === null ? null : admitted[0].report.presented;
  const loserOutcome = loser === null ? null : refused[0].report.presented;
  check(
    'the two processes submitted their own fixed delivery at the injected clock and neither made a local booking fixture effect',
    raced.every(
      (entry) =>
        entry.report.step === 'present' &&
        entry.report.clock === ADMISSION_CLOCK &&
        entry.report.slot === entry.slot &&
        noBookingEffect(entry.report.booking),
    ),
    JSON.stringify(raced.map((entry) => ({ slot: entry.slot, clock: entry.report.clock, booking: entry.report.booking }))),
  );
  check(
    'exactly one of the two concurrent deliveries was admitted: one 202 receipt for this conversation, its own message id and the injected instant',
    winner !== null &&
      winnerOutcome?.status === 202 &&
      winnerOutcome.receipt?.conversationId === conversationId &&
      winnerOutcome.receipt?.clientMessageId === SLOTS[winner].clientMessageId &&
      winnerOutcome.receipt?.acceptedAt === ADMISSION_CLOCK &&
      winnerOutcome.receipt?.status === 'accepted',
    JSON.stringify({ winner, admitted: admitted.map((entry) => entry.report.presented) }),
  );
  check(
    'exactly the other one was refused as the contract’s 409 turn_pending: the ordinary occupied-turn refusal, not a replay, a conflict or a retryable withholding',
    loser !== null &&
      loserOutcome?.status === 409 &&
      loserOutcome.code === 'turn_pending' &&
      loserOutcome.reason === 'turn_occupied',
    JSON.stringify({ loser, refused: refused.map((entry) => entry.report.presented) }),
  );
  if (winner === null || loser === null) return;
  console.log(`synthetic winner=${winner} loser=${loser}`);

  // 3. Independent readback of the state the two answers imply.
  const afterRace = await readDurableFacts(winner, loser);
  check(
    'exactly one receipt exists and it is the winning M’s own: accepted, at the injected clock, with its witness, checkpoint pointer, decision and first admission ordinal',
    afterRace.conversationCount === 1 &&
      afterRace.conversation?.caseIdPresent === false &&
      afterRace.receiptCount === 1 &&
      afterRace.receipt?.clientMessageIdMatchesWinner === true &&
      afterRace.receipt?.state === 'accepted' &&
      afterRace.receipt?.acceptedAt === ADMISSION_CLOCK &&
      afterRace.receipt?.disposedAt === null &&
      afterRace.receipt?.admissionOrdinal === '1' &&
      afterRace.receipt?.admittingKidIdMatches === true &&
      afterRace.receipt?.witnessDigestPresent === true &&
      afterRace.receipt?.witnessKeyVersionPresent === true &&
      afterRace.receipt?.checkpointIdPresent === true &&
      afterRace.receipt?.decisionIdPresent === true &&
      afterRace.intakeDecisionRows === 1 &&
      (afterRace.intakeDecision?.outcome === 'allow' ||
        afterRace.intakeDecision?.outcome === 'redact') &&
      afterRace.intakeDecision?.stage === 'intake',
    JSON.stringify({ receipt: afterRace.receipt, decision: afterRace.intakeDecision }),
  );
  check(
    'the losing M left no rows of its own: no receipt and no turn, so it was never spent and no second admission was reserved',
    afterRace.loserReceiptRows === 0 && afterRace.loserTurnRows === 0,
    JSON.stringify({ receipts: afterRace.loserReceiptRows, turns: afterRace.loserTurnRows }),
  );
  check(
    'the one occupied turn is the winning M’s exact slot: accepted, reserved at the injected clock, and the only turn row',
    afterRace.turnCount === 1 &&
      afterRace.turn?.state === 'accepted' &&
      afterRace.turn?.clientMessageIdMatchesWinner === true &&
      afterRace.turn?.reservedAt === ADMISSION_CLOCK,
    JSON.stringify(afterRace.turn),
  );
  check(
    'the admitted work is withheld in exactly one pending checkpoint bound to the receipt’s own decision, with no completion instant',
    afterRace.checkpointRows === 1 &&
      afterRace.checkpoint?.intakeStatus === 'pending' &&
      afterRace.checkpoint?.completedAt === null &&
      afterRace.checkpoint?.createdAt === ADMISSION_CLOCK &&
      afterRace.checkpoint?.decisionIdMatchesReceipt === true &&
      afterRace.checkpoint?.bindingDigestPresent === true,
    JSON.stringify(afterRace.checkpoint),
  );
  check(
    'exactly one intake block records the refusal, and it is the ordinary turn_pending block of this tenant at the injected clock, with no case to attach it to',
    afterRace.blockAuditRows === 1 &&
      afterRace.blockAudit?.companyIdMatches === true &&
      afterRace.blockAudit?.stage === 'intake' &&
      afterRace.blockAudit?.outcome === 'block' &&
      afterRace.blockAudit?.winningRule === 'turn_pending' &&
      afterRace.blockAudit?.reasonCodes?.includes('turn_pending') === true &&
      afterRace.blockAudit?.caseIdPresent === false &&
      afterRace.blockAudit?.occurrence === ADMISSION_CLOCK,
    JSON.stringify({ audits: afterRace.blockAuditRows, block: afterRace.blockAudit }),
  );
  check(
    'the race wrote no losing replay fingerprint: the guard’s intake fingerprints are only the one admission’s own',
    afterRace.intakeFingerprintRows === 1,
    JSON.stringify({ fingerprints: afterRace.intakeFingerprintRows }),
  );
  check(
    'the conversation advanced its admission counter exactly once and nothing else was created: no case, issuance intent, protected handle, verification, attempt reservation, continuation, completion, case message or operation',
    afterRace.conversation?.admissionCounter === '1' &&
      afterRace.caseCount === 0 &&
      afterRace.intentCount === 0 &&
      afterRace.handleRows === 0 &&
      afterRace.verificationRows === 0 &&
      afterRace.attemptReservationRows === 0 &&
      afterRace.continuationRows === 0 &&
      afterRace.completionRows === 0 &&
      afterRace.caseMessageCount === 0 &&
      afterRace.operationCount === 0,
    JSON.stringify({
      conversation: afterRace.conversation,
      cases: afterRace.caseCount,
      intents: afterRace.intentCount,
      handles: afterRace.handleRows,
      verifications: afterRace.verificationRows,
      reservations: afterRace.attemptReservationRows,
      continuations: afterRace.continuationRows,
      completions: afterRace.completionRows,
      caseMessages: afterRace.caseMessageCount,
      operations: afterRace.operationCount,
    }),
  );
  const racedLedger = await readProviderLedger();
  check(
    'the fixture provider’s own ledger still holds no invocation and no acceptance for this tenant after the race — zero provider calls',
    racedLedger.invocations === 0 && racedLedger.acceptances === 0,
    JSON.stringify(racedLedger),
  );

  // 4. One fresh process replays the exact winner through the ordinary send path.
  const replayed = runStep('replay', ADMISSION_CLOCK, conversationId, { WORKER_WINNER: winner });
  check('the replay process completed and reported its step', replayed.ok, replayed.output);
  if (!replayed.ok) return;
  const replayedOutcome = replayed.report.replayed;
  check(
    'the restarted process replayed the exact winning M and text through the ordinary intake and received the identical 202 receipt, the very same message id and acceptance instant',
    replayed.report.step === 'replay' &&
      replayed.report.winner === winner &&
      replayed.report.clock === ADMISSION_CLOCK &&
      replayedOutcome?.ok === true &&
      replayedOutcome.status === 202 &&
      replayedOutcome.receipt?.conversationId === winnerOutcome?.receipt?.conversationId &&
      replayedOutcome.receipt?.clientMessageId === winnerOutcome?.receipt?.clientMessageId &&
      replayedOutcome.receipt?.messageIdDigest === winnerOutcome?.receipt?.messageIdDigest &&
      replayedOutcome.receipt?.acceptedAt === winnerOutcome?.receipt?.acceptedAt &&
      replayedOutcome.receipt?.status === winnerOutcome?.receipt?.status,
    JSON.stringify({ winner, replayed: replayedOutcome, admitted: winnerOutcome }),
  );
  check(
    'the replay returned exactly the shape of the first admission: one stable receipt, not a second admission and not a refusal',
    sameFacts(replayedOutcome, winnerOutcome),
    JSON.stringify({ replayed: replayedOutcome, admitted: winnerOutcome }),
  );
  check(
    'the replay process made no local booking fixture effect',
    noBookingEffect(replayed.report.booking),
    JSON.stringify(replayed.report.booking),
  );
  const afterReplay = await readDurableFacts(winner, loser);
  check(
    'the independent readback after the replay is identical to the one before it: no added admission, the same occupied turn and the same pending checkpoint',
    sameFacts(afterReplay, afterRace),
    JSON.stringify({ before: afterRace, after: afterReplay }),
  );
  check(
    'the replay moved nothing explicit either: the admission counter, the one receipt, the winning turn, the withheld checkpoint and the one audited refusal are exactly as the race left them',
    afterReplay.conversation?.admissionCounter === '1' &&
      afterReplay.receiptCount === 1 &&
      afterReplay.receipt?.clientMessageIdMatchesWinner === true &&
      afterReplay.turnCount === 1 &&
      afterReplay.turn?.clientMessageIdMatchesWinner === true &&
      afterReplay.turn?.reservedAt === ADMISSION_CLOCK &&
      afterReplay.checkpoint?.intakeStatus === 'pending' &&
      afterReplay.blockAuditRows === 1,
    JSON.stringify({
      receipt: afterReplay.receipt,
      turn: afterReplay.turn,
      checkpoint: afterReplay.checkpoint,
      audits: afterReplay.blockAuditRows,
    }),
  );
  const replayedLedger = await readProviderLedger();
  check(
    'the fixture provider’s own ledger is still empty for this tenant after the replay',
    replayedLedger.invocations === 0 && replayedLedger.acceptances === 0,
    JSON.stringify(replayedLedger),
  );

  console.log(
    `\nsingle-turn race journey: C=${digest(conversationId)} winner=${winner} loser=${loser} admission=${ADMISSION_CLOCK} providerInvocations=0`,
  );
}

/** The one line this optional entry prints about the mandatory group it does not make pass. */
function reportOptionalEntry() {
  console.log('OPTIONAL_ENTRY  single-turn-acceptance.mjs');
  console.log(
    'COVERAGE  mandatory single-turn group: nonpassing; these results cover the ordinary pre-drain concurrent-distinct-message case only — one 202, one audited 409 turn_pending, no losing M rows and an unchanged occupied turn across a restart — and the rest of the group’s matrix is unrun',
  );
  note(
    'explicit optional acceptance entry: this run covers one pre-drain turn_pending race only',
    'It is not wired into `pnpm test` or `tests/acceptance/run.mjs`, the repository’s own regression; `run.mjs` selects it as one command of the mandatory `single-turn` group, and this run still does not make that group pass. It composes no issuance lifecycle, proof seam or attached read, so it claims nothing about the same race during held proof, about an interrupted proof resumed twice, about one final reply, about the winner released exactly once, or about the losing M admitted for fresh input after that release. The mandatory single-turn group stays nonpassing until those are each run as evidence.',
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
    'the single-turn race journey completed',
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
    `\nsingle-turn acceptance: ${results.filter((ok) => ok).length}/${results.length} checks passed (optional entry; one pre-drain turn_pending race)`,
  );
  if (failed > 0) process.exitCode = 1;
}
