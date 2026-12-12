#!/usr/bin/env node
/**
 * Conversations fixture proof acceptance: ordinary processes, the real guarded proof service.
 *
 * One default run, on one migrated scratch application database and the fixture provider's own
 * ledger, does what a deployment does:
 *
 *   1. the trusted application-boundary smoke admits the one conversation, with `--verify`, so its
 *      manifest is provisioned with the proof scope (`conversations:verify`);
 *   2. one preparation-only process drains that turn into one prepared issuance intent;
 *   3. one lifecycle process claims the fixture issue, activates the challenge and publishes it;
 *   4. a submit process offers a mismatching code: one counted slot, one typed verdict, no grant;
 *   5. the bodyless exact retry of that same submission answers from its persisted verdict, at a
 *      stable instant before the deadline: the same `200 mismatched`, and no second provider call;
 *   6. a submit process offers the matching code and stops through the trusted after-check seam once
 *      the provider's verdict is durable and before this process settles it;
 *   7. a fresh bodyless retry process reconciles that slot from the provider's own record and stops
 *      through the trusted after-settlement seam once the verdict and its outstanding completion are
 *      durable — the exact state a crash leaves between a settlement and its answer;
 *   8. the completer runs and stops through the trusted before-completion-commit seam once the link,
 *      the event, the completion's move and its continuation stand inside its own transaction and
 *      before that transaction returns, so all four roll back and the completion is still outstanding;
 *   9. a fresh bodyless retry of the settled submission answers `200 verified` from the persisted
 *      verdict and repairs the outstanding completion in that same call;
 *  10. a fresh completer repeats the acknowledgement of the same completion, exactly once.
 *
 * Every step is a separate short-lived ordinary process, and the parent re-reads the application's
 * own rows and the provider's own ledger on its own connections between steps: the numbered slots,
 * the typed verdicts, the completion and the continuation are compared as bounded facts, and the
 * provider's per-slot counts are compared exactly, so a second check or a second result lookup would
 * be visible. Nothing here is HTTP: the compiled Nest context supplies the foundation and this driver
 * calls the ordinary guarded service methods. Every instant is injected, no proof, credential,
 * contact or DSN is printed, and every line is bounded status. The two PostgreSQL stores are read,
 * never seeded: this driver runs no test SQL and writes no proof row of its own.
 *
 * Usage (a reviewer provisions and migrates both databases):
 *
 *   pnpm build
 *   export CONVERSATIONS_OFFLINE_CONSUMER_DIR=/abs/offline-consumer
 *   export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_proof
 *   export CONVERSATIONS_FIXTURE_LEDGER_DSN=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_fixture_ledger
 *   node tests/acceptance/conversations/fixture-proof-acceptance.mjs
 *
 * Against a database pair that already holds an issued, still-active challenge — the ordinary rerun
 * an owner needs, because it admits nothing, prepares nothing, issues nothing and spends no attempt
 * on the existing fixture, and so needs no offline SDK:
 *
 *   node tests/acceptance/conversations/fixture-proof-acceptance.mjs --no-admit
 *
 * The half that needs its own database pair is its own flag:
 *
 *   export CONVERSATIONS_PROOF_EXPIRY_DATABASE_URL=postgresql://.../teekirol_proof_expiry
 *   node tests/acceptance/conversations/fixture-proof-acceptance.mjs --expiry
 *
 * The deadline half: the challenge is retired at its own immutable deadline, and both a fresh proof
 * and its bodyless retry are refused with `409 verification_unavailable` — not with any refusal, which
 * previously accepted a credential failure as an expiry. The internal reason is the intentionally
 * generic one of a challenge that no longer exists, so it is not pinned to an expiry; the wire status
 * and code are pinned, together with the one withholding, the absent held slot and the retirement's own
 * durable instants.
 *
 *   export CONVERSATIONS_PROOF_PENDING_DATABASE_URL=postgresql://.../teekirol_proof_pending
 *   node tests/acceptance/conversations/fixture-proof-acceptance.mjs --pending
 *
 * The pending half: one counted slot whose provider result never existed. Before the deadline the
 * bodyless retry answers `503 verification_pending` and settles nothing, a code-bearing request is
 * refused without taking a second slot and without calling the provider at all, a fresh different valid
 * submission is refused by the ordinary one-pending guard, and the provider's own ledger still holds no
 * check and no verdict for this challenge. At the challenge's immutable deadline the exact retry
 * settles the slot terminally — one `expired` verdict, one withholding, the held link and the turn
 * cleared, still no provider call — and a repeated exact retry writes nothing further.
 *
 * The historical half: one matching submission settles through the after-settlement seam, so its
 * verified verdict and the outstanding completion the app owes are durable while the completer that
 * owed the history never ran. An ordinary Nest composition then takes one maintenance pass at exactly
 * the challenge's own immutable deadline: the bounded repair writes the link, the deterministic
 * success event derived from that exact settled submission, the completion move and the continuation,
 * and retires that continuation because the window it belongs to has closed. Running the repair first
 * is what the same pass's issuance stage then reads, so its terminal decision is the expiry itself
 * instead of a deferral on work this composition still owed. The bodyless retry afterwards answers
 * `409 verification_unavailable` and never `200 verified`: the history is durable, the grant is not
 * live. A second maintenance pass scans nothing and writes nothing, and every fact is re-read here on
 * this driver's own connections.
 *
 *   export CONVERSATIONS_PROOF_HISTORICAL_DATABASE_URL=postgresql://.../teekirol_proof_historical
 *   node tests/acceptance/conversations/fixture-proof-acceptance.mjs --historical
 *
 * The sequential deadline-order half: one ordinary mismatch settled first, then a later valid
 * submission whose counted slot nobody answers, read just before and at the challenge's immutable
 * deadline. This is a deterministic proof service-port reservation and timeout — the compiled guarded
 * service, its own reserved slot and the intent's own deadline — and not a mounted socket timeout: no
 * listener is opened, nothing is dropped and no wall clock or network instant decides anything.
 *
 *   export CONVERSATIONS_PROOF_DEADLINE_ORDER_DATABASE_URL=postgresql://.../teekirol_proof_order
 *   node tests/acceptance/conversations/fixture-proof-acceptance.mjs --deadline-order
 *
 * The retry-at-the-deadline half: the exact bodyless retry settles its own counted slot, before any
 * maintenance pass has run. The challenge it starts from has to be the one live challenge of the
 * conversation the ordinary setup admitted, read back keyed on that conversation. One exact submission
 * stops at the ordinary after-reservation seam, so one numbered reservation is durable and the provider
 * is never asked; that scoped pending state is read once as the baseline, from the intent this exact
 * verification identity persisted and from the application's own proof scope read beside it, with this
 * case holding no withholding yet. A fresh child then repeats that same exact tuple bodylessly at the
 * challenge's own immutable deadline — the one ordering the pending and deadline-order halves above do
 * not measure, because both let a maintenance pass expire the slot before the retry arrives — and is
 * refused as the approved public `409 verification_unavailable` while that same retry commits the
 * terminal settlement: the one reservation at ordinal one, for the same derived submission, `unknown`
 * with exactly one `expired` verdict at that cutoff under the same scope, exactly one case-scoped
 * withholding and it the deterministic event of this verification and this submission at that cutoff
 * with the closed `{ terminal: "expired" }` details, the intent terminal at the cutoff on the same issue
 * key, verification and alias, the exact occupied turn and held link released, no verified audit,
 * completion, continuation or grant, no provider check entry or realized result, and the provider's own
 * store still at its one issue entry and one acceptance of that tuple. One fresh maintenance process
 * afterwards, at that same instant, finds nothing to expire, and one fresh exact bodyless repeat answers
 * the same `409` and preserves every compared application fact, the same single case withholding and the
 * provider counts. This is the compiled proof service port and an ordering of ordinary processes: no
 * listener is opened, nothing is dropped and no wall clock decides anything.
 *
 *   export CONVERSATIONS_PROOF_RETRY_DEADLINE_DATABASE_URL=postgresql://.../teekirol_proof_retry
 *   node tests/acceptance/conversations/fixture-proof-acceptance.mjs --retry-deadline
 *
 * Ordinary child roles, each runnable on its own against a prepared fixture:
 *
 *   DATABASE_URL=... WORKER_FIXTURE_LEDGER_DSN=... node <this file> --tuple
 *   ... --submit [--mismatch]   # offers the matching code, or the synthetic mismatching one
 *   ... --retry                 # bodyless exact retry
 *   ... --complete
 *   ... --repair                # one ordinary maintenance pass, with no credential and no provider
 *
 * and one optional trusted seam flag beside a role, which stops that dedicated process at exactly that
 * instant of the real committed stages:
 *
 *   ... --submit --crash-slot            # stops after the counted slot committed, before the provider
 *   ... --submit --crash-check           # stops after the provider's verdict is durable
 *   ... --retry  --crash-settlement      # stops after the settlement committed, before the answer
 *   ... --complete --crash-completion    # stops once the completion's own writes stand, before it returns
 *
 * `WORKER_CLOCK` (ISO instant, default the admission instant), `WORKER_PROOF_SUBMISSION_ID` and the
 * optional explicit tuple `WORKER_PROOF_CONVERSATION_ID`/`WORKER_PROOF_CHALLENGE_ALIAS` are a child's
 * only other inputs. Exit `0` means the role ran and answered, `1` means it did not, `2` means a
 * precondition is missing.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeSync } from 'node:fs';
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

// ------------------------------------------------------------------- reporting and failures
const results = [];
let failed = 0;

function check(name, ok, detail = '') {
  results.push(ok);
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === '' ? '' : `\n      ${detail}`}`);
}

const fatal = (message) => {
  console.error(`fixture proof acceptance: ${message}`);
  process.exit(2);
};

/**
 * The bounded report of one guarded service answer: a verdict, a completion, or a typed refusal.
 *
 * A refusal keeps its status and its reason beside its code, because the deadline and pending checks
 * have to tell the expired-challenge refusal apart from a credential or a subject one. Nothing here
 * carries a proof, an identifier beyond the submission this process sent, or a row.
 */
function compact(outcome) {
  if (outcome === null || typeof outcome !== 'object') return { ok: false, code: 'no_outcome' };
  if (outcome.ok !== true) {
    const report = { ok: false, code: typeof outcome.code === 'string' ? outcome.code : 'unknown_failure' };
    if (typeof outcome.status === 'number') report.status = outcome.status;
    if (typeof outcome.reason === 'string') report.reason = outcome.reason;
    if (typeof outcome.retryAfterSeconds === 'number') report.retryAfterSeconds = outcome.retryAfterSeconds;
    return report;
  }
  const report = { ok: true, kind: outcome.kind ?? null };
  for (const field of ['status', 'outcome', 'reason', 'completed', 'continuationQueued']) {
    if (outcome[field] !== undefined) report[field] = outcome[field];
  }
  return report;
}

// --------------------------------------------------------------------------------- fixtures

/** The one synthetic tenant, identical to the admission smoke: these two processes describe one C. */
const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const ENDPOINT = 'local.fixture.v1';
const KID_ID = '7e3b5d4f-2a21-4c33-8444-a55566677788';
const SCOPES = ['conversations:start', 'conversations:send', 'conversations:read', 'conversations:verify'];
const SUBJECT = 'synthetic-subject-0001';
const OPERATOR_ACTOR_ID = 'eeeeeeee-0000-4000-8000-000000000001';
const AI_ORIGIN = 'http://127.0.0.1:18000';

/** The admission's instant, and every later one derived from it: no wall clock decides anything. */
const ADMISSION_CLOCK = '2030-01-01T00:00:00.000Z';
const PREPARE_CLOCK = ADMISSION_CLOCK;
const at = (offsetSeconds) => new Date(Date.parse(ADMISSION_CLOCK) + offsetSeconds * 1000).toISOString();
const ISSUE_CLOCK = at(30);
const MISMATCH_CLOCK = at(60);
const MISMATCH_REPLAY_CLOCK = at(75);
const MATCH_CLOCK = at(90);
const RETRY_CLOCK = at(120);
const COMPLETE_CLOCK = at(150);
/** The pending half's two instants: the counted slot, and one retry strictly before the deadline. */
const PENDING_SLOT_CLOCK = at(60);
const PENDING_RETRY_CLOCK = at(75);

/** Two fixed submission identities and one synthetic mismatching code. None of them is printed. */
const SUBMISSION_MISMATCH = '33333333-3333-4333-8333-333333333333';
const SUBMISSION_MATCH = '44444444-4444-4444-8444-444444444444';
const MISMATCHING_PROOF = '000000';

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
/**
 * The authorization value the guarded service parses.
 *
 * The service reads an HTTP `Authorization` header — `parseBearerCredential` demands the literal
 * `Bearer` scheme and refuses a bare token as `malformed_authorization` — so the token is presented
 * with its scheme, exactly as the installed SDK sends it. The token itself never carries one.
 */
const AUTHORIZATION = `Bearer ${TOKEN}`;

/**
 * One explicit, local, synthetic environment for this process's own composition.
 *
 * Nothing of the caller's environment is carried into it: the only values taken from the process are
 * the two checked DSNs, which are handed to the composition as its `DATABASE_URL` and to the provider
 * ports as their ledger.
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

/** The child roles this file also serves, and the flags that select each. */
const argv = process.argv.slice(2);
/** The one guarded operation a child performs, or `null` for the read-only tuple role and the parent. */
const PROOF_OPERATIONS = ['--submit', '--retry', '--complete'];
/**
 * The one operation a child performs, or `null` for the read-only tuple role and the parent.
 *
 * `--repair` is the composition's own maintenance cadence: it presents no credential, names no
 * submission and calls no provider, so it is not a proof operation and carries no seam.
 */
const OPERATION =
  [...PROOF_OPERATIONS, '--repair'].find((flag) => argv.includes(flag)) ?? null;
