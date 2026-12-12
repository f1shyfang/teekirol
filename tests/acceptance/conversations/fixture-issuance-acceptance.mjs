#!/usr/bin/env node
/**
 * Conversations fixture issuance acceptance: ordinary processes, a real provider ledger, a real app.
 *
 * The previous drivers proved the admission and the preparation-only drain. This one carries the one
 * prepared intent through the approved `prepared → contacting → active` lifecycle of the compiled
 * programmatic Nest composition, on the real separate PostgreSQL fixture-provider ledger and a real
 * application database, and it does it the way a deployment does: several short-lived ordinary
 * processes, one fixed instant each, each one composing the production composition and running the
 * ordinary `runMaintenance()` cadence. No route is mounted, no listener is opened, nothing is mocked,
 * no proof is submitted, no earlier safety-stopped script is reused, and nothing is pushed or
 * committed.
 *
 * What one default run proves, on the accepted-restart database (`DATABASE_URL`):
 *
 *   1. The database is empty for this tenant, so the admission below is its first write. The admission
 *      is the previous executable smoke, run as its own process: one conversation, one accepted
 *      receipt, its occupied turn, no case.
 *   2. A first ordinary process composes the *preparation-only* foundation and drains that turn into
 *      exactly one prepared issuance intent — the predecessor state a lifecycle process resumes from.
 *      Its immutable tuple is captured here, so a later stage can prove nothing rewrote it.
 *   3. A dedicated process composes the full lifecycle with the trusted acceptance seam, which stops it
 *      at the one instant that matters: after the fixture provider committed the acceptance in its own
 *      ledger and before anything activated it. The app-side claim — generation one, the contacting claim
 *      this composition takes of its own intent — is already durable at that point, so the next process
 *      must find the app contacting and nothing else.
 *   4. A process pointed at a second, initialized provider ledger that holds no row for this key proves
 *      what "absent" means: the real read-only lookup answers unknown, the intent keeps its original
 *      key, stays contacting, issues nothing and gains no verification, no grant and no proof.
 *   5. A fresh process on the real ledger recovers the acceptance by the normal application path: a
 *      fenced application recovery claim of its own — the empty-ledger pass of step 4 is the one that
 *      takes generation two, as `stillContacting.intent?.generation === 2` records — then one activation,
 *      one pending verification, one exact held inbound link, one guarded prompt and its single durable
 *      marker. That later claim hands the real read-only connector the exact company, verification and
 *      original issue key and no generation argument at all, so it can only answer the one acceptance
 *      the earlier claim already committed. Only the tightening scenario reaches generation two directly
 *      for a successful recovery. The provider holds exactly one invocation and one acceptance for this
 *      key, each read on the connection of this driver.
 *   6. A further ordinary process adds nothing: no second issue, no second verification, no second
 *      prompt, and every durable fact is the one the recovery committed.
 *
 * The documented `--expiry` run is the deadline half, on a second scratch database
 * (`CONVERSATIONS_ACCEPTANCE_EXPIRY_DATABASE_URL`): the same preparation and the same interrupted
 * acceptance, then one ordinary process at exactly the intent's immutable deadline. The challenge is
 * settled once — terminal `expired`, one bounded audit, the exact turn released — and nothing is
 * issued through recovery. A process after that deadline finds no candidate at all.
 *
 * The documented `--tightening` run is the tighter-window half, on a third fresh scratch database
 * (`DATABASE_URL`) and the same-named provider ledger: the same preparation and the same interrupted
 * acceptance, then a published revision whose challenge lifetime is six hundred seconds instead of the
 * default nine hundred. One ordinary pass at five hundred and ninety-nine seconds recovers the one
 * accepted key, writes exactly one pending `VerificationRecord` under that shorter deadline — the
 * intent's own nine-hundred-second deadline stays exactly as it was prepared — and publishes the one
 * prompt and the one held link, with no proof and no grant. A third revision at that same instant
 * restores the default window, and the readback after it compares the facts that revision could have
 * moved: the same stage and generation, the same immutable deadline and persisted window, the same one
 * pending record, the same one prompt and the same occupied turn and held delivery under their exact
 * keys — while the provider still holds one call and one acceptance for this key, read on this driver's
 * own connection. A looser revision cannot lengthen a window that was written shorter. At exactly six
 * hundred seconds the ordinary pass settles the challenge `unavailable` rather than `expired` — one
 * bounded `verification_withheld` audit, the exact turn released, the held link cleared, the terminal
 * record abandoned, the original prompt and receipt kept,
 * and the immutable intent and the provider's one call and one effect exactly as they were. A pass after
 * that cutoff finds no candidate, writes no second audit, and the restored wider window revives nothing.
 *
 * The documented `--provider-refusal` run is a provider-only control, and it is reported as one. It
 * drives the compiled local fixture adapter alone, on its own fresh, initialized provider ledger, with
 * no intent prepared for it and its application half checked on a separate scratch database: the
 * relevant application tables are counted with no tenant filter, so each count covers that whole store,
 * and every counted table has to be zero both before and after with every count unchanged. One
 * well-formed issue called at exactly its own deadline is the adapter's own
 * typed `out_of_date`, with one scoped invocation counted and no acceptance realized, and the adapter's
 * own read-only lookup of that same key then answers absent with the ledger counts unchanged. That is
 * not the application's audited withholding of a definitive issue response:
 * this composition has no approved seam that yields a reliable rejection before the deadline, so no row of
 * this driver reaches the application half of that case, and it is reported here rather than improvised.
 * The store claim is exactly that list of tables: it does not say the whole database is empty, and it
 * says nothing about what any process read.
 *
 * Every count is a fixed number, an opaque identifier or a digest; no handle, key, token, address,
 * text, DSN or exception message is printed, and a failing child is reported in a bounded, redacted
 * excerpt only. The provider ledger is counted strictly per scoped key, so several application
 * fixtures can share one isolated provider ledger safely.
 *
 * Setup (the repository's own commands; a reviewer provisions the scratch databases):
 *
 *   pnpm build                                     # built API artifacts this driver loads
 *   export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_issuance
 *   export CONVERSATIONS_ACCEPTANCE_EXPIRY_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_issuance_expiry
 *   export CONVERSATIONS_FIXTURE_LEDGER_DSN=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_fixture_ledger
 *   export CONVERSATIONS_FIXTURE_LEDGER_EMPTY_DSN=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_fixture_ledger_empty
 *   DATABASE_URL="$DATABASE_URL" pnpm db:migrate:deploy
 *   DATABASE_URL="$CONVERSATIONS_ACCEPTANCE_EXPIRY_DATABASE_URL" pnpm db:migrate:deploy
 *   for dsn in "$CONVERSATIONS_FIXTURE_LEDGER_DSN" "$CONVERSATIONS_FIXTURE_LEDGER_EMPTY_DSN"; do
 *     psql "$dsn" -v ON_ERROR_STOP=1 -f tests/acceptance/conversations/fixture-issuance-ledger.sql
 *   done
 *   PACK_DIR="$(mktemp -d)"; export CONSUMER_DIR="$(mktemp -d)"
 *   (cd packages/conversations && npm pack --pack-destination "$PACK_DIR")
 *   (cd "$CONSUMER_DIR" && npm init -y && npm install --offline --no-audit --no-fund \
 *      "$PACK_DIR"/teekirol-conversations-0.1.0.tgz)
 *
 * Run it:
 *
 *   node --check tests/acceptance/conversations/fixture-issuance-acceptance.mjs   # syntax only
 *   CONVERSATIONS_OFFLINE_CONSUMER_DIR="$CONSUMER_DIR" \
 *     node tests/acceptance/conversations/fixture-issuance-acceptance.mjs
 *
 * Against databases that already hold a prepared predecessor (no admission and no preparation step, so
 * no offline SDK is needed):
 *
 *   node tests/acceptance/conversations/fixture-issuance-acceptance.mjs --no-admit
 *
 * The deadline half, on the second database in that same predecessor state:
 *
 *   node tests/acceptance/conversations/fixture-issuance-acceptance.mjs --no-admit --expiry
 *
 * The tighter-window half, in that same predecessor state, on the loose `DATABASE_URL` this run owns:
 *
 *   node tests/acceptance/conversations/fixture-issuance-acceptance.mjs --no-admit --tightening
 *
 * That one publishes revisions 2 and 3 through the compiled settings service, from a predecessor whose
 * active revision is the admission's own revision 1, so it needs a store that holds no successor yet: a
 * database that already published one is reported as `conflict` and the run stops there.
 *
 * The provider-only refusal control, on a fresh `DATABASE_URL` it leaves empty and its own fresh,
 * initialized provider ledger:
 *
 *   node tests/acceptance/conversations/fixture-issuance-acceptance.mjs --provider-refusal
 *
 * Owner snapshots, after the real acceptance process exits and again after the ordinary fresh
 * recovery — either as a documented psql invocation, with `<issue key>` read from the third query:
 *
 *   # 1. Which stage is the intent in, and did it activate or publish?
 *   psql "$DATABASE_URL" -At -c "SELECT state, generation, contactingAt IS NOT NULL, activatedAt,
 *     promptedAt, terminalAt, expiresAt FROM \"ConversationIssuanceIntent\"
 *     WHERE \"companyId\" = '4f3d2c1b-0a99-4b88-8776-655443322110'"
 *   # 2. The challenge the case summarizes (id, status, deadline, attempts).
 *   psql "$DATABASE_URL" -At -c "SELECT \"verificationId\", \"verificationStatus\", \"verificationExpiresAt\"
 *     FROM \"ServiceCase\" WHERE \"companyId\" = '4f3d2c1b-0a99-4b88-8776-655443322110'"
 *   # 3. The protected handle: its form only, never its value.
 *   psql "$DATABASE_URL" -At -c "SELECT \"intentId\", channel, \"connectorId\", length(\"protectedHandle\")
 *     FROM \"ConversationIssuanceHandle\""
 *   # 4. The provider ledger, per scoped key: one invocation, one acceptance, at most.
 *   psql "$CONVERSATIONS_FIXTURE_LEDGER_DSN" -At -c "SELECT count(*) FROM
 *     conversations_fixture.issuance_invocation WHERE company_id = '<company>' AND issue_key = '<key>'"
 *   psql "$CONVERSATIONS_FIXTURE_LEDGER_DSN" -At -c "SELECT verification_id, expires_at, accepted_at FROM
 *     conversations_fixture.issuance_acceptance WHERE company_id = '<company>' AND issue_key = '<key>'"
 *
 * or through the trusted child role this driver exposes for exactly that, which prints the same facts
 * redacted as one JSON line and never a handle, key or address:
 *
 *   WORKER_FIXTURE_LEDGER_DSN="$CONVERSATIONS_FIXTURE_LEDGER_DSN" \
 *     node tests/acceptance/conversations/fixture-issuance-acceptance.mjs --snapshot
 *
 * Each child process is given an explicit environment, never this process's: `PATH`, the scratch DSN it
 * is meant to use, its fixed instant, the provider ledger it should read, an explicit `TMPDIR` of
 * `tmpdir()` and, when a reviewer named one, `WORKER_FIXTURE_ROOT`. No live setting is inherited. Point
 * `CONVERSATIONS_ACCEPTANCE_FIXTURE_ROOT` at an absolute, already existing private scratch directory to
 * keep each child's booking-fixture snapshot for independent readback; the driver still prints no path,
 * and the named root itself is never created, changed or removed.
 *
 * Exit `0` means every assertion passed, `1` means one failed, `2` means a precondition is missing.
 * This is one fixture scenario, not the release suite: no root script runs it.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeSync } from 'node:fs';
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
  console.error(`fixture issuance acceptance: ${message}`);
  process.exit(2);
};

// -------------------------------------------------------------------------------- fixtures

/** The one synthetic tenant, identical to the admission smoke so the two processes describe one C. */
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

/** The admission's instant, and every later one derived from it: no wall clock decides anything. */
const ADMISSION_CLOCK = '2030-01-01T00:00:00.000Z';
const CHALLENGE_LIFETIME_SECONDS = 900;
const CHALLENGE_LIFETIME_MS = CHALLENGE_LIFETIME_SECONDS * 1000;
const REPLAY_MS = 24 * 60 * 60 * 1000;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const at = (offsetSeconds) => new Date(Date.parse(ADMISSION_CLOCK) + offsetSeconds * 1000).toISOString();

/** The instants of the accepted-restart scenario, all strictly inside the challenge's lifetime. */
const PREPARE_CLOCK = at(0);
const CONTACT_CLOCK = at(30);
const ABSENT_CLOCK = at(60);
const RECOVER_CLOCK = at(90);
const REPEAT_CLOCK = at(120);
/** The deadline half: the intent's own immutable deadline, and one pass after it. */
const DEADLINE_CLOCK = at(900);
const AFTER_DEADLINE_CLOCK = at(960);

/**
 * The tighter-window half: the revision publish, the one pass inside the tightened window, the restored
 * revision at that same instant, the cutoff it is bounded by, and one pass after it.
 *
 * The tightened lifetime is a whole number of seconds, so the cutoff it implies is the intent's own
 * start plus exactly that lifetime: it falls well before the immutable nine-hundred-second deadline the
 * intent was prepared with, and no instant here reaches that immutable one.
 */
const TIGHTEN_PUBLISH_CLOCK = at(60);
const TIGHTEN_RECOVER_CLOCK = at(599);
const TIGHTEN_CUTOFF_CLOCK = at(600);
const TIGHTEN_AFTER_CLOCK = at(601);
const TIGHTENED_LIFETIME_SECONDS = 600;
const TIGHTENED_LIFETIME_MS = TIGHTENED_LIFETIME_SECONDS * 1000;

/**
 * The provider-only control's scoped identities, and the one fixed instant it is called at.
 *
 * Nothing here is read from the application: these are literal canonical server UUIDs of their own, so
 * the control describes a key no application fixture ever prepared, and its deadline is the very instant
 * the adapter is called at.
 */
