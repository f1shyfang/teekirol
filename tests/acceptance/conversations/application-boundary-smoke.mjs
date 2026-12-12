#!/usr/bin/env node
/**
 * Conversations application-boundary smoke: one ordinary trusted composition, one synthetic C.
 *
 * Application-boundary evidence only: no listener, no mounted controller, no served route. The real
 * compiled composition boots first on an explicit deterministic clock, so its own `ensureCompany`
 * writes the Company prerequisite in an empty migrated database; the production provisioner then
 * installs the protected local manifest, the tenant Guardrails revision is published, the Nest
 * application context resolves the foundation, and the separately installed
 * `@teekirol/conversations` SDK drives start, send, the bodyless retry, the pre-case state and the
 * empty page through a test-local Fetch. An independent PostgreSQL client reads back the durable
 * outcome, and no payload, credential, DSN, row or exception object is ever printed.
 *
 *   pnpm build                                  # built API
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_smoke \
 *     pnpm db:migrate:deploy                    # migrate that disposable loopback database
 *   PACK_DIR="$(mktemp -d)"; CONSUMER_DIR="$(mktemp -d)"
 *   (cd packages/conversations && npm pack --pack-destination "$PACK_DIR")
 *   (cd "$CONSUMER_DIR" && npm init -y && npm install --offline --no-audit --no-fund "$PACK_DIR"/teekirol-conversations-0.1.0.tgz)
 *   DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_smoke \
 *     CONVERSATIONS_OFFLINE_CONSUMER_DIR="$CONSUMER_DIR" node tests/acceptance/conversations/application-boundary-smoke.mjs
 *
 * Exit `0` means every assertion passed, `1` means one failed, `2` means a precondition (build
 * artifact, loopback DSN, offline consumer root) is missing.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const API_DIR = join(ROOT, 'apps/api');
const apiRequire = createRequire(join(API_DIR, 'package.json'));

// ------------------------------------------------------------------- reporting and failures
const results = [];
let failed = 0;

function check(name, ok, detail = '') {
  results.push(ok);
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === '' ? '' : `\n      ${detail}`}`);
}
/** Structural equality: a failure reports the fixed check name only, never the received SDK object. */
const same = (name, actual, expected) => check(name, JSON.stringify(actual) === JSON.stringify(expected));
const fatal = (message) => {
  console.error(`application-boundary smoke: ${message}`);
  process.exit(2);
};

/** A failure of this run: one bounded code, never a message that could carry a payload or DSN. */
class SmokeFailure extends Error {
  constructor(code) { super(code); this.code = code; }
}

/** A failure's own type and code only; the foundation's fixed refusal sentences are safe as well. */
function describeFailure(error) {
  if (error instanceof SmokeFailure) return `SmokeFailure code=${error.code}`;
  const issues = error?.name === 'ConversationsFoundationError' ? error.issues : null;
  if (Array.isArray(issues)) return issues.filter((issue) => typeof issue === 'string').join('\n      ');
  return `unexpected failure type=${error instanceof Error ? error.name : typeof error}`;
}

/**
 * The two texts this smoke may admit, named by `--text <name>`: a name selects one of these literals
 * and no argument can supply text of its own. `standard` is the journey this smoke always ran;
 * `handoff` is the same journey with the customer asking for a person.
 */
const MESSAGE_CHOICES = {
  standard: 'Synthetic smoke message: I would like to move my appointment.',
  handoff: 'Could I speak to a real person, please?',
};
function chosenMessage(args) {
  const index = args.indexOf('--text');
  if (index === -1) return 'standard';
  const name = args[index + 1] ?? '';
  if (!Object.hasOwn(MESSAGE_CHOICES, name)) {
    fatal(`--text must name one of ${Object.keys(MESSAGE_CHOICES).join(', ')}.`);
  }
  return name;
}
const MESSAGE_CHOICE = chosenMessage(process.argv.slice(2));
const MESSAGE_TEXT = MESSAGE_CHOICES[MESSAGE_CHOICE];