/**
 * The one trusted seam a child stops at, or `null`.
 *
 * It is a flag beside an operation, never an operation of its own: the seam belongs to the stage the
 * operation reaches, so `--retry --crash-settlement` is the settlement of a recovery, and
 * `--complete --crash-completion` is the completer that stops before its own transaction commits.
 */
const SEAM =
  ['--crash-slot', '--crash-check', '--crash-settlement', '--crash-completion'].find((flag) =>
    argv.includes(flag),
  ) ?? null;
const isChild = OPERATION !== null || argv.includes('--tuple');
const MISMATCH = argv.includes('--mismatch');

if (isChild && SEAM !== null && (OPERATION === null || !PROOF_OPERATIONS.includes(OPERATION))) {
  fatal('a trusted seam flag needs one proof operation: name --submit, --retry or --complete beside it.');
}

/** The compiled artifacts this file loads in either mode: a stale tree is refused, not half-loaded. */
for (const artifact of [
  'concierge/composition.js',
  'concierge/module.js',
  'conversations/config.js',
  'conversations/database-url.js',
  'conversations/foundation.js',
  'conversations/proof-service.js',
]) {
  if (!existsSync(join(API_DIR, 'dist', artifact))) fatal(`${artifact} is missing. Run \`pnpm build\` first.`);
}

const { checkLoopbackDatabaseUrlFor } = apiRequire('./dist/conversations/database-url.js');