const PROVIDER_COMPANY_ID = 'aa11bb22-cc33-4d44-8e55-ff6677889900';
const PROVIDER_VERIFICATION_ID = 'bb22cc33-dd44-4e55-8f66-001122334455';
const PROVIDER_ISSUE_KEY = 'cc33dd44-ee55-4f66-8012-234455667788';
const PROVIDER_CLOCK = at(0);

/** The fixture handle key material: a literal-derived synthetic secret, never printed. */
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
 * One explicit, local, synthetic environment for a child process.
 *
 * The child is given exactly this object: nothing of this process's environment is carried into it
 * beyond the scratch DSN the operator named. The fixture directory is that child's own fresh one,
 * private to the process until it exits unless the parent named a retained root.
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

/** The child roles this file also serves, and the flag that selects each. */
const argv = process.argv.slice(2);
const ROLE =
  ['--prepare', '--issue', '--interrupt', '--tighten-window', '--restore-window', '--snapshot'].find((flag) =>
    argv.includes(flag),
  ) ?? null;
const isChild = ROLE !== null;

if (!isChild) {
  apiRequire('reflect-metadata');
  const ARTIFACTS = [
    'concierge/composition.js',
    'concierge/config.js',
    'concierge/module.js',
    'conversations/config.js',
    'conversations/database-url.js',
    'conversations/foundation.js',
    'conversations/fixture-issuance.js',
    'conversations/fixture-issuance-ledger.js',
    'conversations/fixture-issuance-lifecycle.js',
  ].map((artifact) => join(API_DIR, 'dist', artifact));
  for (const artifact of ARTIFACTS) {
    if (!existsSync(artifact)) fatal(`${artifact} is missing. Run \`pnpm build\` first.`);
  }
}

const { checkLoopbackDatabaseUrlFor } = apiRequire('./dist/conversations/database-url.js');

/** One scratch database DSN, checked with the same rule the process under test will apply. */
function scratchDatabase(variable) {
  const checked = checkLoopbackDatabaseUrlFor(variable, process.env[variable] ?? '');
  if (!checked.ok) fatal(checked.issue);
  return checked;
}

/**
 * The application database this run drives, read on demand.
 *
 * The deadline half runs entirely on its own scratch database, so neither flow asks for a DSN the other
 * one owns.
 */
let applicationChecked = null;
function application() {
  applicationChecked ??= scratchDatabase('DATABASE_URL');
  return applicationChecked;
}

/**
 * The provider ledger this child reads: always an explicit variable of its own, never inherited from
 * the caller's shell beyond the value this driver hands it.
 */
function childLedger() {
  const variable = 'WORKER_FIXTURE_LEDGER_DSN';
  const checked = checkLoopbackDatabaseUrlFor(variable, process.env[variable] ?? '');
  if (!checked.ok) fatal(checked.issue);
  return checked;
}

/** The absolute scratch root a reviewer may name to keep each child's booking snapshot, or `null`. */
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

/** This child's fixture directory, and whether the caller keeps it. */
function childFixtureDir() {
  const base = process.env.WORKER_FIXTURE_ROOT?.trim() ?? '';
  if (base !== '' && isAbsolute(base) && existsSync(base) && statSync(base).isDirectory()) {
    return { dir: mkdtempSync(join(base, 'teekirol-conversations-issuance-')), retain: true };
  }
  return { dir: mkdtempSync(join(tmpdir(), 'teekirol-conversations-issuance-')), retain: false };
}

const FIXTURE_ROOT = isChild ? null : scratchFixtureRoot();

// ------------------------------------------------------------------------------- child roles

/**
 * Compose exactly what this role must compose, run the ordinary cadence once, report, close.
 *
 * `--prepare` composes the preparation-only foundation: it is the predecessor stage, and it must not
 * be able to contact a provider. `--issue` composes the full fixture lifecycle over the provider ledger
 * it was handed. `--interrupt` is the same composition plus the trusted acceptance seam, which stops
 * this dedicated process between the provider's durable acceptance and any activation. That is every
 * role that drains the maintenance cadence; the two window roles are the other half, below.
 */