// ---------------------------------------------------------------- preconditions and artifacts
// `reflect-metadata` first: the compiled module decorates its classes as it is loaded.
apiRequire('reflect-metadata');
const ARTIFACTS = ['concierge/composition.js', 'concierge/config.js', 'concierge/module.js', 'conversations/config.js',
  'conversations/database-url.js', 'conversations/foundation.js', 'conversations/provision.js'].map((a) => join(API_DIR, 'dist', a));
for (const artifact of ARTIFACTS) if (!existsSync(artifact)) fatal(`${artifact} is missing. Run \`pnpm build\` first.`);
const { loadConciergeConfig } = apiRequire('./dist/concierge/config.js');
const { createConciergeComposition } = apiRequire('./dist/concierge/composition.js');
const { ConciergeModule } = apiRequire('./dist/concierge/module.js');
const { CONVERSATION_FOUNDATION } = apiRequire('./dist/conversations/foundation.js');
const { loadConversationFixtureConfig } = apiRequire('./dist/conversations/config.js');
const { runConversationProvisioning } = apiRequire('./dist/conversations/provision.js');
const { checkLoopbackDatabaseUrl } = apiRequire('./dist/conversations/database-url.js');
const { PrismaClient } = apiRequire('@teekirol/db');
const { DEFAULT_GUARD_SETTINGS } = apiRequire('@teekirol/guardrails');
// The shared loopback rule decides the connection before anything opens one.
const loopback = checkLoopbackDatabaseUrl(process.env.DATABASE_URL ?? '');
if (!loopback.ok) fatal(loopback.issue);
const DATABASE_URL = loopback.url;
const CONSUMER_DIR = process.env.CONVERSATIONS_OFFLINE_CONSUMER_DIR?.trim() ?? '';
if (CONSUMER_DIR === '') fatal('CONVERSATIONS_OFFLINE_CONSUMER_DIR is required: the standalone root the offline consumer installs @teekirol/conversations into.');

/**
 * The offline consumer is prepared and validated before anything is composed or provisioned: a real
 * directory outside this repository, with the real package entry installed under its own
 * `node_modules/@teekirol/conversations`. A refusal is one bounded sentence, never a resolver error.
 */
function resolveOfflineConsumerSdk(dir) {
  let consumerRoot;
  try { consumerRoot = realpathSync(dir); } catch { return fatal('CONVERSATIONS_OFFLINE_CONSUMER_DIR is not an existing directory.'); }
  if (consumerRoot === ROOT || consumerRoot.startsWith(`${ROOT}${sep}`)) {
    return fatal('CONVERSATIONS_OFFLINE_CONSUMER_DIR must be a real directory outside the repository.');
  }
  const installRoot = join(consumerRoot, 'node_modules', '@teekirol', 'conversations');
  let installedRoot;
  try { installedRoot = realpathSync(installRoot); } catch {
    return fatal('the offline consumer has no installed @teekirol/conversations to exercise.');
  }
  let entry;
  try { entry = realpathSync(createRequire(join(consumerRoot, 'package.json')).resolve('@teekirol/conversations')); } catch {
    return fatal('the offline consumer does not resolve @teekirol/conversations.');
  }
  if (!entry.startsWith(`${installedRoot}${sep}`)) {
    return fatal('the resolved @teekirol/conversations entry is outside the offline consumer install.');
  }
  return { entry, installedRoot };
}
const consumerSdk = resolveOfflineConsumerSdk(CONSUMER_DIR);

/** A fresh private (0700) fixture directory: no earlier run's manifest can be reused. */
const fixtureDir = mkdtempSync(join(tmpdir(), 'teekirol-conversations-smoke-'));
const provisioningFile = join(fixtureDir, 'conversations-provisioning.json');

// --------------------------------------------------------------------------------- fixtures

