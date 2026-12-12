#!/usr/bin/env node
/**
 * Conversations durable worker acceptance: ordinary processes, one already admitted database.
 *
 * This driver is application-boundary evidence for the local Conversations work pass only. It
 * starts no listener, mounts no route, mocks nothing and calls no provider. The admission itself is
 * the previous executable smoke, run as its own process on a fresh migrated database; every worker
 * run after it is a separate process of this file, on that same database, with one fixed clock.
 *
 * What one default run proves:
 *
 *   1. A fresh empty migrated database holds no company conversation and no case, so the admission
 *      below is the first write of its kind.
 *   2. The admission smoke — fixed company and `local.fixture.v1` endpoint, the real production
 *      provisioner, a published trusted guard revision and the offline-installed SDK — commits one
 *      conversation, one accepted receipt and its occupied turn, and no case: the predecessor state
 *      a durable worker has to converge from.
 *   3. The first fresh worker process composes the exact production composition with the
 *      deterministic clock `2030-01-01T00:00:00.000Z`, resolves the foundation from the standard Nest
 *      DI container, and calls the ordinary `composition.runMaintenance()` cadence, which is the only
 *      thing that opts the Conversations pass in. It reports no maintenance error and converges on one
 *      case with a proven `conversations_v1` / `read_and_handoff` origin, the admitted inbound and one
 *      prepared issuance intent; the turn stays occupied and the guard checkpoint stays pending.
 *   4. A second fresh worker process on the same database adds nothing: no candidate is scanned, no
 *      row is written, and the prepared identities are exactly the ones the first process committed.
 *   5. Independent readback — a separate PostgreSQL client, not the composition — proves the
 *      negative half: no verification record or attempt reservation, no case-linked channel identity
 *      grant, no outbound message, no operation and no local booking fixture effect.
 *
 * The documented `--no-admit --expect-expired` run is the other half, on its own database that holds
 * one admitted message no worker has processed: one ordinary worker process at exactly the admission's
 * 24-hour replay deadline `2030-01-02T00:00:00.000Z`, and readback before and after that proves the
 * original receipt, its occupied turn and its pending checkpoint are untouched and that no case,
 * message, intent or other work appeared. It is a separate run on a separate database: an already
 * prepared row is a different state and is never probed as if it were an expired one.
 *
 * Every count is either a fixed number or an opaque identifier; no path, key, token, address, text,
 * DSN or exception message is printed, and a failing child is reported only in a bounded, redacted
 * excerpt. The reviewer runs its own psql counts beside this.
 *
 * Setup, with the repository's existing scripts, on a disposable loopback database:
 *
 *   pnpm build                                     # built API artifacts this driver loads
 *   export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_worker
 *   pnpm db:migrate:deploy                         # explicit migration of that database
 *   PACK_DIR="$(mktemp -d)"; export CONSUMER_DIR="$(mktemp -d)"
 *   (cd packages/conversations && npm pack --pack-destination "$PACK_DIR")
 *   (cd "$CONSUMER_DIR" && npm init -y && npm install --offline --no-audit --no-fund \
 *      "$PACK_DIR"/teekirol-conversations-0.1.0.tgz)
 *
 * Run it — no root script wraps this driver, so these are the whole command lines:
 *
 *   node --check tests/acceptance/conversations/durable-worker-acceptance.mjs   # syntax only
 *
 *   CONVERSATIONS_OFFLINE_CONSUMER_DIR="$CONSUMER_DIR" \
 *     node tests/acceptance/conversations/durable-worker-acceptance.mjs
 *
 * Against a database that already holds one successfully admitted message (no admission step, so no
 * offline SDK is needed):
 *
 *   node tests/acceptance/conversations/durable-worker-acceptance.mjs --no-admit
 *
 * Against a second, dedicated database in that same predecessor state — one admitted but still
 * unprocessed message, no case and no prepared intent — the ordinary expired-deadline path runs one
 * real worker process at exactly the 24-hour replay deadline and asserts that nothing new appears:
 *
 *   node tests/acceptance/conversations/durable-worker-acceptance.mjs --no-admit --expect-expired
 *
 * Every child process is given an explicit environment, never this process's. A worker child gets
 * only `PATH`, `DATABASE_URL`, its `WORKER_CLOCK`, an explicit `TMPDIR` of `tmpdir()` and, when one
 * was named, `WORKER_FIXTURE_ROOT`; the admission child gets the same `PATH`, DSN and `TMPDIR` plus
 * `CONVERSATIONS_OFFLINE_CONSUMER_DIR`. No live setting is inherited. A reviewer that wants the
 * booking fixture snapshots kept for readback by a separate process points
 * `CONVERSATIONS_ACCEPTANCE_FIXTURE_ROOT` at an absolute, already existing private scratch root: each
 * child then creates one unique `teekirol-conversations-worker-*` directory inside it and keeps it,
 * the driver still prints no path, and the named root itself is never created, changed or removed. On
 * an ordinary run each child creates its own private directory under `tmpdir()` and removes it on
 * exit. The reviewer reads the actual operation and charge counts from those retained synthetic
 * snapshots independently of the counts the child reports.
 *
 * Exit `0` means every assertion passed, `1` means one failed, `2` means a precondition is missing.
 * This is one worker scenario, not the release suite: no root script runs it.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const API_DIR = join(ROOT, 'apps/api');
const apiRequire = createRequire(join(API_DIR, 'package.json'));
const SELF = fileURLToPath(import.meta.url);
const ADMISSION_SMOKE = join(ROOT, 'tests/acceptance/conversations/application-boundary-smoke.mjs');

// ------------------------------------------------------------------- reporting and failures
const results = [];
let failed = 0;

function check(name, ok, detail = '') {
  results.push(ok);
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === '' ? '' : `\n      ${detail}`}`);
}

const fatal = (message) => {
  console.error(`durable worker acceptance: ${message}`);
  process.exit(2);
};

// -------------------------------------------------------------------------------- fixtures

/**
 * The same fixed synthetic tuple the admission smoke uses, so both processes describe one tenant.
 *
 * Every value is a literal or derived from one: nothing is read from the caller's environment except
 * the explicit database DSN, the offline consumer root and the two documented flags.
 */