async function runComposingRole() {
  apiRequire('reflect-metadata');
  const { createConciergeComposition } = apiRequire('./dist/concierge/composition.js');
  const { ConciergeModule } = apiRequire('./dist/concierge/module.js');
  const { CONVERSATION_FOUNDATION } = apiRequire('./dist/conversations/foundation.js');
  const { loadConversationFixtureConfig } = apiRequire('./dist/conversations/config.js');
  const localConfig = apiRequire('./dist/concierge/config.js');
  const { NestFactory } = apiRequire('@nestjs/core');

  const clock = process.env.WORKER_CLOCK ?? ADMISSION_CLOCK;
  const fixture = childFixtureDir();
  const env = fixtureEnv(application().url, fixture.dir);
  const report = { role: ROLE, clock, fixture: fixture.retain ? 'retained' : 'private' };
  let composition = null;
  let app = null;
  try {
    const config = { ...localConfig.loadConciergeConfig(env), recoveryIntervalMs: 0 };
    const conversationsConfig = loadConversationFixtureConfig(env);
    const issuance =
      ROLE === '--prepare'
        ? null
        : {
            ledgerDsn: childLedger().url,
            handleKey: HANDLE_KEY,
          };
    composition = await createConciergeComposition({
      config,
      conversations: conversationsConfig,
      ...(issuance === null ? {} : { conversationsIssuance: issuance }),
      // The seam is supplied by this dedicated child only, and it stops the process at the one instant
      // after the provider's acceptance is durable. It writes one fixed marker and exits: it cannot
      // fail the provider call, and it changes nothing the provider answered.
      ...(ROLE === '--interrupt'
        ? {
            conversationsIssuanceAcceptanceSeam: async () => {
              // A synchronous write, then the exit: an async write could be truncated by the exit and
              // the parent would not see that the acceptance was the instant this process stopped at.
              writeSync(1, `ACCEPTANCE_COMMITTED ${JSON.stringify({ clock })}\n`);
              process.exit(0);
            },
          }
        : {}),
      clock: { now: () => clock },
      log: () => {},
    });
    app = await NestFactory.createApplicationContext(ConciergeModule.register(composition), {
      logger: false,
    });
    const foundation = app.get(CONVERSATION_FOUNDATION);
    report.foundationResolved = typeof foundation?.work?.tick === 'function';
    if (!report.foundationResolved) throw new Error('the foundation did not resolve from DI');
    report.lifecycleComposed = foundation.lifecycle !== null;

    const maintenance = await composition.runMaintenance();
    report.errors = maintenance.errors.length;
    report.work = compactWork(maintenance.conversations);
    report.issuance = compactIssuance(maintenance.conversationsIssuance);

    // This process's own booking fixture: a fresh directory means any effect would be this run's.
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
  console.log(`ISSUANCE_REPORT ${JSON.stringify(report)}`);
}

/** The bounded fields of a work summary. */
function compactWork(summary) {
  if (summary === null || summary === undefined) return null;
  return {
    scanned: summary.scanned,
    prepared: summary.prepared,
    replayed: summary.replayed,
    paused: summary.paused,
    stale: summary.stale,
    failed: summary.failed,
    awaiting: summary.outcomes.filter((outcome) => outcome.kind === 'awaiting_verification').length,
  };
}

/** The lifecycle summary, or `null` when the role composed no lifecycle. */
function compactIssuance(summary) {
  if (summary === null || summary === undefined) return null;
  return {
    scanned: summary.scanned,
    activated: summary.activated,
    prompted: summary.prompted,
    awaitingAcceptance: summary.awaitingAcceptance,
    withheld: summary.withheld,
    paused: summary.paused,
    retried: summary.retried,
  };
}

/**
 * The trusted snapshot role: the same facts the documented psql queries read, in one redacted line.
 *
 * It prints stage names, counters, deterministic instants, the prompt's own digest and a digest of the
 * protected handle — never the handle, the key, an address, the prompt text or a DSN. It runs on its own
 * connection, so a reviewer can compare it with the parent's readback and its own psql.
 */
async function runSnapshotRole() {
  const state = await readState(application().url);
  const ledger = await readLedger(childLedger().url, state.intent);
  const handle = state.handle?.protectedHandle ?? null;
  console.log(
    `ISSUANCE_SNAPSHOT ${JSON.stringify({
      intent: state.intent === null ? null : intentSnapshot(state.intent),
      caseSummary:
        state.serviceCase === null
          ? null
          : {
              verificationStatus: state.serviceCase.verificationStatus,
              hasVerification: state.serviceCase.verificationId !== null,
              verificationExpiresAt: isoOrNull(state.serviceCase.verificationExpiresAt),
            },
      handle: handle === null ? null : { channel: state.handle.channel, digest: digest(handle) },
      messages: { inbound: state.inbound.length, outbound: state.outboundCount },
      verifications: state.verificationStatuses,
      attemptReservations: state.attemptReservations,
      identityGrants: state.identityGrants,
      operations: state.operations,
      ledger,
    })}`,
  );
}

/**
 * The two window publications, and nothing else: one tightened revision, then the default one restored.
 *
 * Revision 1 is the tenant's first, published by the admission smoke before the first admission. A
 * tightening is only publishable from that exact predecessor, and each publication is a compare-and-swap
 * on the revision it expects, so a store that already holds the successor answers `conflict` and this
 * role reports it rather than forcing one. Revision 2 carries the default profile with the challenge
 * lifetime tightened to six hundred seconds; revision 3 is the default profile again.
 */
const WINDOW_PUBLICATIONS = {
  '--tighten-window': { expectedRevision: 1, lifetimeSeconds: TIGHTENED_LIFETIME_SECONDS },
  '--restore-window': { expectedRevision: 2, lifetimeSeconds: null },
};

/**
 * Publish one revision through the compiled settings service, then report the revision now in force.
 *
 * The service, its store and its clock are the production ones this composition builds; the actor is the
 * same fixture policy administrator every other trusted publish in this suite uses. The limits are the
 * full default profile, flattened exactly as the boundary smoke publishes them, with at most one bound
 * tightened. The report carries the revision number and the effective lifetime in seconds — a number and
 * a number — and nothing of the document, the actor or the DSN.
 */
async function runWindowRole() {
  apiRequire('reflect-metadata');
  const { createConciergeComposition } = apiRequire('./dist/concierge/composition.js');
  const { DEFAULT_GUARD_SETTINGS, resolveGuardSettings } = apiRequire('@teekirol/guardrails');
  const localConfig = apiRequire('./dist/concierge/config.js');

  const publication = WINDOW_PUBLICATIONS[ROLE];
  const clock = process.env.WORKER_CLOCK ?? ADMISSION_CLOCK;
  const fixture = childFixtureDir();
  const env = fixtureEnv(application().url, fixture.dir);
  const report = {
    role: ROLE,
    clock,
    expectedRevision: publication.expectedRevision,
    published: null,
    revision: null,
    lifetimeSeconds: null,
    fixture: fixture.retain ? 'retained' : 'private',
  };
  let composition = null;
  try {
    composition = await createConciergeComposition({
      config: { ...localConfig.loadConciergeConfig(env), recoveryIntervalMs: 0 },
      clock: { now: () => clock },
      log: () => {},
    });
    const limits =
      publication.lifetimeSeconds === null
        ? DEFAULT_GUARD_SETTINGS.limits
        : { ...DEFAULT_GUARD_SETTINGS.limits, challengeLifetimeSeconds: publication.lifetimeSeconds };
    const pii = Object.entries(DEFAULT_GUARD_SETTINGS.pii).flatMap(([direction, rules]) =>
      Object.entries(rules).map(([piiClass, handling]) => ({ direction, piiClass, handling })),
    );
    const published = await composition.guardrails.settings.publish({
      companyId: COMPANY_ID,
      expectedRevision: publication.expectedRevision,
      actorId: OPERATOR_ACTOR_ID,
      limits,
      pii,
    });
    report.published = published.kind;
    // The revision now in force, and the lifetime it actually implies — resolved, so an absent limit in
    // the stored document is answered by the code ceiling rather than by nothing.
    const active = await composition.guardrails.settings.active(COMPANY_ID);
    report.revision = active?.revision ?? null;
    report.lifetimeSeconds = active === null ? null : resolveGuardSettings(active).limits.challengeLifetimeSeconds;
  } finally {
    if (composition !== null) await composition.stop().catch(() => undefined);
    if (!fixture.retain) rmSync(fixture.dir, { recursive: true, force: true });
  }
  console.log(`WINDOW_REPORT ${JSON.stringify(report)}`);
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
  const limit = 600;
  return text.length <= limit ? text : `…${text.slice(-limit)}`;
}

/**
 * The one report line each composing role answers on, so a single parser serves every child that reports.
 *
 * A draining role reports its pass; a window role reports the revision it published and the revision now
 * in force. Neither shares a prefix with the interruption marker, which is not a report at all.
 */
const ROLE_REPORT = {
  '--prepare': 'ISSUANCE_REPORT ',
  '--issue': 'ISSUANCE_REPORT ',
  '--tighten-window': 'WINDOW_REPORT ',
  '--restore-window': 'WINDOW_REPORT ',
};

/**
 * Run one child role in its own process, on the database and ledger this step is meant to use.
 *
 * The environment is rebuilt for every child: `PATH`, the one checked DSN, that child's fixed instant,
 * its provider ledger, an explicit `TMPDIR` of this process's `tmpdir()` so no child falls back to a
 * shared default temp root, and — only when a reviewer named one — the retained fixture root.
 */
function runChild({ role, databaseUrl, ledgerDsn, clock }) {
  const env = {
    PATH: process.env.PATH ?? '',
    DATABASE_URL: databaseUrl,
    WORKER_CLOCK: clock,
    TMPDIR: tmpdir(),
  };
  if (ledgerDsn !== null) env.WORKER_FIXTURE_LEDGER_DSN = ledgerDsn;
  if (FIXTURE_ROOT !== null) env.WORKER_FIXTURE_ROOT = FIXTURE_ROOT;
  const result = spawnSync(process.execPath, [SELF, role], { cwd: ROOT, encoding: 'utf8', env });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  if (result.status !== 0) {
    return { ok: false, report: null, interrupted: false, output: boundedOutput(output, result.status) };
  }
  if (role === '--interrupt') {
    const line = output.split('\n').find((entry) => entry.startsWith('ACCEPTANCE_COMMITTED '));
    return { ok: line !== undefined, report: null, interrupted: true, output: boundedOutput(output, result.status) };
  }
  const prefix = ROLE_REPORT[role];
  const line = output.split('\n').find((entry) => entry.startsWith(prefix));
  if (line === undefined) return { ok: false, report: null, interrupted: false, output: boundedOutput(output, result.status) };
  return { ok: true, report: JSON.parse(line.slice(prefix.length)), interrupted: false, output: '' };
}

/** Run the previous executable smoke as its own process, to admit the message first. */
function runAdmission(databaseUrl) {
  const consumerDir = process.env.CONVERSATIONS_OFFLINE_CONSUMER_DIR?.trim() ?? '';
  if (consumerDir === '') {
    fatal(
      'CONVERSATIONS_OFFLINE_CONSUMER_DIR is required for the admission step: the offline root the consumer installs @teekirol/conversations into. Pass --no-admit to resume a populated predecessor.',
    );
  }
  const result = spawnSync(process.execPath, [ADMISSION_SMOKE], {
    cwd: ROOT,
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '',
      DATABASE_URL: databaseUrl,
      CONVERSATIONS_OFFLINE_CONSUMER_DIR: consumerDir,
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

/** A stable digest of one secret, so a handle can be compared without being printed. */
function digest(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex').slice(0, 16);
}

const isoOrNull = (value) => (value === null || value === undefined ? null : new Date(value).toISOString());

/**
 * The durable application state, read with its own PostgreSQL client rather than the composition.
 */
async function readState(databaseUrl) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const conversations = await prisma.conversation.findMany({ where: { companyId: COMPANY_ID } });
    const conversation = conversations[0] ?? null;
    const where = conversation === null ? null : { conversationId: conversation.conversationId };
    const receipts = where === null ? [] : await prisma.conversationReceipt.findMany({ where });
    const turns = where === null ? [] : await prisma.conversationTurn.findMany({ where });
    const intents = where === null ? [] : await prisma.conversationIssuanceIntent.findMany({ where });
    const intent = intents[0] ?? null;
    const cases = await prisma.serviceCase.findMany({ where: { companyId: COMPANY_ID } });
    const serviceCase = cases[0] ?? null;
    const messages = await prisma.caseMessage.findMany({ where: { companyId: COMPANY_ID } });
    const verifications = await prisma.verificationRecord.findMany({ where: { companyId: COMPANY_ID } });
    return {
      conversationCount: conversations.length,
      conversation,
      receipt: receipts[0] ?? null,
      receiptCount: receipts.length,
      turn: turns[0] ?? null,
      turnCount: turns.length,
      intent,
      intentCount: intents.length,
      caseCount: cases.length,
      serviceCase,
      inbound: messages.filter((message) => message.direction === 'inbound'),
      outbound: messages.filter((message) => message.direction === 'outbound'),
      outboundCount: messages.filter((message) => message.direction === 'outbound').length,
      handle:
        intent === null
          ? null
          : await prisma.conversationIssuanceHandle.findUnique({ where: { intentId: intent.intentId } }),
      verifications,
      verificationStatuses: verifications.map((record) => record.status),
      attemptReservations: await prisma.verificationAttemptReservation.count({ where: { companyId: COMPANY_ID } }),
      identityGrants: await prisma.caseLinkedChannel.count({ where: { companyId: COMPANY_ID } }),
      operations: await prisma.operation.count({ where: { companyId: COMPANY_ID } }),
      proposals: await prisma.actionProposalRecord.count({ where: { companyId: COMPANY_ID } }),
      approvals: await prisma.approvalRecord.count({ where: { companyId: COMPANY_ID } }),
      handoffs: await prisma.handoffRecord.count({ where: { companyId: COMPANY_ID } }),
      withheldAudits: await prisma.auditEventRecord.count({
        where: { companyId: COMPANY_ID, kind: 'verification_withheld' },
      }),
      deliveryHolds: await prisma.inboundDelivery.count({
        where: { companyId: COMPANY_ID, heldVerificationId: { not: null } },
      }),
      deliveries: await prisma.inboundDelivery.findMany({ where: { companyId: COMPANY_ID } }),
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/**
 * The provider's own ledger, counted strictly per scoped key, on this driver's own connection.
 *
 * Nothing here reads the whole table into a claim: several application fixtures may share one isolated
 * provider ledger, so only the counts and the one acceptance of this exact tenant and issue key are
 * evidence.
 */
async function readLedger(databaseUrl, intent) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    if (intent === null) return { invocations: 0, acceptances: 0, acceptance: null };
    const invocations = await prisma.$queryRaw`
      SELECT count(*)::int AS count FROM conversations_fixture.issuance_invocation
      WHERE company_id = ${intent.companyId}::uuid AND issue_key = ${intent.issueKey}::uuid`;
    const acceptances = await prisma.$queryRaw`
      SELECT verification_id, expires_at, accepted_at FROM conversations_fixture.issuance_acceptance
      WHERE company_id = ${intent.companyId}::uuid AND issue_key = ${intent.issueKey}::uuid`;
    const acceptance = acceptances[0] ?? null;
    return {
      invocations: invocations[0]?.count ?? 0,
      acceptances: acceptances.length,
      acceptance:
        acceptance === null
          ? null
          : {
              verificationIdMatches: acceptance.verification_id === intent.verificationId,
              expiresAt: isoOrNull(acceptance.expires_at),
              acceptedAt: isoOrNull(acceptance.accepted_at),
            },
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/** The intent's stage, counters and deterministic instants: the shape every check compares. */
function intentSnapshot(intent) {
  return {
    state: intent.state,
    generation: intent.generation,
    contactingAt: isoOrNull(intent.contactingAt),
    activatedAt: isoOrNull(intent.activatedAt),
    promptedAt: isoOrNull(intent.promptedAt),
    terminalAt: isoOrNull(intent.terminalAt),
    startedAt: isoOrNull(intent.startedAt),
    expiresAt: isoOrNull(intent.expiresAt),
  };
}

/** The immutable tuple a prepared row was written with: nothing in it may move. */
function preparedTuple(intent) {
  return {
    intentId: intent.intentId,
    verificationId: intent.verificationId,
    challengeAlias: intent.challengeAlias,
    issueKey: intent.issueKey,
    conversationId: intent.conversationId,
    clientMessageId: intent.clientMessageId,
    caseId: intent.caseId,
    principalId: intent.principalId,
    settingsRevision: intent.settingsRevision,
    attemptLimit: intent.attemptLimit,
    resourceType: intent.resourceType,
    resourceId: intent.resourceId,
    action: intent.action,
    subjectActorId: intent.subjectActorId,
    contactRef: intent.contactRef,
    contactKeyVersion: intent.contactKeyVersion,
    connectorId: intent.connectorId,
    preparedAt: isoOrNull(intent.preparedAt),
    startedAt: isoOrNull(intent.startedAt),
    expiresAt: isoOrNull(intent.expiresAt),
  };
}

/** The durable counts that must not move while nothing is supposed to happen. */
function stableFacts(state) {
  return {
    conversations: state.conversationCount,
    receipts: state.receiptCount,
    turns: state.turnCount,
    intents: state.intentCount,
    cases: state.caseCount,
    inbound: state.inbound.length,
    outbound: state.outboundCount,
    verifications: state.verifications.length,
    attemptReservations: state.attemptReservations,
    identityGrants: state.identityGrants,
    operations: state.operations,
    proposals: state.proposals,
    approvals: state.approvals,
    handoffs: state.handoffs,
    withheldAudits: state.withheldAudits,
    deliveryHolds: state.deliveryHolds,
  };
}

/**
 * The one occupied slot and the one held delivery of the conversation, as one explicit snapshot.
 *
 * Every member is a value the row really carries, or `null` when that row is absent, so two snapshots
 * compare equal only when both readbacks saw the same rows. An equality is evidence only after the
 * required members are proved present — `null` on both sides must never pass for a match — which is what
 * [slotObserved] decides before either comparison below is read. Nothing here is printed: the two
 * snapshots are compared in memory.
 */
function slotSnapshot(state) {
  const conversation = state.conversation ?? null;
  const receipt = state.receipt ?? null;
  const turn = state.turn ?? null;
  const held = state.deliveries.filter((delivery) => delivery.heldVerificationId !== null);
  const delivery = held.length === 1 ? held[0] : null;
  return {
    conversation:
      conversation === null
        ? null
        : {
            companyId: conversation.companyId,
            conversationId: conversation.conversationId,
            ownerId: conversation.ownerId,
            principalId: conversation.principalId,
          },
    receipt:
      receipt === null
        ? null
        : {
            companyId: receipt.companyId,
            principalId: receipt.principalId,
            conversationId: receipt.conversationId,
            clientMessageId: receipt.clientMessageId,
            messageId: receipt.messageId,
            state: receipt.state,
          },
    turn:
      turn === null
        ? null
        : {
            companyId: turn.companyId,
            conversationId: turn.conversationId,
            clientMessageId: turn.clientMessageId,
            state: turn.state,
            reservedAt: isoOrNull(turn.reservedAt),
          },
    delivery:
      delivery === null
        ? null
        : {
            companyId: delivery.companyId,
            channel: delivery.channel,
            endpointRef: delivery.endpointRef,
            address: delivery.address,
            deliveryId: delivery.deliveryId,
            messageId: delivery.messageId,
            heldVerificationId: delivery.heldVerificationId,
          },
    heldDeliveries: held.length,
  };
}

/** Whether a slot snapshot carries every member an equality between two of them may rest on. */
function slotObserved(snapshot) {
  return (
    snapshot.conversation !== null &&
    snapshot.receipt !== null &&
    snapshot.turn !== null &&
    snapshot.delivery !== null &&
    snapshot.heldDeliveries === 1
  );
}

/** The one published prompt, as the fields a restore is compared on, or `null` when none was read. */
function promptSnapshot(message) {
  if (message === null || message === undefined) return null;
  return {
    messageId: message.messageId,
    inReplyToMessageId: message.inReplyToMessageId,
    caseId: message.caseId,
    companyId: message.companyId,
    channel: message.channel,
    createdAt: isoOrNull(message.createdAt),
  };
}

/** Whether a child's own booking fixture shows no effect. */
function noBookingEffect(booking) {
  if (booking?.snapshot === 'absent') return true;
  return booking?.snapshot === 'present' && booking.operations === 0 && booking.bookings === 0;
}

/**
 * The withholding this tenant's one case records, read on this driver's own connection.
 *
 * The audit is scoped to the case the application itself holds, and each row is reported only by the
 * terminal state its `details` name and the instant the decision was taken at — the cutoff the challenge
 * was settled against. Nothing else of the event is read, and no detail document is printed.
 */
async function readWithholdings(databaseUrl, caseId) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const rows = await prisma.auditEventRecord.findMany({
      where: { companyId: COMPANY_ID, caseId, kind: 'verification_withheld' },
      orderBy: [{ occurredAt: 'asc' }],
      select: { caseId: true, details: true, occurredAt: true },
    });
    return rows.map((row) => ({
      caseId: row.caseId,
      terminal: row.details?.terminal ?? null,
      occurredAt: isoOrNull(row.occurredAt),
    }));
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/**
 * The provider-only control's ledger, counted strictly per scoped key on this driver's own connection.
 *
 * This reads the fixture provider's own tables directly: one row per counted entry, with the scoped
 * identities each one was written under and the instant it was entered, and the acceptance count of that
 * same key. No application model is used and nothing here writes.
 */
async function readProviderLedger(databaseUrl) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const invocations = await prisma.$queryRaw`
      SELECT company_id, verification_id, issue_key, entered_at
      FROM conversations_fixture.issuance_invocation
      WHERE company_id = ${PROVIDER_COMPANY_ID}::uuid AND issue_key = ${PROVIDER_ISSUE_KEY}::uuid`;
    const acceptances = await prisma.$queryRaw`
      SELECT count(*)::int AS count FROM conversations_fixture.issuance_acceptance
      WHERE company_id = ${PROVIDER_COMPANY_ID}::uuid AND issue_key = ${PROVIDER_ISSUE_KEY}::uuid`;
    return {
      invocations: invocations.map((row) => ({
        companyMatches: row.company_id === PROVIDER_COMPANY_ID,
        verificationMatches: row.verification_id === PROVIDER_VERIFICATION_ID,
        issueKeyMatches: row.issue_key === PROVIDER_ISSUE_KEY,
        enteredAt: isoOrNull(row.entered_at),
      })),
      acceptances: acceptances[0]?.count ?? 0,
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

// ---------------------------------------------------------------------------------- parent

/**
 * The application tables the provider-only control counts, by Prisma model and by table name.
 *
 * The list is the Conversations store itself — the conversation aggregate with its principals, owners,
 * kids, aliases, receipts, receipt authorities, turns, intents, handles, proof scopes, verdicts,
 * completions, continuations, transcript memberships and budgets — plus the case, case-origin,
 * verification, guard, audit and effect tables an issuance journey could write. It is the whole store:
 * no entry is filtered by tenant. Migration-seeded rows (`CaseOriginPolicy`) and the analytics tables no
 * journey here touches are deliberately left out, so a zero count is a claim about these tables and not
 * about an empty database.
 */
const COUNTED_APPLICATION_TABLES = [
  ['conversation', 'Conversation'],
  ['conversationOwner', 'ConversationOwner'],
  ['conversationPrincipal', 'ConversationPrincipal'],
  ['conversationKid', 'ConversationKid'],
  ['conversationSubjectAlias', 'ConversationSubjectAlias'],
  ['conversationReceipt', 'ConversationReceipt'],
  ['conversationReceiptAuthority', 'ConversationReceiptAuthority'],
  ['conversationTurn', 'ConversationTurn'],
  ['conversationIssuanceIntent', 'ConversationIssuanceIntent'],
  ['conversationIssuanceHandle', 'ConversationIssuanceHandle'],
  ['conversationProofScope', 'ConversationProofScope'],
  ['conversationProofVerdict', 'ConversationProofVerdict'],
  ['conversationProofCompletion', 'ConversationProofCompletion'],
  ['conversationContinuation', 'ConversationContinuation'],
  ['conversationMessageVisibility', 'ConversationMessageVisibility'],
  ['conversationHttpBudget', 'ConversationHttpBudget'],
  ['serviceCase', 'ServiceCase'],
  ['caseParticipant', 'CaseParticipant'],
  ['caseLinkedChannel', 'CaseLinkedChannel'],
  ['caseMessage', 'CaseMessage'],
  ['caseOriginRecord', 'CaseOriginRecord'],
  ['caseOriginEvidence', 'CaseOriginEvidence'],
  ['caseOriginQuarantine', 'CaseOriginQuarantine'],
  ['verificationRecord', 'VerificationRecord'],
  ['verificationAttemptReservation', 'VerificationAttemptReservation'],
  ['inboundDelivery', 'InboundDelivery'],
  ['auditEventRecord', 'AuditEventRecord'],
  ['operation', 'Operation'],
  ['operationAttempt', 'OperationAttempt'],
  ['actionProposalRecord', 'ActionProposalRecord'],
  ['confirmationRecord', 'ConfirmationRecord'],
  ['approvalRecord', 'ApprovalRecord'],
  ['handoffRecord', 'HandoffRecord'],
  ['policyDecisionRecord', 'PolicyDecisionRecord'],
  ['policyVersionRecord', 'PolicyVersionRecord'],
  ['guardDecisionRecord', 'GuardDecisionRecord'],
  ['guardInboxCheckpoint', 'GuardInboxCheckpoint'],
  ['guardOutboxIntent', 'GuardOutboxIntent'],
  ['guardReplayFingerprint', 'GuardReplayFingerprint'],
  ['guardQuoteBinding', 'GuardQuoteBinding'],
  ['guardSettingsRevisionRecord', 'GuardSettingsRevisionRecord'],
  ['guardSettingsCurrent', 'GuardSettingsCurrent'],
];

/**
 * Every counted application table of one whole store, counted with no tenant filter at all.
 *
 * This is the provider-only control's only application-side evidence: a row written under any company
 * would show here, not just one of the fixture tenant's. It reads counts and nothing else, so no row,
 * payload or raw identity can leave the store through it, and it makes no claim about tables outside
 * this list or about what any other process read.
 */
async function countApplicationTables(databaseUrl) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const counted = await Promise.all(
      COUNTED_APPLICATION_TABLES.map(async ([delegate, table]) => [table, await prisma[delegate].count()]),
    );
    return Object.fromEntries(counted);
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/** Whether every counted table answered zero. */
function countedTablesZero(counts) {
  return COUNTED_APPLICATION_TABLES.every(([, table]) => counts[table] === 0);
}

/** The counted tables that are not zero, and their counts: table names and numbers only. */
function nonZeroCounts(counts) {
  return COUNTED_APPLICATION_TABLES.filter(([, table]) => counts[table] !== 0).map(([, table]) => ({
    table,
    count: counts[table] ?? null,
  }));
}

/** One bounded, counts-only rendering of the whole store, for the successful run's own line. */
function countedTablesLine(counts) {
  return COUNTED_APPLICATION_TABLES.map(([, table]) => `${table}=${counts[table] ?? 'missing'}`).join(' ');
}

/**
 * The occupied admission this driver's lifecycle resumes from: one conversation, one accepted receipt
 * and its still-occupied turn.
 *
 * A predecessor that an earlier run already prepared keeps exactly this admission — the case, the
 * intent and the inbound link are added beside it, never in place of it — so this half of the
 * preconditions is what a `--no-admit` run can and must still prove.
 */
function admissionOccupied(state) {
  return (
    state.conversationCount === 1 &&
    state.receiptCount === 1 &&
    state.receipt?.state === 'accepted' &&
    state.receipt?.clientMessageId === CLIENT_MESSAGE_ID &&
    state.receipt?.messageId !== null &&
    state.receipt?.acceptedAt?.toISOString() === ADMISSION_CLOCK &&
    state.receipt?.replayExpiresAt?.getTime() === Date.parse(ADMISSION_CLOCK) + REPLAY_MS &&
    state.turnCount === 1 &&
    state.turn?.clientMessageId === CLIENT_MESSAGE_ID &&
    state.turn?.state === 'accepted'
  );
}

/** The preconditions an already-admitted database must show before the lifecycle is exercised. */
function predecessorHeld(state) {
  return (
    admissionOccupied(state) &&
    state.caseCount === 0 &&
    state.intentCount === 0 &&
    state.inbound.length === 0 &&
    state.outboundCount === 0
  );
}

/**
 * The prepared intent this driver's lifecycle starts from.
 *
 * The case states its opened summary, and that summary is a placeholder: it is pending and no
 * verification record of this company backs it. Nothing in this stage is expected to leave the
 * summary empty — an empty summary is neither what an opened case document writes nor what a case
 * with no challenge of its own can say — so the placeholder is what every later stage compares.
 */
function preparedHeld(state, clock) {
  const intent = state.intent;
  return (
    state.caseCount === 1 &&
    state.conversation?.caseId === state.serviceCase?.caseId &&
    state.inbound.length === 1 &&
    intent !== null &&
    intent.state === 'prepared' &&
    intent.generation === 0 &&
    intent.contactingAt === null &&
    intent.activatedAt === null &&
    intent.promptedAt === null &&
    intent.terminalAt === null &&
    intent.companyId === COMPANY_ID &&
    intent.conversationId === state.conversation?.conversationId &&
    intent.clientMessageId === CLIENT_MESSAGE_ID &&
    intent.caseId === state.serviceCase?.caseId &&
    intent.connectorId === 'verification-local-pilot' &&
    intent.startedAt.toISOString() === clock &&
    intent.preparedAt.toISOString() === clock &&
    intent.expiresAt.getTime() === Date.parse(clock) + CHALLENGE_LIFETIME_MS &&
    state.serviceCase?.verificationStatus === 'pending' &&
    state.serviceCase?.verificationId !== null &&
    state.verifications.length === 0 &&
    state.outboundCount === 0 &&
    state.handle === null
  );
}

/**
 * The predecessor summary the opened case document carries, as one comparable value.
 *
 * It is a placeholder and never a challenge of its own: the case states it as pending and no
 * verification record of this company names it. A lifecycle activation hands it over for the
 * challenge it activates, so the stage before that has to still compare against this exact id rather
 * than against a summary that is expected to be absent.
 */
function predecessorSummary(state) {
  const verificationId = state.serviceCase?.verificationId ?? null;
  return {
    verificationId,
    status: state.serviceCase?.verificationStatus ?? null,
    recorded:
      verificationId === null
        ? null
        : state.verifications.some((record) => record.verificationId === verificationId),
  };
}

/**
 * The accepted-restart scenario on `DATABASE_URL`: admit, prepare, interrupt, prove the absent key,
 * recover, then repeat. With `--no-admit` the admission and the preparation are already durable and
 * belong to an earlier run, so they are accepted as they are and are neither repeated nor reasserted.
 */
async function driveAccepted({ admit }) {
  const realLedger = scratchDatabase('CONVERSATIONS_FIXTURE_LEDGER_DSN');
  const emptyLedger = scratchDatabase('CONVERSATIONS_FIXTURE_LEDGER_EMPTY_DSN');
  for (const [label, candidate] of [
    ['CONVERSATIONS_FIXTURE_LEDGER_DSN', realLedger.database],
    ['CONVERSATIONS_FIXTURE_LEDGER_EMPTY_DSN', emptyLedger.database],
  ]) {
    if (candidate === application().database) {
      fatal(`${label} must name a database other than the application's: the fixture provider owns its own ledger.`);
    }
  }
  if (realLedger.database === emptyLedger.database) {
    fatal('CONVERSATIONS_FIXTURE_LEDGER_EMPTY_DSN must name a second provider ledger: the absent-key step reads a key that ledger does not hold.');
  }

  if (admit) {
    const empty = await readState(application().url);
    check(
      'the migrated database is empty for this company before the admission: no conversation, receipt, case or operation',
      empty.conversationCount === 0 && empty.receiptCount === 0 && empty.caseCount === 0 && empty.operations === 0,
      JSON.stringify(stableFacts(empty)),
    );
    if (empty.conversationCount !== 0) return null;

    const admission = runAdmission(application().url);
    check('the admission smoke passed in its own process', admission.ok, admission.output);
    if (!admission.ok) return null;
    console.log(`      ${boundedOutput(admission.summary, 0)}`);
  }

  // The prepared predecessor the lifecycle resumes from, and the admission it still occupies.
  let prepared = null;
  let conversationId = null;
  let receiptMessageId = null;

  if (admit) {
    const admitted = await readState(application().url);
    check(
      'the predecessor holds one conversation with one accepted receipt, its occupied turn and no case',
      predecessorHeld(admitted),
      JSON.stringify(stableFacts(admitted)),
    );
    if (!predecessorHeld(admitted)) return null;
    conversationId = admitted.conversation.conversationId;
    receiptMessageId = admitted.receipt.messageId;

    const preparation = runChild({
      role: '--prepare',
      databaseUrl: application().url,
      ledgerDsn: null,
      clock: PREPARE_CLOCK,
    });
    check('the preparation-only process completed and reported its pass', preparation.ok, preparation.output);
    if (!preparation.ok) return null;
    check(
      'the preparation-only process composed no lifecycle, scanned the one turn, prepared exactly one intent and reported no error',
      preparation.report.lifecycleComposed === false &&
        preparation.report.errors === 0 &&
        preparation.report.work?.scanned === 1 &&
        preparation.report.work?.prepared === 1 &&
        preparation.report.work?.awaiting === 1 &&
        preparation.report.issuance === null,
      JSON.stringify({ work: preparation.report.work, issuance: preparation.report.issuance }),
    );
    check(
      'the preparation process made no local booking fixture effect',
      noBookingEffect(preparation.report.booking),
      JSON.stringify(preparation.report.booking),
    );
    prepared = await readState(application().url);
  } else {
    // `--no-admit` resumes a predecessor an earlier run already admitted and prepared. Exactly that
    // prepared state is the accepted predecessor here: its occupied receipt, its case, its intent and
    // its opened placeholder are the ones this run carries forward, so neither the admission nor the
    // preparation step is repeated. Only the fresh branch above may expect an unprocessed database.
    prepared = await readState(application().url);
    check(
      'the populated predecessor still holds one conversation with one accepted receipt and its occupied turn',
      admissionOccupied(prepared),
      JSON.stringify(stableFacts(prepared)),
    );
    if (!admissionOccupied(prepared)) return null;
    conversationId = prepared.conversation.conversationId;
    receiptMessageId = prepared.receipt.messageId;
  }

  check(
    'the prepared intent is one immutable row of this (C, M) on the fixed provider identity, its deadline one challenge lifetime out, and nothing is contacted, activated, prompted or held',
    preparedHeld(prepared, PREPARE_CLOCK),
    JSON.stringify({ intent: prepared.intent === null ? null : intentSnapshot(prepared.intent) }),
  );
  if (!preparedHeld(prepared, PREPARE_CLOCK)) return null;
  const tuple = preparedTuple(prepared.intent);
  // The predecessor the activation will hand over: the placeholder the opened case document wrote.
  const predecessor = predecessorSummary(prepared);
  check(
    'the opened case still states its own placeholder summary — pending, and no verification record behind it',
    predecessor.verificationId !== null && predecessor.status === 'pending' && predecessor.recorded === false,
    JSON.stringify({ hasSummary: predecessor.verificationId !== null, status: predecessor.status, recorded: predecessor.recorded }),
  );
  if (predecessor.verificationId === null || predecessor.recorded !== false) return null;
  const noLedgerYet = await readLedger(realLedger.url, prepared.intent);
  check(
    'the provider ledger holds no invocation and no acceptance for this key before the issue is claimed',
    noLedgerYet.invocations === 0 && noLedgerYet.acceptances === 0,
    JSON.stringify(noLedgerYet),
  );

  // The dedicated process that stops at the instant the acceptance is durable.
  const interrupted = runChild({
    role: '--interrupt',
    databaseUrl: application().url,
    ledgerDsn: realLedger.url,
    clock: CONTACT_CLOCK,
  });
  check(
    'the dedicated process stopped at the committed acceptance and reported nothing else',
    interrupted.ok && interrupted.interrupted,
    interrupted.output,
  );
  if (!interrupted.ok) return null;

  const contacting = await readState(application().url);
  const working = contacting.intent;
  const contactingFacts = working === null ? null : intentSnapshot(working);
  check(
    'after the interruption the application holds a contacting challenge only: the claim is durable, nothing activated, nothing prompted, nothing held, and the case still states its opened placeholder',
    contacting.intentCount === 1 &&
      working !== null &&
      working.state === 'contacting' &&
      working.generation === 1 &&
      working.contactingAt?.toISOString() === CONTACT_CLOCK &&
      working.activatedAt === null &&
      working.promptedAt === null &&
      working.terminalAt === null &&
      contacting.handle === null &&
      contacting.verifications.length === 0 &&
      contacting.outboundCount === 0 &&
      // The case still states exactly the placeholder it was opened with: the activation has not
      // happened yet, so no real challenge may be summarized here and the predecessor is unchanged.
      contacting.serviceCase?.verificationId === predecessor.verificationId &&
      contacting.serviceCase?.verificationStatus === 'pending' &&
      contacting.deliveryHolds === 0 &&
      contacting.turnCount === 1,
    JSON.stringify({ intent: contactingFacts, facts: stableFacts(contacting) }),
  );
  check(
    'the interrupted process left the prepared tuple exactly as it was written',
    JSON.stringify(preparedTuple(working)) === JSON.stringify(tuple),
    JSON.stringify(preparedTuple(working)),
  );
  const ledgerAfterInterrupt = await readLedger(realLedger.url, working);
  check(
    'the provider recorded exactly one invocation and exactly one acceptance for this exact key, read on this driver’s own connection',
    ledgerAfterInterrupt.invocations === 1 &&
      ledgerAfterInterrupt.acceptances === 1 &&
      ledgerAfterInterrupt.acceptance?.verificationIdMatches === true &&
      ledgerAfterInterrupt.acceptance?.expiresAt === tuple.expiresAt &&
      ledgerAfterInterrupt.acceptance?.acceptedAt === CONTACT_CLOCK,
    JSON.stringify(ledgerAfterInterrupt),
  );

  // The normal application recovery path, pointed at a provider ledger that holds nothing for this key.
  const absent = runChild({
    role: '--issue',
    databaseUrl: application().url,
    ledgerDsn: emptyLedger.url,
    clock: ABSENT_CLOCK,
  });
  check('the ordinary process over the absent-key ledger completed its pass', absent.ok, absent.output);
  if (!absent.ok) return null;
  check(
    'an absent provider acceptance is unknown: the pass looks the key up, issues nothing and settles nothing',
    absent.report.lifecycleComposed === true &&
      absent.report.errors === 0 &&
      absent.report.issuance?.scanned === 1 &&
      absent.report.issuance?.awaitingAcceptance === 1 &&
      absent.report.issuance?.activated === 0 &&
      absent.report.issuance?.prompted === 0 &&
      absent.report.issuance?.withheld === 0 &&
      absent.report.issuance?.paused === 0 &&
      absent.report.issuance?.retried === 0,
    JSON.stringify({ issuance: absent.report.issuance, work: absent.report.work }),
  );
  check(
    'the absent-key process made no local booking fixture effect',
    noBookingEffect(absent.report.booking),
    JSON.stringify(absent.report.booking),
  );

  const stillContacting = await readState(application().url);
  check(
    'unknown keeps the original key and the contacting stage: one fenced lookup claim, no verification, no grant, no prompt, no hold, no release, and the case still states its opened placeholder',
    stillContacting.intent?.state === 'contacting' &&
      stillContacting.intent?.generation === 2 &&
      stillContacting.intent?.issueKey === tuple.issueKey &&
      stillContacting.intent?.verificationId === tuple.verificationId &&
      stillContacting.intent?.activatedAt === null &&
      stillContacting.intent?.promptedAt === null &&
      stillContacting.handle === null &&
      stillContacting.verifications.length === 0 &&
      stillContacting.serviceCase?.verificationId === predecessor.verificationId &&
      stillContacting.serviceCase?.verificationStatus === 'pending' &&
      stillContacting.attemptReservations === 0 &&
      stillContacting.identityGrants === 0 &&
      stillContacting.outboundCount === 0 &&
      stillContacting.deliveryHolds === 0 &&
      stillContacting.turnCount === 1 &&
      JSON.stringify(preparedTuple(stillContacting.intent)) === JSON.stringify(tuple),
    JSON.stringify({ intent: stillContacting.intent === null ? null : intentSnapshot(stillContacting.intent), facts: stableFacts(stillContacting) }),
  );
  const emptyLedgerFacts = await readLedger(emptyLedger.url, stillContacting.intent);
  const realLedgerUnchanged = await readLedger(realLedger.url, stillContacting.intent);
  check(
    'the absent-key lookup wrote nothing in the ledger it read, and the real ledger still holds exactly one invocation and one acceptance',
    emptyLedgerFacts.invocations === 0 &&
      emptyLedgerFacts.acceptances === 0 &&
      realLedgerUnchanged.invocations === 1 &&
      realLedgerUnchanged.acceptances === 1,
    JSON.stringify({ empty: emptyLedgerFacts, real: realLedgerUnchanged }),
  );

  // The ordinary fresh recovery: the normal application path against the real provider ledger.
  const recovery = runChild({
    role: '--issue',
    databaseUrl: application().url,
    ledgerDsn: realLedger.url,
    clock: RECOVER_CLOCK,
  });
  check('the ordinary fresh recovery process completed and reported its pass', recovery.ok, recovery.output);
  if (!recovery.ok) return null;
  check(
    'the recovery path activated exactly one challenge and published exactly one prompt, with no error',
    recovery.report.lifecycleComposed === true &&
      recovery.report.errors === 0 &&
      recovery.report.issuance?.scanned === 1 &&
      recovery.report.issuance?.activated === 1 &&
      recovery.report.issuance?.prompted === 1 &&
      recovery.report.issuance?.awaitingAcceptance === 0 &&
      recovery.report.issuance?.withheld === 0 &&
      recovery.report.issuance?.paused === 0,
    JSON.stringify({ issuance: recovery.report.issuance, work: recovery.report.work }),
  );
  check(
    'the recovery process made no local booking fixture effect',
    noBookingEffect(recovery.report.booking),
    JSON.stringify(recovery.report.booking),
  );

  const active = await readState(application().url);
  const live = active.intent ?? {};
  const { issuanceHandle } = apiRequire('./dist/conversations/fixture-issuance.js');
  const expectedHandle = issuanceHandle(
    { companyId: COMPANY_ID, verificationId: tuple.verificationId, issueKey: tuple.issueKey },
    HANDLE_KEY,
  );
  check(
    'after the fresh restart the challenge is active with its single prompt marker, and the prepared tuple is untouched',
    live.state === 'active' &&
      live.activatedAt?.toISOString() === RECOVER_CLOCK &&
      live.promptedAt?.toISOString() === RECOVER_CLOCK &&
      live.terminalAt === null &&
      live.expiresAt.toISOString() === tuple.expiresAt &&
      JSON.stringify(preparedTuple(live)) === JSON.stringify(tuple),
    JSON.stringify({ intent: intentSnapshot(live) }),
  );
  check(
    'the provider handle stored for this challenge is the one derived from this exact key, compared as a digest and never printed',
    active.handle !== null &&
      active.handle.channel === 'web_chat' &&
      active.handle.connectorId === 'verification-local-pilot' &&
      active.handle.protectedHandle === expectedHandle &&
      active.handle.boundAt.toISOString() === RECOVER_CLOCK,
    JSON.stringify({ handle: active.handle === null ? null : { channel: active.handle.channel, digest: digest(active.handle.protectedHandle) } }),
  );
  check(
    'exactly one verification record exists: this challenge, pending, on the capped limits and the immutable deadline',
    active.verifications.length === 1 &&
      active.verifications[0].verificationId === tuple.verificationId &&
      active.verifications[0].caseId === tuple.caseId &&
      active.verifications[0].status === 'pending' &&
      active.verifications[0].attemptsUsed === 0 &&
      active.verifications[0].attemptsLimit >= 1 &&
      active.verifications[0].attemptsLimit <= 3 &&
      active.verifications[0].startedAt.toISOString() === CONTACT_CLOCK &&
      active.verifications[0].expiresAt.toISOString() === tuple.expiresAt,
    JSON.stringify({ statuses: active.verificationStatuses }),
  );
  check(
    'the case summary now names this exact challenge — the opened placeholder handed over — pending, at its immutable deadline',
    active.serviceCase?.verificationId === tuple.verificationId &&
      active.serviceCase?.verificationId !== predecessor.verificationId &&
      active.serviceCase?.verificationStatus === 'pending' &&
      active.serviceCase?.verificationExpiresAt?.toISOString() === tuple.expiresAt,
    JSON.stringify({
      changedFromPredecessor: active.serviceCase?.verificationId !== predecessor.verificationId,
      status: active.serviceCase?.verificationStatus,
    }),
  );
  const { VERIFICATION_PROMPT_TEXT, verificationPromptMessageId } = apiRequire(
    './dist/conversations/fixture-issuance-lifecycle.js',
  );
  const prompt = active.outbound[0] ?? null;
  check(
    'exactly one guarded prompt was published, as the fixed neutral copy, in reply to this exact admitted inbound and at the recovery instant',
    active.outboundCount === 1 &&
      prompt?.messageId === verificationPromptMessageId(tuple.intentId) &&
      prompt?.inReplyToMessageId === receiptMessageId &&
      prompt?.caseId === tuple.caseId &&
      prompt?.direction === 'outbound' &&
      prompt?.channel === 'web_chat' &&
      prompt?.text === VERIFICATION_PROMPT_TEXT &&
      prompt?.createdAt.toISOString() === RECOVER_CLOCK &&
      prompt?.resolutionClaim?.summary === VERIFICATION_PROMPT_TEXT,
    JSON.stringify({ outbound: active.outboundCount, digest: prompt === null ? null : digest(prompt.text) }),
  );
  check(
    'the admitted inbound is held for exactly this challenge, and the occupied turn is still this conversation’s',
    active.deliveryHolds === 1 &&
      active.deliveries.some(
        (delivery) =>
          delivery.heldVerificationId === tuple.verificationId &&
          delivery.deliveryId === CLIENT_MESSAGE_ID &&
          delivery.messageId === receiptMessageId &&
          delivery.channel === 'web_chat',
      ) &&
      active.turnCount === 1,
    JSON.stringify({ holds: active.deliveryHolds, turns: active.turnCount }),
  );
  check(
    'no proof, attempt slot, reservation, identity grant, operation, proposal, approval, handoff or withheld audit exists',
    active.attemptReservations === 0 &&
      active.identityGrants === 0 &&
      active.operations === 0 &&
      active.proposals === 0 &&
      active.approvals === 0 &&
      active.handoffs === 0 &&
      active.withheldAudits === 0,
    JSON.stringify(stableFacts(active)),
  );
  const ledgerAfterRecovery = await readLedger(realLedger.url, active.intent);
  check(
    'the provider still holds exactly one invocation and one acceptance for this key: the recovery re-read it and issued nothing',
    ledgerAfterRecovery.invocations === 1 &&
      ledgerAfterRecovery.acceptances === 1 &&
      ledgerAfterRecovery.acceptance?.acceptedAt === CONTACT_CLOCK,
    JSON.stringify(ledgerAfterRecovery),
  );

  // A further ordinary process: the challenge is live and prompted, so nothing is due.
  const repeated = runChild({
    role: '--issue',
    databaseUrl: application().url,
    ledgerDsn: realLedger.url,
    clock: REPEAT_CLOCK,
  });
  check('the repeated ordinary process completed and reported its pass', repeated.ok, repeated.output);
  if (!repeated.ok) return null;
  check(
    'repeating maintenance scans no candidate and writes no second issue, verification or prompt',
    repeated.report.errors === 0 &&
      repeated.report.work?.scanned === 0 &&
      repeated.report.work?.prepared === 0 &&
      repeated.report.issuance?.scanned === 0 &&
      repeated.report.issuance?.activated === 0 &&
      repeated.report.issuance?.prompted === 0 &&
      repeated.report.issuance?.withheld === 0,
    JSON.stringify({ work: repeated.report.work, issuance: repeated.report.issuance }),
  );
  const rested = await readState(application().url);
  check(
    'the repeated process left every durable count, the tuple and the handle exactly as it found them',
    JSON.stringify(stableFacts(rested)) === JSON.stringify(stableFacts(active)) &&
      JSON.stringify(preparedTuple(rested.intent)) === JSON.stringify(tuple) &&
      rested.handle?.protectedHandle === active.handle?.protectedHandle,
    JSON.stringify(stableFacts(rested)),
  );
  const ledgerAfterRepeat = await readLedger(realLedger.url, rested.intent);
  check(
    'the provider still holds exactly one invocation and one acceptance for this key after the repeat',
    ledgerAfterRepeat.invocations === 1 && ledgerAfterRepeat.acceptances === 1,
    JSON.stringify(ledgerAfterRepeat),
  );

  console.log(
    `\nconversation ${conversationId} intent ${tuple.intentId}\n` +
      `stage contacting=${CONTACT_CLOCK} recovered=${RECOVER_CLOCK} deadline=${tuple.expiresAt}\n` +
      `ledger invocations=${ledgerAfterRepeat.invocations} acceptances=${ledgerAfterRepeat.acceptances} handle=${digest(expectedHandle)}\n` +
      `counts ${JSON.stringify(stableFacts(rested))}`,
  );
  return { done: true };
}

/**
 * The deadline half on `CONVERSATIONS_ACCEPTANCE_EXPIRY_DATABASE_URL`.
 *
 * The same preparation and the same interrupted acceptance, then one ordinary process at exactly the
 * intent's immutable deadline: the challenge is settled terminally once, with its bounded audit and the
 * exact release of the turn it occupied, and nothing is issued through recovery. One pass after the
 * deadline finds no candidate at all, and repeating it changes nothing. With `--no-admit` this database
 * already holds the prepared predecessor, so its admission and preparation stay skipped as well.
 */
async function driveExpiry({ admit }) {
  const expiry = scratchDatabase('CONVERSATIONS_ACCEPTANCE_EXPIRY_DATABASE_URL');
  const realLedger = scratchDatabase('CONVERSATIONS_FIXTURE_LEDGER_DSN');
  if (realLedger.database === expiry.database) {
    fatal('CONVERSATIONS_FIXTURE_LEDGER_DSN must name a database other than the expiry application’s: the provider owns its own ledger.');
  }

  if (admit) {
    const empty = await readState(expiry.url);
    check(
      'the expiry database is empty for this company before its own admission',
      empty.conversationCount === 0 && empty.receiptCount === 0 && empty.caseCount === 0,
      JSON.stringify(stableFacts(empty)),
    );
    if (empty.conversationCount !== 0) return null;
    const admission = runAdmission(expiry.url);
    check('the admission smoke passed in its own process on the expiry database', admission.ok, admission.output);
    if (!admission.ok) return null;

    const admitted = await readState(expiry.url);
    check(
      'the expiry database holds one admitted message no worker has processed',
      predecessorHeld(admitted),
      JSON.stringify(stableFacts(admitted)),
    );
    if (!predecessorHeld(admitted)) return null;

    const preparation = runChild({ role: '--prepare', databaseUrl: expiry.url, ledgerDsn: null, clock: PREPARE_CLOCK });
    check('the expiry preparation process completed and prepared one intent', preparation.ok, preparation.output);
    if (!preparation.ok) return null;
  }

  // On `--no-admit` this database already holds the prepared predecessor an earlier run left behind:
  // the same accepted state below is the one this run resumes, and the two steps above stay skipped.
  const prepared = await readState(expiry.url);
  check(
    'the expiry database holds one prepared intent at the immutable deadline this run will land on',
    preparedHeld(prepared, PREPARE_CLOCK),
    JSON.stringify({ intent: prepared.intent === null ? null : intentSnapshot(prepared.intent) }),
  );
  if (!preparedHeld(prepared, PREPARE_CLOCK)) return null;
  const tuple = preparedTuple(prepared.intent);
  // The same opened placeholder the accepted half compares: this half never replaces it either.
  const predecessor = predecessorSummary(prepared);

  const interrupted = runChild({
    role: '--interrupt',
    databaseUrl: expiry.url,
    ledgerDsn: realLedger.url,
    clock: CONTACT_CLOCK,
  });
  check('the expiry interruption stopped at the committed acceptance', interrupted.ok, interrupted.output);
  if (!interrupted.ok) return null;
  const contacting = await readState(expiry.url);
  check(
    'the expiry challenge is contacting only, with the provider’s one acceptance durable beside it and the opened placeholder still summarized',
    contacting.intent?.state === 'contacting' &&
      contacting.intent?.generation === 1 &&
      contacting.handle === null &&
      contacting.verifications.length === 0 &&
      contacting.serviceCase?.verificationId === predecessor.verificationId &&
      contacting.serviceCase?.verificationStatus === 'pending' &&
      contacting.outboundCount === 0 &&
      contacting.turnCount === 1,
    JSON.stringify({ intent: contacting.intent === null ? null : intentSnapshot(contacting.intent) }),
  );
  const beforeDeadline = await readLedger(realLedger.url, contacting.intent);
  check(
    'the provider holds one invocation and one acceptance for the expiry key before the deadline',
    beforeDeadline.invocations === 1 && beforeDeadline.acceptances === 1,
    JSON.stringify(beforeDeadline),
  );

  // Exactly the deadline: the ordinary path settles the challenge terminally and issues nothing.
  const atDeadline = runChild({ role: '--issue', databaseUrl: expiry.url, ledgerDsn: realLedger.url, clock: DEADLINE_CLOCK });
  check('the ordinary process at the deadline completed and reported its pass', atDeadline.ok, atDeadline.output);
  if (!atDeadline.ok) return null;
  check(
    'at exactly the deadline the pass settles one terminal outcome and publishes nothing',
    atDeadline.report.errors === 0 &&
      atDeadline.report.issuance?.scanned === 1 &&
      atDeadline.report.issuance?.withheld === 1 &&
      atDeadline.report.issuance?.activated === 0 &&
      atDeadline.report.issuance?.prompted === 0 &&
      atDeadline.report.issuance?.paused === 0,
    JSON.stringify({ issuance: atDeadline.report.issuance, work: atDeadline.report.work }),
  );
  check(
    'the deadline process made no local booking fixture effect',
    noBookingEffect(atDeadline.report.booking),
    JSON.stringify(atDeadline.report.booking),
  );

  const expired = await readState(expiry.url);
  check(
    'the challenge is terminally expired at the deadline, with its bounded audit, its released turn and nothing published',
    expired.intent?.state === 'expired' &&
      expired.intent?.terminalAt?.toISOString() === DEADLINE_CLOCK &&
      expired.intent?.activatedAt === null &&
      expired.intent?.promptedAt === null &&
      expired.withheldAudits === 1 &&
      expired.turnCount === 0 &&
      expired.verifications.length === 0 &&
      expired.outboundCount === 0 &&
      expired.handle === null &&
      JSON.stringify(preparedTuple(expired.intent)) === JSON.stringify(tuple),
    JSON.stringify({ intent: expired.intent === null ? null : intentSnapshot(expired.intent), facts: stableFacts(expired) }),
  );
  const afterDeadlineLedger = await readLedger(realLedger.url, expired.intent);
  check(
    'the deadline settlement issued nothing: the provider still holds one invocation and one acceptance',
    afterDeadlineLedger.invocations === 1 && afterDeadlineLedger.acceptances === 1,
    JSON.stringify(afterDeadlineLedger),
  );

  const after = runChild({
    role: '--issue',
    databaseUrl: expiry.url,
    ledgerDsn: realLedger.url,
    clock: AFTER_DEADLINE_CLOCK,
  });
  check('the process after the deadline completed and reported its pass', after.ok, after.output);
  if (!after.ok) return null;
  check(
    'a process after the deadline finds no candidate: no terminal outcome, no issue, no verification and no prompt',
    after.report.errors === 0 &&
      after.report.issuance?.scanned === 0 &&
      after.report.issuance?.withheld === 0 &&
      after.report.issuance?.activated === 0 &&
      after.report.issuance?.prompted === 0,
    JSON.stringify({ work: after.report.work, issuance: after.report.issuance }),
  );
  const rested = await readState(expiry.url);
  check(
    'the terminal state, its one audit and the released turn are exactly what the deadline pass committed',
    JSON.stringify(stableFacts(rested)) === JSON.stringify(stableFacts(expired)),
    JSON.stringify(stableFacts(rested)),
  );
  const restedLedger = await readLedger(realLedger.url, rested.intent);
  check(
    'the provider still holds exactly one invocation and one acceptance after the deadline repeat',
    restedLedger.invocations === 1 && restedLedger.acceptances === 1,
    JSON.stringify(restedLedger),
  );

  console.log(
    `\nexpiry intent ${tuple.intentId}\nstage contacting=${CONTACT_CLOCK} expired=${DEADLINE_CLOCK}\n` +
      `ledger invocations=${restedLedger.invocations} acceptances=${restedLedger.acceptances}\n` +
      `counts ${JSON.stringify(stableFacts(rested))}`,
  );
  return { done: true };
}

/**
 * The tighter-window half on `DATABASE_URL`.
 *
 * The same preparation and the same interrupted acceptance as the accepted path, then a published
 * revision whose challenge lifetime is six hundred seconds instead of the default nine hundred. One
 * ordinary pass at five hundred and ninety-nine seconds recovers the one accepted key and writes the
 * pending record under that shorter deadline; a third revision at the same instant restores the default
 * window and is proven to rewrite nothing; at exactly six hundred seconds the ordinary pass settles the
 * challenge `unavailable` rather than `expired`, with one bounded audit, the exact release and the
 * terminal record abandoned; and one pass after that cutoff finds no candidate at all.
 *
 * With `--no-admit` this database already holds the prepared predecessor an earlier run left behind, so
 * its admission and its preparation stay skipped exactly as they do on the expiry path. The two
 * publications are compare-and-swaps on revisions 1 and 2, so a database that already holds a successor
 * reports that instead of being forced.
 */
async function driveTightening({ admit }) {
  const realLedger = scratchDatabase('CONVERSATIONS_FIXTURE_LEDGER_DSN');
  if (realLedger.database === application().database) {
    fatal('CONVERSATIONS_FIXTURE_LEDGER_DSN must name a database other than the application’s: the fixture provider owns its own ledger.');
  }

  if (admit) {
    const empty = await readState(application().url);
    check(
      'the fresh tightening database is empty for this company before its own admission: no conversation, receipt, case or operation',
      empty.conversationCount === 0 && empty.receiptCount === 0 && empty.caseCount === 0 && empty.operations === 0,
      JSON.stringify(stableFacts(empty)),
    );
    if (empty.conversationCount !== 0) return null;

    const admission = runAdmission(application().url);
    check('the admission smoke passed in its own process on the tightening database', admission.ok, admission.output);
    if (!admission.ok) return null;
    console.log(`      ${boundedOutput(admission.summary, 0)}`);

    const admitted = await readState(application().url);
    check(
      'the tightening database holds one admitted message with its occupied turn, no case and no intent',
      predecessorHeld(admitted),
      JSON.stringify(stableFacts(admitted)),
    );
    if (!predecessorHeld(admitted)) return null;

    const preparation = runChild({
      role: '--prepare',
      databaseUrl: application().url,
      ledgerDsn: null,
      clock: PREPARE_CLOCK,
    });
    check('the tightening preparation process completed and reported its pass', preparation.ok, preparation.output);
    if (!preparation.ok) return null;
    check(
      'the tightening preparation composed no lifecycle and prepared exactly one intent from the one turn, with no error',
      preparation.report.errors === 0 &&
        preparation.report.lifecycleComposed === false &&
        preparation.report.work?.scanned === 1 &&
        preparation.report.work?.prepared === 1 &&
        preparation.report.issuance === null,
      JSON.stringify({ work: preparation.report.work, issuance: preparation.report.issuance }),
    );
    check(
      'the tightening preparation made no local booking fixture effect',
      noBookingEffect(preparation.report.booking),
      JSON.stringify(preparation.report.booking),
    );
  }

  // The predecessor this pass resumes, on `--no-admit` written by an earlier run and otherwise by the two
  // steps above. Either way it is the accepted admission plus one prepared generation-zero intent.
  const prepared = await readState(application().url);
  check(
    'the tightening predecessor is one prepared intent at generation zero on the one accepted receipt and its occupied turn, with nothing contacted, activated, prompted or held',
    admissionOccupied(prepared) && preparedHeld(prepared, PREPARE_CLOCK),
    JSON.stringify({
      intent: prepared.intent === null ? null : intentSnapshot(prepared.intent),
      facts: stableFacts(prepared),
    }),
  );
  if (!admissionOccupied(prepared) || !preparedHeld(prepared, PREPARE_CLOCK)) return null;
  const tuple = preparedTuple(prepared.intent);
  const predecessor = predecessorSummary(prepared);
  const receiptMessageId = prepared.receipt.messageId;
  const conversationId = prepared.conversation.conversationId;
  const noCallYet = await readLedger(realLedger.url, prepared.intent);
  check(
    'the provider ledger holds no invocation, no acceptance and so no effect under this key before anything claims it',
    noCallYet.invocations === 0 && noCallYet.acceptances === 0,
    JSON.stringify(noCallYet),
  );

  // The one accepted instant, by the same dedicated interrupted process the accepted path uses.
  const interrupted = runChild({
    role: '--interrupt',
    databaseUrl: application().url,
    ledgerDsn: realLedger.url,
    clock: CONTACT_CLOCK,
  });
  check(
    'the tightening interruption stopped at the committed acceptance and reported nothing else',
    interrupted.ok && interrupted.interrupted,
    interrupted.output,
  );
  if (!interrupted.ok) return null;

  const contacting = await readState(application().url);
  check(
    'after the interruption the tightening challenge is contacting at generation one only: the claim is durable, nothing activated, prompted or held, and the opened placeholder is still summarized',
    contacting.intentCount === 1 &&
      contacting.intent?.state === 'contacting' &&
      contacting.intent?.generation === 1 &&
      contacting.intent?.contactingAt?.toISOString() === CONTACT_CLOCK &&
      contacting.intent?.activatedAt === null &&
      contacting.intent?.promptedAt === null &&
      contacting.intent?.terminalAt === null &&
      contacting.handle === null &&
      contacting.verifications.length === 0 &&
      contacting.outboundCount === 0 &&
      contacting.serviceCase?.verificationId === predecessor.verificationId &&
      contacting.serviceCase?.verificationStatus === 'pending' &&
      contacting.deliveryHolds === 0 &&
      contacting.turnCount === 1 &&
      JSON.stringify(preparedTuple(contacting.intent)) === JSON.stringify(tuple),
    JSON.stringify({
      intent: contacting.intent === null ? null : intentSnapshot(contacting.intent),
      facts: stableFacts(contacting),
    }),
  );
  const contactingLedger = await readLedger(realLedger.url, contacting.intent);
  check(
    'the interrupted call made exactly one scoped provider invocation and realized exactly one acceptance under this exact key, and activated nothing',
    contactingLedger.invocations === 1 &&
      contactingLedger.acceptances === 1 &&
      contactingLedger.acceptance?.verificationIdMatches === true &&
      contactingLedger.acceptance?.expiresAt === tuple.expiresAt &&
      contactingLedger.acceptance?.acceptedAt === CONTACT_CLOCK,
    JSON.stringify(contactingLedger),
  );

  // Revision 2: the default profile with a six-hundred-second challenge lifetime.
  const tightened = runChild({
    role: '--tighten-window',
    databaseUrl: application().url,
    ledgerDsn: null,
    clock: TIGHTEN_PUBLISH_CLOCK,
  });
  check('the tighten-window process completed and reported its publication', tightened.ok, tightened.output);
  if (!tightened.ok) return null;
  check(
    'revision 2 was published from revision 1 through the compiled settings service, and the revision in force now implies a six-hundred-second challenge lifetime',
    tightened.report.published === 'published' &&
      tightened.report.expectedRevision === 1 &&
      tightened.report.revision === 2 &&
      tightened.report.lifetimeSeconds === TIGHTENED_LIFETIME_SECONDS,
    JSON.stringify(tightened.report),
  );

  // One ordinary pass inside the tightened window: the recovery, under the shorter deadline.
  const recovered = runChild({
    role: '--issue',
    databaseUrl: application().url,
    ledgerDsn: realLedger.url,
    clock: TIGHTEN_RECOVER_CLOCK,
  });
  check('the ordinary pass inside the tightened window completed and reported its pass', recovered.ok, recovered.output);
  if (!recovered.ok) return null;
  check(
    'the tightened pass recovered the one accepted key and published exactly one prompt, with no terminal outcome, no pause and no error',
    recovered.report.errors === 0 &&
      recovered.report.issuance?.scanned === 1 &&
      recovered.report.issuance?.activated === 1 &&
      recovered.report.issuance?.prompted === 1 &&
      recovered.report.issuance?.awaitingAcceptance === 0 &&
      recovered.report.issuance?.withheld === 0 &&
      recovered.report.issuance?.paused === 0,
    JSON.stringify({ issuance: recovered.report.issuance, work: recovered.report.work }),
  );
  check(
    'the tightened pass made no local booking fixture effect',
    noBookingEffect(recovered.report.booking),
    JSON.stringify(recovered.report.booking),
  );

  const windowed = await readState(application().url);
  const windowedSlot = slotSnapshot(windowed);
  const live = windowed.intent ?? {};
  const { VERIFICATION_PROMPT_TEXT, verificationPromptMessageId } = apiRequire(
    './dist/conversations/fixture-issuance-lifecycle.js',
  );
  check(
    'the recovered challenge is active at the next generation, activated and prompted at the tightened instant, and the prepared tuple — its settings revision, its attempt limit and its nine-hundred-second deadline included — is untouched',
    live.state === 'active' &&
      // Generation one was the application's own contacting claim; generation two is a separate fenced
      // application recovery claim, and the provider lookup it made named the exact company, verification
      // and original issue key with no generation passed at all.
      live.generation === 2 &&
      live.activatedAt?.toISOString() === TIGHTEN_RECOVER_CLOCK &&
      live.promptedAt?.toISOString() === TIGHTEN_RECOVER_CLOCK &&
      live.terminalAt === null &&
      live.expiresAt.toISOString() === tuple.expiresAt &&
      live.expiresAt.toISOString() === at(CHALLENGE_LIFETIME_SECONDS) &&
      JSON.stringify(preparedTuple(live)) === JSON.stringify(tuple),
    JSON.stringify({ intent: intentSnapshot(live) }),
  );
  check(
    'exactly one pending verification record was written for this exact scoped identity and case, started at the accepted instant and bounded by the shorter six-hundred-second deadline',
    windowed.verifications.length === 1 &&
      windowed.verifications[0].verificationId === tuple.verificationId &&
      windowed.verifications[0].caseId === tuple.caseId &&
      windowed.verifications[0].status === 'pending' &&
      windowed.verifications[0].attemptsUsed === 0 &&
      windowed.verifications[0].attemptsLimit === tuple.attemptLimit &&
      windowed.verifications[0].startedAt.toISOString() === CONTACT_CLOCK &&
      windowed.verifications[0].expiresAt.getTime() === Date.parse(PREPARE_CLOCK) + TIGHTENED_LIFETIME_MS,
    JSON.stringify({ statuses: windowed.verificationStatuses }),
  );
  check(
    'the case summary names this exact challenge, pending, at the shortened deadline, and the one prompt is the fixed copy in reply to this admitted inbound, at the tightened instant',
    windowed.serviceCase?.verificationId === tuple.verificationId &&
      windowed.serviceCase?.verificationStatus === 'pending' &&
      windowed.serviceCase?.verificationExpiresAt?.getTime() === windowed.verifications[0]?.expiresAt.getTime() &&
      windowed.outboundCount === 1 &&
      windowed.outbound[0]?.messageId === verificationPromptMessageId(tuple.intentId) &&
      windowed.outbound[0]?.inReplyToMessageId === receiptMessageId &&
      windowed.outbound[0]?.text === VERIFICATION_PROMPT_TEXT &&
      windowed.outbound[0]?.createdAt.toISOString() === TIGHTEN_RECOVER_CLOCK,
    JSON.stringify({ outbound: windowed.outboundCount, status: windowed.serviceCase?.verificationStatus }),
  );
  check(
    'the admitted inbound is held for exactly this challenge and the occupied turn is still this conversation’s, with no proof, slot, reservation, grant, operation, proposal, approval, handoff or withheld audit',
    windowed.deliveryHolds === 1 &&
      windowed.deliveries.some(
        (delivery) =>
          delivery.heldVerificationId === tuple.verificationId &&
          delivery.deliveryId === CLIENT_MESSAGE_ID &&
          delivery.messageId === receiptMessageId &&
          delivery.channel === 'web_chat',
      ) &&
      windowed.turnCount === 1 &&
      windowed.attemptReservations === 0 &&
      windowed.identityGrants === 0 &&
      windowed.operations === 0 &&
      windowed.proposals === 0 &&
      windowed.approvals === 0 &&
      windowed.handoffs === 0 &&
      windowed.withheldAudits === 0,
    JSON.stringify(stableFacts(windowed)),
  );
  // The pre-restore slot, taken as one explicit snapshot: the occupied turn, the one held delivery, and
  // the conversation and receipt ownership they belong to. The required members are proved present here,
  // so the equality read after the restore below cannot be satisfied by two absent rows.
  check(
    'before the restore exactly one turn occupies this conversation’s slot — this company, this conversation, this admitted message, accepted at the admission instant — and the one held delivery is this exact challenge’s, anchored to the intended pre-restore turn',
    slotObserved(windowedSlot) &&
      windowedSlot.conversation.companyId === COMPANY_ID &&
      windowedSlot.conversation.conversationId === conversationId &&
      windowedSlot.conversation.principalId === tuple.principalId &&
      windowedSlot.receipt.companyId === COMPANY_ID &&
      windowedSlot.receipt.principalId === tuple.principalId &&
      windowedSlot.receipt.conversationId === conversationId &&
      windowedSlot.receipt.clientMessageId === CLIENT_MESSAGE_ID &&
      windowedSlot.receipt.messageId === receiptMessageId &&
      windowedSlot.receipt.state === 'accepted' &&
      windowedSlot.turn.companyId === COMPANY_ID &&
      windowedSlot.turn.conversationId === conversationId &&
      windowedSlot.turn.clientMessageId === CLIENT_MESSAGE_ID &&
      windowedSlot.turn.state === 'accepted' &&
      windowedSlot.turn.reservedAt === ADMISSION_CLOCK &&
      windowedSlot.delivery.companyId === COMPANY_ID &&
      windowedSlot.delivery.channel === 'web_chat' &&
      windowedSlot.delivery.messageId === receiptMessageId &&
      windowedSlot.delivery.heldVerificationId === tuple.verificationId,
    JSON.stringify({
      turns: windowed.turnCount,
      holds: windowed.deliveryHolds,
      hasTurn: windowedSlot.turn !== null,
      hasDelivery: windowedSlot.delivery !== null,
      reservedAt: windowedSlot.turn?.reservedAt ?? null,
    }),
  );
  const windowedLedger = await readLedger(realLedger.url, windowed.intent);
  check(
    'the recovery re-read the acceptance and issued nothing: the provider still holds exactly one invocation and one acceptance for this key',
    windowedLedger.invocations === 1 &&
      windowedLedger.acceptances === 1 &&
      windowedLedger.acceptance?.acceptedAt === CONTACT_CLOCK &&
      windowedLedger.acceptance?.expiresAt === tuple.expiresAt,
    JSON.stringify(windowedLedger),
  );

  // Revision 3 at the same instant: the default window restored, after the activation.
  const restored = runChild({
    role: '--restore-window',
    databaseUrl: application().url,
    ledgerDsn: null,
    clock: TIGHTEN_RECOVER_CLOCK,
  });
  check('the restore-window process completed and reported its publication', restored.ok, restored.output);
  if (!restored.ok) return null;
  check(
    'revision 3 was published from revision 2 through the compiled settings service, and the revision in force now implies the default nine-hundred-second lifetime',
    restored.report.published === 'published' &&
      restored.report.expectedRevision === 2 &&
      restored.report.revision === 3 &&
      restored.report.lifetimeSeconds === CHALLENGE_LIFETIME_SECONDS,
    JSON.stringify(restored.report),
  );

  const afterRestore = await readState(application().url);
  const restoredSlot = slotSnapshot(afterRestore);
  const restoredPrompt = afterRestore.outbound[0] ?? null;
  check(
    'restoring the wider window left the challenge where the recovery put it: still active at generation two, at its own immutable deadline and the persisted shorter one, with one pending record under that window and the same protected handle',
    afterRestore.intent?.state === 'active' &&
      afterRestore.intent?.generation === 2 &&
      afterRestore.intent?.expiresAt.toISOString() === tuple.expiresAt &&
      JSON.stringify(preparedTuple(afterRestore.intent)) === JSON.stringify(tuple) &&
      afterRestore.verifications.length === 1 &&
      afterRestore.verifications[0].status === 'pending' &&
      afterRestore.verifications[0].expiresAt.getTime() === windowed.verifications[0].expiresAt.getTime() &&
      afterRestore.serviceCase?.verificationExpiresAt?.getTime() === windowed.verifications[0].expiresAt.getTime() &&
      afterRestore.handle?.protectedHandle === windowed.handle?.protectedHandle,
    JSON.stringify({
      intent: afterRestore.intent === null ? null : intentSnapshot(afterRestore.intent),
      facts: stableFacts(afterRestore),
    }),
  );
  check(
    'the same exact turn still occupies the slot after the restore: this company, this conversation, the same admitted message, accepted, at the reservation instant the pre-restore readback recorded, with the same conversation ownership and the same receipt identity beside it',
    slotObserved(windowedSlot) &&
      slotObserved(restoredSlot) &&
      afterRestore.turnCount === 1 &&
      JSON.stringify(windowedSlot.turn) === JSON.stringify(restoredSlot.turn) &&
      restoredSlot.turn.companyId === COMPANY_ID &&
      restoredSlot.turn.conversationId === conversationId &&
      restoredSlot.turn.clientMessageId === CLIENT_MESSAGE_ID &&
      restoredSlot.turn.state === 'accepted' &&
      restoredSlot.turn.reservedAt === windowedSlot.turn.reservedAt &&
      JSON.stringify(windowedSlot.conversation) === JSON.stringify(restoredSlot.conversation) &&
      JSON.stringify(windowedSlot.receipt) === JSON.stringify(restoredSlot.receipt),
    JSON.stringify({
      turns: afterRestore.turnCount,
      hasTurn: restoredSlot.turn !== null,
      sameTurn: JSON.stringify(windowedSlot.turn) === JSON.stringify(restoredSlot.turn),
      reservedAt: restoredSlot.turn?.reservedAt ?? null,
    }),
  );
  check(
    'exactly one hold exists after the restore and it is the same held delivery: the same company, channel, endpoint reference, address and delivery id, the same message and the same holding challenge',
    slotObserved(windowedSlot) &&
      slotObserved(restoredSlot) &&
      afterRestore.deliveryHolds === 1 &&
      restoredSlot.heldDeliveries === 1 &&
      JSON.stringify(windowedSlot.delivery) === JSON.stringify(restoredSlot.delivery) &&
      restoredSlot.delivery.companyId === COMPANY_ID &&
      restoredSlot.delivery.channel === 'web_chat' &&
      restoredSlot.delivery.messageId === receiptMessageId &&
      restoredSlot.delivery.heldVerificationId === tuple.verificationId,
    JSON.stringify({
      holds: afterRestore.deliveryHolds,
      held: restoredSlot.heldDeliveries,
      sameDelivery: JSON.stringify(windowedSlot.delivery) === JSON.stringify(restoredSlot.delivery),
    }),
  );
  check(
    'the one prompt is still exactly the message the recovery published — the same message id, the same reply target, the same case, company and channel at the same instant — and exactly one outbound message exists',
    promptSnapshot(windowed.outbound[0] ?? null) !== null &&
      windowed.outboundCount === 1 &&
      afterRestore.outboundCount === 1 &&
      JSON.stringify(promptSnapshot(windowed.outbound[0] ?? null)) === JSON.stringify(promptSnapshot(restoredPrompt)) &&
      restoredPrompt?.messageId === verificationPromptMessageId(tuple.intentId) &&
      restoredPrompt?.inReplyToMessageId === receiptMessageId &&
      restoredPrompt?.caseId === tuple.caseId &&
      restoredPrompt?.companyId === COMPANY_ID &&
      restoredPrompt?.channel === 'web_chat' &&
      restoredPrompt?.createdAt.toISOString() === TIGHTEN_RECOVER_CLOCK,
    JSON.stringify({
      outbound: afterRestore.outboundCount,
      hasPrompt: restoredPrompt !== null,
      digest: restoredPrompt === null ? null : digest(restoredPrompt.text),
    }),
  );
  const restoredLedger = await readLedger(realLedger.url, afterRestore.intent);
  check(
    'the wider window called the provider for nothing either: exactly one invocation and one acceptance stand for this key',
    restoredLedger.invocations === 1 && restoredLedger.acceptances === 1,
    JSON.stringify(restoredLedger),
  );

  // Exactly the shortened deadline: the ordinary path settles the challenge terminally and issues nothing.
  const atCutoff = runChild({
    role: '--issue',
    databaseUrl: application().url,
    ledgerDsn: realLedger.url,
    clock: TIGHTEN_CUTOFF_CLOCK,
  });
  check('the ordinary process at the shortened deadline completed and reported its pass', atCutoff.ok, atCutoff.output);
  if (!atCutoff.ok) return null;
  check(
    'at exactly the shortened deadline the pass settles one terminal outcome, publishes nothing and issues nothing',
    atCutoff.report.errors === 0 &&
      atCutoff.report.issuance?.scanned === 1 &&
      atCutoff.report.issuance?.withheld === 1 &&
      atCutoff.report.issuance?.activated === 0 &&
      atCutoff.report.issuance?.prompted === 0 &&
      atCutoff.report.issuance?.paused === 0,
    JSON.stringify({ issuance: atCutoff.report.issuance, work: atCutoff.report.work }),
  );
  check(
    'the cutoff process made no local booking fixture effect',
    noBookingEffect(atCutoff.report.booking),
    JSON.stringify(atCutoff.report.booking),
  );

  const withheld = await readState(application().url);
  check(
    'the challenge ends unavailable rather than expired, at the cutoff instant, and its own immutable nine-hundred-second deadline and prepared tuple are exactly as they were written',
    withheld.intent?.state === 'unavailable' &&
      withheld.intent?.terminalAt?.toISOString() === TIGHTEN_CUTOFF_CLOCK &&
      withheld.intent?.activatedAt?.toISOString() === TIGHTEN_RECOVER_CLOCK &&
      withheld.intent?.promptedAt?.toISOString() === TIGHTEN_RECOVER_CLOCK &&
      withheld.intent?.expiresAt.toISOString() === tuple.expiresAt &&
      JSON.stringify(preparedTuple(withheld.intent)) === JSON.stringify(tuple),
    JSON.stringify({ intent: withheld.intent === null ? null : intentSnapshot(withheld.intent) }),
  );
  const audits = await readWithholdings(application().url, tuple.caseId);
  check(
    'exactly one verification_withheld audit is recorded on this case, naming the terminal unavailable outcome at the cutoff instant',
    audits.length === 1 &&
      audits[0].caseId === tuple.caseId &&
      audits[0].terminal === 'unavailable' &&
      audits[0].occurredAt === TIGHTEN_CUTOFF_CLOCK,
    JSON.stringify({ audits: audits.length, terminal: audits[0]?.terminal ?? null }),
  );
  check(
    'the terminal record is abandoned at the cutoff and keeps the shorter deadline it was written with, its summary follows it, the held link is cleared while the protected payload is left exactly as the activation wrote it, the turn is released and the one original prompt and receipt remain',
    withheld.verifications.length === 1 &&
      withheld.verifications[0].verificationId === tuple.verificationId &&
      withheld.verifications[0].status === 'abandoned' &&
      withheld.verifications[0].attemptsUsed === 0 &&
      withheld.verifications[0].expiresAt.toISOString() === at(TIGHTENED_LIFETIME_SECONDS) &&
      withheld.verifications[0].completedAt?.toISOString() === TIGHTEN_CUTOFF_CLOCK &&
      withheld.serviceCase?.verificationId === tuple.verificationId &&
      withheld.serviceCase?.verificationStatus === 'abandoned' &&
      withheld.serviceCase?.verificationExpiresAt?.toISOString() === at(TIGHTENED_LIFETIME_SECONDS) &&
      withheld.deliveryHolds === 0 &&
      withheld.handle?.protectedHandle === windowed.handle?.protectedHandle &&
      withheld.turnCount === 0 &&
      withheld.outboundCount === 1 &&
      withheld.outbound[0]?.messageId === verificationPromptMessageId(tuple.intentId) &&
      withheld.outbound[0]?.text === VERIFICATION_PROMPT_TEXT &&
      withheld.inbound.length === 1 &&
      withheld.receiptCount === 1,
    JSON.stringify({
      verifications: withheld.verificationStatuses,
      summary: withheld.serviceCase?.verificationStatus,
      turn: withheld.turnCount,
      holds: withheld.deliveryHolds,
      facts: stableFacts(withheld),
    }),
  );
  check(
    'the withdrawal created no slot, proof, reservation, grant, operation, proposal, approval or handoff',
    withheld.attemptReservations === 0 &&
      withheld.identityGrants === 0 &&
      withheld.operations === 0 &&
      withheld.proposals === 0 &&
      withheld.approvals === 0 &&
      withheld.handoffs === 0,
    JSON.stringify(stableFacts(withheld)),
  );
  const cutoffLedger = await readLedger(realLedger.url, withheld.intent);
  check(
    'the withdrawal issued nothing: this key still has exactly one invocation and one acceptance in the provider ledger, at the instant and deadline it committed',
    cutoffLedger.invocations === 1 &&
      cutoffLedger.acceptances === 1 &&
      cutoffLedger.acceptance?.acceptedAt === CONTACT_CLOCK &&
      cutoffLedger.acceptance?.expiresAt === tuple.expiresAt,
    JSON.stringify(cutoffLedger),
  );

  // One pass after the cutoff: no candidate, no second audit, and no revival under the restored policy.
  const afterCutoff = runChild({
    role: '--issue',
    databaseUrl: application().url,
    ledgerDsn: realLedger.url,
    clock: TIGHTEN_AFTER_CLOCK,
  });
  check('the process after the cutoff completed and reported its pass', afterCutoff.ok, afterCutoff.output);
  if (!afterCutoff.ok) return null;
  check(
    'a process after the cutoff finds no candidate: no terminal outcome, no issue, no verification and no prompt',
    afterCutoff.report.errors === 0 &&
      afterCutoff.report.issuance?.scanned === 0 &&
      afterCutoff.report.issuance?.withheld === 0 &&
      afterCutoff.report.issuance?.activated === 0 &&
      afterCutoff.report.issuance?.prompted === 0,
    JSON.stringify({ work: afterCutoff.report.work, issuance: afterCutoff.report.issuance }),
  );
  const rested = await readState(application().url);
  const restedAudits = await readWithholdings(application().url, tuple.caseId);
  check(
    'the restored wider window revived nothing: the terminal state, its one audit, every durable count and the immutable intent are exactly what the cutoff pass committed',
    JSON.stringify(stableFacts(rested)) === JSON.stringify(stableFacts(withheld)) &&
      JSON.stringify(intentSnapshot(rested.intent)) === JSON.stringify(intentSnapshot(withheld.intent)) &&
      JSON.stringify(preparedTuple(rested.intent)) === JSON.stringify(tuple) &&
      restedAudits.length === 1 &&
      restedAudits[0].occurredAt === TIGHTEN_CUTOFF_CLOCK,
    JSON.stringify(stableFacts(rested)),
  );
  const restedLedger = await readLedger(realLedger.url, rested.intent);
  check(
    'the provider ledger is unchanged after the cutoff repeat: exactly one invocation and one acceptance for this key',
    restedLedger.invocations === 1 && restedLedger.acceptances === 1,
    JSON.stringify(restedLedger),
  );

  console.log(
    `\ntightening intent ${tuple.intentId}\n` +
      `stage contacting=${CONTACT_CLOCK} recovered=${TIGHTEN_RECOVER_CLOCK} cutoff=${TIGHTEN_CUTOFF_CLOCK} ` +
      `immutable deadline=${tuple.expiresAt} tightened deadline=${at(TIGHTENED_LIFETIME_SECONDS)}\n` +
      `revisions tightened=${tightened.report.revision}@${tightened.report.lifetimeSeconds}s ` +
      `restored=${restored.report.revision}@${restored.report.lifetimeSeconds}s\n` +
      `ledger invocations=${restedLedger.invocations} acceptances=${restedLedger.acceptances}\n` +
      `counts ${JSON.stringify(stableFacts(rested))}`,
  );
  return { done: true };
}

/**
 * The provider-only refusal control.
 *
 * This is the compiled local fixture adapter on its own fresh, initialized provider ledger, and nothing
 * else: no application intent is prepared, no maintenance cadence runs, no route is mounted and the
 * adapter is handed only that separate provider ledger. The application half is checked apart from it,
 * on the separate scratch database this run is pointed at: the relevant application tables are counted
 * with no tenant filter, so the count covers the whole of that store, and every counted table has to be
 * zero both before and after. That is a claim about the counted tables only — not that the database
 * holds nothing anywhere, and not about what any process read. The scoped identities are literal values
 * of this control's own, so nothing about them is read from application data, and the one issue call is
 * made at exactly the deadline it is handed — the already-approved `out_of_date` control of the adapter's unit
 * test, on the real ledger rather than a fake one. The adapter's own read-only lookup of that same key
 * then answers absent, and the ledger counts are read independently, on this driver's own connection,
 * before and after each call.
 *
 * What this is not: an application audited withholding of a definitive issue response. This composition
 * has no approved seam that produces a reliable rejection before the deadline, so the application half of
 * that case cannot be reached by an existing port, and it is reported as unreachable rather than
 * improvised here.
 */
async function driveProviderRefusal() {
  const realLedger = scratchDatabase('CONVERSATIONS_FIXTURE_LEDGER_DSN');
  if (realLedger.database === application().database) {
    fatal('CONVERSATIONS_FIXTURE_LEDGER_DSN must name a database other than the application’s: the fixture provider owns its own ledger.');
  }

  // The application store is not this control's subject: every counted table of this separate scratch
  // database is counted across the whole store, with no tenant filter, so a row under any company would
  // show. This is the whole of its application-side claim.
  const beforeCounts = await countApplicationTables(application().url);
  check(
    'provider-only: every counted application table of this separate scratch store holds no row at all before the control runs, counted with no tenant filter',
    countedTablesZero(beforeCounts),
    JSON.stringify({ tables: COUNTED_APPLICATION_TABLES.length, nonZero: nonZeroCounts(beforeCounts) }),
  );
  if (!countedTablesZero(beforeCounts)) return null;

  const { createFixtureIssuanceConnector } = apiRequire('./dist/conversations/fixture-issuance.js');
  const { createPostgresFixtureIssuanceLedger } = apiRequire('./dist/conversations/fixture-issuance-ledger.js');
  const scope = {
    companyId: PROVIDER_COMPANY_ID,
    verificationId: PROVIDER_VERIFICATION_ID,
    issueKey: PROVIDER_ISSUE_KEY,
  };
  const ledger = createPostgresFixtureIssuanceLedger({
    dsn: realLedger.url,
    applicationDatabase: application().database,
  });
  let afterIssue = null;
  let afterLookup = null;
  try {
    const connector = createFixtureIssuanceConnector({
      ledger,
      handleKey: HANDLE_KEY,
      now: () => new Date(PROVIDER_CLOCK),
    });
    const before = await readProviderLedger(realLedger.url);
    check(
      'provider-only: the initialized provider ledger holds no invocation and no acceptance for this fresh key before the call',
      before.invocations.length === 0 && before.acceptances === 0,
      JSON.stringify({ invocations: before.invocations.length, acceptances: before.acceptances }),
    );

    const issued = await connector.issue({ ...scope, expiresAt: new Date(PROVIDER_CLOCK) });
    check(
      'provider-only: the compiled local adapter refused this well-formed issue as definitively out of date at exactly its own deadline, and reported the instant it judged',
      issued.kind === 'refused' &&
        issued.reason === 'out_of_date' &&
        isoOrNull(issued.observedAt) === PROVIDER_CLOCK,
      JSON.stringify({ kind: issued.kind, reason: issued.kind === 'refused' ? issued.reason : null }),
    );

    afterIssue = await readProviderLedger(realLedger.url);
    check(
      'provider-only: the one call counted exactly one scoped invocation — this company, this issue key and this verification, entered at the fixed instant — and realized no acceptance',
      afterIssue.invocations.length === 1 &&
        afterIssue.invocations[0].companyMatches === true &&
        afterIssue.invocations[0].verificationMatches === true &&
        afterIssue.invocations[0].issueKeyMatches === true &&
        afterIssue.invocations[0].enteredAt === PROVIDER_CLOCK &&
        afterIssue.acceptances === 0,
      JSON.stringify(afterIssue),
    );

    const lookup = await connector.lookup(scope);
    check(
      'provider-only: the adapter’s own read-only lookup of that same key answers absent, and no acceptance was ever created under it',
      lookup.kind === 'unknown' && lookup.reason === 'absent',
      JSON.stringify({ kind: lookup.kind, reason: lookup.kind === 'unknown' ? lookup.reason : null }),
    );

    afterLookup = await readProviderLedger(realLedger.url);
    check(
      'provider-only: the read added no invocation and realized no acceptance: both counts are exactly the ones the refusing call left',
      afterLookup.invocations.length === 1 &&
        afterLookup.invocations[0].enteredAt === PROVIDER_CLOCK &&
        afterLookup.acceptances === 0 &&
        afterLookup.invocations.length === afterIssue.invocations.length &&
        afterLookup.acceptances === afterIssue.acceptances,
      JSON.stringify(afterLookup),
    );
  } finally {
    await ledger.close().catch(() => undefined);
  }

  const afterCounts = await countApplicationTables(application().url);
  check(
    'provider-only: every counted table is still zero after the control and every count is exactly the one read before it — this refusal is the provider’s own, and the application half of this store gained no row',
    countedTablesZero(afterCounts) && JSON.stringify(afterCounts) === JSON.stringify(beforeCounts),
    JSON.stringify({ tables: COUNTED_APPLICATION_TABLES.length, nonZero: nonZeroCounts(afterCounts) }),
  );

  console.log(
    `\nprovider-only refusal: ledger invocations=${afterLookup?.invocations.length ?? 0} ` +
      `acceptances=${afterLookup?.acceptances ?? 0} at ${PROVIDER_CLOCK}\n` +
      `counted application tables, whole store, no tenant filter, ${COUNTED_APPLICATION_TABLES.length} tables: ` +
      `before ${countedTablesLine(beforeCounts)} | after ${countedTablesLine(afterCounts)}\n` +
      'this is the adapter’s own out_of_date, not an application audited withholding of a definitive issue response: ' +
      'no approved seam produces a reliable pre-expiry rejection, so that control is unreachable by the existing ports',
  );
  return { done: true };
}

async function main() {
  if (isChild) {
    if (ROLE === '--snapshot') {
      await runSnapshotRole();
      return;
    }
    if (ROLE in WINDOW_PUBLICATIONS) {
      await runWindowRole();
      return;
    }
    await runComposingRole();
    return;
  }
  const admit = !argv.includes('--no-admit');
  if (argv.includes('--provider-refusal')) {
    await driveProviderRefusal();
    return;
  }
  if (argv.includes('--tightening')) {
    await driveTightening({ admit });
    return;
  }
  if (argv.includes('--expiry')) {
    await driveExpiry({ admit });
    return;
  }
  await driveAccepted({ admit });
}

try {
  await main();
} catch {
  // A bounded line, never the exception: a driver or persistence error can carry a statement or a
  // value this driver must not print.
  check('the fixture issuance acceptance journey completed', false, 'an unexpected failure stopped the run');
}
console.log(`\nfixture issuance acceptance: ${results.filter((ok) => ok).length}/${results.length} checks passed`);
if (failed > 0) process.exitCode = 1;
