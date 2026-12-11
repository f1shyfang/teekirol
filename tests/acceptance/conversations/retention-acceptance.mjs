#!/usr/bin/env node
/**
 * Conversations retention acceptance: one ordinary pre-case admission across its two deadlines.
 *
 * This is an **explicit optional entry**. No root script, no `tests/acceptance/run.mjs` suite and no
 * CI gate runs it, and running it never makes the mandatory retention group pass: the group's other
 * ordinary schedules (cleanup raced with a retry or a send, a held or large candidate matrix, a
 * stale cursor or alias after retirement) are not run here. A run therefore reports this one case's
 * result only, and the mandatory group stays nonpassing until those schedules are each run as
 * evidence. This file deliberately claims nothing about them.
 *
 * What one default run proves, on one disposable migrated loopback database, with no listener, no
 * mounted route, no request header, no provider and no wall clock:
 *
 *   1. Two short sequential processes create the deterministic authorized conversation:
 *      `--step start` composes the ordinary production composition (the same `ensureCompany`, the
 *      real provisioner, a published trusted tenant guard revision and the compiled Nest DI
 *      foundation), starts one conversation at the injected clock `2030-01-01T00:00:00.000Z`, and
 *      `--step accept` is a *fresh* process on that same database that submits one fixed safe text
 *      and receives the ordinary pre-case `202` receipt. The conversation has no case, no work pass
 *      has ever run, and one occupied turn holds the admission.
 *   2. A parent process reads the application's own rows with its own PostgreSQL client (not the
 *      composition): the receipt carries its exact-text witness, the decision's sanitized checkpoint,
 *      the replay fingerprints that decision originated, the occupied turn and the intake decision.
 *      A separate, distinct legacy guard checkpoint and its decision — not this admission's — are
 *      arranged synthetically and read back as the untouched control row.
 *   3. `--step replay` at one millisecond before the 24-hour deadline replays the exact admission
 *      body (`202`, the same receipt) and performs the bodyless retry (`202`, the same receipt,
 *      the kid re-bound): before the deadline an admission is still recoverable.
 *   4. `--step dispose` at exactly the 24-hour deadline `2030-01-02T00:00:00.000Z` runs the
 *      ordinary `composition.runMaintenance()` cadence, whose Conversations retention pass spends
 *      the admission: the witness material and the checkpoint pointer are cleared, the one
 *      checkpoint row is deleted, the fingerprints of that decision's intake stage are deleted, and
 *      the occupied turn is released. The receipt's spent identity, admission order, decision,
 *      disposition and scoped inbound reference survive, as does the intake decision itself. The
 *      same process then makes the bodyless retry, which now answers the ordinary
 *      `409 replay_unavailable`, while the conversation is still readable because it is not retired.
 *   5. `--step restart` is a fresh process at the same deadline: the retention pass finds no
 *      candidate, writes nothing, and no durable fact changes. Restart idempotence is the equality
 *      of the parent's own before/after readback, not the process's report alone.
 *   6. `--step retire` at exactly the 30-day deadline `2030-01-31T00:00:00.000Z` retires the
 *      conversation once: the retired conversation answers `404 not_found` to the State, the page
 *      and the bodyless retry, and the retained start key answers `409 replay_unavailable` instead
 *      of recreating a conversation. No row of the conversation is deleted: the spent receipt, its
 *      decision, the receipt authority history, the owner, the start key and the legacy guard row
 *      all remain, and the company still holds exactly one conversation.
 *
 * Every child process is short-lived, is given an explicit environment (never this process's
 * environment), composes the compiled foundation from `apps/api/dist`, and receives only the
 * injected clock and the opaque conversation id the parent passes along. No text, credential, DSN,
 * key, token or row value is printed: reports carry counts, enum members, booleans, instants and
 * short digests of opaque identities only.
 *
 * Setup, with the repository's existing scripts, on a disposable loopback database:
 *
 *   pnpm build                                     # built API artifacts this driver loads
 *   export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_retention
 *   pnpm db:migrate:deploy                         # explicit migration of that database
 *
 * Run it — no root script wraps this driver, so these are the whole command lines:
 *
 *   node --check tests/acceptance/conversations/retention-acceptance.mjs   # syntax only
 *
 *   node tests/acceptance/conversations/retention-acceptance.mjs
 *
 * Exit `0` means every assertion passed, `1` means one failed (including a database that is not
 * empty for this company), `2` means a precondition is missing (a build artifact, a loopback DSN).
 * The database is never created, migrated or dropped here; the operator names one that is already
 * migrated and disposable.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  console.error(`retention acceptance: ${message}`);
  process.exit(2);
};

// ---------------------------------------------------------------------------------- artifacts

/**
 * The compiled artifacts both roles load: the composition, its Nest module, the fixture config, the
 * foundation, the production provisioner, the shared loopback database rule, and the guardrails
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

/** The shared loopback rule decides the connection before anything opens one. */
const { checkLoopbackDatabaseUrl } = apiRequire('./dist/conversations/database-url.js');
const loopback = checkLoopbackDatabaseUrl(process.env.DATABASE_URL ?? '');
if (!loopback.ok) fatal(loopback.issue);
const DATABASE_URL = loopback.url;