const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const ENDPOINT = 'local.fixture.v1';
const PRINCIPAL_ID = '6d2a4c3e-1f10-4b22-8333-944455566677';
const KID_ID = '7e3b5d4f-2a21-4c33-8444-a55566677788';
const START_KEY = '11111111-1111-4111-8111-111111111111';
const CLIENT_MESSAGE_ID = '22222222-2222-4222-8222-222222222222';
const MESSAGE_TEXT = 'Synthetic smoke message: I would like to move my appointment.';
const SCOPES = ['conversations:start', 'conversations:send', 'conversations:read'];
const SUBJECT = 'synthetic-subject-0001';
const OPERATOR_ACTOR_ID = 'eeeeeeee-0000-4000-8000-000000000001';
const AI_ORIGIN = 'http://127.0.0.1:18000';

/** The one instant every worker process reads: the admission's own clock, and no later instant. */
const WORKER_CLOCK = '2030-01-01T00:00:00.000Z';
/**
 * Exactly the admission's 24-hour replay deadline, inside the conversation's 30-day retention: the
 * instant the receipt's replay window runs out.
 */
const EXPIRED_CLOCK = '2030-01-02T00:00:00.000Z';
/** The configured challenge lifetime the prepared intent's deadline is measured from. */
const CHALLENGE_LIFETIME_MS = 900 * 1000;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const REPLAY_MS = 24 * 60 * 60 * 1000;

const keyMaterial = (label) =>
  createHash('sha256').update(`teekirol/synthetic/conversations/${label}`).digest().toString('base64url');
const secret = keyMaterial('credential-secret/v1');

/**
 * One explicit, local, synthetic environment for a child process.
 *
 * The child is given exactly this object: no variable of this process's environment is carried into
 * it beyond the database DSN the operator named, so no live setting can leak into an acceptance run.
 * The fixture directory is this child's own fresh one, private to this process until it exits unless
 * the parent named a retained root.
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
  };
}

// --------------------------------------------------------------------- preconditions and roles

/** `--worker` / `--maintenance` are the child roles; everything else is the driving parent. */
const argv = process.argv.slice(2);
const isChild = argv.includes('--worker') || argv.includes('--maintenance');
const childMode = argv.includes('--maintenance') ? 'maintenance' : 'worker';

if (!isChild) {
  apiRequire('reflect-metadata');
  const ARTIFACTS = [
    'concierge/composition.js',
    'concierge/config.js',
    'concierge/module.js',
    'conversations/config.js',
    'conversations/database-url.js',
    'conversations/foundation.js',
  ].map((artifact) => join(API_DIR, 'dist', artifact));
  for (const artifact of ARTIFACTS) {
    if (!existsSync(artifact)) fatal(`${artifact} is missing. Run \`pnpm build\` first.`);
  }
}

/**
 * The absolute scratch root a reviewer may name to keep each child's booking fixture snapshot, or
 * `null` when none was named. It has to exist already: this driver never creates, changes or removes
 * it, and it is forwarded to child roles and to nothing else.
 */