/** One DSN, checked with the rule the process under test applies, and never echoed. */
function checkedDsn(variable) {
  const checked = checkLoopbackDatabaseUrlFor(variable, process.env[variable] ?? '');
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

/** The explicit tuple a reviewer may hand a child, or `null`. */
function explicitTuple() {
  const conversationId = process.env.WORKER_PROOF_CONVERSATION_ID?.trim() ?? '';
  const challengeAlias = process.env.WORKER_PROOF_CHALLENGE_ALIAS?.trim() ?? '';
  if (conversationId === '' && challengeAlias === '') return null;
  if (!CANONICAL_UUID.test(conversationId) || !CANONICAL_UUID.test(challengeAlias)) {
    fatal('WORKER_PROOF_CONVERSATION_ID and WORKER_PROOF_CHALLENGE_ALIAS must both be canonical UUIDs.');
  }
  return { conversationId, challengeAlias };
}

/**
 * The live challenge of this tenant, read on its own connection.
 *
 * This is a read of what the lifecycle already committed — the public alias `H` a later stage exposes
 * only when the challenge is answerable — and it writes nothing. A dedicated run may also name the
 * tuple explicitly, which is how a child is pointed at a challenge that is no longer live.
 */
async function readActiveChallenge(databaseUrl) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const row = await prisma.conversationIssuanceIntent.findFirst({
      where: { companyId: COMPANY_ID, state: 'active' },
      orderBy: { preparedAt: 'asc' },
    });
    if (row === null) return null;
    return {
      conversationId: row.conversationId,
      challengeAlias: row.challengeAlias,
      verificationId: row.verificationId,
      expiresAt: new Date(row.expiresAt).toISOString(),
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/**
 * One conversation's own live challenge, read back keyed on that conversation.
 *
 * The read above resolves a challenge tenant-first, which is right for a lane whose fixture holds
 * exactly one conversation and one challenge. A lane that means to settle the challenge of the
 * conversation it just admitted cannot take that on trust: this read answers that conversation's own
 * active intent or nothing, so the caller can require the tuple it holds to be this one instead of
 * whichever intent the tenant happened to hold first. It writes nothing.
 */
async function readConversationChallenge(databaseUrl, conversationId) {
  if (!CANONICAL_UUID.test(conversationId ?? '')) return null;
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const row = await prisma.conversationIssuanceIntent.findFirst({
      where: { companyId: COMPANY_ID, conversationId, state: 'active' },
      orderBy: { preparedAt: 'asc' },
    });
    if (row === null) return null;
    return {
      conversationId: row.conversationId,
      challengeAlias: row.challengeAlias,
      verificationId: row.verificationId,
      expiresAt: new Date(row.expiresAt).toISOString(),
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

// ------------------------------------------------------------------------------- child roles

/**
 * The trusted fixture-only seams of one stopping role.
 *
 * Each one writes one fixed marker synchronously and exits, so the parent learns which real committed
 * stage the process stood at. `afterSettlementCommitted` fires once the verdict — and, on a match, the
 * completion the app owes — is durable, and `beforeCompletionCommit` fires inside the completer's own
 * transaction once its link, its event, its completion move and its continuation stand and before that
 * transaction returns, so the exit rolls all four back and the completion stays outstanding: the exact
 * state a completer that died mid-commit leaves behind.
 */
function childSeams(seam, clock) {
  if (seam === '--crash-slot') {
    return {
      afterReservationCommitted: async () => {
        writeSync(1, `SLOT_COMMITTED ${JSON.stringify({ clock })}\n`);
        process.exit(0);
      },
    };
  }
  if (seam === '--crash-check') {
    return {
      afterCheckObserved: async () => {
        writeSync(1, `CHECK_OBSERVED ${JSON.stringify({ clock })}\n`);
        process.exit(0);
      },
    };
  }
  if (seam === '--crash-settlement') {
    return {
      afterSettlementCommitted: async () => {
        writeSync(1, `SETTLEMENT_COMMITTED ${JSON.stringify({ clock })}\n`);
        process.exit(0);
      },
    };
  }
  if (seam === '--crash-completion') {
    return {
      beforeCompletionCommit: async () => {
        writeSync(1, `COMPLETION_PENDING ${JSON.stringify({ clock })}\n`);
        process.exit(0);
      },
    };
  }
  return null;
}

/**
 * Compose the one fixture composition this role needs, through the compiled Nest context.
 *
 * The issuance lifecycle and the proof seam are the same provider, so both are composed with one
 * ledger DSN and one handle key; the guarded answer compared in constant time is the composition's own
 * configured fixture code. No route is mounted and no listener is opened.
 */
async function composeProofFoundation({ databaseUrl, ledgerDsn, clock, seams, fixtureDir }) {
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
    ...(seams === null ? {} : { conversationsProofSeams: seams }),
    clock: { now: () => clock },
    log: () => {},
  });
  const app = await NestFactory.createApplicationContext(ConciergeModule.register(composition), {
    logger: false,
  });
  return { app, composition, config, foundation: app.get(CONVERSATION_FOUNDATION) };
}

/** One ordinary child: read its tuple, compose, call the one guarded service method, report. */
async function runProofChild() {
  apiRequire('reflect-metadata');
  const application = checkedDsn('DATABASE_URL');
  const ledger = checkedDsn('WORKER_FIXTURE_LEDGER_DSN');
  distinctStores(application, ledger);
  const clock = process.env.WORKER_CLOCK?.trim() || ADMISSION_CLOCK;
  if (Number.isNaN(Date.parse(clock))) fatal('WORKER_CLOCK must be an ISO instant.');

  const fixtureDir = mkdtempSync(join(tmpdir(), 'teekirol-conversations-proof-'));
  try {
    const named = explicitTuple();
    if (OPERATION === '--repair') {
      // The ordinary cadence itself: no tuple, no credential and no provider. This is the same
      // composition the application runs, and the pass it takes is the one compiled into it.
      const composed = await composeProofFoundation({
        databaseUrl: application.url,
        ledgerDsn: ledger.url,
        clock,
        seams: null,
        fixtureDir,
      });
      try {
        const maintenance = await composed.composition.runMaintenance();
        console.log(
          `PROOF_REPORT ${JSON.stringify({
            role: OPERATION,
            seam: null,
            clock,
            submissionId: null,
            status: 'maintenance',
            proofRepair: maintenance.conversationsProofRepair,
            // The deadline pass the maintenance cadence ran before the issuance stage, so a driver
            // checking a new pending slot sees the real summary rather than a null it never read.
            proofExpiry: maintenance.conversationsProofExpiry,
            errors: maintenance.errors,
          })}`,
        );
      } finally {
        await composed.app.close().catch(() => undefined);
        await composed.composition.stop().catch(() => undefined);
      }
      return;
    }
    if (OPERATION === null) {
      const challenge = named ?? (await readActiveChallenge(application.url));
      console.log(`PROOF_TUPLE ${JSON.stringify({ clock, challenge })}`);
      return;
    }
    const tuple = named ?? (await readActiveChallenge(application.url));
    if (tuple === null) fatal('no active challenge: admit, prepare and issue first, or name the tuple.');

    const submissionId = process.env.WORKER_PROOF_SUBMISSION_ID?.trim() || SUBMISSION_MATCH;
    if (!CANONICAL_UUID.test(submissionId)) fatal('WORKER_PROOF_SUBMISSION_ID must be a canonical UUID.');

    const seams = childSeams(SEAM, clock);
    const composed = await composeProofFoundation({
      databaseUrl: application.url,
      ledgerDsn: ledger.url,
      clock,
      seams,
      fixtureDir,
    });
    try {
      const proof = composed.foundation?.proof ?? null;
      if (proof === null || typeof proof.submit !== 'function') {
        throw new Error('the guarded proof service did not resolve from DI');
      }
      const request = {
        authorization: AUTHORIZATION,
        subject: SUBJECT,
        conversationId: tuple.conversationId,
        challengeAlias: tuple.challengeAlias,
        submissionId,
      };
      let report;
      if (OPERATION === '--retry') report = compact(await proof.retry(request));
      else if (OPERATION === '--complete') report = compact(await proof.complete(request));
      else {
        report = compact(
          await proof.submit({ ...request, proof: MISMATCH ? MISMATCHING_PROOF : composed.config.verification.code }),
        );
      }
      console.log(
        `PROOF_REPORT ${JSON.stringify({ role: OPERATION, seam: SEAM, clock, submissionId, ...report })}`,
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
    if (value !== null && value !== undefined) env[key] = value;
  }
  return env;
}

function runNode(script, args, env) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: ROOT, encoding: 'utf8', env });
  return {
    status: result.status,
    output: `${result.stdout ?? ''}${result.stderr ?? ''}`,
    line: (prefix) =>
      `${result.stdout ?? ''}`.split('\n').find((entry) => entry.startsWith(prefix)) ?? null,
  };
}

/** The previous executable smoke, run as its own process to admit the conversation with `--verify`. */
function runAdmission(databaseUrl) {
  const consumerDir = process.env.CONVERSATIONS_OFFLINE_CONSUMER_DIR?.trim() ?? '';
  if (consumerDir === '') {
    fatal(
      'CONVERSATIONS_OFFLINE_CONSUMER_DIR is required for the admission step: pass --no-admit to rerun against a fixture that is already issued.',
    );
  }
  const run = runNode(
    ADMISSION_SMOKE,
    ['--verify'],
    childEnv({ DATABASE_URL: databaseUrl, CONVERSATIONS_OFFLINE_CONSUMER_DIR: consumerDir }),
  );
  const summary = `${run.output}`.split('\n').find((line) => line.startsWith('application-boundary smoke:'));
  const admitted = /synthetic C=([0-9a-f-]{36})/.exec(run.output);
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
  const line = run.line('ISSUANCE_REPORT ');
  return {
    ok: run.status === 0 && line !== null,
    report: line === null ? null : JSON.parse(line.slice('ISSUANCE_REPORT '.length)),
    output: boundedOutput(run.output, run.status),
  };
}

/**
 * One role of this file, on the same pair, with an optional seam, explicit tuple and submission.
 *
 * A stopping role exits `0` and prints one marker, so `stopped` is the fact that this process reached
 * the real committed stage it was asked to stop at — never that it merely exited.
 */
function runProofRole(operation, databaseUrl, ledgerDsn, clock, extra = {}) {
  const run = runNode(
    SELF,
    [
      operation,
      ...(extra.seam === undefined ? [] : [extra.seam]),
      ...(extra.mismatch === true ? ['--mismatch'] : []),
    ],
    childEnv({
      DATABASE_URL: databaseUrl,
      WORKER_FIXTURE_LEDGER_DSN: ledgerDsn,
      WORKER_CLOCK: clock,
      WORKER_PROOF_SUBMISSION_ID: extra.submissionId ?? null,
      WORKER_PROOF_CONVERSATION_ID: extra.tuple?.conversationId ?? null,
      WORKER_PROOF_CHALLENGE_ALIAS: extra.tuple?.challengeAlias ?? null,
    }),
  );
  const report = run.line('PROOF_REPORT ');
  const tuple = run.line('PROOF_TUPLE ');
  const markers = ['SLOT_COMMITTED ', 'CHECK_OBSERVED ', 'SETTLEMENT_COMMITTED ', 'COMPLETION_PENDING '];
  return {
    ok: run.status === 0,
    report: report === null ? null : JSON.parse(report.slice('PROOF_REPORT '.length)),
    tuple: tuple === null ? null : JSON.parse(tuple.slice('PROOF_TUPLE '.length)),
    stopped: markers.some((marker) => run.line(marker) !== null),
    output: boundedOutput(run.output, run.status),
  };
}

// ------------------------------------------------------------------- parent: independent readback

const isoOrNull = (value) => (value === null || value === undefined ? null : new Date(value).toISOString());

/**
 * The only shape an opaque identity may take in a fact set or a failure line.
 *
 * A reservation identity, a submission reference, a verification identity and a provider issue key are
 * all deterministic derivations, and they are still not printed: each one is reduced here to a digest
 * this driver computes under this tenant's own scope. The same value compares equal to itself inside
 * one run, two different values never collide into one digest, and a digest means nothing outside the
 * scope it was computed in, so correlation is kept as a fact without any of those values leaving.
 */
const scopedDigest = (value) =>
  value === null || value === undefined
    ? null
    : createHash('sha256').update(`${COMPANY_ID}/${value}`).digest('hex').slice(0, 12);

/**
 * This challenge's proof rows, read on this driver's own connection and reduced to bounded facts.
 *
 * The parent never composes the application and never reads a proof, a handle, a token, a subject or
 * an address: what it compares is how many numbered slots exist, the typed outcome each one holds, the
 * typed verdict each one settled with, the completion's and the continuation's states, whether the
 * challenge's link and its held link stand, the challenge's own terminal instant, and the counts of the
 * two audit events. Every one of those is a count, an enum member, an attempt number or a deterministic
 * instant, so the whole readback is safe to print. The numbered slots and verdicts also carry a scoped
 * digest of their own opaque reservation identity and of the submission reference they were counted
 * for, and the intent carries scoped digests of its immutable issue key and verification identity, so
 * one slot's provider attribution can be stated against the exact reservation and issue it belongs to
 * without any of those values being printable. The intent that actually carries this challenge is
 * looked up by that exact verification identity beside the intent this readback found, and the turn
 * occupied by that intent's own admitted message is counted by its owner — the whole conversation's
 * turn count stands beside it — so a release is one keyed zero rather than an unkeyed guess.
 *
 * `keyed` asks for this challenge's own intent and nothing else: the tenant-first lookup does not run
 * at all, so the intent these facts state is the row this exact verification identity persisted rather
 * than whichever intent the company happened to hold first. A lane that means to compare this
 * challenge's own state needs that, because a tenant-first intent is another conversation's lifecycle
 * state and counting it as this challenge's scope would report facts that were never scoped. Every
 * other caller keeps the default read, where the keyed row is stated beside the tenant-first one.
 */
async function readProofState(databaseUrl, challenge, keyed = false) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const issued =
      challenge === null || !CANONICAL_UUID.test(challenge.verificationId ?? '')
        ? null
        : await prisma.conversationIssuanceIntent.findUnique({
            where: {
              companyId_verificationId: {
                companyId: COMPANY_ID,
                verificationId: challenge.verificationId,
              },
            },
          });
    const intent = keyed
      ? issued
      : ((await prisma.conversationIssuanceIntent.findMany({ where: { companyId: COMPANY_ID } }))[0] ?? null);
    // The exact turn the challenge's own intent occupied: the intent names the message it admitted, so
    // the slot a release clears is the turn of that message and not just this conversation's only one.
    const heldTurns =
      issued === null
        ? 0
        : await prisma.conversationTurn.count({
            where: {
              companyId: COMPANY_ID,
              conversationId: issued.conversationId,
              clientMessageId: issued.clientMessageId,
            },
          });
    const scoped =
      challenge === null || !CANONICAL_UUID.test(challenge.verificationId ?? '')
        ? { verification: null, slots: [], verdicts: [], completions: [], continuations: [] }
        : {
            verification: await prisma.verificationRecord.findUnique({
              where: {
                companyId_verificationId: {
                  companyId: COMPANY_ID,
                  verificationId: challenge.verificationId,
                },
              },
            }),
            slots: await prisma.verificationAttemptReservation.findMany({
              where: { companyId: COMPANY_ID, verificationId: challenge.verificationId },
              orderBy: { attemptNumber: 'asc' },
            }),
            verdicts: await prisma.conversationProofVerdict.findMany({
              where: { companyId: COMPANY_ID, verificationId: challenge.verificationId },
              orderBy: { attemptNumber: 'asc' },
            }),
            completions: await prisma.conversationProofCompletion.findMany({
              where: { companyId: COMPANY_ID, conversationId: challenge.conversationId },
            }),
            continuations: await prisma.conversationContinuation.findMany({
              where: { companyId: COMPANY_ID, conversationId: challenge.conversationId },
            }),
          };
    return {
      intent:
        intent === null
          ? null
          : {
              state: intent.state,
              generation: intent.generation,
              issueKeyDigest: scopedDigest(intent.issueKey),
              verificationDigest: scopedDigest(intent.verificationId),
              expiresAt: isoOrNull(intent.expiresAt),
              activatedAt: isoOrNull(intent.activatedAt),
              promptedAt: isoOrNull(intent.promptedAt),
              terminalAt: isoOrNull(intent.terminalAt),
            },
      /**
       * The intent the challenge itself was persisted on, found by this challenge's own immutable
       * verification identity rather than by position, and reduced to its stage facts alone: no
       * identity of any kind leaves this projection. Comparing it with `intent` is what makes every
       * later statement about "this challenge's intent" a statement about the row it was issued on.
       */
      issuedIntent:
        issued === null
          ? null
          : {
              state: issued.state,
              generation: issued.generation,
              expiresAt: isoOrNull(issued.expiresAt),
              activatedAt: isoOrNull(issued.activatedAt),
              promptedAt: isoOrNull(issued.promptedAt),
              terminalAt: isoOrNull(issued.terminalAt),
            },
      verification:
        scoped.verification === null
          ? null
          : {
              status: scoped.verification.status,
              failureReason: scoped.verification.failureReason ?? null,
              attemptsUsed: scoped.verification.attemptsUsed,
              expiresAt: isoOrNull(scoped.verification.expiresAt),
              completedAt: isoOrNull(scoped.verification.completedAt),
            },
      slots: scoped.slots.map((slot) => slot.outcome),
      verdicts: scoped.verdicts.map((verdict) => verdict.result),
      /**
       * The same numbered slots and verdicts, each with a scoped digest of the opaque reservation
       * identity and of the submission reference it was counted for: every value is a deterministic
       * server derivation reduced to a digest, never a proof, an answer, a reference or a row.
       */
      slotsFacts: scoped.slots.map((slot) => ({
        attemptNumber: slot.attemptNumber,
        correlationDigest: scopedDigest(slot.reservationId),
        submissionDigest: scopedDigest(slot.submissionRef ?? null),
        outcome: slot.outcome,
      })),
      verdictFacts: scoped.verdicts.map((verdict) => ({
        attemptNumber: verdict.attemptNumber,
        correlationDigest: scopedDigest(verdict.reservationId),
        submissionDigest: scopedDigest(verdict.submissionRef),
        result: verdict.result,
        settledAt: isoOrNull(verdict.settledAt),
      })),
      /**
       * The exact occupied turn of the message this challenge's own intent admitted, counted by that
       * owner, or zero once it is released.
       */
      heldTurns,
      /** The whole conversation's turn count beside it: one occupied slot, or none once released. */
      occupiedTurns:
        scoped.verification === null
          ? 0
          : await prisma.conversationTurn.count({
              where: { companyId: COMPANY_ID, conversationId: challenge.conversationId },
            }),
      completions: scoped.completions.map((completion) => completion.state),
      continuations: scoped.continuations.map((continuation) => continuation.state),
      identityVerifiedEvents: await prisma.auditEventRecord.count({
        where: { companyId: COMPANY_ID, kind: 'identity_verified' },
      }),
      /**
       * The success events themselves, reduced to the three facts that pin one to one grant: its
       * deterministic id, the case it belongs to and the submission reference it was derived from.
       * All three are deterministic derivations and instants, never a proof or a secret.
       */
      identityVerifiedAudits: (
        await prisma.auditEventRecord.findMany({
          where: { companyId: COMPANY_ID, kind: 'identity_verified' },
          orderBy: { occurredAt: 'asc' },
          select: { eventId: true, caseId: true, occurredAt: true, details: true },
        })
      ).map((event) => ({
        eventId: event.eventId,
        caseId: event.caseId,
        occurredAt: isoOrNull(event.occurredAt),
        submissionRef:
          event.details !== null && typeof event.details === 'object' && 'submissionRef' in event.details
            ? event.details.submissionRef
            : null,
      })),
      withheldEvents: await prisma.auditEventRecord.count({
        where: { companyId: COMPANY_ID, kind: 'verification_withheld' },
      }),
      /**
       * The link this grant owes and the held link its challenge would carry, counted on this
       * connection: one linked channel names this exact challenge's success, and one held delivery
       * names the challenge a conversation's admitted message is waiting on. Both are counts.
       */
      linkedChannels:
        scoped.verification === null
          ? 0
          : await prisma.caseLinkedChannel.count({
              where: { companyId: COMPANY_ID, verificationId: challenge.verificationId },
            }),
      heldLinks:
        scoped.verification === null
          ? 0
          : await prisma.inboundDelivery.count({
              where: { companyId: COMPANY_ID, heldVerificationId: challenge.verificationId },
            }),
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/** The stage facts the keyed readback and the unkeyed one both carry. */
const OWNED_INTENT_FACTS = ['state', 'generation', 'expiresAt', 'activatedAt', 'promptedAt', 'terminalAt'];

/**
 * Whether this readback's intent is the one the challenge was actually persisted on.
 *
 * `issuedIntent` is the row found by the challenge's own immutable verification identity, so equality
 * of its stage facts with the plain readback is what lets a lane say "this challenge's intent, its
 * issue key and its occupied turn" instead of whichever intent the tenant happened to hold first. A
 * readback with no keyed row, or with no intent at all, owns nothing.
 */
function ownedByIssuedIntent(state) {
  if (state === null || state === undefined || state.issuedIntent === null || state.intent === null) return false;
  return OWNED_INTENT_FACTS.every((fact) => state.issuedIntent[fact] === state.intent[fact]);
}

/**
 * The terminal stage of one withholding, or `null` unless its details are exactly the closed shape.
 *
 * A withholding carries one fact and nothing else: the stage the challenge ended at. An extra key, a
 * missing one or a value that is not a stage is not the shape this release writes, so it is reported
 * as no closed stage at all rather than as a near match.
 */
function closedWithholdingTerminal(details) {
  if (details === null || typeof details !== 'object' || Array.isArray(details)) return null;
  const keys = Object.keys(details);
  if (keys.length !== 1 || keys[0] !== 'terminal') return null;
  const terminal = details.terminal;
  return terminal === 'expired' || terminal === 'unavailable' ? terminal : null;
}

/**
 * The challenge's own persisted intent and proof scope, read back keyed by its verification identity.
 *
 * `readProofState` resolves the intent this tenant holds first and states the keyed row beside it, which
 * is a lifecycle comparison: two intents can stand at the same stage with the same instants, so equal
 * facts are not an identity. This read is keyed instead. The intent is the row the challenge was
 * actually persisted on, found by its exact immutable verification identity, and the application's one
 * `ConversationProofScope` record is read separately from it — by that same tenant and identity, which
 * is the scope's whole primary key, so exactly one row can answer — so each of them has to agree with
 * the challenge tuple on its own and neither is inferred from the other. The scope's issue key is then
 * compared with the intent's, and its conversation, case and admitted message with the challenge's own
 * conversation, so "this challenge's case", "this challenge's message" and "this challenge's issue key"
 * are statements about rows found by identity.
 *
 * The case's own `verification_withheld` facts are projected here too, and each is compared with the
 * deterministic event id the caller derives from the company, the verification identity and the derived
 * submission: either the exact case-scoped withholding of this settlement, at its own cutoff and with
 * the closed `{ terminal }` details, or nothing. Only typed stages, instants, booleans and scoped
 * digests leave this function; `issueKey` is the one opaque value the caller may hand to the provider's
 * own read, and it is never reported.
 */
async function readChallengeBinding(databaseUrl, challenge, expectedWithheldEventId) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const verificationId = challenge?.verificationId ?? '';
    if (!CANONICAL_UUID.test(verificationId)) {
      return { issueKey: null, facts: { intent: null, scope: null, withheldFacts: [] } };
    }
    const intent = await prisma.conversationIssuanceIntent.findUnique({
      where: { companyId_verificationId: { companyId: COMPANY_ID, verificationId } },
    });
    const scope = await prisma.conversationProofScope.findFirst({
      where: { companyId: COMPANY_ID, verificationId },
    });
    const withheld =
      scope === null
        ? []
        : await prisma.auditEventRecord.findMany({
            where: { companyId: COMPANY_ID, kind: 'verification_withheld', caseId: scope.caseId },
            orderBy: { occurredAt: 'asc' },
            select: { eventId: true, caseId: true, occurredAt: true, details: true },
          });
    // What each row says about the challenge it is compared with, stated as four named facts.
    const against = (conversationId, challengeAlias, verification, expiresAt) => ({
      conversationMatchesChallenge: conversationId === challenge.conversationId,
      aliasMatchesChallenge: challengeAlias === challenge.challengeAlias,
      verificationMatchesChallenge: verification === challenge.verificationId,
      deadlineMatchesChallenge: isoOrNull(expiresAt) === challenge.expiresAt,
    });
    return {
      issueKey: intent?.issueKey ?? null,
      facts: {
        intent:
          intent === null
            ? null
            : {
                state: intent.state,
                generation: intent.generation,
                issueKeyDigest: scopedDigest(intent.issueKey),
                verificationDigest: scopedDigest(intent.verificationId),
                conversationDigest: scopedDigest(intent.conversationId),
                challengeAliasDigest: scopedDigest(intent.challengeAlias),
                caseDigest: scopedDigest(intent.caseId),
                clientMessageDigest: scopedDigest(intent.clientMessageId),
                expiresAt: isoOrNull(intent.expiresAt),
                activatedAt: isoOrNull(intent.activatedAt),
                terminalAt: isoOrNull(intent.terminalAt),
                ...against(intent.conversationId, intent.challengeAlias, intent.verificationId, intent.expiresAt),
              },
        scope:
          scope === null
            ? null
            : {
                issueKeyDigest: scopedDigest(scope.issueKey),
                verificationDigest: scopedDigest(scope.verificationId),
                conversationDigest: scopedDigest(scope.conversationId),
                challengeAliasDigest: scopedDigest(scope.challengeAlias),
                caseDigest: scopedDigest(scope.caseId),
                clientMessageDigest: scopedDigest(scope.clientMessageId),
                attemptLimit: scope.attemptLimit,
                expiresAt: isoOrNull(scope.expiresAt),
                issueKeyMatchesIntent: intent !== null && scope.issueKey === intent.issueKey,
                ...against(scope.conversationId, scope.challengeAlias, scope.verificationId, scope.expiresAt),
              },
        withheldFacts: withheld.map((event) => ({
          eventDigest: scopedDigest(event.eventId),
          caseDigest: scopedDigest(event.caseId),
          matchesExpected: expectedWithheldEventId !== null && event.eventId === expectedWithheldEventId,
          occurredAt: isoOrNull(event.occurredAt),
          terminal: closedWithholdingTerminal(event.details),
        })),
      },
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/**
 * Whether this keyed readback's intent and its own proof scope both state the challenge in hand.
 *
 * The intent has to be the row this verification identity persisted, and the scope the one the
 * application recorded for it: each is compared with the challenge tuple separately, on its
 * conversation, its alias, its verification identity and its deadline, and the scope is compared with
 * the intent on the issue key, the case and the admitted message. A readback with no keyed intent, no
 * scope, or a scope that merely resembles one is not this challenge.
 */
function boundToChallenge(facts) {
  const intent = facts?.intent ?? null;
  const scope = facts?.scope ?? null;
  if (intent === null || scope === null) return false;
  return (
    intent.conversationMatchesChallenge &&
    intent.aliasMatchesChallenge &&
    intent.verificationMatchesChallenge &&
    intent.deadlineMatchesChallenge &&
    scope.conversationMatchesChallenge &&
    scope.aliasMatchesChallenge &&
    scope.verificationMatchesChallenge &&
    scope.deadlineMatchesChallenge &&
    scope.issueKeyMatchesIntent &&
    intent.caseDigest !== null &&
    intent.clientMessageDigest !== null &&
    scope.caseDigest === intent.caseDigest &&
    scope.clientMessageDigest === intent.clientMessageDigest
  );
}

/** The identity facts of one challenge: the digests a second read of the same rows must reproduce. */
const CHALLENGE_IDENTITY_FACTS = [
  'issueKeyDigest',
  'verificationDigest',
  'conversationDigest',
  'challengeAliasDigest',
  'caseDigest',
  'clientMessageDigest',
];

/**
 * Whether two keyed readbacks describe the same challenge, whatever stage each was read at.
 *
 * This is what makes "the same issue key, verification, alias and case" a comparison of one read with
 * another rather than of a read with itself: every digest a readback carries must be the same value in
 * both, on the intent and on the scope.
 */
function sameChallengeIdentity(left, right) {
  if (left?.intent == null || left?.scope == null || right?.intent == null || right?.scope == null) return false;
  return CHALLENGE_IDENTITY_FACTS.every(
    (fact) => left.intent[fact] === right.intent[fact] && left.scope[fact] === right.scope[fact],
  );
}

/**
 * The provider's own ledger, counted strictly per this challenge, on this driver's own connection.
 *
 * One invocation is one actual check entry and one result is one realized verdict, so a run that
 * answered from a persisted verdict and never called the provider again is visible as two unchanged
 * numbers. Several application fixtures may share one isolated provider ledger, so every count here is
 * narrowed to this tenant *and* this exact verification: a row another challenge wrote is never
 * counted, whatever its correlation says.
 *
 * When the caller passes the numbered slots' own correlation digests, in attempt order, each slot is
 * also stated on its own as `attribution`: the provider's correlation of a check *is* the reservation
 * it was counted for, so this is the fact that one slot was checked once and another was never checked
 * at all — the earlier settled mismatch and the later slot still awaiting its terminal settlement can
 * never be read as one another. Every entry carries the scoped digests of the issue keys its own rows
 * were written under, so the expected issue key is attributed to them by comparison; a slot with no
 * row has none, which is the zero this lane states. Nothing but counts, typed outcomes and digests this
 * driver computed leaves here.
 */
async function readProofLedger(ledgerDsn, challenge, correlations = []) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: ledgerDsn });
  try {
    if (challenge === null || !CANONICAL_UUID.test(challenge.verificationId ?? '')) {
      return { invocations: 0, results: 0, outcomes: [], attribution: [] };
    }
    const invocations = await prisma.$queryRaw`
      SELECT count(*)::int AS count FROM conversations_fixture.proof_check_invocation
      WHERE company_id = ${COMPANY_ID}::uuid AND verification_id = ${challenge.verificationId}::uuid`;
    const results = await prisma.$queryRaw`
      SELECT outcome FROM conversations_fixture.proof_check_result
      WHERE company_id = ${COMPANY_ID}::uuid AND verification_id = ${challenge.verificationId}::uuid`;
    const entries = await prisma.$queryRaw`
      SELECT correlation::text AS correlation, issue_key::text AS issue_key, count(*)::int AS count
      FROM conversations_fixture.proof_check_invocation
      WHERE company_id = ${COMPANY_ID}::uuid AND verification_id = ${challenge.verificationId}::uuid
      GROUP BY 1, 2`;
    const realized = await prisma.$queryRaw`
      SELECT correlation::text AS correlation, issue_key::text AS issue_key, outcome
      FROM conversations_fixture.proof_check_result
      WHERE company_id = ${COMPANY_ID}::uuid AND verification_id = ${challenge.verificationId}::uuid`;
    const buckets = new Map();
    const bucketOf = (correlation) => {
      const digest = scopedDigest(correlation);
      const found = buckets.get(digest) ?? { invocations: 0, results: 0, outcomes: [], issueKeyDigests: new Set() };
      buckets.set(digest, found);
      return found;
    };
    for (const row of entries) {
      const found = bucketOf(row.correlation);
      found.invocations += Number(row.count ?? 0);
      found.issueKeyDigests.add(scopedDigest(row.issue_key));
    }
    for (const row of realized) {
      const found = bucketOf(row.correlation);
      found.results += 1;
      found.outcomes.push(row.outcome);
      found.issueKeyDigests.add(scopedDigest(row.issue_key));
    }
    const attribution = correlations.map((correlationDigest, index) => {
      const found = buckets.get(correlationDigest) ?? {
        invocations: 0,
        results: 0,
        outcomes: [],
        issueKeyDigests: new Set(),
      };
      return {
        attemptNumber: index + 1,
        correlationDigest,
        invocations: found.invocations,
        results: found.results,
        outcomes: found.outcomes.sort(),
        issueKeyDigests: [...found.issueKeyDigests].sort(),
      };
    });
    return {
      invocations: invocations[0]?.count ?? 0,
      results: results.length,
      outcomes: results.map((row) => row.outcome).sort(),
      attribution,
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/**
 * The provider's own issuance records for exactly this challenge, on its own connection.
 *
 * The application states its proof scope from its own rows; this states the provider's side of the same
 * binding from the separate ledger, so neither store is read through the other. One entry is one actual
 * issue call, one acceptance is the one realization under the exact `(tenant, issue key)`, and that
 * acceptance is only this challenge's when it names this verification identity and this deadline. A
 * read-only lookup writes nothing here, so these counts are unaffected by this driver's own reads, and
 * only counts, instants and scoped digests leave this function.
 */
async function readIssuanceBindings(ledgerDsn, challenge, issueKey) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: ledgerDsn });
  try {
    if (
      issueKey === null ||
      !CANONICAL_UUID.test(issueKey) ||
      !CANONICAL_UUID.test(challenge?.verificationId ?? '')
    ) {
      return { invocations: 0, acceptance: null };
    }
    const invocations = await prisma.$queryRaw`
      SELECT count(*)::int AS count FROM conversations_fixture.issuance_invocation
      WHERE company_id = ${COMPANY_ID}::uuid AND verification_id = ${challenge.verificationId}::uuid
        AND issue_key = ${issueKey}::uuid`;
    const acceptances = await prisma.$queryRaw`
      SELECT verification_id::text AS "verificationId", issue_key::text AS "issueKey",
        expires_at AS "expiresAt", accepted_at AS "acceptedAt"
      FROM conversations_fixture.issuance_acceptance
      WHERE company_id = ${COMPANY_ID}::uuid AND issue_key = ${issueKey}::uuid
        AND verification_id = ${challenge.verificationId}::uuid`;
    const row = acceptances[0] ?? null;
    return {
      invocations: invocations[0]?.count ?? 0,
      acceptance:
        row === null
          ? null
          : {
              verificationDigest: scopedDigest(row.verificationId),
              issueKeyDigest: scopedDigest(row.issueKey),
              expiresAt: isoOrNull(row.expiresAt),
              acceptedAt: isoOrNull(row.acceptedAt),
            },
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

// ------------------------------------------------------------------------------------- main

/** The shared setup: admit, drain into one prepared intent, activate and publish the challenge. */
function setUpChallenge(databaseUrl, ledgerDsn) {
  const admission = runAdmission(databaseUrl);
  check('the trusted smoke admitted one conversation with the proof scope', admission.ok, admission.output);
  if (!admission.ok) return null;

  const preparation = runIssuanceRole('--prepare', databaseUrl, null, PREPARE_CLOCK);
  check(
    'a preparation-only process drained that turn into one prepared intent',
    preparation.report?.work?.prepared === 1,
    preparation.output,
  );
  if (!preparation.ok) return null;

  const issued = runIssuanceRole('--issue', databaseUrl, ledgerDsn, ISSUE_CLOCK);
  check(
    'one lifecycle process accepted the issue and activated the challenge',
    (issued.report?.issuance?.activated ?? 0) >= 1,
    issued.output,
  );
  if (!issued.ok) return null;
  return admission.conversationId;
}

/**
 * The existing fixture, resumed: the challenge an earlier run already issued and activated.
 *
 * Nothing is admitted, prepared or issued, so the owner's already-populated fixture keeps its single
 * conversation, its single challenge and its untouched attempt budget. This is the rerun a parent uses
 * while the first product gate is still being worked, and it needs no offline SDK at all.
 */
function resumeChallenge(databaseUrl, ledgerDsn) {
  const read = runProofRole('--tuple', databaseUrl, ledgerDsn, ADMISSION_CLOCK);
  const challenge = read.tuple?.challenge ?? null;
  check(
    'the existing fixture already holds one active challenge, so nothing is admitted, prepared or issued',
    read.ok && challenge !== null && typeof challenge.expiresAt === 'string',
    read.output,
  );
  if (challenge === null) return null;
  return { conversationId: challenge.conversationId, challenge };
}

/**
 * The ordinary order: mismatch and its exact replay, then a match whose verdict survives a crash,
 * the settlement that survives the next one, and one completion written exactly once.
 */
async function runOrdinaryOrder(databaseUrl, ledgerDsn, challenge) {
  if (challenge === null) return;

  const mismatch = runProofRole('--submit', databaseUrl, ledgerDsn, MISMATCH_CLOCK, {
    mismatch: true,
    submissionId: SUBMISSION_MISMATCH,
  });
  check(
    'one offered mismatch is a typed verdict and grants nothing',
    mismatch.report?.ok === true &&
      mismatch.report.outcome === 'mismatched' &&
      mismatch.report.status === 200,
    mismatch.output,
  );
  if (mismatch.report?.outcome !== 'mismatched') return;

  const replayedMismatch = runProofRole('--retry', databaseUrl, ledgerDsn, MISMATCH_REPLAY_CLOCK, {
    submissionId: SUBMISSION_MISMATCH,
  });
  check(
    'the exact retry of the mismatching submission answers the same typed verdict before the deadline, and calls nothing',
    replayedMismatch.report?.ok === true &&
      replayedMismatch.report.outcome === 'mismatched' &&
      replayedMismatch.report.status === 200,
    replayedMismatch.output,
  );

  const afterMismatch = await readProofState(databaseUrl, challenge);
  const mismatchLedger = await readProofLedger(ledgerDsn, challenge);
  check(
    'that one mismatch and its replay left one counted slot, one mismatched verdict, no grant and exactly one provider call',
    JSON.stringify(afterMismatch.slots) === JSON.stringify(['mismatched']) &&
      JSON.stringify(afterMismatch.verdicts) === JSON.stringify(['mismatched']) &&
      afterMismatch.completions.length === 0 &&
      afterMismatch.continuations.length === 0 &&
      afterMismatch.identityVerifiedEvents === 0 &&
      mismatchLedger.invocations === 1 &&
      mismatchLedger.results === 1 &&
      JSON.stringify(mismatchLedger.outcomes) === JSON.stringify(['mismatched']),
    JSON.stringify({ state: afterMismatch, ledger: mismatchLedger }),
  );

  const checked = runProofRole('--submit', databaseUrl, ledgerDsn, MATCH_CLOCK, {
    seam: '--crash-check',
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'the matching submission stopped after the provider verdict was durable and before anything settled it',
    checked.ok && checked.stopped,
    checked.output,
  );
  if (!checked.stopped) return;

  const settled = runProofRole('--retry', databaseUrl, ledgerDsn, RETRY_CLOCK, {
    seam: '--crash-settlement',
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'the fresh bodyless retry recovered that slot from the provider record and stopped once the verdict and its completion were durable',
    settled.ok && settled.stopped,
    settled.output,
  );
  if (!settled.stopped) return;

  const afterSettlement = await readProofState(databaseUrl, challenge);
  const settlementLedger = await readProofLedger(ledgerDsn, challenge);
  check(
    'the settlement committed the verified verdict and the outstanding completion the app owes, with one counted slot per submission and no second provider call',
    JSON.stringify(afterSettlement.slots) === JSON.stringify(['mismatched', 'matched']) &&
      JSON.stringify(afterSettlement.verdicts) === JSON.stringify(['mismatched', 'verified']) &&
      JSON.stringify(afterSettlement.completions) === JSON.stringify(['outstanding']) &&
      afterSettlement.continuations.length === 0 &&
      settlementLedger.invocations === 2 &&
      settlementLedger.results === 2 &&
      JSON.stringify(settlementLedger.outcomes) === JSON.stringify(['matched', 'mismatched']),
    JSON.stringify({ state: afterSettlement, ledger: settlementLedger }),
  );

  const pending = runProofRole('--complete', databaseUrl, ledgerDsn, RETRY_CLOCK, {
    seam: '--crash-completion',
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'the completer stopped once its link, event, move and continuation stood inside its own transaction and before that transaction returned',
    pending.ok && pending.stopped,
    pending.output,
  );
  const afterCrashedCompletion = await readProofState(databaseUrl, challenge);
  check(
    'the exit rolled that transaction back: no link, no audit event, no completion move and no continuation stand, so the completion is still outstanding',
    JSON.stringify(afterCrashedCompletion.completions) === JSON.stringify(['outstanding']) &&
      afterCrashedCompletion.continuations.length === 0 &&
      afterCrashedCompletion.identityVerifiedEvents === 0 &&
      afterCrashedCompletion.withheldEvents === 0 &&
      afterCrashedCompletion.linkedChannels === 0,
    JSON.stringify(afterCrashedCompletion),
  );

  const replayedMatch = runProofRole('--retry', databaseUrl, ledgerDsn, COMPLETE_CLOCK, {
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'the exact retry of the settled submission answers `200 verified` from its persisted verdict and repairs the completion in that same call',
    replayedMatch.report?.ok === true &&
      replayedMatch.report.outcome === 'verified' &&
      replayedMatch.report.status === 200,
    replayedMatch.output,
  );

  const completed = runProofRole('--complete', databaseUrl, ledgerDsn, COMPLETE_CLOCK, {
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'a fresh completer acknowledges the same completion as an exact replay and queues one continuation',
    completed.report?.ok === true &&
      completed.report.kind === 'completed' &&
      completed.report.completed === false &&
      completed.report.continuationQueued === true,
    completed.output,
  );

  const final = await readProofState(databaseUrl, challenge);
  const finalLedger = await readProofLedger(ledgerDsn, challenge);
  check(
    'the finished challenge holds one completed completion, one linked channel, one queued continuation and one identity event, and the provider was called exactly twice in total',
    final.verification?.status === 'succeeded' &&
      final.verification?.attemptsUsed === 2 &&
      JSON.stringify(final.completions) === JSON.stringify(['completed']) &&
      JSON.stringify(final.continuations) === JSON.stringify(['queued']) &&
      final.identityVerifiedEvents === 1 &&
      final.withheldEvents === 0 &&
      final.linkedChannels === 1 &&
      final.intent?.state === 'active' &&
      finalLedger.invocations === 2 &&
      finalLedger.results === 2,
    JSON.stringify({ state: final, ledger: finalLedger }),
  );
}

/**
 * The pending half: one counted slot the provider never answered, strictly before the deadline.
 *
 * The slot is counted by a process that stops at the after-reservation seam, so the provider is never
 * asked. The bodyless retry then reads the slot, asks the provider's read-only lookup, finds no result
 * and answers `503 verification_pending`: nothing is settled, nothing is granted, and no check is
 * invoked. A code-bearing request for the same submission is refused without a second slot. At the
 * challenge's own deadline the exact bodyless retry answers the same public `409
 * verification_unavailable`, settles the one slot as unknown with one expired verdict and one
 * withholding, clears the held link and writes no grant and no provider call; a repeated retry
 * compares those effects and finds none extra.
 */
async function runPendingHalf(databaseUrl, ledgerDsn, challenge) {
  if (challenge === null) return;

  const counted = runProofRole('--submit', databaseUrl, ledgerDsn, PENDING_SLOT_CLOCK, {
    seam: '--crash-slot',
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'the matching submission stopped once its counted slot was durable and before the provider was called',
    counted.ok && counted.stopped,
    counted.output,
  );
  if (!counted.stopped) return;

  const countedState = await readProofState(databaseUrl, challenge);
  const countedLedger = await readProofLedger(ledgerDsn, challenge);
  check(
    'exactly one slot is counted for this challenge, unresolved, and the provider holds no check and no verdict for it',
    JSON.stringify(countedState.slots) === JSON.stringify(['pending']) &&
      countedState.verdicts.length === 0 &&
      countedState.completions.length === 0 &&
      countedLedger.invocations === 0 &&
      countedLedger.results === 0,
    JSON.stringify({ state: countedState, ledger: countedLedger }),
  );

  const retried = runProofRole('--retry', databaseUrl, ledgerDsn, PENDING_RETRY_CLOCK, {
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'the bodyless retry of a slot with no provider result answers `503 verification_pending` and settles nothing',
    retried.report?.ok === false &&
      retried.report.status === 503 &&
      retried.report.code === 'temporarily_unavailable' &&
      retried.report.reason === 'verification_pending',
    retried.output,
  );

  const refused = runProofRole('--submit', databaseUrl, ledgerDsn, PENDING_RETRY_CLOCK, {
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'a code-bearing request for that same submission is refused without taking a second slot',
    refused.report?.ok === false &&
      refused.report.status === 409 &&
      refused.report.code === 'verification_unavailable',
    refused.output,
  );

  const afterRetry = await readProofState(databaseUrl, challenge);
  const afterRetryLedger = await readProofLedger(ledgerDsn, challenge);
  check(
    'the retry and the refused request left the one unresolved slot exactly as it was, with no verdict, no grant and no provider call',
    JSON.stringify(afterRetry.slots) === JSON.stringify(['pending']) &&
      afterRetry.verdicts.length === 0 &&
      afterRetry.completions.length === 0 &&
      afterRetry.continuations.length === 0 &&
      afterRetryLedger.invocations === 0 &&
      afterRetryLedger.results === 0,
    JSON.stringify({ state: afterRetry, ledger: afterRetryLedger }),
  );

  if (typeof challenge.expiresAt !== 'string') {
    check('the counted challenge carries its own deadline', false, 'the tuple carried no deadline');
    return;
  }

  const expiredTuple = { conversationId: challenge.conversationId, challengeAlias: challenge.challengeAlias };

  // The caller-free deadline pass: one ordinary maintenance run at the challenge's own immutable
  // deadline. It presents no credential, names no submission and contacts no provider, and it is the
  // cadence a deployment runs whether or not the customer ever retries.
  const sweep = runProofRole('--repair', databaseUrl, ledgerDsn, challenge.expiresAt);
  check(
    'an ordinary maintenance pass at the deadline retires the one counted slot with no credential and no provider: one scanned, one expired, none paused',
    sweep.ok &&
      sweep.report?.status === 'maintenance' &&
      sweep.report.proofExpiry?.scanned === 1 &&
      sweep.report.proofExpiry?.expired === 1 &&
      sweep.report.proofExpiry?.paused === 0,
    sweep.output,
  );

  const expiredState = await readProofState(databaseUrl, challenge);
  const expiredLedger = await readProofLedger(ledgerDsn, challenge);
  check(
    'the deadline pass settled the one counted slot as unknown with one expired verdict and one withholding, and left no held link, no grant and no provider call',
    JSON.stringify(expiredState.slots) === JSON.stringify(['unknown']) &&
      JSON.stringify(expiredState.verdicts) === JSON.stringify(['expired']) &&
      expiredState.withheldEvents === 1 &&
      expiredState.heldLinks === 0 &&
      expiredState.identityVerifiedEvents === 0 &&
      expiredState.completions.length === 0 &&
      expiredState.continuations.length === 0 &&
      expiredState.linkedChannels === 0 &&
      expiredLedger.invocations === 0 &&
      expiredLedger.results === 0,
    JSON.stringify({ state: expiredState, ledger: expiredLedger }),
  );

  // The same cadence a moment later: the slot is no longer waiting, so the scan finds nothing, no
  // event is appended and the provider is not asked anything.
  const sweptAgain = runProofRole('--repair', databaseUrl, ledgerDsn, challenge.expiresAt);
  check(
    'a repeated maintenance pass at the same deadline scans nothing and retires nothing',
    sweptAgain.ok &&
      sweptAgain.report?.status === 'maintenance' &&
      sweptAgain.report.proofExpiry?.scanned === 0 &&
      sweptAgain.report.proofExpiry?.expired === 0,
    sweptAgain.output,
  );

  const sweptAgainState = await readProofState(databaseUrl, challenge);
  const sweptAgainLedger = await readProofLedger(ledgerDsn, challenge);
  check(
    'the repeated deadline pass appended no second withholding and asked the provider nothing',
    JSON.stringify(sweptAgainState.slots) === JSON.stringify(expiredState.slots) &&
      JSON.stringify(sweptAgainState.verdicts) === JSON.stringify(expiredState.verdicts) &&
      sweptAgainState.withheldEvents === expiredState.withheldEvents &&
      sweptAgainState.heldLinks === expiredState.heldLinks &&
      sweptAgainState.identityVerifiedEvents === expiredState.identityVerifiedEvents &&
      JSON.stringify(sweptAgainState.completions) === JSON.stringify(expiredState.completions) &&
      JSON.stringify(sweptAgainState.continuations) === JSON.stringify(expiredState.continuations) &&
      sweptAgainState.linkedChannels === expiredState.linkedChannels &&
      sweptAgainLedger.invocations === expiredLedger.invocations &&
      sweptAgainLedger.results === expiredLedger.results,
    JSON.stringify({ before: expiredState, after: sweptAgainState, ledger: sweptAgainLedger }),
  );

  const expiredRetry = runProofRole('--retry', databaseUrl, ledgerDsn, challenge.expiresAt, {
    tuple: expiredTuple,
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'the bodyless retry at the challenge deadline answers the approved public `409 verification_unavailable`',
    expiredRetry.report?.ok === false &&
      expiredRetry.report.status === 409 &&
      expiredRetry.report.code === 'verification_unavailable',
    expiredRetry.output,
  );

  const repeated = runProofRole('--retry', databaseUrl, ledgerDsn, challenge.expiresAt, {
    tuple: expiredTuple,
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'the repeated bodyless retry at the deadline answers the same public `409 verification_unavailable`',
    repeated.report?.ok === false &&
      repeated.report.status === 409 &&
      repeated.report.code === 'verification_unavailable',
    repeated.output,
  );

  const repeatedState = await readProofState(databaseUrl, challenge);
  const repeatedLedger = await readProofLedger(ledgerDsn, challenge);
  check(
    'the repeated retry wrote nothing further: the same one unknown slot, the same one expired verdict and one withholding, and no held link, grant or provider call',
    JSON.stringify(repeatedState.slots) === JSON.stringify(expiredState.slots) &&
      JSON.stringify(repeatedState.verdicts) === JSON.stringify(expiredState.verdicts) &&
      repeatedState.withheldEvents === expiredState.withheldEvents &&
      repeatedState.heldLinks === expiredState.heldLinks &&
      repeatedState.identityVerifiedEvents === expiredState.identityVerifiedEvents &&
      JSON.stringify(repeatedState.completions) === JSON.stringify(expiredState.completions) &&
      JSON.stringify(repeatedState.continuations) === JSON.stringify(expiredState.continuations) &&
      repeatedState.linkedChannels === expiredState.linkedChannels &&
      repeatedLedger.invocations === expiredLedger.invocations &&
      repeatedLedger.results === expiredLedger.results,
    JSON.stringify({ before: expiredState, after: repeatedState, ledger: repeatedLedger }),
  );
}

/**
 * The historical half: one settled match whose completer never ran, repaired as history.
 *
 * The submission stops through the after-settlement seam, so the verified verdict and the outstanding
 * completion are durable and the link, the event, the move and the continuation are not. One ordinary
 * Nest composition then takes a single maintenance pass at exactly the challenge's immutable deadline:
 * the bounded repair writes the history of that exact grant and retires the continuation of its closed
 * window, and the same pass's issuance stage then reads a challenge with no owed work, so its terminal
 * decision is the expiry itself. This role mints no credential and opens no endpoint.
 */
async function runHistoricalHalf(databaseUrl, ledgerDsn, challenge) {
  if (challenge === null) return;
  if (typeof challenge.expiresAt !== 'string') {
    check('the active challenge carries its own deadline', false, 'the tuple carried no deadline');
    return;
  }

  const { identityVerifiedEventId } = apiRequire('./dist/conversations/proof-service.js');
  const { challengeSubmissionRequestId } = apiRequire('@teekirol/guardrails');
  const settledRef = challengeSubmissionRequestId(COMPANY_ID, challenge.verificationId, SUBMISSION_MATCH);
  const expectedEventId = identityVerifiedEventId(COMPANY_ID, challenge.verificationId, settledRef);

  const settled = runProofRole('--submit', databaseUrl, ledgerDsn, MATCH_CLOCK, {
    seam: '--crash-settlement',
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'the matching submission stopped once its verified verdict and the outstanding completion it owes were durable, before any completer ran',
    settled.ok && settled.stopped,
    settled.output,
  );
  if (!settled.stopped) return;

  const afterSettlement = await readProofState(databaseUrl, challenge);
  const settlementLedger = await readProofLedger(ledgerDsn, challenge);
  check(
    'that crash left exactly this grant outstanding: one matched slot, one verified verdict, no link, no event, no continuation and one provider call',
    JSON.stringify(afterSettlement.slots) === JSON.stringify(['matched']) &&
      JSON.stringify(afterSettlement.verdicts) === JSON.stringify(['verified']) &&
      JSON.stringify(afterSettlement.completions) === JSON.stringify(['outstanding']) &&
      afterSettlement.continuations.length === 0 &&
      afterSettlement.identityVerifiedEvents === 0 &&
      afterSettlement.identityVerifiedAudits.length === 0 &&
      afterSettlement.linkedChannels === 0 &&
      settlementLedger.invocations === 1 &&
      settlementLedger.results === 1 &&
      JSON.stringify(settlementLedger.outcomes) === JSON.stringify(['matched']),
    JSON.stringify({ state: afterSettlement, ledger: settlementLedger }),
  );

  const expiry = challenge.expiresAt;
  const repairedPass = runProofRole('--repair', databaseUrl, ledgerDsn, expiry);
  const repair = repairedPass.report?.proofRepair ?? null;
  check(
    'one ordinary maintenance pass at the immutable expiry repaired the historical completion exactly once and retired the continuation of the closed window',
    repairedPass.report?.status === 'maintenance' &&
      Array.isArray(repairedPass.report?.errors) &&
      repairedPass.report.errors.length === 0 &&
      repair?.scanned === 1 &&
      repair?.repaired === 1 &&
      repair?.retired === 1 &&
      repair?.replayed === 0 &&
      repair?.paused === 0,
    repairedPass.output,
  );

  const history = await readProofState(databaseUrl, challenge);
  const historyLedger = await readProofLedger(ledgerDsn, challenge);
  check(
    'the history stands exactly once — one link, one success event for this exact settled match at the instant it was earned, one completed completion and one retired continuation — and the issuance stage then expired the challenge instead of deferring',
    history.verification?.status === 'succeeded' &&
      history.verification?.completedAt === MATCH_CLOCK &&
      JSON.stringify(history.completions) === JSON.stringify(['completed']) &&
      JSON.stringify(history.continuations) === JSON.stringify(['retired']) &&
      history.identityVerifiedEvents === 1 &&
      history.identityVerifiedAudits.length === 1 &&
      history.identityVerifiedAudits[0].eventId === expectedEventId &&
      history.identityVerifiedAudits[0].submissionRef === settledRef &&
      history.identityVerifiedAudits[0].occurredAt === MATCH_CLOCK &&
      history.linkedChannels === 1 &&
      history.heldLinks === 0 &&
      history.intent?.state === 'expired' &&
      history.withheldEvents === 1 &&
      historyLedger.invocations === 1 &&
      historyLedger.results === 1 &&
      JSON.stringify(historyLedger.outcomes) === JSON.stringify(['matched']),
    JSON.stringify({ state: history, ledger: historyLedger }),
  );

  const tuple = { conversationId: challenge.conversationId, challengeAlias: challenge.challengeAlias };
  const retried = runProofRole('--retry', databaseUrl, ledgerDsn, expiry, {
    tuple,
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'the bodyless retry after the repair is refused with the approved public `409 verification_unavailable`, and never with `200 verified`',
    retried.report?.ok === false &&
      retried.report.status === 409 &&
      retried.report.code === 'verification_unavailable',
    retried.output,
  );

  const afterRetry = await readProofState(databaseUrl, challenge);
  const retryLedger = await readProofLedger(ledgerDsn, challenge);
  check(
    'that refusal wrote nothing further: the history, the retirement, the expiry and the provider counts are exactly as the repair left them',
    JSON.stringify(afterRetry) === JSON.stringify(history) &&
      retryLedger.invocations === historyLedger.invocations &&
      retryLedger.results === historyLedger.results &&
      JSON.stringify(retryLedger.outcomes) === JSON.stringify(historyLedger.outcomes),
    JSON.stringify({ before: history, after: afterRetry, ledger: retryLedger }),
  );

  const secondPass = runProofRole('--repair', databaseUrl, ledgerDsn, expiry);
  const second = secondPass.report?.proofRepair ?? null;
  check(
    'a second ordinary maintenance pass at the same instant scans nothing outstanding and writes nothing',
    secondPass.report?.status === 'maintenance' &&
      Array.isArray(secondPass.report?.errors) &&
      secondPass.report.errors.length === 0 &&
      second?.scanned === 0 &&
      second?.repaired === 0 &&
      second?.retired === 0 &&
      second?.replayed === 0 &&
      second?.paused === 0,
    secondPass.output,
  );

  const rest = await readProofState(databaseUrl, challenge);
  const restLedger = await readProofLedger(ledgerDsn, challenge);
  check(
    'the second pass changed nothing at all: no second success event, no revived continuation, no new link and no provider call',
    JSON.stringify(rest) === JSON.stringify(afterRetry) &&
      restLedger.invocations === retryLedger.invocations &&
      restLedger.results === retryLedger.results &&
      JSON.stringify(restLedger.outcomes) === JSON.stringify(retryLedger.outcomes),
    JSON.stringify({ before: afterRetry, after: rest, ledger: restLedger }),
  );
}

/**
 * The sequential deadline order: one settled mismatch, then one counted slot nobody answers.
 *
 * This is a deterministic proof service-port reservation and timeout, and it is not a mounted socket
 * timeout: the compiled guarded service, its own numbered slot and the challenge's immutable deadline
 * decide everything, no listener is opened, no answer is dropped and no wall clock is read.
 *
 * The challenge is started exactly as the ordinary half starts it. One predetermined valid, well-formed
 * mismatching submission is settled first — through the existing mismatch path — so its typed verdict,
 * its numbered slot and its one provider check and realized effect are durable before anything else.
 * A later, sequential valid submission then stops through the existing counted-slot seam before the
 * provider is called, so that slot exists and no check does, on the same immutable issue key,
 * verification and correlation. No submission is concurrent, no provider return is late and no new
 * seam is used. A fresh worker reads the bodyless retry just before the exact deadline (503
 * `verification_pending`) and one ordinary caller-free pass there makes no terminal move. At exactly
 * the deadline the same cadence settles that counted slot as `unknown`, writes its one `expired` verdict
 * and one withholding, releases the exact occupied turn and leaves the earlier mismatch and its one
 * provider check intact. A repeated pass and a bodyless retry afterwards change nothing further.
 *
 * Every statement about "this challenge's slot", "its issue key" and "its occupied turn" is gated on
 * the intent the challenge was actually persisted on and on the turn that intent's own admitted message
 * occupies, each stated as a scoped digest or a keyed count: no raw reservation, submission reference,
 * verification identity or issue key is compared against the wrong row or printed in a failure line.
 */
async function runDeadlineOrderHalf(databaseUrl, ledgerDsn, challenge) {
  if (challenge === null) return;
  if (typeof challenge.expiresAt !== 'string') {
    check('the active challenge carries its own deadline', false, 'the tuple carried no deadline');
    return;
  }
  const { challengeSubmissionRequestId } = apiRequire('@teekirol/guardrails');
  const mismatchRef = challengeSubmissionRequestId(COMPANY_ID, challenge.verificationId, SUBMISSION_MISMATCH);
  const countedRef = challengeSubmissionRequestId(COMPANY_ID, challenge.verificationId, SUBMISSION_MATCH);
  const mismatchDigest = scopedDigest(mismatchRef);
  const countedDigest = scopedDigest(countedRef);
  const correlations = (state) => (state === null ? [] : state.slotsFacts.map((slot) => slot.correlationDigest));

  const mismatched = runProofRole('--submit', databaseUrl, ledgerDsn, MISMATCH_CLOCK, {
    mismatch: true,
    submissionId: SUBMISSION_MISMATCH,
  });
  check(
    'deadline order: one predetermined well-formed mismatch is a typed verdict and grants nothing',
    mismatched.report?.ok === true &&
      mismatched.report.status === 200 &&
      mismatched.report.outcome === 'mismatched',
    mismatched.output,
  );
  if (mismatched.report?.outcome !== 'mismatched') return;

  const afterMismatch = await readProofState(databaseUrl, challenge);
  const afterMismatchLedger = await readProofLedger(ledgerDsn, challenge, correlations(afterMismatch));
  const issueKeyDigest = afterMismatch.intent?.issueKeyDigest ?? null;
  const verificationDigest = afterMismatch.intent?.verificationDigest ?? null;
  const mismatchSlot = afterMismatch.slotsFacts[0] ?? null;
  check(
    'deadline order: on the intent this challenge was persisted on, that mismatch is one numbered slot for the exact submission and its own mismatched verdict, checked exactly once by the provider under this issue key',
    ownedByIssuedIntent(afterMismatch) &&
      afterMismatch.slotsFacts.length === 1 &&
      mismatchSlot?.attemptNumber === 1 &&
      mismatchSlot?.outcome === 'mismatched' &&
      mismatchSlot?.submissionDigest === mismatchDigest &&
      afterMismatch.verdictFacts.length === 1 &&
      afterMismatch.verdictFacts[0].result === 'mismatched' &&
      afterMismatch.verdictFacts[0].correlationDigest === mismatchSlot.correlationDigest &&
      afterMismatchLedger.invocations === 1 &&
      afterMismatchLedger.results === 1 &&
      JSON.stringify(afterMismatchLedger.outcomes) === JSON.stringify(['mismatched']) &&
      afterMismatchLedger.attribution.length === 1 &&
      afterMismatchLedger.attribution[0].attemptNumber === 1 &&
      afterMismatchLedger.attribution[0].correlationDigest === mismatchSlot.correlationDigest &&
      afterMismatchLedger.attribution[0].invocations === 1 &&
      afterMismatchLedger.attribution[0].results === 1 &&
      JSON.stringify(afterMismatchLedger.attribution[0].outcomes) === JSON.stringify(['mismatched']) &&
      JSON.stringify(afterMismatchLedger.attribution[0].issueKeyDigests) === JSON.stringify([issueKeyDigest]),
    JSON.stringify({ state: afterMismatch, ledger: afterMismatchLedger }),
  );
  if (mismatchSlot === null || issueKeyDigest === null || verificationDigest === null) return;

  // The later, sequential valid submission: the same counted slot the pending half counts, taken by a
  // process that stops before the provider and therefore leaves the one slot unresolved and unchecked.
  const counted = runProofRole('--submit', databaseUrl, ledgerDsn, MATCH_CLOCK, {
    seam: '--crash-slot',
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'deadline order: the later valid submission stopped once its own counted slot was durable and before the provider was called',
    counted.ok && counted.stopped,
    counted.output,
  );
  if (!counted.stopped) return;

  const stopped = await readProofState(databaseUrl, challenge);
  const stoppedLedger = await readProofLedger(ledgerDsn, challenge, correlations(stopped));
  const pendingSlot = stopped.slotsFacts[1] ?? null;
  check(
    'deadline order: one second numbered slot is unresolved for the exact later submission, the provider holds no check and no issue key for it, and the mismatch slot and its one check are unchanged',
    ownedByIssuedIntent(stopped) &&
      stopped.slotsFacts.length === 2 &&
      pendingSlot?.attemptNumber === 2 &&
      pendingSlot?.outcome === 'pending' &&
      pendingSlot?.submissionDigest === countedDigest &&
      pendingSlot?.correlationDigest !== mismatchSlot.correlationDigest &&
      JSON.stringify(stopped.slotsFacts[0]) === JSON.stringify(mismatchSlot) &&
      stopped.intent?.issueKeyDigest === issueKeyDigest &&
      stopped.intent?.verificationDigest === verificationDigest &&
      stoppedLedger.invocations === 1 &&
      stoppedLedger.results === 1 &&
      stoppedLedger.attribution.length === 2 &&
      stoppedLedger.attribution[1].attemptNumber === 2 &&
      stoppedLedger.attribution[1].correlationDigest === pendingSlot.correlationDigest &&
      stoppedLedger.attribution[1].invocations === 0 &&
      stoppedLedger.attribution[1].results === 0 &&
      stoppedLedger.attribution[1].outcomes.length === 0 &&
      stoppedLedger.attribution[1].issueKeyDigests.length === 0 &&
      JSON.stringify(stoppedLedger.attribution[0]) === JSON.stringify(afterMismatchLedger.attribution[0]),
    JSON.stringify({ state: stopped, ledger: stoppedLedger }),
  );
  if (pendingSlot === null) return;

  // Strictly before the challenge's own immutable deadline: one new worker reads the pending answer and
  // one ordinary caller-free pass runs, which is the cadence a deployment takes whether or not the
  // customer retries.
  const justBefore = new Date(Date.parse(challenge.expiresAt) - 1_000).toISOString();
  const earlyRetry = runProofRole('--retry', databaseUrl, ledgerDsn, justBefore, {
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'deadline order: the bodyless retry just before the deadline answers `503 verification_pending` and settles nothing',
    earlyRetry.report?.ok === false &&
      earlyRetry.report.status === 503 &&
      earlyRetry.report.code === 'temporarily_unavailable' &&
      earlyRetry.report.reason === 'verification_pending',
    earlyRetry.output,
  );

  const earlyPass = runProofRole('--repair', databaseUrl, ledgerDsn, justBefore);
  check(
    'deadline order: one ordinary caller-free pass just before the deadline retires nothing',
    earlyPass.ok &&
      earlyPass.report?.status === 'maintenance' &&
      earlyPass.report.proofExpiry?.scanned === 0 &&
      earlyPass.report.proofExpiry?.expired === 0,
    earlyPass.output,
  );

  const waiting = await readProofState(databaseUrl, challenge);
  const waitingLedger = await readProofLedger(ledgerDsn, challenge, correlations(waiting));
  check(
    'deadline order: nothing moved before the deadline — the same two slots and their correlations, one verdict, one pending slot, the occupied turn of the exact message this challenge admitted still held, the conversation still holding its one occupied slot, no added check and no grant',
    ownedByIssuedIntent(waiting) &&
      JSON.stringify(waiting.slotsFacts) === JSON.stringify(stopped.slotsFacts) &&
      JSON.stringify(waiting.verdictFacts) === JSON.stringify(stopped.verdictFacts) &&
      waiting.intent?.state === 'active' &&
      waiting.intent?.issueKeyDigest === issueKeyDigest &&
      waiting.intent?.verificationDigest === verificationDigest &&
      waiting.heldTurns === 1 &&
      waiting.occupiedTurns === 1 &&
      waiting.withheldEvents === 0 &&
      waiting.identityVerifiedEvents === 0 &&
      waiting.completions.length === 0 &&
      waiting.continuations.length === 0 &&
      waiting.linkedChannels === 0 &&
      JSON.stringify(waitingLedger) === JSON.stringify(stoppedLedger),
    JSON.stringify({ state: waiting, ledger: waitingLedger }),
  );

  // At exactly the immutable deadline the ordinary cadence settles that same counted slot.
  const deadlinePass = runProofRole('--repair', databaseUrl, ledgerDsn, challenge.expiresAt);
  check(
    'deadline order: the ordinary caller-free pass at exactly the deadline retires the one counted slot with no credential and no provider',
    deadlinePass.ok &&
      deadlinePass.report?.status === 'maintenance' &&
      deadlinePass.report.proofExpiry?.scanned === 1 &&
      deadlinePass.report.proofExpiry?.expired === 1 &&
      deadlinePass.report.proofExpiry?.paused === 0,
    deadlinePass.output,
  );

  const expired = await readProofState(databaseUrl, challenge);
  const expiredLedger = await readProofLedger(ledgerDsn, challenge, correlations(expired));
  check(
    'deadline order: on that same persisted intent the settlement wrote one unknown slot and one expired verdict for the awaited correlation and its exact submission, one withholding, the exact occupied turn released and the conversation holding no occupied slot, and no check or grant',
    ownedByIssuedIntent(expired) &&
      JSON.stringify(expired.slotsFacts.map((slot) => slot.outcome)) === JSON.stringify(['mismatched', 'unknown']) &&
      expired.slotsFacts[1].attemptNumber === 2 &&
      expired.slotsFacts[1].correlationDigest === pendingSlot.correlationDigest &&
      expired.slotsFacts[1].submissionDigest === countedDigest &&
      JSON.stringify(expired.verdictFacts.map((verdict) => verdict.result)) ===
        JSON.stringify(['mismatched', 'expired']) &&
      expired.verdictFacts[1].attemptNumber === 2 &&
      expired.verdictFacts[1].correlationDigest === pendingSlot.correlationDigest &&
      expired.verdictFacts[1].submissionDigest === countedDigest &&
      expired.withheldEvents === 1 &&
      expired.heldTurns === 0 &&
      expired.occupiedTurns === 0 &&
      expired.heldLinks === 0 &&
      expired.identityVerifiedEvents === 0 &&
      expired.completions.length === 0 &&
      expired.continuations.length === 0 &&
      expired.linkedChannels === 0 &&
      expired.intent?.state === 'expired' &&
      expired.intent?.issueKeyDigest === issueKeyDigest &&
      expiredLedger.invocations === 1 &&
      expiredLedger.results === 1 &&
      expiredLedger.attribution.length === 2 &&
      JSON.stringify(expiredLedger.attribution[0]) === JSON.stringify(afterMismatchLedger.attribution[0]) &&
      expiredLedger.attribution[1].invocations === 0 &&
      expiredLedger.attribution[1].results === 0 &&
      expiredLedger.attribution[1].issueKeyDigests.length === 0,
    JSON.stringify({ state: expired, ledger: expiredLedger }),
  );

  // At the same cutoff after the retirement sweep, no work remains and the public refusal is the
  // only answer a bodyless retry earns.
  const repeatedPass = runProofRole('--repair', databaseUrl, ledgerDsn, challenge.expiresAt);
  check(
    'deadline order: a repeated ordinary pass at the same deadline scans and retires nothing',
    repeatedPass.ok &&
      repeatedPass.report?.status === 'maintenance' &&
      repeatedPass.report.proofExpiry?.scanned === 0 &&
      repeatedPass.report.proofExpiry?.expired === 0,
    repeatedPass.output,
  );

  const lateRetry = runProofRole('--retry', databaseUrl, ledgerDsn, challenge.expiresAt, {
    tuple: { conversationId: challenge.conversationId, challengeAlias: challenge.challengeAlias },
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'deadline order: the bodyless retry at the same cutoff after retirement answers the approved public `409 verification_unavailable`',
    lateRetry.report?.ok === false &&
      lateRetry.report.status === 409 &&
      lateRetry.report.code === 'verification_unavailable',
    lateRetry.output,
  );

  const settled = await readProofState(databaseUrl, challenge);
  const settledLedger = await readProofLedger(ledgerDsn, challenge, correlations(settled));
  check(
    'deadline order: the prior mismatch and its one provider check stay exactly as they were and the repeated cadence and retry added nothing',
    JSON.stringify(settled) === JSON.stringify(expired) &&
      JSON.stringify(settledLedger) === JSON.stringify(expiredLedger) &&
      JSON.stringify(settled.slotsFacts[0]) === JSON.stringify(mismatchSlot) &&
      settled.slotsFacts[0].outcome === 'mismatched' &&
      settled.verdictFacts[0].result === 'mismatched' &&
      settledLedger.attribution[0].invocations === 1 &&
      settledLedger.attribution[0].results === 1 &&
      JSON.stringify(settledLedger.attribution[0].outcomes) === JSON.stringify(['mismatched']) &&
      JSON.stringify(settledLedger.attribution[0].issueKeyDigests) === JSON.stringify([issueKeyDigest]),
    JSON.stringify({ state: settled, ledger: settledLedger }),
  );
}

/**
 * The retry-at-the-deadline half: the exact bodyless retry settles the one counted slot itself.
 *
 * The challenge is started exactly as the ordinary half starts it. One exact submission then stops
 * through the existing after-reservation seam, so one numbered reservation for this challenge is
 * durable, the provider has been asked nothing and the occupied turn and the held link still stand; the
 * parent reads that scoped pending state once, as the baseline, and reads the provider's own ledger at
 * zero. A fresh child then repeats that same exact tuple bodylessly at the challenge's own immutable
 * deadline, and no maintenance pass has run: that is the ordering neither the pending half nor the
 * deadline-order half measures, because both let an ordinary pass expire the slot before the retry
 * arrives. The retry is refused as the approved public `409 verification_unavailable` and is itself the
 * settlement — the same reservation at ordinal one, for the same derived submission, `unknown` with
 * one `expired` verdict at that exact cutoff under the same scope, one withholding, the intent terminal
 * at the cutoff on the same issue key and verification, the exact occupied turn and held link released,
 * and no verified audit, completion, continuation or grant. One fresh maintenance process afterwards,
 * at that same instant, finds nothing to expire, and one fresh valid exact bodyless repeat answers the
 * same `409` and preserves every compared application fact and the provider's counts.
 *
 * Every statement about "this challenge's slot", "its case", "its issue key" and "its occupied turn" is
 * gated on rows found by identity rather than by position or by matching instants. The tuple has to be
 * the one live challenge of the conversation the ordinary setup admitted, read back keyed on that
 * conversation, before anything is submitted. The intent is the row this exact verification identity
 * persisted, and the application's own `ConversationProofScope` record is read separately and has to
 * agree with the challenge on its conversation, alias, verification identity and deadline and with the
 * intent on the issue key, the case and the admitted message; the provider's separate store supplies its
 * one issue entry and one acceptance of the same tuple. The settlement's own withholding is scored as
 * the exact case-scoped event this company, this verification identity and this derived submission
 * derive — absent while pending, one matching fact at the cutoff with the closed `{ terminal: "expired" }`
 * details, and the same fact after the maintenance pass and after the repeat. Each slot, verdict,
 * submission and identity is compared as a scoped digest: no raw reservation, submission reference,
 * verification identity, case, message, issue key or event id is printed. The provider's ledger is
 * counted here as check entries and realized results; a read-only lookup writes no row there and is not
 * counted by it.
 */
async function runRetryDeadlineHalf(databaseUrl, ledgerDsn, challenge, admittedConversationId) {
  if (challenge === null) {
    check(
      'retry deadline: the fixture holds the canonical preflight challenge tuple this half starts from',
      false,
      'no active challenge tuple was read: admit, prepare and issue first',
    );
    return;
  }
  if (
    typeof challenge.expiresAt !== 'string' ||
    !CANONICAL_UUID.test(challenge.verificationId ?? '') ||
    !CANONICAL_UUID.test(challenge.conversationId ?? '') ||
    !CANONICAL_UUID.test(challenge.challengeAlias ?? '')
  ) {
    check(
      'retry deadline: the challenge tuple carries its own canonical conversation, alias, verification identity and deadline',
      false,
      'the tuple carried no canonical identity or no deadline',
    );
    return;
  }

  const { challengeSubmissionRequestId } = apiRequire('@teekirol/guardrails');
  const { withheldEventId } = apiRequire('./dist/conversations/proof-service.js');
  const submissionRef = challengeSubmissionRequestId(COMPANY_ID, challenge.verificationId, SUBMISSION_MATCH);
  const submissionDigest = scopedDigest(submissionRef);
  // The one withholding this settlement derives from the known submission, computed once and reused by
  // every readback of this case, so the four reads compare against one established value.
  const expectedWithheldEventId = withheldEventId(COMPANY_ID, challenge.verificationId, submissionRef);
  const verificationDigestOfChallenge = scopedDigest(challenge.verificationId);
  const tuple = { conversationId: challenge.conversationId, challengeAlias: challenge.challengeAlias };
  const correlations = (state) => (state === null ? [] : state.slotsFacts.map((slot) => slot.correlationDigest));

  // The provider's own side of the same binding: one issue entry, and one acceptance that names this
  // verification identity, this challenge's deadline and the scope's own issue key.
  const issuanceBound = (issuance, facts) =>
    issuance.invocations === 1 &&
    issuance.acceptance !== null &&
    issuance.acceptance.verificationDigest === verificationDigestOfChallenge &&
    issuance.acceptance.issueKeyDigest === (facts.scope?.issueKeyDigest ?? null) &&
    issuance.acceptance.expiresAt === challenge.expiresAt;

  // The challenge of the conversation the ordinary setup admitted, read back keyed on that conversation:
  // a fixture that holds another conversation's challenge fails here, before anything is submitted.
  const ownChallenge = await readConversationChallenge(databaseUrl, admittedConversationId ?? '');
  const aligned =
    CANONICAL_UUID.test(admittedConversationId ?? '') &&
    challenge.conversationId === admittedConversationId &&
    ownChallenge !== null &&
    ownChallenge.conversationId === admittedConversationId &&
    ownChallenge.challengeAlias === challenge.challengeAlias &&
    ownChallenge.verificationId === challenge.verificationId &&
    ownChallenge.expiresAt === challenge.expiresAt;
  check(
    'retry deadline: the tuple this lane settles is the one live challenge of the conversation the ordinary setup admitted, read back keyed on that conversation and agreeing with it on alias, verification identity and deadline',
    aligned,
    JSON.stringify({
      admitted: scopedDigest(admittedConversationId ?? null),
      challengeConversation: scopedDigest(challenge.conversationId),
      keyed:
        ownChallenge === null
          ? null
          : {
              conversation: scopedDigest(ownChallenge.conversationId),
              aliasMatches: ownChallenge.challengeAlias === challenge.challengeAlias,
              verificationMatches: ownChallenge.verificationId === challenge.verificationId,
              deadlineMatches: ownChallenge.expiresAt === challenge.expiresAt,
            },
    }),
  );
  if (!aligned) return;

  // The one counted reservation, taken by a process that stops before the provider is asked anything.
  // It is handed the exact tuple this lane already checked, so the child cannot resolve one tenant-first.
  const counted = runProofRole('--submit', databaseUrl, ledgerDsn, MATCH_CLOCK, {
    seam: '--crash-slot',
    tuple,
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'retry deadline: one exact submission counts one reservation at the ordinary after-reservation boundary and never reaches the provider check',
    counted.ok && counted.stopped,
    counted.output,
  );
  if (!counted.stopped) return;

  const pending = await readProofState(databaseUrl, challenge, true);
  const pendingLedger = await readProofLedger(ledgerDsn, challenge, correlations(pending));
  const pendingBinding = await readChallengeBinding(
    databaseUrl,
    challenge,
    expectedWithheldEventId,
  );
  const pendingFacts = pendingBinding.facts;
  const pendingIssuance = await readIssuanceBindings(ledgerDsn, challenge, pendingBinding.issueKey);
  const slot = pending.slotsFacts[0] ?? null;
  const issueKeyDigest = pendingFacts.intent?.issueKeyDigest ?? null;
  const verificationDigest = pendingFacts.intent?.verificationDigest ?? null;
  check(
    'retry deadline: the scoped baseline is that one numbered slot for the exact derived submission on the intent this challenge was actually persisted on — its issue key, verification, alias and deadline agreeing with the challenge, with the application’s own proof scope read separately and agreeing on all four plus this case and admitted message, this case holding no withholding at all yet, the turn and the held link still standing, the provider ledger at zero checks and zero results and the provider’s separate issuance store at one entry and one acceptance of that same tuple',
    boundToChallenge(pendingFacts) &&
      pendingFacts.withheldFacts.length === 0 &&
      issuanceBound(pendingIssuance, pendingFacts) &&
      pending.slotsFacts.length === 1 &&
      slot?.attemptNumber === 1 &&
      slot?.outcome === 'pending' &&
      slot?.submissionDigest === submissionDigest &&
      pending.verdicts.length === 0 &&
      pending.withheldEvents === 0 &&
      pending.heldTurns === 1 &&
      pending.occupiedTurns === 1 &&
      pending.heldLinks === 1 &&
      pending.identityVerifiedEvents === 0 &&
      pending.identityVerifiedAudits.length === 0 &&
      pending.completions.length === 0 &&
      pending.continuations.length === 0 &&
      pending.linkedChannels === 0 &&
      pendingFacts.intent?.state === 'active' &&
      issueKeyDigest !== null &&
      verificationDigest !== null &&
      pendingLedger.invocations === 0 &&
      pendingLedger.results === 0 &&
      pendingLedger.attribution.length === 1 &&
      pendingLedger.attribution[0].attemptNumber === 1 &&
      pendingLedger.attribution[0].correlationDigest === slot.correlationDigest &&
      pendingLedger.attribution[0].invocations === 0 &&
      pendingLedger.attribution[0].results === 0 &&
      pendingLedger.attribution[0].issueKeyDigests.length === 0,
    JSON.stringify({ state: pending, binding: pendingFacts, issuance: pendingIssuance, ledger: pendingLedger }),
  );
  if (
    slot === null ||
    pendingFacts.intent === null ||
    pendingFacts.scope === null ||
    issueKeyDigest === null ||
    verificationDigest === null
  ) {
    return;
  }

  // The same exact tuple, bodylessly, at the challenge's immutable deadline — and before any
  // maintenance pass, so nothing has expired that slot ahead of this retry.
  const retried = runProofRole('--retry', databaseUrl, ledgerDsn, challenge.expiresAt, {
    tuple,
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'retry deadline: the bodyless retry of the same exact tuple at the immutable deadline, made before any maintenance pass, is the approved public `409 verification_unavailable`',
    retried.report?.ok === false &&
      retried.report.status === 409 &&
      retried.report.code === 'verification_unavailable',
    retried.output,
  );
  if (retried.report?.ok !== false) return;

  const settled = await readProofState(databaseUrl, challenge, true);
  const settledLedger = await readProofLedger(ledgerDsn, challenge, correlations(settled));
  const settledBinding = await readChallengeBinding(
    databaseUrl,
    challenge,
    expectedWithheldEventId,
  );
  const settledFacts = settledBinding.facts;
  const settledIssuance = await readIssuanceBindings(ledgerDsn, challenge, settledBinding.issueKey);
  const withholding = settledFacts.withheldFacts;
  check(
    'retry deadline: that retry itself settled the one same reservation — ordinal one, the same opaque reservation and derived submission — terminally unknown with exactly one expired verdict committed at the exact cutoff under the same scope, this case holding exactly one withholding and it being the deterministic event of this verification and this submission at that cutoff with the closed `{ terminal: "expired" }` details, the exact occupied turn and held link released, the keyed intent terminal at the cutoff on the same issue key, verification and alias and still the same challenge, no verified audit, completion, continuation or grant, no provider check entry or realized result, and the provider’s one issue entry and acceptance unchanged',
    boundToChallenge(settledFacts) &&
      sameChallengeIdentity(settledFacts, pendingFacts) &&
      settled.slotsFacts.length === 1 &&
      settled.slotsFacts[0].attemptNumber === 1 &&
      settled.slotsFacts[0].outcome === 'unknown' &&
      settled.slotsFacts[0].correlationDigest === slot.correlationDigest &&
      settled.slotsFacts[0].submissionDigest === submissionDigest &&
      settled.verdictFacts.length === 1 &&
      settled.verdictFacts[0].attemptNumber === 1 &&
      settled.verdictFacts[0].result === 'expired' &&
      settled.verdictFacts[0].correlationDigest === slot.correlationDigest &&
      settled.verdictFacts[0].submissionDigest === submissionDigest &&
      settled.verdictFacts[0].settledAt === challenge.expiresAt &&
      withholding.length === 1 &&
      withholding[0].matchesExpected === true &&
      withholding[0].caseDigest === settledFacts.scope?.caseDigest &&
      withholding[0].occurredAt === challenge.expiresAt &&
      withholding[0].terminal === 'expired' &&
      settled.withheldEvents === 1 &&
      settled.heldTurns === 0 &&
      settled.occupiedTurns === 0 &&
      settled.heldLinks === 0 &&
      settled.identityVerifiedEvents === 0 &&
      settled.identityVerifiedAudits.length === 0 &&
      settled.completions.length === 0 &&
      settled.continuations.length === 0 &&
      settled.linkedChannels === 0 &&
      settledFacts.intent?.state === 'expired' &&
      settledFacts.intent?.terminalAt === challenge.expiresAt &&
      settledFacts.intent?.issueKeyDigest === issueKeyDigest &&
      settledFacts.intent?.verificationDigest === verificationDigest &&
      settledFacts.scope?.issueKeyDigest === issueKeyDigest &&
      settledFacts.scope?.verificationDigest === verificationDigest &&
      issuanceBound(settledIssuance, settledFacts) &&
      settledLedger.invocations === 0 &&
      settledLedger.results === 0 &&
      settledLedger.attribution.length === 1 &&
      settledLedger.attribution[0].correlationDigest === slot.correlationDigest &&
      settledLedger.attribution[0].invocations === 0 &&
      settledLedger.attribution[0].results === 0 &&
      settledLedger.attribution[0].issueKeyDigests.length === 0,
    JSON.stringify({
      state: settled,
      binding: settledFacts,
      issuance: settledIssuance,
      ledger: settledLedger,
    }),
  );

  // The ordinary cadence, arrived at after the settlement: nothing is waiting any more.
  const pass = runProofRole('--repair', databaseUrl, ledgerDsn, challenge.expiresAt);
  check(
    'retry deadline: one ordinary fresh maintenance process afterwards, at that exact same instant, finds nothing to expire',
    pass.ok &&
      pass.report?.status === 'maintenance' &&
      pass.report.proofExpiry?.scanned === 0 &&
      pass.report.proofExpiry?.expired === 0 &&
      pass.report.proofExpiry?.retired === 0,
    pass.output,
  );

  const afterPass = await readProofState(databaseUrl, challenge, true);
  const afterPassLedger = await readProofLedger(ledgerDsn, challenge, correlations(afterPass));
  const afterPassBinding = await readChallengeBinding(
    databaseUrl,
    challenge,
    expectedWithheldEventId,
  );
  const afterPassIssuance = await readIssuanceBindings(ledgerDsn, challenge, afterPassBinding.issueKey);
  check(
    'retry deadline: that maintenance process left every compared application fact, this case’s one withholding, the same keyed intent and proof scope identity, both provider counts and the provider’s one issuance entry and acceptance exactly as the retry settled them',
    JSON.stringify(afterPass) === JSON.stringify(settled) &&
      JSON.stringify(afterPassBinding.facts) === JSON.stringify(settledFacts) &&
      afterPassLedger.invocations === 0 &&
      afterPassLedger.results === 0 &&
      JSON.stringify(afterPassLedger) === JSON.stringify(settledLedger) &&
      JSON.stringify(afterPassIssuance) === JSON.stringify(settledIssuance) &&
      issuanceBound(afterPassIssuance, settledFacts),
    JSON.stringify({
      before: settled,
      after: afterPass,
      binding: afterPassBinding.facts,
      issuance: afterPassIssuance,
      ledger: afterPassLedger,
    }),
  );

  const repeated = runProofRole('--retry', databaseUrl, ledgerDsn, challenge.expiresAt, {
    tuple,
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'retry deadline: one fresh valid exact bodyless repeat at the same instant answers the same public `409 verification_unavailable`',
    repeated.report?.ok === false &&
      repeated.report.status === 409 &&
      repeated.report.code === 'verification_unavailable',
    repeated.output,
  );

  const rest = await readProofState(databaseUrl, challenge, true);
  const restLedger = await readProofLedger(ledgerDsn, challenge, correlations(rest));
  const restBinding = await readChallengeBinding(
    databaseUrl,
    challenge,
    expectedWithheldEventId,
  );
  const restIssuance = await readIssuanceBindings(ledgerDsn, challenge, restBinding.issueKey);
  check(
    'retry deadline: the repeat preserved the same compared application facts, the same single case withholding for this exact submission, the same keyed intent and proof scope identity, zero proof-check counts and the provider’s one issuance entry and acceptance, with no second verdict, withholding, release or provider effect',
    JSON.stringify(rest) === JSON.stringify(settled) &&
      JSON.stringify(restBinding.facts) === JSON.stringify(settledFacts) &&
      restLedger.invocations === 0 &&
      restLedger.results === 0 &&
      JSON.stringify(restLedger) === JSON.stringify(settledLedger) &&
      JSON.stringify(restIssuance) === JSON.stringify(settledIssuance) &&
      issuanceBound(restIssuance, settledFacts),
    JSON.stringify({
      before: settled,
      after: rest,
      binding: restBinding.facts,
      issuance: restIssuance,
      ledger: restLedger,
    }),
  );
}

/**
 * The deadline half: the challenge is retired at its own immutable deadline, and proof is refused.
 *
 * Both refusals are pinned to the approved public answer — `409 verification_unavailable` — so a
 * credential, subject or scope failure can no longer be mistaken for the deadline. The intentionally
 * generic internal reason is not pinned; the retirement is read independently instead: the intent
 * stands expired, one withholding was written, no held link or grant stands, and nothing was counted,
 * called or checked.
 */
async function runDeadlineHalf(databaseUrl, ledgerDsn, challenge) {
  if (challenge === null) return;
  if (typeof challenge.expiresAt !== 'string') {
    check('the active challenge carries its own deadline', false, 'the tuple carried no deadline');
    return;
  }

  const retired = runIssuanceRole('--issue', databaseUrl, ledgerDsn, challenge.expiresAt);
  check('one lifecycle process ran at exactly that deadline', retired.ok, retired.output);

  const after = runProofRole('--tuple', databaseUrl, ledgerDsn, challenge.expiresAt);
  check(
    'no challenge is active after its deadline',
    after.tuple !== null && after.tuple.challenge === null,
    after.output,
  );

  const tuple = { conversationId: challenge.conversationId, challengeAlias: challenge.challengeAlias };
  const submitted = runProofRole('--submit', databaseUrl, ledgerDsn, challenge.expiresAt, {
    tuple,
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'a proof offered at the deadline is refused with the approved public status and code, not with any refusal',
    submitted.report?.ok === false &&
      submitted.report.status === 409 &&
      submitted.report.code === 'verification_unavailable',
    submitted.output,
  );

  const retried = runProofRole('--retry', databaseUrl, ledgerDsn, challenge.expiresAt, {
    tuple,
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'the bodyless retry after the deadline is refused with the same public status and code and settles nothing',
    retried.report?.ok === false &&
      retried.report.status === 409 &&
      retried.report.code === 'verification_unavailable',
    retried.output,
  );

  const rested = await readProofState(databaseUrl, challenge);
  const restedLedger = await readProofLedger(ledgerDsn, challenge);
  check(
    'the retirement is read independently: the intent stands expired, one withholding was written, and nothing was counted, settled, granted, held, called or checked',
    rested.intent?.state === 'expired' &&
      rested.withheldEvents === 1 &&
      rested.heldLinks === 0 &&
      rested.identityVerifiedEvents === 0 &&
      rested.slots.length === 0 &&
      rested.verdicts.length === 0 &&
      rested.completions.length === 0 &&
      rested.continuations.length === 0 &&
      rested.linkedChannels === 0 &&
      restedLedger.invocations === 0 &&
      restedLedger.results === 0,
    JSON.stringify({ state: rested, ledger: restedLedger }),
  );
}

async function main() {
  const half = argv.includes('--expiry')
    ? 'expiry'
    : argv.includes('--pending')
      ? 'pending'
      : argv.includes('--historical')
        ? 'historical'
        : argv.includes('--deadline-order')
          ? 'deadline-order'
          : argv.includes('--retry-deadline')
            ? 'retry-deadline'
            : 'ordinary';
  if (half === 'retry-deadline' && argv.includes('--no-admit')) {
    fatal(
      '--retry-deadline needs its own fresh fixture: it admits, prepares and issues before it counts its slot, so it cannot resume one that already exists.',
    );
  }
  const application = checkedDsn(
    half === 'expiry'
      ? 'CONVERSATIONS_PROOF_EXPIRY_DATABASE_URL'
      : half === 'pending'
        ? 'CONVERSATIONS_PROOF_PENDING_DATABASE_URL'
        : half === 'historical'
          ? 'CONVERSATIONS_PROOF_HISTORICAL_DATABASE_URL'
          : half === 'deadline-order'
            ? 'CONVERSATIONS_PROOF_DEADLINE_ORDER_DATABASE_URL'
            : half === 'retry-deadline'
              ? 'CONVERSATIONS_PROOF_RETRY_DEADLINE_DATABASE_URL'
              : 'DATABASE_URL',
  );
  const ledger = checkedDsn('CONVERSATIONS_FIXTURE_LEDGER_DSN');
  distinctStores(application, ledger);
  const admit = !argv.includes('--no-admit');

  console.log(
    `fixture proof acceptance: posture=local_fixture half=${half} admit=${admit} company=${COMPANY_ID} endpoint=${ENDPOINT} clock=${ADMISSION_CLOCK}`,
  );

  let conversationId = null;
  let challenge = null;
  if (admit) {
    conversationId = setUpChallenge(application.url, ledger.url);
    if (conversationId === null) return;
    const read = runProofRole('--tuple', application.url, ledger.url, ADMISSION_CLOCK);
    challenge = read.tuple?.challenge ?? null;
  } else {
    const resumed = resumeChallenge(application.url, ledger.url);
    if (resumed === null) return;
    conversationId = resumed.conversationId;
    challenge = resumed.challenge;
  }
  console.log(`synthetic C=${conversationId}`);

  if (half === 'expiry') await runDeadlineHalf(application.url, ledger.url, challenge);
  else if (half === 'pending') await runPendingHalf(application.url, ledger.url, challenge);
  else if (half === 'historical') await runHistoricalHalf(application.url, ledger.url, challenge);
  else if (half === 'deadline-order') await runDeadlineOrderHalf(application.url, ledger.url, challenge);
  else if (half === 'retry-deadline') await runRetryDeadlineHalf(application.url, ledger.url, challenge, conversationId);
  else await runOrdinaryOrder(application.url, ledger.url, challenge);
}

if (isChild) {
  try {
    await runProofChild();
  } catch {
    // One fixed sentence: an exception's message can quote a row, a DSN or a proof, and this
    // process's output is bounded status only.
    console.error('fixture proof child: the role did not run');
    process.exitCode = 1;
  }
} else {
  try {
    await main();
  } catch {
    check('the fixture proof journey completed', false, 'the driver stopped before its checks');
  }
  console.log(`\nfixture proof acceptance: ${results.filter((ok) => ok).length}/${results.length} checks passed`);
  if (failed > 0) process.exitCode = 1;
}