/** The synthetic company, endpoint, principal and kid; K and M are fixed canonical UUIDv4. */
const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110', ENDPOINT = 'local.fixture.v1';
const PRINCIPAL_ID = '6d2a4c3e-1f10-4b22-8333-944455566677', KID_ID = '7e3b5d4f-2a21-4c33-8444-a55566677788';
const START_KEY = '11111111-1111-4111-8111-111111111111', CLIENT_MESSAGE_ID = '22222222-2222-4222-8222-222222222222';
/**
 * The wire scopes this run's one kid is provisioned with, and the ceiling it is provisioned under.
 *
 * `conversations:verify` is the proof scope, and this smoke's own journey never uses it, so it is only
 * ever added when the caller asks for it with the test flag `--verify`. The default manifest, the
 * default ceiling and the default journey are exactly the three-scope ones they already were.
 */
const BASE_SCOPES = ['conversations:start', 'conversations:send', 'conversations:read'];
const SCOPES = process.argv.includes('--verify')
  ? [...BASE_SCOPES, 'conversations:verify']
  : BASE_SCOPES;
/** A partner pseudonym of `[A-Za-z0-9_-]`, the operator actor, and the accepted loopback origins. */
const SUBJECT = 'synthetic-subject-0001', OPERATOR_ACTOR_ID = 'eeeeeeee-0000-4000-8000-000000000001';
const AI_ORIGIN = 'http://127.0.0.1:18000', SDK_ORIGIN = 'http://127.0.0.1:45191';
/** The one instant every composed service reads: no clock of this process is consulted. */
const CLOCK_NOW = '2030-01-01T00:00:00.000Z', RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const CANONICAL_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** 32 deterministic synthetic bytes per domain, encoded the way the keyring loaders expect. */
const keyMaterial = (label) =>
  createHash('sha256').update(`teekirol/synthetic/conversations/${label}`).digest().toString('base64url');
/** `tkc_<kid>.<secret>`: the published bearer shape. It is never logged. */
const secret = keyMaterial('credential-secret/v1'), bearerToken = `tkc_${KID_ID}.${secret}`;

/** One explicit, local, synthetic environment: nothing is inherited from the caller's shell. */
const fixtureEnv = {
  CONCIERGE_MODE: 'fixture', CONCIERGE_PILOT_COMPANY_ID: COMPANY_ID, DATABASE_URL, CONCIERGE_AI_URL: AI_ORIGIN,
  CONCIERGE_VERIFICATION_CODE: '246813', CONCIERGE_VERIFICATION_CONTACT: '+61412345678',
  CONCIERGE_OPERATOR_TOKEN: 'synthetic-smoke-operator-token-0001', CONCIERGE_OPERATOR_ID: OPERATOR_ACTOR_ID,
  CONCIERGE_OPERATOR_NAME: 'Synthetic smoke operator', CONCIERGE_FIXTURE_DIR: fixtureDir,
  CONVERSATIONS_FIXTURE_POSTURE: 'local_fixture', CONVERSATIONS_FIXTURE_ENDPOINT: ENDPOINT,
  CONVERSATIONS_FIXTURE_COMPANY_ID: COMPANY_ID, CONVERSATIONS_FIXTURE_SCOPE_CEILING: SCOPES.join(','),
  CONVERSATIONS_CREDENTIAL_DIGEST_KEYS: `v1=${keyMaterial('credential-keyring/v1')}`,
  CONVERSATIONS_CREDENTIAL_DIGEST_CURRENT: 'v1', CONVERSATIONS_SUBJECT_KEYS: `v1=${keyMaterial('subject-keyring/v1')}`,
  CONVERSATIONS_SUBJECT_CURRENT: 'v1', CONVERSATIONS_PROVISIONING_FILE: provisioningFile, CONVERSATIONS_START_RETRY_LIMIT: '3',
};

// -------------------------------------------------------------------- test-local Fetch adapter

/** True once the retry route was dispatched with no body at all. */
const observed = { retryBodyless: false };

/** The status and body are the production outcome's own; a refusal is a defect of this run. */
function respond(outcome, dto) {
  if (outcome.ok !== true) throw new SmokeFailure(`service_refused_${outcome.code}`);
  return new Response(JSON.stringify(dto(outcome)), { status: outcome.status, headers: { 'content-type': 'application/json' } });
}