function scratchFixtureRoot() {
  const candidate = process.env.CONVERSATIONS_ACCEPTANCE_FIXTURE_ROOT?.trim() ?? '';
  if (candidate === '') return null;
  if (!isAbsolute(candidate)) {
    fatal('CONVERSATIONS_ACCEPTANCE_FIXTURE_ROOT must be an absolute path to an existing directory.');
  }
  if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
    fatal('CONVERSATIONS_ACCEPTANCE_FIXTURE_ROOT must be an existing directory.');
  }
  return candidate;
}

/**
 * Preconditions shared by both roles: the built artifacts above and the one loopback DSN. A child is
 * validated exactly like its parent, never on its own unchecked environment value.
 */
const { checkLoopbackDatabaseUrl } = apiRequire('./dist/conversations/database-url.js');
const loopback = checkLoopbackDatabaseUrl(process.env.DATABASE_URL ?? '');
if (!loopback.ok) fatal(loopback.issue);
const DATABASE_URL = loopback.url;
const FIXTURE_ROOT = isChild ? null : scratchFixtureRoot();

/**
 * This child's fixture directory, and whether the caller keeps it.
 *
 * By default it is one fresh private directory under `tmpdir()`, removed when the child exits, so the
 * snapshot only ever describes this process. When the parent named an explicit, already existing
 * absolute root, the new directory is created inside it and kept for independent readback; the named
 * root itself is never a directory this driver creates or removes.
 */
function childFixtureDir() {
  const base = process.env.WORKER_FIXTURE_ROOT?.trim() ?? '';
  if (base !== '' && isAbsolute(base) && existsSync(base) && statSync(base).isDirectory()) {
    return { dir: mkdtempSync(join(base, 'teekirol-conversations-worker-')), retain: true };
  }
  return { dir: mkdtempSync(join(tmpdir(), 'teekirol-conversations-worker-')), retain: false };
}

/**
 * One child role: compose, resolve, run one pass, report counts, close.
 *
 * The child builds its own foundation-env object from the literals above and a fresh fixture
 * directory, composes the same production composition the API boots, resolves the work processor
 * from the standard Nest DI container, and closes on every path. Its one output line is a JSON
 * report of counts and opaque identifiers.
 */
async function runChildRole() {
  apiRequire('reflect-metadata');
  const { createConciergeComposition } = apiRequire('./dist/concierge/composition.js');
  const { ConciergeModule } = apiRequire('./dist/concierge/module.js');
  const { CONVERSATION_FOUNDATION } = apiRequire('./dist/conversations/foundation.js');
  const { loadConversationFixtureConfig } = apiRequire('./dist/conversations/config.js');
  const localConfig = apiRequire('./dist/concierge/config.js');
  const { NestFactory } = apiRequire('@nestjs/core');

  const clock = process.env.WORKER_CLOCK ?? WORKER_CLOCK;
  const fixture = childFixtureDir();
  const env = fixtureEnv(DATABASE_URL, fixture.dir);
  let composition = null;
  let app = null;
  const report = { role: childMode, clock, fixture: fixture.retain ? 'retained' : 'private' };
  try {
    const config = { ...localConfig.loadConciergeConfig(env), recoveryIntervalMs: 0 };
    const conversationsConfig = loadConversationFixtureConfig(env);
    composition = await createConciergeComposition({
      config,
      conversations: conversationsConfig,
      clock: { now: () => clock },
      log: () => {},
    });
    // The standard module registration the API boots, so the foundation under test is the DI one.
    app = await NestFactory.createApplicationContext(ConciergeModule.register(composition), {
      logger: false,
    });
    const foundation = app.get(CONVERSATION_FOUNDATION);
    report.workerResolved = typeof foundation?.work?.tick === 'function';
    if (!report.workerResolved) throw new Error('the foundation worker did not resolve from DI');

    if (childMode === 'maintenance') {
      // The ordinary local maintenance cadence, whose Conversations stage is the same pass.
      const maintenance = await composition.runMaintenance();
      report.maintenanceErrors = maintenance.errors.length;
      report.summary = maintenance.conversations;
      // The DI worker entry, run once more on the same database: it finds the work already prepared.
      report.secondPass = await foundation.work.tick();
    } else {
      report.summary = await foundation.work.tick();
    }

    // This process's own local booking fixture: a fresh directory means any booking effect would be
    // this run's, and an absent snapshot means this run made none. A present snapshot is counted only
    // through arrays: a field of any other shape reports `null`, never a claimed zero.
    const bookingFixture = config.files.bookingFixture;
    if (!existsSync(bookingFixture)) {
      report.booking = { snapshot: 'absent', operations: 0, bookings: 0 };
    } else {
      const snapshot = JSON.parse(readFileSync(bookingFixture, 'utf8'));
      report.booking = {
        snapshot: 'present',
        operations: Array.isArray(snapshot?.operations) ? snapshot.operations.length : null,
        bookings: Array.isArray(snapshot?.bookings) ? snapshot.bookings.length : null,
      };
    }
  } finally {
    if (app !== null) await app.close().catch(() => undefined);
    if (composition !== null) await composition.stop().catch(() => undefined);
    if (!fixture.retain) rmSync(fixture.dir, { recursive: true, force: true });
  }
  // One sanitized line: fixed counts and opaque identifiers, nothing that could carry a value.
  console.log(`WORKER_REPORT ${JSON.stringify({ ...report, summary: compact(report.summary), secondPass: compact(report.secondPass) })}`);
}