// ----------------------------------------------------------------------------------- fixtures

/**
 * One synthetic tenant, identical to the admission smoke and the other Conversations drivers.
 *
 * Every value is a literal or derived from one: nothing is read from the caller's environment
 * except the explicit database DSN.
 */
const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const ENDPOINT = 'local.fixture.v1';
const PRINCIPAL_ID = '6d2a4c3e-1f10-4b22-8333-944455566677';
const KID_ID = '7e3b5d4f-2a21-4c33-8444-a55566677788';
const START_KEY = '11111111-1111-4111-8111-111111111111';
const CLIENT_MESSAGE_ID = '22222222-2222-4222-8222-222222222222';
/** The smoke's own `standard` safe text: fixed here, never supplied as an argument. */
const MESSAGE_TEXT = 'Synthetic smoke message: I would like to move my appointment.';
/** The three scopes an admission and its bodyless retry need: no proof scope is installed. */
const SCOPES = ['conversations:start', 'conversations:send', 'conversations:read'];
const SUBJECT = 'synthetic-subject-0001';
const OPERATOR_ACTOR_ID = 'eeeeeeee-0000-4000-8000-000000000001';
const AI_ORIGIN = 'http://127.0.0.1:18000';

/** The admission instant every creating process resolves; no wall clock is consulted. */
const ADMISSION_CLOCK = '2030-01-01T00:00:00.000Z';
const REPLAY_MS = 24 * 60 * 60 * 1_000;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
const at = (offsetMs) => new Date(Date.parse(ADMISSION_CLOCK) + offsetMs).toISOString();
/** One millisecond before the receipt's recovery window closes. */
const BEFORE_REPLAY_CLOCK = at(REPLAY_MS - 1);
/** Exactly the 24-hour replay deadline the admission itself recorded. */
const REPLAY_DEADLINE = at(REPLAY_MS);
/** Exactly the conversation's 30-day retirement deadline. */
const RETIREMENT_DEADLINE = at(RETENTION_MS);

/**
 * The distinct legacy guard row this run arranges synthetically: one inbox checkpoint and the
 * decision that authorized it, neither cited by any receipt of this admission and never written by
 * the composition. It is the control the retention pass must leave exactly as it stands.
 */
const LEGACY_DECISION_ID = 'a1a1a1a1-1111-4111-8111-111111111111';
const LEGACY_CHECKPOINT_ID = 'b2b2b2b2-2222-4222-8222-222222222222';
const LEGACY_LOGICAL_REQUEST_ID = 'c3c3c3c3-3333-4333-8333-333333333333';
const LEGACY_DELIVERY_REF = 'legacy-synthetic-inbox-0001';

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

/**
 * One explicit, local, synthetic environment: nothing is inherited from the caller's shell.
 *
 * The only values taken from this process are the checked DSN and the child's own private fixture
 * directory. The provisioning manifest is named only by the child that provisions.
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

/** The six ordinary steps this file also serves as its own children. Each one is one process. */
const STEPS = ['start', 'accept', 'replay', 'dispose', 'restart', 'retire'];
const argv = process.argv.slice(2);
const stepIndex = argv.indexOf('--step');
const STEP = stepIndex === -1 ? null : argv[stepIndex + 1];
const isChild = STEP !== null;
if (isChild && !STEPS.includes(STEP)) {
  fatal(`--step must name one of ${STEPS.join(', ')}.`);
}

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
  return mkdtempSync(join(tmpdir(), 'teekirol-conversations-retention-'));
}

/**
 * Compose the ordinary production composition on one injected instant.
 *
 * It is the same `createConciergeComposition` the API boots, with `recoveryIntervalMs: 0` so no
 * timer can make a pass, and one fixed clock every service below reads. The fixture directory is
 * this process's own, so any local fixture effect would be this run's and an absent one proves
 * none was made.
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

/** The bounded facts of one State answer: enum members, booleans and the public instant only. */
function stateReport(outcome) {
  const report = compactOutcome(outcome);
  if (report.ok === true && outcome.kind === 'state') {
    report.access = outcome.state.access;
    report.verificationState = outcome.state.verificationState;
    report.conversationMatches = outcome.state.conversationId === childConversationId();
    report.challengePresent = outcome.state.challenge !== null;
    report.retrySubmissionPresent = outcome.state.retrySubmissionId !== null;
    report.handoffPresent = outcome.state.handoff !== null;
  }
  return report;
}