/** The single pre-case projection this checkpoint answers, at the outcome's own status. */
function projection(outcome, kind) {
  if (outcome.kind !== kind) throw new SmokeFailure(outcome.ok === true ? 'unexpected_projection' : `service_refused_${outcome.code}`);
  return respond(outcome, (read) => read[kind]);
}

/**
 * Translate one SDK request into the production application service that owns that operation: the
 * only place the public request shape meets the internal service signature. Only these five positive
 * routes are dispatched, so unauthorized or unsupported input stays outside this test's input, and
 * any other dispatch throws instead of being served.
 */
function createApplicationFetch(foundation) {
  return async function applicationFetch(input, init) {
    const url = new URL(input), method = init.method ?? 'GET';
    if (url.origin !== SDK_ORIGIN) throw new SmokeFailure('foreign_origin');
    const path = url.pathname.split('/').filter((segment) => segment !== '');
    const headers = new Headers(init.headers);
    const access = { authorization: headers.get('authorization'), subject: headers.get('x-teekirol-subject') };
    const body = typeof init.body === 'string' ? init.body : '';
    const conversationId = path[2], messages = path.length >= 4 && path[3] === 'messages';
    // POST /v1/conversations — startConversation; its only input is the Idempotency-Key header.
    if (method === 'POST' && path.length === 2 && body === '{}') {
      const started = await foundation.start.start({ ...access, idempotencyKey: headers.get('idempotency-key') });
      return respond(started, (outcome) => ({ conversationId: outcome.conversationId, createdAt: outcome.createdAt }));
    }
    // GET /v1/conversations/{C} and .../messages — the pre-case state and the owned page.
    if (method === 'GET' && path.length === 3) return projection(await foundation.read.readState({ ...access, conversationId }), 'state');
    if (method === 'GET' && path.length === 4 && messages) return projection(await foundation.read.readMessages({ ...access, conversationId }), 'page');
    // POST /v1/conversations/{C}/messages — sendMessage, then the bodyless retry of one M.
    if (method === 'POST' && path.length === 4 && messages) {
      if (body === '') throw new SmokeFailure('send_without_body');
      const payload = JSON.parse(body);
      const sent = await foundation.send.send({ ...access, conversationId, clientMessageId: payload.clientMessageId, text: payload.text });
      return respond(sent, (outcome) => outcome.receipt);
    }
    if (method === 'POST' && path.length === 6 && messages && path[5] === 'retry') {
      if (body !== '') throw new SmokeFailure('retry_carried_body');
      observed.retryBodyless = true;
      const retried = await foundation.send.retry({ ...access, conversationId, clientMessageId: path[4] });
      return respond(retried, (outcome) => outcome.receipt);
    }
    throw new SmokeFailure('undispatched_route');
  };
}

// ------------------------------------------------------------ composition, provisioning, DI

/** The services the foundation must expose for this run's five routes. */
const FOUNDATION_SERVICES = [
  ['authenticator', 'authenticate'], ['start', 'start'], ['send', 'send'], ['send', 'retry'],
  ['caseBind', 'bind'], ['read', 'readState'], ['read', 'readMessages'],
];

function resolveFoundation(app) {
  let foundation;
  try { foundation = app.get(CONVERSATION_FOUNDATION); } catch { foundation = undefined; }
  const missing = FOUNDATION_SERVICES.filter(([s, m]) => typeof foundation?.[s]?.[m] !== 'function');
  return { foundation: missing.length === 0 ? foundation : null, missing: missing.map(([s, m]) => `${s}.${m}`) };
}