/** The bounded fields of a work summary; the outcome list is reduced to counts. */
function compact(summary) {
  if (summary === null || summary === undefined) return null;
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

// ------------------------------------------------------------------ parent: child processes

/**
 * A bounded, redacted excerpt of a child's output, for a failure line only.
 *
 * Nothing this driver prints may carry a DSN, a credential or message text, and a failing child can
 * print any of them: only the tail is kept and credential-shaped spans are replaced.
 */
function boundedOutput(output, status) {
  let text = `${output ?? ''}`.trim();
  if (text === '') return `status=${status}`;
  for (const pattern of [/postgres(?:ql)?:\/\/\S+/gi, /\b\w*(?:password|secret|token|key)\w*=\S+/gi, /\b[A-Za-z0-9+/=_-]{40,}\b/g]) {
    text = text.replace(pattern, '[redacted]');
  }
  const limit = 600;
  return text.length <= limit ? text : `…${text.slice(-limit)}`;
}

/**
 * Run one child role in its own process on the same database.
 *
 * The environment is rebuilt for every child: `PATH`, the one checked DSN, that child's fixed clock,
 * an explicit `TMPDIR` of this process's `tmpdir()` so no child falls back to a shared default temp
 * root, and — only when a reviewer named one — the retained fixture root. No other variable of this
 * process is inherited. The child's report line is parsed; anything else it printed is only shown,
 * bounded and redacted, when it failed.
 */
function runChildRoleInProcess({ clock, mode }) {
  const env = {
    PATH: process.env.PATH ?? '',
    DATABASE_URL,
    WORKER_CLOCK: clock,
    TMPDIR: tmpdir(),
  };
  if (FIXTURE_ROOT !== null) env.WORKER_FIXTURE_ROOT = FIXTURE_ROOT;
  const result = spawnSync(process.execPath, [SELF, mode === 'maintenance' ? '--maintenance' : '--worker'], {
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
  const line = `${result.stdout ?? ''}`.split('\n').find((entry) => entry.startsWith('WORKER_REPORT '));
  if (line === undefined) return { ok: false, report: null, output: 'the child printed no report' };
  return { ok: true, report: JSON.parse(line.slice('WORKER_REPORT '.length)), output: '' };
}

/** Run the previous executable smoke as its own process, to admit the message first. */
function runAdmission() {
  const consumerDir = process.env.CONVERSATIONS_OFFLINE_CONSUMER_DIR?.trim() ?? '';
  if (consumerDir === '') {
    fatal(
      'CONVERSATIONS_OFFLINE_CONSUMER_DIR is required for the admission step: the offline root the consumer installs @teekirol/conversations into. Pass --no-admit to work on an already admitted database.',
    );
  }
  const result = spawnSync(process.execPath, [ADMISSION_SMOKE], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      DATABASE_URL,
      CONVERSATIONS_OFFLINE_CONSUMER_DIR: consumerDir,
      // The smoke's own offline install and scratch files stay in a private temp root too.
      TMPDIR: tmpdir(),
    },
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim();
  const summary = output.split('\n').filter((line) => line.startsWith('application-boundary smoke:'));
  return {
    ok: result.status === 0,
    summary: summary.at(-1) ?? `status=${result.status}`,
    output: boundedOutput(output, result.status),
  };
}

// ------------------------------------------------------------------- parent: independent readback

/**
 * The durable state, read with its own PostgreSQL client rather than the composition.
 *
 * Four readbacks use it: the predecessor (one admitted turn, no case), the prepared state (one case,
 * its origin, the inbound, the intent), the same state after an idle process, and the same state
 * after an expired one. Every count is company-scoped and nothing carries message text.
 */
async function readState() {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: DATABASE_URL });
  try {
    const conversations = await prisma.conversation.findMany({ where: { companyId: COMPANY_ID } });
    const conversation = conversations[0] ?? null;
    const where = conversation === null ? null : { conversationId: conversation.conversationId };
    const receipts = where === null ? [] : await prisma.conversationReceipt.findMany({ where });
    const turns = where === null ? [] : await prisma.conversationTurn.findMany({ where });
    const intents = where === null ? [] : await prisma.conversationIssuanceIntent.findMany({ where });
    const cases = await prisma.serviceCase.findMany({ where: { companyId: COMPANY_ID } });
    const serviceCase = cases[0] ?? null;
    const origin =
      serviceCase === null
        ? null
        : await prisma.caseOriginRecord.findUnique({
            where: { companyId_caseId: { companyId: COMPANY_ID, caseId: serviceCase.caseId } },
          });
    const messages =
      serviceCase === null
        ? []
        : await prisma.caseMessage.findMany({ where: { companyId: COMPANY_ID } });
    const checkpoint =
      receipts[0]?.checkpointId === null || receipts[0]?.checkpointId === undefined
        ? null
        : await prisma.guardInboxCheckpoint.findUnique({
            where: {
              companyId_checkpointId: { companyId: COMPANY_ID, checkpointId: receipts[0].checkpointId },
            },
          });
    return {
      conversationCount: conversations.length,
      conversation,
      receipt: receipts[0] ?? null,
      receiptCount: receipts.length,
      turn: turns[0] ?? null,
      turnCount: turns.length,
      intent: intents[0] ?? null,
      intentCount: intents.length,
      caseCount: cases.length,
      serviceCase,
      origin,
      inbound: messages.filter((message) => message.direction === 'inbound'),
      outboundCount: messages.filter((message) => message.direction === 'outbound').length,
      checkpoint,
      identityGrants: await prisma.caseLinkedChannel.count({ where: { companyId: COMPANY_ID } }),
      verifications: await prisma.verificationRecord.count({ where: { companyId: COMPANY_ID } }),
      attemptReservations: await prisma.verificationAttemptReservation.count({
        where: { companyId: COMPANY_ID },
      }),
      operations: await prisma.operation.count({ where: { companyId: COMPANY_ID } }),
      proposals: await prisma.actionProposalRecord.count({ where: { companyId: COMPANY_ID } }),
      approvals: await prisma.approvalRecord.count({ where: { companyId: COMPANY_ID } }),
      handoffs: await prisma.handoffRecord.count({ where: { companyId: COMPANY_ID } }),
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/** The facts that must not change across an idle or an expired worker process. */
function stableFacts(state) {
  return {
    conversations: state.conversationCount,
    receipts: state.receiptCount,
    turns: state.turnCount,
    intents: state.intentCount,
    cases: state.caseCount,
    inbound: state.inbound.length,
    outbound: state.outboundCount,
    identityGrants: state.identityGrants,
    verifications: state.verifications,
    attemptReservations: state.attemptReservations,
    operations: state.operations,
    proposals: state.proposals,
    approvals: state.approvals,
    handoffs: state.handoffs,
  };
}

/** The prepared identities, exactly as a fresh process must find them a second time. */
function preparedIdentities(state) {
  const intent = state.intent;
  if (intent === null) return null;
  return {
    intentId: intent.intentId,
    verificationId: intent.verificationId,
    caseId: intent.caseId,
    conversationId: intent.conversationId,
    clientMessageId: intent.clientMessageId,
    settingsRevision: intent.settingsRevision,
    attemptLimit: intent.attemptLimit,
    resourceType: intent.resourceType,
    resourceId: intent.resourceId,
    action: intent.action,
    subjectActorId: intent.subjectActorId,
    contactKeyVersion: intent.contactKeyVersion,
    connectorId: intent.connectorId,
    startedAt: intent.startedAt.toISOString(),
    expiresAt: intent.expiresAt.toISOString(),
    preparedAt: intent.preparedAt.toISOString(),
  };
}

// ---------------------------------------------------------------------------------- parent

/**
 * Whether a child's own booking fixture shows no effect.
 *
 * An absent snapshot is a positive claim that this run made none. A present one only counts through
 * arrays, so a malformed snapshot reports `null` and is never read as a zero.
 */
function noBookingEffect(booking) {
  if (booking?.snapshot === 'absent') return true;
  return booking?.snapshot === 'present' && booking.operations === 0 && booking.bookings === 0;
}

async function drive({ admit }) {
  if (admit) {
    // A fresh migrated database: nothing of this tenant exists before the admission writes it.
    const empty = await readState();
    check(
      'the migrated database is empty for this company before the admission: no conversation, receipt, case or operation',
      empty.conversationCount === 0 &&
        empty.receiptCount === 0 &&
        empty.caseCount === 0 &&
        empty.operations === 0,
    );
    if (empty.conversationCount !== 0) return null;

    const admission = runAdmission();
    check('the admission smoke passed in its own process', admission.ok, admission.output);
    if (!admission.ok) return null;
    console.log(`      ${boundedOutput(admission.summary, 0)}`);
  }

  // The predecessor state: one checked admission and no case yet, which a worker must converge from.
  const predecessor = await readState();
  const admitted = predecessor.receipt;
  check(
    'the predecessor holds exactly one conversation with one accepted receipt, its occupied turn and a pending checkpoint, and no case',
      predecessor.conversationCount === 1 &&
      predecessor.receiptCount === 1 &&
      admitted?.state === 'accepted' &&
      admitted.messageId !== null &&
      admitted.acceptedAt?.toISOString() === WORKER_CLOCK &&
      admitted.replayExpiresAt?.getTime() === Date.parse(WORKER_CLOCK) + REPLAY_MS &&
      admitted.clientMessageId === CLIENT_MESSAGE_ID &&
      predecessor.turnCount === 1 &&
      predecessor.turn?.clientMessageId === CLIENT_MESSAGE_ID &&
      predecessor.turn?.state === 'accepted' &&
      predecessor.checkpoint?.intakeStatus === 'pending' &&
      predecessor.checkpoint?.completedAt === null &&
      predecessor.caseCount === 0 &&
      predecessor.intentCount === 0 &&
      predecessor.conversation?.caseId === null &&
      predecessor.inbound.length === 0,
    JSON.stringify(stableFacts(predecessor)),
  );

  // First positive process, on the same fixed clock as the admission: the ordinary maintenance
  // cadence, which is what a local process really runs and the only thing that opts the Conversations
  // pass in. Its own report of zero errors is part of the evidence.
  const first = runChildRoleInProcess({ clock: WORKER_CLOCK, mode: 'maintenance' });
  check('the first fresh maintenance process completed and reported its pass', first.ok, first.output);
  if (!first.ok) return null;
  check(
    'the ordinary runMaintenance cadence resolved the DI worker, scanned the one admitted turn, prepared exactly one intent and reported no error',
    first.report.workerResolved === true &&
      first.report.clock === WORKER_CLOCK &&
      first.report.maintenanceErrors === 0 &&
      first.report.summary?.scanned === 1 &&
      first.report.summary?.prepared === 1 &&
      first.report.summary?.replayed === 0 &&
      first.report.summary?.paused === 0 &&
      first.report.summary?.stale === 0 &&
      first.report.summary?.failed === 0 &&
      first.report.summary?.awaiting === 1,
    JSON.stringify({ summary: first.report.summary, second: first.report.secondPass }),
  );
  check(
    'the maintenance process made no local booking fixture effect',
    noBookingEffect(first.report.booking),
    JSON.stringify(first.report.booking),
  );

  const prepared = await readState();
  const intent = prepared.intent;
  const serviceCase = prepared.serviceCase;
  const origin = prepared.origin;
  const inbound = prepared.inbound[0] ?? null;
  check(
    'one C, one accepted receipt, its occupied turn and its pending checkpoint are still there',
    prepared.conversationCount === 1 &&
      prepared.receipt?.state === 'accepted' &&
      prepared.turn?.state === 'accepted' &&
      prepared.turn?.clientMessageId === CLIENT_MESSAGE_ID &&
      prepared.checkpoint?.intakeStatus === 'pending' &&
      prepared.checkpoint?.completedAt === null,
  );
  check(
    'exactly one case is bound and carries the proven conversations_v1 read_and_handoff origin',
    prepared.caseCount === 1 &&
      prepared.conversation?.caseId === serviceCase?.caseId &&
      origin?.origin === 'conversations_v1' &&
      origin?.classification === 'proven' &&
      origin?.capability === 'read_and_handoff' &&
      serviceCase?.status === 'open' &&
      serviceCase?.workflow === 'update_booking' &&
      serviceCase?.ownerKind === 'automation' &&
      serviceCase?.ownerId === null &&
      serviceCase?.automationPaused === false,
  );
  check(
    'the admitted inbound is materialized once, attached to the case, authenticated and at the clock instant',
    prepared.inbound.length === 1 &&
      inbound?.caseId === serviceCase?.caseId &&
      inbound?.deliveryId === CLIENT_MESSAGE_ID &&
      inbound?.deliveryAuthenticated === true &&
      inbound?.receivedAt?.toISOString() === WORKER_CLOCK &&
      inbound?.address === prepared.conversation?.address &&
      typeof inbound?.text === 'string' &&
      inbound.text.length > 0,
  );
  check(
    'the prepared intent is one immutable row of this (C, M) on the guard revision in force, with the fixture target',
    intent !== null &&
      intent.companyId === COMPANY_ID &&
      intent.principalId === PRINCIPAL_ID &&
      intent.conversationId === prepared.conversation?.conversationId &&
      intent.clientMessageId === CLIENT_MESSAGE_ID &&
      intent.caseId === serviceCase?.caseId &&
      intent.state === 'prepared' &&
      intent.settingsRevision >= 1 &&
      intent.attemptLimit >= 1 &&
      intent.attemptLimit <= 3 &&
      intent.resourceType === 'booking' &&
      intent.action === 'booking.update' &&
      intent.connectorId.length > 0 &&
      intent.contactRef.length === 64,
  );
  check(
    'the prepared deadline is the policy lifetime from the worker clock, bounded by the receipt and the conversation',
    intent?.startedAt.toISOString() === WORKER_CLOCK &&
      intent?.preparedAt.toISOString() === WORKER_CLOCK &&
      intent?.expiresAt.getTime() === Date.parse(WORKER_CLOCK) + CHALLENGE_LIFETIME_MS &&
      intent.expiresAt.getTime() <= prepared.receipt.replayExpiresAt.getTime() &&
      intent.expiresAt.getTime() <= prepared.conversation.retireAt.getTime() &&
      prepared.conversation.retireAt.getTime() - prepared.conversation.createdAt.getTime() === RETENTION_MS,
    JSON.stringify({ startedAt: intent?.startedAt, expiresAt: intent?.expiresAt }),
  );
  check(
    'no verification, challenge, provider, identity-grant, outbound, proposal, approval, handoff or operation effect exists',
    prepared.verifications === 0 &&
      prepared.attemptReservations === 0 &&
      prepared.identityGrants === 0 &&
      prepared.outboundCount === 0 &&
      prepared.proposals === 0 &&
      prepared.approvals === 0 &&
      prepared.handoffs === 0 &&
      prepared.operations === 0,
    JSON.stringify(stableFacts(prepared)),
  );
  const identities = preparedIdentities(prepared);
  if (identities === null) return null;

  // Second fresh worker process on the same database: ordinary restart, no new work, same identities.
  const second = runChildRoleInProcess({ clock: WORKER_CLOCK, mode: 'worker' });
  check('the second fresh worker process completed and reported its pass', second.ok, second.output);
  if (!second.ok) return null;
  check(
    'an ordinary restart scans nothing and writes nothing: the turn is already prepared',
    second.report.workerResolved === true &&
      second.report.summary?.scanned === 0 &&
      second.report.summary?.prepared === 0 &&
      second.report.summary?.replayed === 0 &&
      second.report.summary?.awaiting === 0,
    JSON.stringify(second.report.summary),
  );
  const rested = await readState();
  check(
    'the second process left every durable count exactly as it found it',
    JSON.stringify(stableFacts(rested)) === JSON.stringify(stableFacts(prepared)),
    JSON.stringify(stableFacts(rested)),
  );
  check(
    'the prepared identities a fresh process reads are exactly the ones the first process committed',
    JSON.stringify(preparedIdentities(rested)) === JSON.stringify(identities),
  );

  // One sanitized summary: fixed counts and opaque identifiers only.
  console.log(
    `\nconversation ${prepared.conversation.conversationId} case ${identities.caseId} intent ${identities.intentId} ` +
      `verification ${identities.verificationId}\nclock admission=${WORKER_CLOCK} prepared expires=${identities.expiresAt}` +
      `\ncounts ${JSON.stringify(stableFacts(rested))}`,
  );
  // The expired-deadline half is its own documented run — `--no-admit --expect-expired` — on a
  // database still in the predecessor state. This prepared row is a different state, so it is never
  // probed as if it were an expired one.
  return rested;
}

/**
 * The documented expired-deadline run: `--no-admit --expect-expired`.
 *
 * The database holds one admitted but unprocessed message, so the only thing under test is one
 * ordinary worker process at exactly the admission's 24-hour replay deadline. Its receipt can no
 * longer replay, so nothing is scanned and nothing is written, and the predecessor state stands
 * untouched: the original receipt, its occupied turn and its pending checkpoint, with no case, no
 * message, no intent and no other work. Readback before and after uses this driver's own PostgreSQL
 * client, not the composition.
 */
async function driveExpired() {
  const before = await readState();
  const admitted = before.receipt;
  const predecessorHeld =
    before.conversationCount === 1 &&
    before.receiptCount === 1 &&
    admitted?.state === 'accepted' &&
    admitted.messageId !== null &&
    admitted.clientMessageId === CLIENT_MESSAGE_ID &&
    admitted.acceptedAt?.toISOString() === WORKER_CLOCK &&
    admitted.replayExpiresAt?.getTime() === Date.parse(EXPIRED_CLOCK) &&
    before.turnCount === 1 &&
    before.turn?.state === 'accepted' &&
    before.turn?.clientMessageId === CLIENT_MESSAGE_ID &&
    before.checkpoint?.intakeStatus === 'pending' &&
    before.checkpoint?.completedAt === null &&
    before.caseCount === 0 &&
    before.intentCount === 0 &&
    before.inbound.length === 0 &&
    before.outboundCount === 0 &&
    before.operations === 0;
  check(
    'the database holds one admitted message no worker has processed: an accepted receipt at this replay deadline, its occupied turn and its pending checkpoint, and no case, message, intent or operation',
    predecessorHeld,
    JSON.stringify(stableFacts(before)),
  );
  if (!predecessorHeld) return null;

  const expired = runChildRoleInProcess({ clock: EXPIRED_CLOCK, mode: 'worker' });
  check('the ordinary worker process at the replay deadline completed and reported its pass', expired.ok, expired.output);
  if (!expired.ok) return null;
  check(
    'the receipt is at its replay deadline and the worker skips it: no candidate scanned, nothing prepared, nothing replayed, nothing awaiting',
    expired.report.workerResolved === true &&
      expired.report.clock === EXPIRED_CLOCK &&
      expired.report.summary?.scanned === 0 &&
      expired.report.summary?.prepared === 0 &&
      expired.report.summary?.replayed === 0 &&
      expired.report.summary?.awaiting === 0,
    JSON.stringify(expired.report.summary),
  );
  check(
    'the expired process made no local booking fixture effect',
    noBookingEffect(expired.report.booking),
    JSON.stringify(expired.report.booking),
  );

  const after = await readState();
  check(
    'the original receipt, its occupied turn and its pending checkpoint are exactly as the process found them',
    after.conversationCount === 1 &&
      after.receiptCount === 1 &&
      after.receipt?.messageId === admitted.messageId &&
      after.receipt?.clientMessageId === admitted.clientMessageId &&
      after.receipt?.checkpointId === admitted.checkpointId &&
      after.receipt?.state === 'accepted' &&
      after.turn?.state === 'accepted' &&
      after.turn?.clientMessageId === admitted.clientMessageId &&
      after.checkpoint?.intakeStatus === 'pending' &&
      after.checkpoint?.completedAt === null,
    JSON.stringify(stableFacts(after)),
  );
  check(
    'the expired process bound no case, materialized no message, prepared no intent and left no other work behind',
    after.caseCount === 0 &&
      after.intentCount === 0 &&
      after.inbound.length === 0 &&
      after.outboundCount === 0 &&
      after.identityGrants === 0 &&
      after.verifications === 0 &&
      after.attemptReservations === 0 &&
      after.proposals === 0 &&
      after.approvals === 0 &&
      after.handoffs === 0 &&
      after.operations === 0 &&
      after.conversation?.caseId === null,
    JSON.stringify(stableFacts(after)),
  );
  check(
    'every durable count is exactly the one the process found',
    JSON.stringify(stableFacts(after)) === JSON.stringify(stableFacts(before)),
    JSON.stringify(stableFacts(after)),
  );

  console.log(
    `\nexpired clock=${EXPIRED_CLOCK} replay deadline of admission ${WORKER_CLOCK}\ncounts ${JSON.stringify(stableFacts(after))}`,
  );
  return after;
}

async function main() {
  if (isChild) {
    await runChildRole();
    return;
  }
  const admit = !argv.includes('--no-admit');
  const expectExpired = argv.includes('--expect-expired');
  if (expectExpired && admit) {
    fatal('--expect-expired needs an already admitted but unprocessed database: pass --no-admit, as documented.');
  }
  if (expectExpired) {
    await driveExpired();
    return;
  }
  await drive({ admit });
}

try {
  await main();
} catch {
  // A bounded line, never the exception: a driver or persistence error can carry a statement or a
  // value this driver must not print.
  check('the durable worker journey completed', false, 'an unexpected failure stopped the run');
}
console.log(`\ndurable worker acceptance: ${results.filter((ok) => ok).length}/${results.length} checks passed`);
if (failed > 0) process.exitCode = 1;