/** The bounded facts of one Page answer: the page size, never its text. */
function pageReport(outcome) {
  const report = compactOutcome(outcome);
  if (report.ok === true && outcome.kind === 'page') {
    report.count = outcome.page.messages.length;
    report.nextCursorPresent = outcome.page.nextCursor !== null;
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
 * `--step start`: provision, publish the trusted tenant revision, and start one conversation.
 *
 * The composition boots first, so its own `ensureCompany` writes the Company prerequisite in an
 * empty migrated database. The production provisioner then installs the protected local manifest,
 * the tenant Guardrails revision is published, and the compiled foundation starts one conversation
 * on the injected instant.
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
      `RETENTION_REPORT ${JSON.stringify({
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
 * `--step accept`: a fresh process submits the fixed safe text to the conversation it is handed.
 *
 * It composes the same foundation at the same instant; the conversation, owner, credential and
 * guard revision are durable rows the start process already committed, so nothing is provisioned
 * twice and no pass runs.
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
    const state = await resolved.foundation.read.readState({
      authorization: AUTHORIZATION,
      subject: SUBJECT,
      conversationId,
    });
    console.log(
      `RETENTION_REPORT ${JSON.stringify({
        step: 'accept',
        clock,
        accepted: compactOutcome(accepted),
        state: stateReport(state),
      })}`,
    );
  } finally {
    await closeComposed({ app, composition });
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}

/**
 * `--step replay`: the exact admission body and the bodyless retry, one millisecond before the
 * 24-hour deadline. Both must answer the recorded receipt, and the retry binds the kid.
 */
async function runReplayChild() {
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
    const replayed = await resolved.foundation.send.send({
      authorization: AUTHORIZATION,
      subject: SUBJECT,
      conversationId,
      clientMessageId: CLIENT_MESSAGE_ID,
      text: MESSAGE_TEXT,
    });
    const retried = await resolved.foundation.send.retry({
      authorization: AUTHORIZATION,
      subject: SUBJECT,
      conversationId,
      clientMessageId: CLIENT_MESSAGE_ID,
    });
    const state = await resolved.foundation.read.readState({
      authorization: AUTHORIZATION,
      subject: SUBJECT,
      conversationId,
    });
    console.log(
      `RETENTION_REPORT ${JSON.stringify({
        step: 'replay',
        clock,
        replayed: compactOutcome(replayed),
        retried: compactOutcome(retried),
        state: stateReport(state),
      })}`,
    );
  } finally {
    await closeComposed({ app, composition });
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}

/**
 * `--step dispose` / `--step restart`: one ordinary maintenance cadence at the 24-hour deadline.
 *
 * The cadence runs the retention pass ahead of the work drain, exactly as production does. The
 * dispose process then makes the spent retry; the restart process must find nothing left to do.
 */
async function runMaintenanceChild(step) {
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
    const retried = await resolved.foundation.send.retry({
      authorization: AUTHORIZATION,
      subject: SUBJECT,
      conversationId,
      clientMessageId: CLIENT_MESSAGE_ID,
    });
    const state = await resolved.foundation.read.readState({
      authorization: AUTHORIZATION,
      subject: SUBJECT,
      conversationId,
    });
    console.log(
      `RETENTION_REPORT ${JSON.stringify({
        step,
        clock,
        errors: maintenance.errors.length,
        retention: retentionReport(maintenance.conversationsRetention),
        work: workReport(maintenance.conversations),
        retried: compactOutcome(retried),
        state: stateReport(state),
      })}`,
    );
  } finally {
    await closeComposed({ app, composition });
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}

/**
 * `--step retire`: one ordinary maintenance cadence at the 30-day deadline, then the whole
 * post-retirement surface: the State, the page, the bodyless retry and the retained start key.
 */
async function runRetireChild() {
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
    const page = await resolved.foundation.read.readMessages({
      authorization: AUTHORIZATION,
      subject: SUBJECT,
      conversationId,
    });
    const retried = await resolved.foundation.send.retry({
      authorization: AUTHORIZATION,
      subject: SUBJECT,
      conversationId,
      clientMessageId: CLIENT_MESSAGE_ID,
    });
    const restarted = await resolved.foundation.start.start({
      authorization: AUTHORIZATION,
      subject: SUBJECT,
      idempotencyKey: START_KEY,
    });
    console.log(
      `RETENTION_REPORT ${JSON.stringify({
        step: 'retire',
        clock,
        errors: maintenance.errors.length,
        retention: retentionReport(maintenance.conversationsRetention),
        work: workReport(maintenance.conversations),
        state: stateReport(state),
        page: pageReport(page),
        retried: compactOutcome(retried),
        restarted: compactOutcome(restarted),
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
    case 'accept':
      return runAcceptChild();
    case 'replay':
      return runReplayChild();
    case 'dispose':
    case 'restart':
      return runMaintenanceChild(STEP);
    case 'retire':
      return runRetireChild();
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
 * The environment is rebuilt for every child: `PATH`, the one checked DSN, that child's fixed
 * clock, its own explicit `TMPDIR` and — after the first step — the opaque conversation id. No
 * other variable of this process is inherited. The child's report line is parsed; anything else it
 * printed is shown, bounded and redacted, only when it failed.
 */
function runStep(step, clock, conversationId = null) {
  const env = {
    PATH: process.env.PATH ?? '',
    DATABASE_URL,
    WORKER_CLOCK: clock,
    TMPDIR: tmpdir(),
  };
  if (conversationId !== null) env.WORKER_CONVERSATION_ID = conversationId;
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
    .find((entry) => entry.startsWith('RETENTION_REPORT '));
  if (line === undefined) return { ok: false, report: null, output: 'the child printed no report' };
  return { ok: true, report: JSON.parse(line.slice('RETENTION_REPORT '.length)), output: '' };
}

// ---------------------------------------------------------------- parent: independent readback

/**
 * The durable facts, read with this driver's own PostgreSQL client rather than the composition.
 *
 * `known` carries the admission's checkpoint, decision and logical request identities in this
 * process's memory only, so a later read can count the checkpoint's row and the fingerprints that
 * decision originated after the receipt pointer has been cleared. No identity is printed: every
 * field below is a count, an enum member, a boolean, an instant or a short digest.
 */
async function readDurableFacts(known = {}) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: DATABASE_URL });
  try {
    const conversations = await prisma.conversation.findMany({ where: { companyId: COMPANY_ID } });
    const conversation = conversations[0] ?? null;
    const receipts = await prisma.conversationReceipt.findMany({ where: { companyId: COMPANY_ID } });
    const receipt = receipts[0] ?? null;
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
    const facts = {
      conversationCount: conversations.length,
      conversation:
        conversation === null
          ? null
          : {
              caseIdPresent: conversation.caseId !== null,
              retiredAt: conversation.retiredAt === null ? null : conversation.retiredAt.toISOString(),
              retireAt: conversation.retireAt.toISOString(),
              createdAt: conversation.createdAt.toISOString(),
              retentionMs: conversation.retireAt.getTime() - conversation.createdAt.getTime(),
              startKeyMatches: conversation.startKey === START_KEY,
              admissionCounter: conversation.admissionCounter.toString(),
            },
      receiptCount: receipts.length,
      receipt:
        receipt === null
          ? null
          : {
              state: receipt.state,
              disposedAt: receipt.disposedAt === null ? null : receipt.disposedAt.toISOString(),
              replayExpiresAt:
                receipt.replayExpiresAt === null ? null : receipt.replayExpiresAt.toISOString(),
              messageIdDigest: receipt.messageId === null ? null : digest(receipt.messageId),
              inboundRefDigest: receipt.inboundRef === null ? null : digest(receipt.inboundRef),
              admissionOrdinal: receipt.admissionOrdinal === null ? null : receipt.admissionOrdinal.toString(),
              admittingKidIdMatches: receipt.admittingKidId === KID_ID,
              eligibleKidIdPresent: receipt.eligibleKidId !== null,
              witnessDigestPresent: receipt.witnessDigest !== null,
              witnessKeyVersionPresent: receipt.witnessKeyVersion !== null,
              witnessExpiresAt:
                receipt.witnessExpiresAt === null ? null : receipt.witnessExpiresAt.toISOString(),
              checkpointIdPresent: receipt.checkpointId !== null,
              decisionIdPresent: receipt.decisionId !== null,
            },
      checkpointRows,
      intakeDecisionRows:
        decision === null
          ? null
          : await prisma.guardDecisionRecord.count({
              where: { companyId: COMPANY_ID, decisionId: decision.decisionId },
            }),
      intakeFingerprintRows: fingerprintRows,
      turnCount: await prisma.conversationTurn.count({ where: { companyId: COMPANY_ID } }),
      receiptAuthorityCount: await prisma.conversationReceiptAuthority.count({
        where: { companyId: COMPANY_ID },
      }),
      caseCount: await prisma.serviceCase.count({ where: { companyId: COMPANY_ID } }),
      caseMessageCount: await prisma.caseMessage.count({ where: { companyId: COMPANY_ID } }),
      legacyDecisionRows: await prisma.guardDecisionRecord.count({
        where: { companyId: COMPANY_ID, decisionId: LEGACY_DECISION_ID },
      }),
      legacyCheckpointRows: await prisma.guardInboxCheckpoint.count({
        where: { companyId: COMPANY_ID, checkpointId: LEGACY_CHECKPOINT_ID },
      }),
    };
    return { facts, resolved };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/** The empty predecessor: no conversation, receipt, case or operation of this company. */
async function readCompanyCounts() {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: DATABASE_URL });
  try {
    return {
      conversations: await prisma.conversation.count({ where: { companyId: COMPANY_ID } }),
      receipts: await prisma.conversationReceipt.count({ where: { companyId: COMPANY_ID } }),
      cases: await prisma.serviceCase.count({ where: { companyId: COMPANY_ID } }),
      turns: await prisma.conversationTurn.count({ where: { companyId: COMPANY_ID } }),
      operations: await prisma.operation.count({ where: { companyId: COMPANY_ID } }),
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/**
 * Arrange the distinct legacy guard row: one intake decision and one inbox checkpoint of this
 * company that no receipt cites and the composition never writes.
 *
 * It is the control for the retention pass's exact deletion: the pass names one checkpoint by its
 * own identity and bindings, so this row must be exactly as it stands after both deadlines. Only
 * bounded synthetic values are written, in a database the operator named as disposable.
 */
async function arrangeLegacyGuardRow(guardRevision) {
  if (!Number.isInteger(guardRevision)) {
    throw new Error('the legacy guard row needs the published revision number');
  }
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: DATABASE_URL });
  const occurredAt = new Date(ADMISSION_CLOCK);
  try {
    await prisma.guardDecisionRecord.create({
      data: {
        decisionId: LEGACY_DECISION_ID,
        companyId: COMPANY_ID,
        logicalRequestId: LEGACY_LOGICAL_REQUEST_ID,
        evaluationSequence: 1,
        stage: 'intake',
        direction: 'inbound',
        channel: 'web_chat',
        actorKind: 'customer',
        settingsRevision: guardRevision,
        rulesetRelease: 'synthetic-acceptance',
        outcome: 'allow',
        // The ledger's own bounds: a decision names at least one reason and one checked rule, and
        // `matchCounts` is the bounded array (empty here), never a free-form object.
        reasonCodes: ['allowed'],
        checkedRules: ['allowed'],
        matchCounts: [],
        occurredAt,
      },
    });
    await prisma.guardInboxCheckpoint.create({
      data: {
        checkpointId: LEGACY_CHECKPOINT_ID,
        companyId: COMPANY_ID,
        logicalRequestId: LEGACY_LOGICAL_REQUEST_ID,
        channel: 'web_chat',
        deliveryRef: LEGACY_DELIVERY_REF,
        settingsRevision: guardRevision,
        decisionId: LEGACY_DECISION_ID,
        fields: { text: 'Synthetic legacy inbox row, outside Conversations.' },
        bindingDigest: createHash('sha256')
          .update('teekirol/synthetic/conversations/legacy-inbox/v1')
          .digest('hex'),
        createdAt: occurredAt,
      },
    });
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------- parent

/** Structural equality of two bounded readbacks: the restart and retirement comparisons. */
function sameFacts(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** The retention summary a 24-hour disposal of one pre-case admission must report. */
const DISPOSAL_SUMMARY = Object.freeze({
  scannedReplay: 1,
  spent: 1,
  released: 1,
  withheld: 0,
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

/** The retention summary the 30-day retirement must report, with the disposal already done. */
const RETIREMENT_SUMMARY = Object.freeze({
  scannedReplay: 0,
  spent: 0,
  released: 0,
  withheld: 0,
  deferred: 0,
  replayed: 0,
  paused: 0,
  scannedRetirements: 1,
  retired: 1,
  retirementsReplayed: 0,
  retirementsPaused: 0,
});

const sameSummary = (actual, expected) =>
  actual !== null && sameFacts(actual, expected);

/** The work pass of every maintenance step must have nothing to do: no case was ever bound. */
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

/** A refusal's exact typed identity, as the service answers it. */
const refusedWith = (outcome, code, reason) =>
  outcome !== null &&
  outcome.ok === false &&
  outcome.code === code &&
  outcome.reason === reason;

async function drive() {
  // The predecessor: a fresh migrated database holds nothing of this company, so the first
  // admission below is the first write of its kind.
  const empty = await readCompanyCounts();
  check(
    'the migrated database is empty for this company before the first step: no conversation, receipt, case, turn or operation',
    empty.conversations === 0 &&
      empty.receipts === 0 &&
      empty.cases === 0 &&
      empty.turns === 0 &&
      empty.operations === 0,
    JSON.stringify(empty),
  );
  if (empty.conversations !== 0) return;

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

  const admitted = await readDurableFacts();
  let known = admitted.resolved;
  check(
    'the independent readback finds one unretired, still unadmitted pre-case conversation: no receipt, its start key, admission counter zero and a retirement deadline exactly 30 days after creation',
    admitted.facts.conversationCount === 1 &&
      admitted.facts.receiptCount === 0 &&
      admitted.facts.conversation?.caseIdPresent === false &&
      admitted.facts.conversation?.retiredAt === null &&
      admitted.facts.conversation?.createdAt === ADMISSION_CLOCK &&
      admitted.facts.conversation?.retireAt === RETIREMENT_DEADLINE &&
      admitted.facts.conversation?.retentionMs === RETENTION_MS &&
      admitted.facts.conversation?.startKeyMatches === true &&
      admitted.facts.conversation?.admissionCounter === '0',
    JSON.stringify(admitted.facts),
  );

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
  check(
    'the pre-case State is the contract own empty, unverified answer and the page is empty',
    accepted.report.state?.ok === true &&
      accepted.report.state?.status === 200 &&
      accepted.report.state?.access === 'empty' &&
      accepted.report.state?.verificationState === 'none' &&
      accepted.report.state?.conversationMatches === true &&
      accepted.report.state?.challengePresent === false &&
      accepted.report.state?.retrySubmissionPresent === false &&
      accepted.report.state?.handoffPresent === false,
    JSON.stringify(accepted.report.state),
  );

  const admittedNow = await readDurableFacts(known);
  known = admittedNow.resolved;
  const admissionSnapshot = admittedNow.facts;
  check(
    'the receipt carries its exact-text witness, its deadline, its sanitized checkpoint, its decision and the occupied turn, and no case exists',
    admissionSnapshot.receiptCount === 1 &&
      admissionSnapshot.receipt?.state === 'accepted' &&
      admissionSnapshot.receipt?.disposedAt === null &&
      admissionSnapshot.receipt?.replayExpiresAt === REPLAY_DEADLINE &&
      admissionSnapshot.receipt?.messageIdDigest !== null &&
      admissionSnapshot.receipt?.inboundRefDigest !== null &&
      admissionSnapshot.receipt?.admissionOrdinal === '1' &&
      admissionSnapshot.receipt?.admittingKidIdMatches === true &&
      admissionSnapshot.receipt?.eligibleKidIdPresent === false &&
      admissionSnapshot.receipt?.witnessDigestPresent === true &&
      admissionSnapshot.receipt?.witnessKeyVersionPresent === true &&
      admissionSnapshot.receipt?.witnessExpiresAt === REPLAY_DEADLINE &&
      admissionSnapshot.receipt?.checkpointIdPresent === true &&
      admissionSnapshot.receipt?.decisionIdPresent === true &&
      admissionSnapshot.checkpointRows === 1 &&
      admissionSnapshot.intakeDecisionRows === 1 &&
      admissionSnapshot.intakeFingerprintRows !== null &&
      admissionSnapshot.intakeFingerprintRows >= 1 &&
      admissionSnapshot.turnCount === 1 &&
      admissionSnapshot.receiptAuthorityCount === 0 &&
      admissionSnapshot.caseCount === 0 &&
      admissionSnapshot.caseMessageCount === 0,
    JSON.stringify(admissionSnapshot),
  );

  // 2. The distinct legacy guard row, and the readback that sees it beside the admission.
  await arrangeLegacyGuardRow(started.report.guardRevision);
  const withLegacy = await readDurableFacts(known);
  known = withLegacy.resolved;
  const beforeReplay = withLegacy.facts;
  check(
    'the distinct legacy guard checkpoint and its decision are present, and this admission still holds its witness, checkpoint, fingerprints and turn',
    beforeReplay.legacyDecisionRows === 1 &&
      beforeReplay.legacyCheckpointRows === 1 &&
      sameFacts(beforeReplay.receipt, admissionSnapshot.receipt) &&
      sameFacts(beforeReplay.intakeFingerprintRows, admissionSnapshot.intakeFingerprintRows) &&
      beforeReplay.turnCount === 1,
    JSON.stringify(beforeReplay),
  );

  // 3. Before the deadline: the exact admission replay and the bodyless retry both answer the receipt.
  const replayed = runStep('replay', BEFORE_REPLAY_CLOCK, conversationId);
  check('the replay process completed and reported its step', replayed.ok, replayed.output);
  if (!replayed.ok) return;
  const replayOutcome = replayed.report.replayed;
  const retryOutcome = replayed.report.retried;
  check(
    'one millisecond before the 24-hour deadline the exact admission body replays the recorded 202 receipt, unchanged',
    replayed.report.clock === BEFORE_REPLAY_CLOCK &&
      replayOutcome?.ok === true &&
      replayOutcome.status === 202 &&
      replayOutcome.receipt?.conversationId === conversationId &&
      replayOutcome.receipt?.clientMessageId === CLIENT_MESSAGE_ID &&
      replayOutcome.receipt?.messageIdDigest === admissionSnapshot.receipt?.messageIdDigest &&
      replayOutcome.receipt?.acceptedAt === ADMISSION_CLOCK &&
      replayOutcome.receipt?.status === 'accepted',
    JSON.stringify(replayOutcome),
  );
  check(
    'the bodyless retry before the deadline answers the same receipt and binds the kid, and the pre-case State is unchanged',
    retryOutcome?.ok === true &&
      retryOutcome.status === 202 &&
      retryOutcome.receipt?.messageIdDigest === admissionSnapshot.receipt?.messageIdDigest &&
      retryOutcome.receipt?.acceptedAt === ADMISSION_CLOCK &&
      replayed.report.state?.ok === true &&
      replayed.report.state?.status === 200 &&
      replayed.report.state?.access === 'empty',
    JSON.stringify({ retried: retryOutcome, state: replayed.report.state }),
  );

  const beforeDeadline = await readDurableFacts(known);
  known = beforeDeadline.resolved;
  const stillRecoverable = beforeDeadline.facts;
  check(
    'the readback before the deadline is unchanged except for the retry authority: the receipt is still accepted, the checkpoint, fingerprints and turn still stand',
    stillRecoverable.receipt?.state === 'accepted' &&
      stillRecoverable.receipt?.disposedAt === null &&
      stillRecoverable.receipt?.checkpointIdPresent === true &&
      stillRecoverable.receipt?.eligibleKidIdPresent === true &&
      stillRecoverable.checkpointRows === 1 &&
      stillRecoverable.intakeFingerprintRows === admissionSnapshot.intakeFingerprintRows &&
      stillRecoverable.turnCount === 1 &&
      stillRecoverable.receiptAuthorityCount === 1 &&
      sameFacts(stillRecoverable.receipt?.messageIdDigest, admissionSnapshot.receipt?.messageIdDigest) &&
      sameFacts(stillRecoverable.receipt?.replayExpiresAt, admissionSnapshot.receipt?.replayExpiresAt) &&
      stillRecoverable.legacyDecisionRows === 1 &&
      stillRecoverable.legacyCheckpointRows === 1,
    JSON.stringify(stillRecoverable),
  );

  // 4. At the deadline: one ordinary maintenance cadence spends the admission physically.
  const disposed = runStep('dispose', REPLAY_DEADLINE, conversationId);
  check('the disposal process completed and reported its step', disposed.ok, disposed.output);
  if (!disposed.ok) return;
  check(
    'the ordinary maintenance cadence at exactly the 24-hour deadline spent one pre-case admission and released its turn without withholding a challenge, and reported no error',
    disposed.report.clock === REPLAY_DEADLINE &&
      disposed.report.errors === 0 &&
      sameSummary(disposed.report.retention, DISPOSAL_SUMMARY) &&
      idleWork(disposed.report.work),
    JSON.stringify({ retention: disposed.report.retention, work: disposed.report.work }),
  );
  check(
    'the spent retry now answers the ordinary 409 replay_unavailable while the unretired conversation still answers its pre-case State',
    refusedWith(disposed.report.retried, 'replay_unavailable', 'witness_unavailable') &&
      disposed.report.retried?.status === 409 &&
      disposed.report.state?.ok === true &&
      disposed.report.state?.status === 200 &&
      disposed.report.state?.access === 'empty',
    JSON.stringify({ retried: disposed.report.retried, state: disposed.report.state }),
  );

  const afterDisposalRead = await readDurableFacts(known);
  known = afterDisposalRead.resolved;
  const afterDisposal = afterDisposalRead.facts;
  check(
    'the independent readback after disposal proves the physical cleanup: the checkpoint row and its fingerprints are gone, the turn is released, and the witness, checkpoint pointer and retry binding are cleared',
    afterDisposal.receipt?.state === 'spent' &&
      afterDisposal.receipt?.disposedAt === REPLAY_DEADLINE &&
      afterDisposal.receipt?.checkpointIdPresent === false &&
      afterDisposal.receipt?.eligibleKidIdPresent === false &&
      afterDisposal.receipt?.witnessDigestPresent === false &&
      afterDisposal.receipt?.witnessKeyVersionPresent === false &&
      afterDisposal.receipt?.witnessExpiresAt === null &&
      afterDisposal.checkpointRows === 0 &&
      afterDisposal.intakeFingerprintRows === 0 &&
      afterDisposal.turnCount === 0,
    JSON.stringify(afterDisposal),
  );
  check(
    'the independent readback proves the history survived: the spent receipt keeps its identity, order, decision, disposition and scoped inbound reference, the decision and retry authority remain, and the unretired conversation is unchanged',
    afterDisposal.receiptCount === 1 &&
      sameFacts(afterDisposal.receipt?.messageIdDigest, admissionSnapshot.receipt?.messageIdDigest) &&
      sameFacts(afterDisposal.receipt?.inboundRefDigest, admissionSnapshot.receipt?.inboundRefDigest) &&
      sameFacts(afterDisposal.receipt?.replayExpiresAt, admissionSnapshot.receipt?.replayExpiresAt) &&
      afterDisposal.receipt?.admissionOrdinal === '1' &&
      afterDisposal.receipt?.admittingKidIdMatches === true &&
      afterDisposal.receipt?.decisionIdPresent === true &&
      afterDisposal.intakeDecisionRows === 1 &&
      afterDisposal.receiptAuthorityCount === 1 &&
      afterDisposal.conversationCount === 1 &&
      afterDisposal.conversation?.caseIdPresent === false &&
      afterDisposal.conversation?.retiredAt === null &&
      afterDisposal.conversation?.startKeyMatches === true &&
      afterDisposal.conversation?.admissionCounter === '1' &&
      afterDisposal.caseCount === 0 &&
      afterDisposal.caseMessageCount === 0,
    JSON.stringify(afterDisposal),
  );
  check(
    'the distinct legacy guard checkpoint and its decision are exactly as they stood before the disposal',
    afterDisposal.legacyDecisionRows === 1 && afterDisposal.legacyCheckpointRows === 1,
    JSON.stringify({
      legacyDecisionRows: afterDisposal.legacyDecisionRows,
      legacyCheckpointRows: afterDisposal.legacyCheckpointRows,
    }),
  );

  // 5. A fresh process at the same deadline: a restarted pass writes nothing.
  const restarted = runStep('restart', REPLAY_DEADLINE, conversationId);
  check('the restart process completed and reported its step', restarted.ok, restarted.output);
  if (!restarted.ok) return;
  check(
    'a freshly restarted maintenance process at the same deadline finds no candidate, reports only zeroes and no error, and the spent retry stays unavailable',
    restarted.report.clock === REPLAY_DEADLINE &&
      restarted.report.errors === 0 &&
      sameSummary(restarted.report.retention, IDLE_SUMMARY) &&
      idleWork(restarted.report.work) &&
      refusedWith(restarted.report.retried, 'replay_unavailable', 'witness_unavailable') &&
      restarted.report.state?.status === 200,
    JSON.stringify({ retention: restarted.report.retention, retried: restarted.report.retried }),
  );
  const afterRestartRead = await readDurableFacts(known);
  known = afterRestartRead.resolved;
  const afterRestart = afterRestartRead.facts;
  check(
    'the independent readback after the restart is identical to the one after the disposal: restart idempotence is the equality of every durable fact',
    sameFacts(afterRestart, afterDisposal),
    JSON.stringify(afterRestart),
  );

  // 6. At the 30-day deadline: one retirement, and the closed conversation refuses the whole surface.
  const retired = runStep('retire', RETIREMENT_DEADLINE, conversationId);
  check('the retirement process completed and reported its step', retired.ok, retired.output);
  if (!retired.ok) return;
  check(
    'the ordinary maintenance cadence at exactly the 30-day deadline retired one conversation once, with the disposal no longer a candidate, and reported no error',
    retired.report.clock === RETIREMENT_DEADLINE &&
      retired.report.errors === 0 &&
      sameSummary(retired.report.retention, RETIREMENT_SUMMARY) &&
      idleWork(retired.report.work),
    JSON.stringify({ retention: retired.report.retention, work: retired.report.work }),
  );
  check(
    'the retired conversation answers 404 not_found to the State, the page and the bodyless retry, and its retained start key answers 409 replay_unavailable instead of recreating a conversation',
    refusedWith(retired.report.state, 'not_found', 'conversation_not_found') &&
      retired.report.state?.status === 404 &&
      refusedWith(retired.report.page, 'not_found', 'conversation_not_found') &&
      retired.report.page?.status === 404 &&
      refusedWith(retired.report.retried, 'not_found', 'conversation_not_found') &&
      retired.report.retried?.status === 404 &&
      refusedWith(retired.report.restarted, 'replay_unavailable', 'retired_start_key') &&
      retired.report.restarted?.status === 409,
    JSON.stringify({
      state: retired.report.state,
      page: retired.report.page,
      retried: retired.report.retried,
      restarted: retired.report.restarted,
    }),
  );

  const afterRetirementRead = await readDurableFacts(known);
  known = afterRetirementRead.resolved;
  const afterRetirement = afterRetirementRead.facts;
  check(
    'the independent readback after retirement finds exactly one retired conversation, its start key and 30-day deadline intact, and the spent receipt and its history untouched',
    afterRetirement.conversationCount === 1 &&
      afterRetirement.conversation?.retiredAt === RETIREMENT_DEADLINE &&
      afterRetirement.conversation?.retireAt === RETIREMENT_DEADLINE &&
      afterRetirement.conversation?.createdAt === ADMISSION_CLOCK &&
      afterRetirement.conversation?.startKeyMatches === true &&
      afterRetirement.conversation?.caseIdPresent === false &&
      afterRetirement.conversation?.admissionCounter === '1' &&
      afterRetirement.receiptCount === 1 &&
      afterRetirement.receipt?.state === 'spent' &&
      afterRetirement.receipt?.disposedAt === REPLAY_DEADLINE &&
      sameFacts(afterRetirement.receipt?.messageIdDigest, afterDisposal.receipt?.messageIdDigest) &&
      afterRetirement.turnCount === 0 &&
      afterRetirement.checkpointRows === 0 &&
      afterRetirement.intakeDecisionRows === 1 &&
      afterRetirement.receiptAuthorityCount === 1,
    JSON.stringify(afterRetirement),
  );
  check(
    'retirement deleted no row and touched nothing distinct: the legacy guard checkpoint and its decision remain, and no case, message or new conversation appeared',
    afterRetirement.legacyDecisionRows === 1 &&
      afterRetirement.legacyCheckpointRows === 1 &&
      afterRetirement.caseCount === 0 &&
      afterRetirement.caseMessageCount === 0,
    JSON.stringify({
      legacyDecisionRows: afterRetirement.legacyDecisionRows,
      legacyCheckpointRows: afterRetirement.legacyCheckpointRows,
    }),
  );

  console.log(
    `\nretention journey: C=${digest(conversationId)} admission=${ADMISSION_CLOCK} replayBefore=${BEFORE_REPLAY_CLOCK} disposal=${REPLAY_DEADLINE} retirement=${RETIREMENT_DEADLINE}`,
  );
}

/** The one line this optional entry prints about the mandatory group it does not make pass. */
function reportOptionalEntry() {
  console.log('OPTIONAL_ENTRY  retention-acceptance.mjs');
  console.log(
    'COVERAGE  mandatory retention group: nonpassing; these results cover one ordinary pre-case journey only, and the other ordinary retention schedules are unrun',
  );
  note(
    'explicit optional acceptance entry: this run covers one ordinary pre-case admission journey only',
    'It is not wired into `pnpm test`, `tests/acceptance/run.mjs` or any CI gate. The mandatory retention group remains nonpassing while its other ordinary schedules are unrun (cleanup raced with a retry or a send, a held or large candidate matrix, and stale cursor/alias behaviour after retirement). This run claims nothing about them.',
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
    'the retention journey completed',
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
    `\nretention acceptance: ${results.filter((ok) => ok).length}/${results.length} checks passed (optional entry; one pre-case journey)`,
  );
  if (failed > 0) process.exitCode = 1;
}