/** Install the protected manifest with the real production provisioner, printing its refusals. */
async function provision() {
  const manifest = { posture: 'local_fixture', principalId: PRINCIPAL_ID, companyId: COMPANY_ID, endpoint: ENDPOINT,
    scopeCeiling: SCOPES, kids: [{ kid: KID_ID, secret, scopes: SCOPES, expiresAt: null }] };
  writeFileSync(provisioningFile, `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  const lines = [];
  const code = await runConversationProvisioning(fixtureEnv, { log: (line) => lines.push(line), fail: (line) => lines.push(line) });
  for (const line of lines.filter((entry) => entry.startsWith('refused code='))) console.log(`      ${line}`);
  return code === 0;
}

/** Publish the synthetic tenant rules and prove that revision is the one in force. */
async function publishGuardSettings(settings) {
  const limits = DEFAULT_GUARD_SETTINGS.limits;
  const pii = Object.entries(DEFAULT_GUARD_SETTINGS.pii).flatMap(([direction, rules]) =>
    Object.entries(rules).map(([piiClass, handling]) => ({ direction, piiClass, handling })));
  const published = await settings.publish({ companyId: COMPANY_ID, expectedRevision: null, actorId: OPERATOR_ACTOR_ID, limits, pii });
  const active = published.kind === 'published' ? await settings.active(COMPANY_ID) : null;
  return active !== null && active.revision === published.revision?.revision;
}

// ---------------------------------------------------------------------------------- journey

async function journey(foundation, sdk) {
  const client = new sdk.ConversationsClient({ baseUrl: SDK_ORIGIN, token: bearerToken, subject: SUBJECT, fetch: createApplicationFetch(foundation) });
  const started = await client.startConversation({ idempotencyKey: START_KEY });
  check('start answered exactly the published start DTO, creating one canonical UUIDv4 conversation at the clock instant',
    Object.keys(started).sort().join() === 'conversationId,createdAt' && started.createdAt === CLOCK_NOW &&
      CANONICAL_UUID_V4.test(started.conversationId));
  const conversationId = started.conversationId;
  const receipt = await client.sendMessage({ conversationId, clientMessageId: CLIENT_MESSAGE_ID, text: MESSAGE_TEXT });
  check('send answered exactly the published receipt DTO, accepting this C and M at the clock instant',
    Object.keys(receipt).sort().join() === 'acceptedAt,clientMessageId,conversationId,messageId,status' &&
      receipt.conversationId === conversationId && receipt.clientMessageId === CLIENT_MESSAGE_ID &&
      receipt.status === 'accepted' && receipt.acceptedAt === CLOCK_NOW);
  const retried = await client.retryMessage({ conversationId, clientMessageId: CLIENT_MESSAGE_ID });
  same('the bodyless retry recovered the exact same receipt', retried, receipt);
  const state = { conversationId, createdAt: started.createdAt, access: 'empty', verificationState: 'none', challenge: null, retrySubmissionId: null, handoff: null };
  same('getConversation answered the pre-case empty state', await client.getConversation({ conversationId }), state);
  same('listMessages answered the empty owned page', await client.listMessages({ conversationId }), { messages: [], nextCursor: null });
  return { conversationId, receipt };
}

// ----------------------------------------------------------------------- independent oracle

async function readBack({ conversationId, receipt }) {
  const prisma = new PrismaClient({ datasourceUrl: DATABASE_URL });
  try {
    const conversation = await prisma.conversation.findUnique({ where: { conversationId } });
    check("C is this company's and K's, unattached, unretired, one admission, retiring 30 UTC days after the wire start time",
      conversation?.companyId === COMPANY_ID && conversation?.startKey === START_KEY && conversation?.caseId === null &&
        conversation?.retiredAt === null && conversation.createdAt.toISOString() === CLOCK_NOW &&
        conversation.admissionCounter === 1n && conversation.retireAt.getTime() - conversation.createdAt.getTime() === RETENTION_MS);
    const [accepted] = await prisma.conversationReceipt.findMany({ where: { conversationId } });
    check('C holds exactly one accepted receipt for M, first admission, wire receipt, re-bound by the kid, with its decision and checkpoint',
      accepted?.clientMessageId === CLIENT_MESSAGE_ID && accepted?.state === 'accepted' && accepted?.admissionOrdinal === 1n &&
        accepted.admittingKidId === KID_ID && accepted.eligibleKidId === KID_ID && accepted.messageId === receipt.messageId &&
        accepted.acceptedAt?.toISOString() === CLOCK_NOW && accepted.decisionId !== null && accepted.checkpointId !== null);
    const authorities = await prisma.conversationReceiptAuthority.findMany({ where: { conversationId } });
    const turns = await prisma.conversationTurn.findMany({ where: { conversationId } });
    check('one retry authority event bound the kid and one occupied accepted turn holds M',
      authorities.length === 1 && authorities[0].kidId === KID_ID && turns.length === 1 &&
        turns[0].clientMessageId === CLIENT_MESSAGE_ID && turns[0].state === 'accepted');
    if (accepted && accepted.checkpointId !== null && accepted.decisionId !== null) {
      const [checkpoint, decision] = await Promise.all([
        prisma.guardInboxCheckpoint.findUnique({ where: { companyId_checkpointId: { companyId: COMPANY_ID, checkpointId: accepted.checkpointId } } }),
        prisma.guardDecisionRecord.findUnique({ where: { companyId_decisionId: { companyId: COMPANY_ID, decisionId: accepted.decisionId } } }),
      ]);
      check("the admitted checkpoint is this tenant's, still undrained, and its decision did not block",
        checkpoint?.decisionId === accepted.decisionId && checkpoint?.intakeStatus === 'pending' &&
          checkpoint?.completedAt === null && decision?.outcome !== undefined && decision.outcome !== 'block');
    }
    check('the synthetic company has no case and no operation',
      (await prisma.serviceCase.count({ where: { companyId: COMPANY_ID } })) === 0 &&
        (await prisma.operation.count({ where: { companyId: COMPANY_ID } })) === 0);
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

// ------------------------------------------------------------------------------------- main

async function main() {
  let composition = null, app = null;
  try {
    const pilotConfig = { ...loadConciergeConfig(fixtureEnv), recoveryIntervalMs: 0 };
    const conversationsConfig = loadConversationFixtureConfig(fixtureEnv);
    // The real ordinary composition boots first: on an empty migrated database its own `ensureCompany`
    // is what writes the Company row the principal, and later the conversation, must reference.
    composition = await createConciergeComposition({ config: pilotConfig, conversations: conversationsConfig, clock: { now: () => CLOCK_NOW } });
    const provisioned = await provision();
    check('the production provisioner installed the protected local manifest', provisioned);
    if (!provisioned) return;
    check('a tenant guard revision is in force before the first admission', await publishGuardSettings(composition.guardrails.settings));
    const { NestFactory } = apiRequire('@nestjs/core');
    app = await NestFactory.createApplicationContext(ConciergeModule.register(composition), { logger: false });
    const { foundation, missing } = resolveFoundation(app);
    check(`the ordinary module resolved ${CONVERSATION_FOUNDATION} from DI`, foundation !== null, `missing ${missing.join(', ')}`);
    if (foundation === null) return;
    check('the SDK is the separately installed offline copy', consumerSdk.entry.startsWith(`${consumerSdk.installedRoot}${sep}`));
    const exercised = await journey(foundation, await import(pathToFileURL(consumerSdk.entry).href));
    check('the bodyless retry was dispatched with no request body', observed.retryBodyless);
    await readBack(exercised);
    console.log(`\nsynthetic C=${exercised.conversationId}; text=${MESSAGE_CHOICE} clock start=${CLOCK_NOW} accepted=${exercised.receipt.acceptedAt}`);
  } finally {
    // Guarded cleanup, on refusal or a throw in config or composition too: application, composition
    // and the fixture directory always go away.
    if (app !== null) await app.close().catch(() => undefined);
    if (composition !== null) await composition.stop().catch(() => undefined);
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}
try {
  await main();
} catch (error) {
  check('the application-boundary journey completed', false, describeFailure(error));
}
console.log(`\napplication-boundary smoke: ${results.filter((ok) => ok).length}/${results.length} checks passed`);
if (failed > 0) process.exitCode = 1;