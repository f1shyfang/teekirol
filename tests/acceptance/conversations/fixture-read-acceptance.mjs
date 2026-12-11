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
 *      that conversation: the ordinary `access: 'empty'`, `verificationState: 'none'` and empty page,
 *      while an authorized same-owner direct request for a person is refused the contract's own
 *      `403 verification_required` and writes no handoff, no audit and no case;
 *   3. the existing issuance driver prepares the intent and issues, activates and publishes the
 *      challenge through the fixture provider;
 *   4. a read process asks the attached State and Page before any proof: `access: 'locked'` and
 *      `verificationState: 'answerable'` with the answerable `H` hint, while the Page and an
 *      authorized direct request are both refused `403 verification_required` — the request writes
 *      nothing at all — and the two guarded turns are read as persisted rows instead;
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
 * The operator pair is read back by shape and never by a total. The one deterministic request-only audit
 * is identified by its four request details, its requester and its instant; the ownership port's own
 * `handoff_started`/`handoff_completed` appends are identified by `claimedBy`/`releasedBy`, the operator
 * actor, the same handoff id and the operator's instant; and the supplementary `operatorId`/`claimVersion`
 * append the ordinary operator use case writes after that port returned is counted separately, because
 * both are production behaviour. A release reports `automation` and no active transfer on its own DTO
 * while the persisted transfer is `completed` and the verified customer State still reports `completed`.
 *
 * Three opt-in modes run one trusted handoff journey each, on their own fresh pair, instead of the read
 * journey above:
 *
 *  * `--assistant` — the read journey with the real signed loopback assistant as the held model;
 *  * `--text-first` — the customer asks for a person; the continuation pass is made genuinely
 *    unavailable once (a temporary audit-write refusal on this test database), the retry queues the
 *    request and publishes the fixed sentence, and a fresh direct replay and an ordinary operator
 *    session follow;
 *  * `--explicit-first` — a direct request first whose audit write is genuinely unavailable once (its own
 *    temporary audit-write refusal, answered as one bounded `503` with nothing written), the ordinary
 *    retry, then a restart, an ordinary operator session, and the held turn's own fixed terminal
 *    sentence through the real assistant.
 *
 * Those three read `CONVERSATIONS_LOCAL_ASSISTANT_PORT` and `CONVERSATIONS_LOCAL_ASSISTANT_TOKEN`: the
 * already running assistant's loopback port and its synthetic bearer. Those two values, and no other
 * host or service setting, are forwarded to the children that draft a reply.
 *
 * One further opt-in mode runs the membership lane instead of either journey above:
 *
 *  * `--membership` — the same trusted local customer, on its own fresh pair, first settles one
 *    already authorized case through the ordinary admission, issuance and proof children; then one
 *    `--seed` child appends `236` predetermined, repository-valid assistant members at one single
 *    injected instant through the persisted transcript membership repository and the existing message
 *    writer; then the same Guardrails projection and the same attached State authority walk that
 *    membership in `37`-member pages, capture the cursor's own committed high water on the first page,
 *    append one further valid fixture member above that watermark, and continue the same walk to its
 *    null end. The complete old walk is compared against an independent PostgreSQL readback of the
 *    conversation's committed membership (identities, order, roles, instants), and a fresh first-page
 *    walk afterwards reaches the later member. Nothing about the default run changes: its own journey,
 *    clocks, fixtures and report are the ones documented above.
 *
 * And one further opt-in mode interrupts the publication of the held turn at its own local model port:
 *
 *  * `--publication-interruption` — on its own fresh pair, the ordinary admission, preparation,
 *    issuance, matching proof and completion settle one verified case whose continuation is queued and
 *    whose slot is held. One compiled maintenance child is then composed with the same in-process
 *    `conversationsHeldReply: { model: { draft(view) } }` port the read journey already drafts through,
 *    and stops inside that port after its one dispatch and before it returns a draft: it writes one
 *    fixed `PUBLICATION_DISPATCHED` marker and leaves its own process, outside any publication
 *    transaction and with no signal from this driver. The independent readback before and after that
 *    stop shows the same queued continuation, the same held slot, no reply, the same receipt and the
 *    same one proof, audit and provider effect. Beside those reduced facts it reads a narrow snapshot of
 *    the exact rows the claim is about — the accepted receipt with its caller `M`, server message
 *    identity, acceptance instant and checkpoint/decision bindings, the one turn that holds the slot
 *    with its owner and `reservedAt`, and the continuation, completion, proof-scope and issuance-intent
 *    identities behind it — and of the provider's own issue and check counts, every identifier reduced
 *    to a digest. The interrupted child alone is given a bounded wait, and a wait that expires is
 *    reported as a timeout rather than read back as an exit. A fresh normal maintenance child then
 *    publishes the one guarded reply, drafting exactly once, and releases exactly that slot while the
 *    receipt stays as it was; one repeated pass afterwards drafts nothing and changes no identity,
 *    invocation or effect. This is a service-port interruption on a local model port: it is not a
 *    mounted HTTP lane and it makes no claim about a stop inside a database transaction.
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
 * The membership lane asks for nothing else and no other variable: the same two DSNs, the same
 * `CONVERSATIONS_OFFLINE_CONSUMER_DIR` provisioner and the same `pnpm build` artifacts, on its own pair.
 *
 *   node tests/acceptance/conversations/fixture-read-acceptance.mjs --membership
 *
 * The publication-interruption lane asks for exactly the same three things, again on a fresh pair and
 * no other variable: the two DSNs, the offline provisioner's directory and `pnpm build`'s artifacts.
 *
 *   node tests/acceptance/conversations/fixture-read-acceptance.mjs --publication-interruption
 *
 * Exit `0` means every check passed, `1` means one did not, `2` means a precondition is missing.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeSync } from 'node:fs';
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
  // The one field a queued handoff request reports: the persisted status of the row it wrote.
  if (outcome.handoff !== null && typeof outcome.handoff === 'object') {
    report.handoffStatus = outcome.handoff.status ?? null;
  }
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

/**
 * The publication-interruption lane's own dispatch instant: after the completion at `150` and before
 * the ordinary publication at `HELD_REPLY_CLOCK`, so the interrupted pass is a later pass of the same
 * queued continuation and not a replay of the completed one.
 */
const PUBLICATION_DISPATCH_CLOCK = at(210);

/**
 * The bounded wait of the one child this lane stops inside its own model port, and the one fixed
 * sentence that wait is reported with when it expires.
 *
 * Only the dispatched child is given the wait: every other role of this file keeps the ordinary,
 * unbounded `spawnSync` call it always had. The sentence is fixed because a stopped child's own output
 * is not a diagnosis of the stop.
 */
const PUBLICATION_DISPATCH_WAIT_MS = 120_000;
const PUBLICATION_DISPATCH_TIMEOUT = 'the dispatched child did not leave inside its bounded wait';

/** The handoff journeys' own instants, all after the proof settled: nothing here reads a wall clock. */
const UNAVAILABLE_CLOCK = at(210);
const REQUESTED_CLOCK = at(240);
const HANDOFF_REPLAY_CLOCK = at(270);
const OPERATOR_CLOCK = at(300);
const TERMINAL_CLOCK = at(330);
const ENDED_CLOCK = at(360);

/**
 * The membership lane's own numbers and instants.
 *
 * `MEMBERSHIP_SEEDED_MEMBERS` is how many members the `--seed` child appends through the repository;
 * with the two the ordinary case bind and issuance already committed, the first page of the walk
 * captures a committed high water of `238` — a transcript well past the `237` the plan names.
 *
 * One tied instant stamps every seeded member, because the relation orders a page by its committed
 * sequence and never by `createdAt`: the schema supports equal instants, and the walk must still be
 * complete, ordered and duplicate-free with them. The appended member is one instant *later*, so no
 * reader can mistake the two windows for one.
 *
 * Every instant below sits inside the issued challenge's own fifteen-minute window (issued at
 * `ISSUE_CLOCK`, so the case authority is still verified) and every continuation sits inside its
 * walk's fifteen-minute cursor deadline, both judged on this injected clock and never on the host's.
 */
const MEMBERSHIP_SEEDED_MEMBERS = 236;
const MEMBERSHIP_PAGE = 37;
const MEMBERSHIP_TIED_CLOCK = at(360);
/** The first page and its six continuations: `238` members, `37` per page, ending at page seven. */
const MEMBERSHIP_WALK_CLOCKS = [at(390), at(400), at(410), at(420), at(430), at(440), at(450)];
const MEMBERSHIP_APPEND_CLOCK = at(480);
/** A fresh walk after the publication: `239` members, the same size, its own deadline. */
const MEMBERSHIP_FRESH_CLOCKS = [at(510), at(520), at(530), at(540), at(550), at(560), at(570)];

/** Two fixed submission identities: the mismatching one is not part of this run. */
const SUBMISSION_MATCH = '44444444-4444-4444-8444-444444444444';

/** The two texts the admission smoke may admit, named: a name selects one of these literals. */
const TEXT_CHOICES = {
  standard: 'Synthetic smoke message: I would like to move my appointment.',
  handoff: 'Could I speak to a real person, please?',
};

/** The short reply this file's own in-process acceptance model drafts. */
const MODEL_REPLY_TEXT = 'Synthetic acceptance reply: thank you, your request has been recorded here.';

/** The deterministic assistant's own denial, and the two fixed sentences of the request-for-a-person path. */
const ASSISTANT_DECLINE_REPLY =
  "I can't change a booking from this conversation, and nothing has been changed.";
const HANDOFF_REQUESTED_REPLY = 'Your request for an adviser is in the queue.';
const HANDOFF_ENDED_REPLY = 'This adviser request has ended.';

/** The admitted text and the reply sentence this process compares against; each mode sets its own. */
let CUSTOMER_TEXT = TEXT_CHOICES.standard;
let HELD_REPLY_TEXT = MODEL_REPLY_TEXT;

/** A child names one of the two fixed texts: the literal itself never travels as an argument. */
function applyTextChoice() {
  const raw = process.env.WORKER_TEXT_CHOICE?.trim() ?? '';
  if (raw === '') return;
  if (!Object.hasOwn(TEXT_CHOICES, raw)) fatal('WORKER_TEXT_CHOICE must name one of the two admitted texts.');
  CUSTOMER_TEXT = TEXT_CHOICES[raw];
}

/**
 * A child selects the held reply this run expects from the parent's own trusted name for it.
 *
 * `WORKER_HELD_MODEL` names which model drafted the held turn, never the sentence: this process then
 * compares against the one literal that model's reply is fixed to, so a page child reports the same
 * expected text the parent compares its own reads against. Unset or `model` keeps this file's in-process
 * reply, which is what every mode that drafts with its own model expects.
 */
function applyHeldModel() {
  const raw = process.env.WORKER_HELD_MODEL?.trim() || 'model';
  if (raw !== 'model' && raw !== 'assistant') fatal('WORKER_HELD_MODEL must name `model` or `assistant`.');
  HELD_REPLY_TEXT = raw === 'assistant' ? ASSISTANT_DECLINE_REPLY : MODEL_REPLY_TEXT;
}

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
 * One predetermined seeded member: its message identity and its text, from its label and its index.
 *
 * Both are derived from this fixture's own literals alone, so the same run names the same members every
 * time and no host, clock or random value takes part. The identity is a canonical lowercase UUIDv4 built
 * from the digest — the shape `CaseMessage`, the membership relation and the projection's field key all
 * read — and the text is plain synthetic prose with no credential, proof, address or person in it, so
 * the Guardrails projection of a page admits it exactly as a stored reply is admitted.
 */
function memberMessageId(label, index) {
  const hex = createHash('sha256')
    .update(`teekirol/synthetic/conversations/transcript-member/${label}/${index}`)
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const memberText = (label, index) =>
  `Synthetic membership ${label} turn ${String(index).padStart(3, '0')}: one stored fixture reply of this conversation.`;

/**
 * The already running synthetic assistant, from the owner's two fixture values.
 *
 * Nothing is started, waited for or probed here: a missing value is a precondition, and the port and its
 * bearer are the only two values forwarded to a child that drafts a reply.
 */
function assistantEndpoint() {
  const port = process.env.CONVERSATIONS_LOCAL_ASSISTANT_PORT?.trim() ?? '';
  const token = process.env.CONVERSATIONS_LOCAL_ASSISTANT_TOKEN?.trim() ?? '';
  if (!/^\d{2,5}$/u.test(port) || Number(port) < 1 || Number(port) > 65535) {
    fatal('CONVERSATIONS_LOCAL_ASSISTANT_PORT must be the loopback port the assistant listens on.');
  }
  if (!/^[A-Za-z0-9._~+-]{16,200}$/u.test(token)) {
    fatal('CONVERSATIONS_LOCAL_ASSISTANT_TOKEN must be the synthetic bearer that assistant was started with.');
  }
  return { port: `${Number(port)}`, baseUrl: `http://127.0.0.1:${Number(port)}`, token };
}

/**
 * One explicit, local, synthetic environment for this process's own composition.
 *
 * Nothing of the caller's environment is carried into it: the only values taken from the process are
 * the two checked DSNs and the offline consumer directory the admission step needs.
 */
function fixtureEnv(databaseUrl, fixtureDir, assistant = null) {
  return {
    CONCIERGE_MODE: 'fixture',
    CONCIERGE_PILOT_COMPANY_ID: COMPANY_ID,
    DATABASE_URL: databaseUrl,
    CONCIERGE_AI_URL: assistant === null ? AI_ORIGIN : assistant.baseUrl,
    ...(assistant === null ? {} : { CONCIERGE_AI_SERVICE_TOKEN: assistant.token }),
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

/**
 * The opt-in parent modes: one trusted handoff journey each, the membership lane and the publication
 * interruption lane.
 *
 * A run names at most one, and every mode composes the same ordinary processes this file already
 * spawns; nothing here is a child role.
 */
const MODE = ['--assistant', '--text-first', '--explicit-first', '--membership', '--publication-interruption']
  .find((flag) => argv.includes(flag)) ?? null;

/** The roles this file also serves as its own children. Each one is one ordinary process. */
const ROLE = ['--state', '--page', '--seed', '--maintain', '--handoff', '--operator'].find((flag) => argv.includes(flag)) ?? null;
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
    'handoffs/operator-case.service.js',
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
 * the composition itself. A role that drafts additionally passes the explicit held-reply option, which
 * names either one in-process model port or the real signed loopback assistant — never an address, a key
 * or a token; the guarded writer, the projection and the trusted directory stay the composition's own. No
 * route is mounted and no listener is opened in any case.
 */
async function composeReadFoundation({ databaseUrl, ledgerDsn, clock, fixtureDir, heldReply }) {
  const { createConciergeComposition } = apiRequire('./dist/concierge/composition.js');
  const { ConciergeModule } = apiRequire('./dist/concierge/module.js');
  const { CONVERSATION_FOUNDATION } = apiRequire('./dist/conversations/foundation.js');
  const { loadConversationFixtureConfig } = apiRequire('./dist/conversations/config.js');
  const localConfig = apiRequire('./dist/concierge/config.js');
  const { NestFactory } = apiRequire('@nestjs/core');

  const assistant = heldReply?.assistant === true ? assistantEndpoint() : null;
  const env = fixtureEnv(databaseUrl, fixtureDir, assistant);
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
    ...(heldReply === null
      ? {}
      : {
          conversationsHeldReply:
            heldReply.assistant === true
              ? { assistant: { companyId: COMPANY_ID } }
              : { model: heldReply.model },
        }),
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
    handoffStatus: state.handoff === null ? null : state.handoff.status,
  };
}

/**
 * The bounded facts of one Page answer.
 *
 * The page's own text never leaves this process: what the parent compares is the count, the projection's
 * own role enum, whether the one fixed withholding sentence was used, a digest of the message identities
 * (so two walks can be compared without naming a row), and — for the two texts this run expects — a
 * boolean that it was admitted exactly as written.
 *
 * The membership lane additionally needs each page's own identities, in the order the page reported
 * them, and the instants the projection stamped on them: `memberDigests` makes one page's order
 * comparable with a committed slice member by member, and `createdAtDigest` proves the page carries
 * the stored instants rather than instants it invented. Both are digests and instants only; no text of
 * a seeded member is ever part of either.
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
    memberDigests: page.messages.map((message) => digest(message.messageId)),
    createdAtDigest: digest(page.messages.map((message) => message.createdAt).join(':')),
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
  applyTextChoice();
  applyHeldModel();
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
  applyTextChoice();
  applyHeldModel();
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
 * `--seed`: append `WORKER_SEED_COUNT` predetermined members of an already authorized case.
 *
 * Each member is written by the two existing writers, in one ordinary transaction of its own: the
 * message repository appends the stored outbound turn with the recorded automation producer, and the
 * persisted transcript membership repository stamps that exact message as an assistant `model_reply`.
 * The stamp is what allocates the committed visibility sequence, so this child never supplies one, and
 * the relation's own proof — the message's case and address, its direction and its recorded producer —
 * is what the repository and the migration's trigger both re-check. A refused or repeated stamp is
 * reported as the count it is; nothing here guesses at a position.
 *
 * Every message of one run carries the same injected instant (`WORKER_CLOCK`), which is the tied
 * timestamp this lane needs; the label (`WORKER_SEED_LABEL`) names which window of members is being
 * appended, so an append after a captured high water can never collide with the members below it.
 */
async function runSeedChild() {
  apiRequire('reflect-metadata');
  const application = checkedDsn('DATABASE_URL');
  const ledger = checkedDsn('WORKER_FIXTURE_LEDGER_DSN');
  distinctStores(application, ledger);
  const clock = clockFromEnv();
  const conversationId = expectedConversation();
  const rawCount = process.env.WORKER_SEED_COUNT?.trim() ?? '';
  const count = Number(rawCount);
  if (!Number.isInteger(count) || count < 1 || count > 300) {
    fatal('WORKER_SEED_COUNT must be one whole number of members, 1-300.');
  }
  const label = process.env.WORKER_SEED_LABEL?.trim() || 'seed';
  if (!/^[a-z0-9-]{1,16}$/u.test(label)) fatal('WORKER_SEED_LABEL must be 1-16 lowercase letters or digits.');
  const phase = process.env.WORKER_PHASE?.trim() || 'unspecified';
  const fixtureDir = mkdtempSync(join(tmpdir(), 'teekirol-conversations-seed-'));

  try {
    const composed = await composeReadFoundation({
      databaseUrl: application.url,
      ledgerDsn: ledger.url,
      clock,
      fixtureDir,
      heldReply: null,
    });
    try {
      const store = composed.composition?.store ?? null;
      if (store === null || typeof store.transaction !== 'function') {
        throw new Error('the composition did not expose its own store');
      }
      // The conversation's own case and private address are read from its row, never supplied by this
      // child: the stamp and the relation both compare the message against exactly these.
      const conversation = await store.prisma.conversation.findFirst({
        where: { companyId: COMPANY_ID, conversationId },
      });
      if (conversation === null || conversation.caseId === null) {
        throw new Error('the conversation has no attached case to stamp members of');
      }
      const caseId = conversation.caseId;
      const address = conversation.address;

      let stamped = 0;
      let alreadyStamped = 0;
      const refusals = {};
      let firstSequence = null;
      let lastSequence = null;
      for (let index = 1; index <= count; index += 1) {
        const messageId = memberMessageId(label, index);
        const outcome = await store.transaction(COMPANY_ID, async (tx) => {
          await tx.messages.recordOutbound(
            {
              contractVersion: '1.0',
              messageId,
              companyId: COMPANY_ID,
              caseId,
              to: { channel: 'web_chat', address },
              createdAt: clock,
              status: 'sent',
              content: { kind: 'text', text: memberText(label, index) },
              resolutionClaim: { kind: 'none' },
            },
            { authorKind: 'automation' },
          );
          return tx.visibility.stamp({
            companyId: COMPANY_ID,
            conversationId,
            caseId,
            messageId,
            role: 'assistant',
            provenance: 'model_reply',
          });
        });
        if (outcome.kind === 'stamped' || outcome.kind === 'already_stamped') {
          if (outcome.kind === 'stamped') stamped += 1;
          else alreadyStamped += 1;
          const sequence = Number(outcome.sequence);
          if (firstSequence === null) firstSequence = sequence;
          lastSequence = sequence;
        } else {
          const reason = typeof outcome.reason === 'string' ? outcome.reason : 'unknown_refusal';
          refusals[reason] = (refusals[reason] ?? 0) + 1;
        }
      }

      // The committed high water after this child, and how many members really carry this run's one
      // instant: a tied timestamp is the fact this lane is built on, so it is read back, not assumed.
      const after = await store.prisma.conversation.findFirst({
        where: { companyId: COMPANY_ID, conversationId },
      });
      const tiedMembers = await store.prisma.conversationMessageVisibility.count({
        where: { companyId: COMPANY_ID, conversationId, createdAt: new Date(clock) },
      });
      console.log(
        `READ_SEED ${JSON.stringify({
          role: ROLE,
          phase,
          clock,
          label,
          requested: count,
          stamped,
          alreadyStamped,
          refusals,
          firstSequence,
          lastSequence,
          watermark: after === null ? null : Number(after.visibilityCounter),
          storedAt: new Date(clock).toISOString(),
          tiedMembers,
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
 * The model is either this acceptance run's own short deterministic in-process function — handed one
 * proved view, recording the exact fields it was given (names and bounded comparisons only, never the
 * text) — or, named by `WORKER_HELD_MODEL=assistant`, the composition's own adapter over the real signed
 * loopback assistant. The guard still decides the text at publication, and the writer, the stamp, the
 * finished continuation and the released hold all remain the composition's own.
 *
 * `WORKER_PUBLICATION_SEAM=before-draft` is this file's one publication-interruption seam: it is a flag
 * on the pass, never an operation, and it is honoured inside the same local model port this file
 * already drafts through. The child records the view it was dispatched with, writes one fixed
 * `PUBLICATION_DISPATCHED` marker and leaves its own process before any draft exists — so the pass ends
 * at the model call, outside every publication transaction, with no signal and nothing invented in its
 * place.
 */
async function runMaintenanceChild() {
  apiRequire('reflect-metadata');
  const application = checkedDsn('DATABASE_URL');
  const ledger = checkedDsn('WORKER_FIXTURE_LEDGER_DSN');
  distinctStores(application, ledger);
  const clock = clockFromEnv();
  const conversationId = expectedConversation();
  applyTextChoice();
  const heldModel = process.env.WORKER_HELD_MODEL?.trim() || 'model';
  if (heldModel !== 'model' && heldModel !== 'assistant') {
    fatal('WORKER_HELD_MODEL must name `model` or `assistant`.');
  }
  const publicationSeam = process.env.WORKER_PUBLICATION_SEAM?.trim() || null;
  if (publicationSeam !== null && publicationSeam !== 'before-draft') {
    fatal('WORKER_PUBLICATION_SEAM must be `before-draft` or unset.');
  }
  if (publicationSeam === 'before-draft' && heldModel !== 'model') {
    fatal('WORKER_PUBLICATION_SEAM stops this file\'s own in-process model port and needs WORKER_HELD_MODEL=model.');
  }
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
        // The dispatched conversation itself, bounded to a digest so a marker line never carries an id:
        // the parent holds it against the conversation it read independently.
        conversationIdDigest: digest(heldView.conversationId),
        messageIdDigest: digest(heldView.messageId),
        requestedAt: heldView.requestedAt,
        textLength: heldView.text.length,
        textMatchesCustomer: heldView.text === CUSTOMER_TEXT,
        summaryPresent: heldView.requestSummary !== null,
        summaryMatchesCustomer: heldView.requestSummary === CUSTOMER_TEXT,
      };
      if (publicationSeam === 'before-draft') {
        // The one stop this file's publication lane makes: the dispatch is recorded, the marker is
        // written to the pipe synchronously so no byte of it can be lost, and the process leaves
        // before a draft value exists. No publication transaction has been entered at this point, and
        // this process's own transient fixture directory is discarded on the way out because the
        // ordinary `finally` below does not run past an exit.
        writeSync(1, `PUBLICATION_DISPATCHED ${JSON.stringify({ clock, seam: publicationSeam, ...view })}\n`);
        rmSync(fixtureDir, { recursive: true, force: true });
        process.exit(0);
      }
      return { kind: 'reply', text: HELD_REPLY_TEXT };
    },
  };

  try {
    const composed = await composeReadFoundation({
      databaseUrl: application.url,
      ledgerDsn: ledger.url,
      clock,
      fixtureDir,
      heldReply: heldModel === 'assistant' ? { assistant: true } : { model },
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
      console.log(`HELD_VIEW ${JSON.stringify({ clock, heldModel, ...view })}`);
      console.log(
        `MAINTENANCE_REPORT ${JSON.stringify({
          role: ROLE,
          clock,
          heldModel,
          proof: maintenance.conversationsProof,
          expiry: maintenance.conversationsProofExpiry,
          repair: maintenance.conversationsProofRepair,
          booking,
          // A count: a stage's own message can quote an upstream value and this log is bounded facts.
          errors: maintenance.errors.length,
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

/** `--handoff`: one direct request through the foundation's own programmatic handoff service. */
async function runHandoffChild() {
  apiRequire('reflect-metadata');
  const application = checkedDsn('DATABASE_URL');
  const ledger = checkedDsn('WORKER_FIXTURE_LEDGER_DSN');
  distinctStores(application, ledger);
  const clock = clockFromEnv();
  const phase = process.env.WORKER_PHASE?.trim() || 'unspecified';
  const conversationId = expectedConversation();
  const fixtureDir = mkdtempSync(join(tmpdir(), 'teekirol-conversations-handoff-'));

  try {
    const composed = await composeReadFoundation({
      databaseUrl: application.url,
      ledgerDsn: ledger.url,
      clock,
      fixtureDir,
      heldReply: null,
    });
    try {
      const handoff = composed.foundation?.handoff ?? null;
      if (handoff === null || typeof handoff.requestHandoff !== 'function') {
        throw new Error('the handoff service did not resolve from DI');
      }
      const outcome = await handoff.requestHandoff(readRequest(conversationId));
      console.log(`HANDOFF_REPORT ${JSON.stringify({ clock, phase, request: compact(outcome) })}`);
    } finally {
      await composed.app.close().catch(() => undefined);
      await composed.composition.stop().catch(() => undefined);
    }
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}

/** One ownership answer, reduced to the facts this run compares: no text, no identity. */
function ownershipReport(result) {
  if (result.ok === true) {
    return {
      ok: true,
      ownerKind: result.value.owner.kind,
      claimVersion: result.value.claimVersion,
      handoffStatus: result.value.handoff?.status ?? null,
      blocked: false,
    };
  }
  return { ok: false, code: result.error.code, reason: result.error.blockedReason ?? null };
}

/**
 * `--operator`: one ordinary operator session over the same composition, its own DI use case and the
 * deployment's configured operator principal — discover, claim, read, then release.
 *
 * This process is the restart: it composes the ordinary module again from nothing but the same
 * environment, and every answer is reported as enum members, counts and booleans only.
 */
async function runOperatorChild() {
  apiRequire('reflect-metadata');
  const application = checkedDsn('DATABASE_URL');
  const ledger = checkedDsn('WORKER_FIXTURE_LEDGER_DSN');
  distinctStores(application, ledger);
  const clock = clockFromEnv();
  const fixtureDir = mkdtempSync(join(tmpdir(), 'teekirol-conversations-operator-'));

  try {
    const composed = await composeReadFoundation({
      databaseUrl: application.url,
      ledgerDsn: ledger.url,
      clock,
      fixtureDir,
      heldReply: null,
    });
    try {
      const { OperatorCaseService } = apiRequire('./dist/handoffs/operator-case.service.js');
      const cases = composed.app.get(OperatorCaseService);
      const principal = await composed.composition.operator.authenticator.authenticate(
        composed.config.operator.token,
      );
      const report = {
        clock,
        session: principal === null ? 'none' : 'authenticated',
        discovered: 0,
        handoffStatus: null,
        ownerKind: null,
        claim: null,
        read: null,
        release: null,
      };
      if (principal === null) {
        console.log(`OPERATOR_REPORT ${JSON.stringify(report)}`);
        return;
      }
      const queue = await cases.listQueue(principal, { statuses: ['awaiting_operator'], limit: 5 });
      if (queue.ok !== true) {
        report.queueFailure = queue.error.code;
        console.log(`OPERATOR_REPORT ${JSON.stringify(report)}`);
        return;
      }
      const entry = queue.value.entries[0] ?? null;
      report.discovered = queue.value.entries.length;
      report.handoffStatus = entry?.handoff?.status ?? null;
      report.ownerKind = entry?.owner?.kind ?? null;
      if (entry === null) {
        console.log(`OPERATOR_REPORT ${JSON.stringify(report)}`);
        return;
      }
      report.claim = ownershipReport(
        await cases.claimCase(principal, entry.caseId, { expectedClaimVersion: entry.owner.claimVersion }),
      );
      const detail = await cases.getCase(principal, entry.caseId);
      report.read =
        detail.ok === true
          ? {
              ok: true,
              status: detail.value.status,
              ownerKind: detail.value.ownership.owner.kind,
              handoffStatus: detail.value.handoff?.status ?? null,
            }
          : { ok: false, code: detail.error.code };
      if (report.claim.ok === true) {
        report.release = ownershipReport(
          await cases.releaseCase(principal, entry.caseId, {
            expectedClaimVersion: report.claim.claimVersion,
          }),
        );
      }
      console.log(`OPERATOR_REPORT ${JSON.stringify(report)}`);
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

function runNode(script, args, env, { timeoutMs = null } = {}) {
  const result = spawnSync(process.execPath, [script, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
    // A bounded wait, named by the one caller that asks for it: a child that stops inside its own model
    // port must not be able to hang the run, and a wait that expired is reported instead of being read
    // back as an exit the child never made.
    ...(timeoutMs === null ? {} : { timeout: timeoutMs }),
  });
  const stdout = result.stdout ?? '';
  return {
    status: result.status,
    /** The wait expired before the child left: not a confirmed exit, and never read as one. */
    timedOut: result.error?.code === 'ETIMEDOUT',
    output: `${stdout}${result.stderr ?? ''}`,
    line: (prefix) => stdout.split('\n').find((entry) => entry.startsWith(prefix)) ?? null,
    json: (prefix) => {
      const line = stdout.split('\n').find((entry) => entry.startsWith(prefix)) ?? null;
      return line === null ? null : JSON.parse(line.slice(prefix.length));
    },
  };
}

/** The previous executable smoke, run as its own process to admit the conversation with `--verify`. */
function runAdmission(databaseUrl, textChoice = null) {
  const consumerDir = process.env.CONVERSATIONS_OFFLINE_CONSUMER_DIR?.trim() ?? '';
  if (consumerDir === '') {
    fatal('CONVERSATIONS_OFFLINE_CONSUMER_DIR is required: it is the provisioner the admission smoke installs.');
  }
  const args = textChoice === null ? ['--verify'] : ['--verify', '--text', textChoice];
  const run = runNode(
    ADMISSION_SMOKE,
    args,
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

/** One role of this file, on the same pair, with this run's explicit inputs. */
function runReadRole(role, databaseUrl, ledgerDsn, clock, extra = {}) {
  const assistant = extra.heldModel === 'assistant' ? assistantEndpoint() : null;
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
      WORKER_TEXT_CHOICE: extra.textChoice ?? null,
      WORKER_HELD_MODEL: extra.heldModel ?? null,
      WORKER_PUBLICATION_SEAM: extra.publicationSeam ?? null,
      WORKER_SEED_COUNT: extra.seedCount === undefined || extra.seedCount === null ? null : `${extra.seedCount}`,
      WORKER_SEED_LABEL: extra.seedLabel ?? null,
      CONVERSATIONS_LOCAL_ASSISTANT_PORT: assistant === null ? null : assistant.port,
      CONVERSATIONS_LOCAL_ASSISTANT_TOKEN: assistant === null ? null : assistant.token,
    }),
    { timeoutMs: extra.timeoutMs ?? null },
  );
  const prefix = role === '--page' ? 'READ_PAGE ' : role === '--seed' ? 'READ_SEED ' : 'READ_STATE ';
  return {
    ok: run.status === 0,
    timedOut: run.timedOut,
    report: run.json(prefix),
    heldView: run.json('HELD_VIEW '),
    dispatch: run.json('PUBLICATION_DISPATCHED '),
    maintenance: run.json('MAINTENANCE_REPORT '),
    handoff: run.json('HANDOFF_REPORT '),
    operator: run.json('OPERATOR_REPORT '),
    output: boundedOutput(run.output, run.status),
  };
}

/** One `--seed` child: members appended through the existing repository writers at one injected instant. */
function runSeed(databaseUrl, ledgerDsn, clock, extra = {}) {
  return runReadRole('--seed', databaseUrl, ledgerDsn, clock, extra);
}

/** One direct handoff request of the foundation's own service, in a process of its own. */
function runHandoff(databaseUrl, ledgerDsn, clock, extra = {}) {
  return runReadRole('--handoff', databaseUrl, ledgerDsn, clock, extra);
}

/** One ordinary operator session, in a process of its own: this is the restart. */
function runOperator(databaseUrl, ledgerDsn, clock) {
  return runReadRole('--operator', databaseUrl, ledgerDsn, clock, {});
}

// ------------------------------------------------------------------- parent: independent readback

const isoOrNull = (value) => (value === null || value === undefined ? null : new Date(value).toISOString());

/**
 * Every audit row of the tenant, classified by the one handoff transfer it belongs to.
 *
 * The plan fixes the exact audits one request and one operator claim-then-release leave behind, so each
 * expected append is identified by its own shape — the kind, the details it carries, the actor it was
 * written for, the transfer it names and the instant it was written at — and never by a total. The
 * ordinary stack appends each ownership step twice: once inside the ownership port's own transaction (a
 * `claimedBy`/`releasedBy` detail, written under this run's operator instant) and once, supplementary,
 * from the ordinary operator use case after that port returned (an `operatorId`/`claimVersion` detail).
 * Both are production behaviour, so both are counted, separately. The supplementary release is the one
 * append that names no transfer (`handoffId: null`, because the ordinary release result reports no active
 * handoff), so it is classified by its case, actor, version, instant and null transfer before the
 * transfer-id gate applies to every other expected append.
 *
 * `unlinked` is a transfer audit that names no transfer of this case, `offCase` one written against a
 * case this conversation is not bound to, and `unclassified` one that fits no expected shape. A replay,
 * a refusal or a rollback has to leave every count exactly where it was.
 */
function handoffAuditFacts(rows, handoff, caseId) {
  const counts = {
    requestOnly: 0,
    transactionalClaim: 0,
    supplementaryClaim: 0,
    transactionalRelease: 0,
    supplementaryRelease: 0,
    unclassified: 0,
    unlinked: 0,
    offCase: 0,
  };
  const handoffId = handoff === null ? null : handoff.handoffId;
  const atOperatorInstant = (row) => isoOrNull(row.occurredAt) === OPERATOR_CLOCK;
  for (const row of rows) {
    if (row.kind !== 'handoff_started' && row.kind !== 'handoff_completed') continue;
    const details = row.details !== null && typeof row.details === 'object' ? row.details : {};
    if (caseId === null || row.caseId !== caseId) {
      counts.offCase += 1;
      continue;
    }
    // The operator use case's supplementary release: appended after that port returned, at version three.
    // Its DTO is the ordinary release result, which names no active transfer, so this append carries
    // `handoffId: null`; the case and the operator instant are what bind it to this one transfer. It is
    // therefore classified ahead of the handoff-id gate below, which still owns the transaction-bound
    // release (whose nonnull transfer id and operator actor are required exactly as before).
    if (
      row.kind === 'handoff_completed' &&
      details.operatorId === OPERATOR_ACTOR_ID &&
      details.claimVersion === 3 &&
      details.note === null &&
      details.handoffId === null &&
      row.actorId === OPERATOR_ACTOR_ID &&
      atOperatorInstant(row)
    ) {
      counts.supplementaryRelease += 1;
      continue;
    }
    if (handoffId === null || details.handoffId !== handoffId) {
      counts.unlinked += 1;
      continue;
    }
    // The queue write itself: the four request details, the transfer's own requester and its instant.
    if (
      row.kind === 'handoff_started' &&
      details.handoffRequestOnly === true &&
      details.reason === 'customer_request' &&
      details.requestedByKind === 'customer' &&
      Object.keys(details).length === 4 &&
      row.operationId === null &&
      row.actorId === handoff.requestedByActorId &&
      isoOrNull(row.occurredAt) === isoOrNull(handoff.createdAt)
    ) {
      counts.requestOnly += 1;
      continue;
    }
    // The ownership port's claim: appended inside the claim transaction, by the operator's own actor.
    if (
      row.kind === 'handoff_started' &&
      details.claimedBy === OPERATOR_ACTOR_ID &&
      details.operatorId === undefined &&
      row.actorId === OPERATOR_ACTOR_ID &&
      atOperatorInstant(row)
    ) {
      counts.transactionalClaim += 1;
      continue;
    }
    // The operator use case's supplementary claim: appended after that port returned.
    if (
      row.kind === 'handoff_started' &&
      details.operatorId === OPERATOR_ACTOR_ID &&
      typeof details.claimVersion === 'number' &&
      typeof details.expectedClaimVersion === 'number' &&
      row.actorId === OPERATOR_ACTOR_ID &&
      atOperatorInstant(row)
    ) {
      counts.supplementaryClaim += 1;
      continue;
    }
    // The ownership port's release: appended inside the release transaction, after the transfer ends.
    if (
      row.kind === 'handoff_completed' &&
      details.releasedBy === OPERATOR_ACTOR_ID &&
      details.operatorId === undefined &&
      row.actorId === OPERATOR_ACTOR_ID &&
      atOperatorInstant(row)
    ) {
      counts.transactionalRelease += 1;
      continue;
    }
    // The operator use case's supplementary release in its transfer-naming form: appended after that
    // port returned and, unlike the ordinary release above, still carrying this transfer's id.
    if (
      row.kind === 'handoff_completed' &&
      details.operatorId === OPERATOR_ACTOR_ID &&
      typeof details.claimVersion === 'number' &&
      row.actorId === OPERATOR_ACTOR_ID &&
      atOperatorInstant(row)
    ) {
      counts.supplementaryRelease += 1;
      continue;
    }
    counts.unclassified += 1;
  }
  return counts;
}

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
    // The handoff transfer, the case it moved and the audits beside them: statuses and counts only.
    const handoffs = await prisma.handoffRecord.findMany({
      where: { companyId: COMPANY_ID },
      orderBy: { createdAt: 'asc' },
    });
    const serviceCase = await prisma.serviceCase.findFirst({
      where: { companyId: COMPANY_ID },
      orderBy: { createdAt: 'asc' },
    });
    // Every audit row of the tenant, with the details that identify which append wrote it.
    const auditRows = await prisma.auditEventRecord.findMany({
      where: { companyId: COMPANY_ID },
      orderBy: [{ occurredAt: 'asc' }, { eventId: 'asc' }],
      select: {
        eventId: true,
        caseId: true,
        kind: true,
        actorId: true,
        operationId: true,
        occurredAt: true,
        details: true,
      },
    });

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
      /** The case this conversation was bound to, and the transfer rows its requests wrote. */
      case:
        serviceCase === null
          ? null
          : {
              status: serviceCase.status,
              ownerKind: serviceCase.ownerKind,
              claimVersion: serviceCase.claimVersion,
              automationPaused: serviceCase.automationPaused,
            },
      handoffs: handoffs.map((row) => ({
        status: row.status,
        reason: row.reason,
        requestedByKind: row.requestedByKind,
        accepted: row.acceptedAt !== null,
        completed: row.completedAt !== null,
        automationPaused: row.automationPaused,
      })),
      auditByKind: auditRows.reduce((counts, row) => {
        counts[row.kind] = (counts[row.kind] ?? 0) + 1;
        return counts;
      }, {}),
      /** Which appends of that one transfer exist, each by the exact shape it was written with. */
      handoffAudits: handoffAuditFacts(
        auditRows,
        handoffs[0] ?? null,
        conversation === null ? null : conversation.caseId,
      ),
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
 * The publication lane's own narrow snapshot of the exact identities its claim is about.
 *
 * `readApplicationFacts` reduces the conversation to a transcript index, the finished continuation and
 * a handful of counts, which is enough for the read journeys but says only that *a* receipt, *a* slot
 * and *a* held link still exist. The publication claim is narrower and more exact than that, so this
 * read states the few rows it is about and nothing else: the accepted `ConversationReceipt` itself —
 * its caller `M`, the server message identity it derived, the acceptance instant and the
 * checkpoint/decision it bound — the one `ConversationTurn` that holds the slot with its owner and the
 * instant it was reserved, and the continuation, completion, proof-scope and issuance-intent identities
 * behind that held turn.
 *
 * Every identifier leaves this function only as a short digest, so two reads are compared for exact
 * equality of the same identities and no identifier is ever printed. All statements are plain SELECTs
 * issued inside one `RepeatableRead` transaction, so the groups are of one instant, and a read that
 * fails is `null` rather than an empty snapshot.
 */
async function readPublicationSnapshot(databaseUrl, conversationId, challenge) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const verificationId = challenge?.verificationId ?? null;
  try {
    const [receipts, turns, scopes, intents, continuations, completions, verdicts, slots, deliveries] =
      await prisma.$transaction(
        (db) => Promise.all([
          db.conversationReceipt.findMany({ where: { companyId: COMPANY_ID, conversationId } }),
          db.conversationTurn.findMany({ where: { companyId: COMPANY_ID, conversationId } }),
          db.conversationProofScope.findMany({ where: { companyId: COMPANY_ID, conversationId } }),
          db.conversationIssuanceIntent.findMany({ where: { companyId: COMPANY_ID, conversationId } }),
          db.conversationContinuation.findMany({ where: { companyId: COMPANY_ID, conversationId } }),
          db.conversationProofCompletion.findMany({ where: { companyId: COMPANY_ID, conversationId } }),
          db.conversationProofVerdict.findMany({
            where: { companyId: COMPANY_ID, verificationId: verificationId ?? undefined },
            orderBy: { attemptNumber: 'asc' },
          }),
          db.verificationAttemptReservation.findMany({
            where: { companyId: COMPANY_ID, verificationId: verificationId ?? undefined },
            orderBy: { attemptNumber: 'asc' },
          }),
          db.inboundDelivery.findMany({ where: { companyId: COMPANY_ID } }),
        ]),
        { isolationLevel: 'RepeatableRead', maxWait: 10_000, timeout: 20_000 },
      );
    const heldLink = deliveries.filter((delivery) =>
      verificationId === null
        ? delivery.heldVerificationId !== null
        : delivery.heldVerificationId === verificationId);
    return {
      receipts: receipts.map((row) => ({
        callerDigest: digest(row.clientMessageId),
        serverMessageDigest: row.messageId === null ? null : digest(row.messageId),
        state: row.state,
        acceptedAt: isoOrNull(row.acceptedAt),
        admissionOrdinal: row.admissionOrdinal === null ? null : Number(row.admissionOrdinal),
        checkpointDigest: row.checkpointId === null ? null : digest(row.checkpointId),
        decisionDigest: row.decisionId === null ? null : digest(row.decisionId),
        replayExpiresAt: isoOrNull(row.replayExpiresAt),
        disposedAt: isoOrNull(row.disposedAt),
        witnessPresent: row.witnessDigest !== null,
      })),
      turns: turns.map((row) => ({
        ownerDigest: digest(row.clientMessageId),
        state: row.state,
        reservedAt: isoOrNull(row.reservedAt),
      })),
      scopes: scopes.map((row) => ({
        verificationDigest: digest(row.verificationId),
        aliasDigest: digest(row.challengeAlias),
        issueKeyDigest: digest(row.issueKey),
        attemptLimit: row.attemptLimit,
        expiresAt: isoOrNull(row.expiresAt),
        recordedAt: isoOrNull(row.recordedAt),
      })),
      intents: intents.map((row) => ({
        verificationDigest: digest(row.verificationId),
        aliasDigest: digest(row.challengeAlias),
        issueKeyDigest: digest(row.issueKey),
        ownerDigest: digest(row.clientMessageId),
        state: row.state,
        generation: row.generation,
        contactingAt: isoOrNull(row.contactingAt),
        activatedAt: isoOrNull(row.activatedAt),
        promptedAt: isoOrNull(row.promptedAt),
      })),
      continuations: continuations.map((row) => ({
        ownerDigest: digest(row.clientMessageId),
        aliasDigest: digest(row.challengeAlias),
        state: row.state,
        queuedAt: isoOrNull(row.queuedAt),
        dueAt: isoOrNull(row.dueAt),
        attemptCount: row.attemptCount,
        completedAt: isoOrNull(row.completedAt),
        retiredAt: isoOrNull(row.retiredAt),
      })),
      completions: completions.map((row) => ({
        verificationDigest: digest(row.verificationId),
        submissionDigest: digest(row.submissionRef),
        ownerDigest: digest(row.clientMessageId),
        aliasDigest: digest(row.challengeAlias),
        attemptNumber: row.attemptNumber,
        state: row.state,
        grantedAt: isoOrNull(row.grantedAt),
        completedAt: isoOrNull(row.completedAt),
      })),
      verdicts: verdicts.map((row) => `${row.result}:${row.attemptNumber}`),
      slots: slots.map((slot) => slot.outcome),
      heldLinks: heldLink.length,
    };
  } catch {
    return null;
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

/**
 * The provider's own issuance rows, counted strictly for this tenant on this driver's own connection.
 *
 * The check counts above say what the proof path did; this says what the issue path did, and the two
 * are separate on purpose. One invocation is one actual issue entry, committed before the connector
 * validated anything, and one acceptance is one realized issue under one immutable issue key, so
 * `keys` is the number of distinct realized keys. An entry count is only ever asserted to be at least
 * the realization that succeeded: the claim loop may enter more than once under one key, while exactly
 * one realization can exist. A repeat that re-issued, or a publication that issued at all, is therefore
 * visible as a number rather than inferred.
 */
async function readProviderIssuanceCounts(ledgerDsn) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: ledgerDsn });
  try {
    const rows = await prisma.$queryRaw`
      SELECT
        (SELECT count(*)::int FROM conversations_fixture.issuance_invocation
          WHERE company_id = ${COMPANY_ID}::uuid) AS invocations,
        (SELECT count(*)::int FROM conversations_fixture.issuance_acceptance
          WHERE company_id = ${COMPANY_ID}::uuid) AS acceptances,
        (SELECT count(DISTINCT issue_key)::int FROM conversations_fixture.issuance_acceptance
          WHERE company_id = ${COMPANY_ID}::uuid) AS keys`;
    return {
      invocations: Number(rows[0]?.invocations ?? 0),
      acceptances: Number(rows[0]?.acceptances ?? 0),
      keys: Number(rows[0]?.keys ?? 0),
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/**
 * The conversation's committed transcript membership, read independently on this driver's own
 * connection.
 *
 * This is the oracle the walk is compared against: the same rows the pages were projected from, read
 * without the composition, the authority, the projection or the cursor. Each member keeps its exact
 * message identity (so one page's order can be compared member by member), the digest the page reports
 * for it, its proven role and provenance, and the instant the relation stored. Nothing here is text.
 */
async function readMembership(databaseUrl, conversationId) {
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
    return {
      counter: conversation === null ? null : Number(conversation.visibilityCounter),
      members: members.map((member) => ({
        sequence: Number(member.sequence),
        messageId: member.messageId,
        messageDigest: digest(member.messageId),
        role: member.role,
        provenance: member.provenance,
        createdAt: isoOrNull(member.createdAt),
      })),
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

// ------------------------------------------------------------------------- trusted handoff journeys

/**
 * One temporary, test-local refusal of every audit write of this database.
 *
 * A `NOT VALID` check constraint is enforced for the next insert and never re-judged for a row already
 * written, so the dependency fails exactly while it is installed and no product row is touched. It is
 * removed again in the same call, whatever the work did.
 */
async function withAuditWriteUnavailable(databaseUrl, work) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const constraint = 'synthetic_acceptance_audit_write_unavailable';
  try {
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "AuditEventRecord" ADD CONSTRAINT "${constraint}" CHECK (false) NOT VALID`,
    );
    try {
      return await work();
    } finally {
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "AuditEventRecord" DROP CONSTRAINT IF EXISTS "${constraint}"`,
      );
    }
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/**
 * The one verified case every handoff journey starts from: the trusted smoke's own admission, the
 * existing issuance driver's two stages, and the existing proof driver's settle and completion.
 */
async function verifiedCase(application, ledger, { textChoice }) {
  CUSTOMER_TEXT = TEXT_CHOICES[textChoice];
  const admission = runAdmission(application.url, textChoice);
  check('the trusted smoke admitted one conversation with the proof scope', admission.ok, admission.output);
  if (!admission.ok || admission.conversationId === null) return null;
  const conversationId = admission.conversationId;
  console.log(`synthetic C=${conversationId}`);

  const prepared = runIssuanceRole('--prepare', application.url, ledger.url, PREPARE_CLOCK);
  check(
    'a preparation-only process drained that turn into one prepared intent',
    prepared.ok && prepared.report?.work?.prepared === 1,
    prepared.output,
  );
  if (!prepared.ok) return null;

  const issued = runIssuanceRole('--issue', application.url, ledger.url, ISSUE_CLOCK);
  check(
    'one lifecycle process accepted the issue and activated the challenge',
    issued.ok && (issued.report?.issuance?.activated ?? 0) >= 1,
    issued.output,
  );
  if (!issued.ok) return null;

  const tuple = runProofRole('--tuple', application.url, ledger.url, ADMISSION_CLOCK);
  const challenge = tuple.tuple?.challenge ?? null;
  check(
    'the issued challenge is active and answerable, so its public H is available before any proof',
    tuple.ok && challenge !== null && typeof challenge.expiresAt === 'string',
    tuple.output,
  );
  if (challenge === null) return null;

  const matched = runProofRole('--submit', application.url, ledger.url, MATCH_CLOCK, {
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'the matching submission is a typed verified verdict and grants the case',
    matched.ok && matched.report?.ok === true && matched.report.outcome === 'verified',
    matched.output,
  );
  if (matched.report?.outcome !== 'verified') return null;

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
  return { conversationId, challenge };
}

/** The application's own facts of one trusted request-for-a-person case, as this driver reads them. */
const handoffFacts = (facts) =>
  JSON.stringify({
    case: facts.case,
    handoffs: facts.handoffs,
    audit: facts.auditByKind,
    audits: facts.handoffAudits,
    members: facts.members.length,
  });

/** No transfer audit at all: what a refused or rolled-back request has to leave behind. */
const noHandoffAudits = (facts) => Object.values(facts.handoffAudits).every((count) => count === 0);

/** Exactly the one deterministic request-only audit, before any operator walked the case. */
const onlyRequestAudit = (facts) =>
  facts.handoffAudits.requestOnly === 1 &&
  facts.handoffAudits.transactionalClaim === 0 &&
  facts.handoffAudits.supplementaryClaim === 0 &&
  facts.handoffAudits.transactionalRelease === 0 &&
  facts.handoffAudits.supplementaryRelease === 0 &&
  facts.handoffAudits.unclassified === 0 &&
  facts.handoffAudits.unlinked === 0 &&
  facts.handoffAudits.offCase === 0 &&
  facts.auditByKind['handoff_started'] === 1 &&
  facts.auditByKind['handoff_completed'] === undefined;

/**
 * The one request and the one operator claim-then-release, as the ordinary stack appends them.
 *
 * Each ownership step is audited twice — once by the ownership port inside its own transaction and
 * once, supplementary, by the operator use case after the port returned — so this tenant's aggregate is
 * three `handoff_started` and two `handoff_completed` events over exactly one transfer row.
 */
const requestAndOperatorAudits = (facts) =>
  facts.handoffAudits.requestOnly === 1 &&
  facts.handoffAudits.transactionalClaim === 1 &&
  facts.handoffAudits.supplementaryClaim === 1 &&
  facts.handoffAudits.transactionalRelease === 1 &&
  facts.handoffAudits.supplementaryRelease === 1 &&
  facts.handoffAudits.unclassified === 0 &&
  facts.handoffAudits.unlinked === 0 &&
  facts.handoffAudits.offCase === 0 &&
  facts.auditByKind['handoff_started'] === 3 &&
  facts.auditByKind['handoff_completed'] === 2;

/**
 * `--text-first`: the customer asks for a person, the continuation pass is genuinely unavailable once and
 * then publishes the fixed sentence, and a fresh direct replay and an ordinary operator session follow.
 */
async function textFirstJourney(application, ledger) {
  HELD_REPLY_TEXT = HANDOFF_REQUESTED_REPLY;
  const verified = await verifiedCase(application, ledger, { textChoice: 'handoff' });
  if (verified === null) return;
  const { conversationId, challenge } = verified;

  const before = await readApplicationFacts(application.url, challenge, conversationId);
  check(
    'the verified case holds the adviser request and one queued continuation, and no transfer yet',
    JSON.stringify(before.members.map((member) => `${member.sequence}:${member.role}:${member.provenance}`)) ===
      JSON.stringify(['1:customer:receipt_linked_inbound', '2:assistant:issued_prompt']) &&
      before.continuations.length === 1 &&
      before.continuations[0].state === 'queued' &&
      before.handoffs.length === 0 &&
      before.case?.status === 'open' &&
      noHandoffAudits(before),
    handoffFacts(before),
  );

  // 1. The audit dependency is genuinely unavailable for exactly one pass: the queue item this pass would
  // write must not commit, and the continuation has to stay exactly where it was.
  const unavailable = await withAuditWriteUnavailable(application.url, async () =>
    runReadRole('--maintain', application.url, ledger.url, UNAVAILABLE_CLOCK, {
      conversationId,
      heldModel: 'assistant',
    }),
  );
  check(
    'with the audit dependency unavailable the pass published nothing and paused the held turn',
    unavailable.ok &&
      unavailable.maintenance?.proof?.scanned === 1 &&
      unavailable.maintenance.proof.replied === 0 &&
      unavailable.maintenance.proof.withheld === 0 &&
      unavailable.maintenance.proof.paused === 1,
    unavailable.output,
  );

  const afterFailure = await readApplicationFacts(application.url, challenge, conversationId);
  check(
    'the unavailable pass rolled back its queue item, its audit event and the case transition',
    afterFailure.handoffs.length === 0 &&
      noHandoffAudits(afterFailure) &&
      afterFailure.case?.status === 'open' &&
      afterFailure.case?.ownerKind === 'automation' &&
      afterFailure.replyDigestPresent === false &&
      afterFailure.members.length === 2 &&
      afterFailure.continuations.length === 1 &&
      afterFailure.continuations[0].state === 'queued',
    handoffFacts(afterFailure),
  );

  // 2. The same pass, with the dependency available again: the queue item, its audit event and the
  // awaiting_operator status commit beside the app's own fixed sentence about that row.
  const maintained = runReadRole('--maintain', application.url, ledger.url, REQUESTED_CLOCK, {
    conversationId,
    heldModel: 'assistant',
  });
  check(
    'the repeated pass replies when the dependency is available: one guarded reply, nothing paused or withheld',
    maintained.ok &&
      maintained.heldView?.heldModel === 'assistant' &&
      maintained.maintenance?.errors === 0 &&
      maintained.maintenance.proof?.scanned === 1 &&
      maintained.maintenance.proof.replied === 1 &&
      maintained.maintenance.proof.withheld === 0 &&
      maintained.maintenance.proof.paused === 0 &&
      maintained.maintenance.booking?.operations === 0 &&
      maintained.maintenance.booking?.bookings === 0,
    maintained.output,
  );

  const requested = await readApplicationFacts(application.url, challenge, conversationId);
  check(
    'the text-triggered request is one requested queue item, its one request audit and the awaiting_operator case',
    requested.handoffs.length === 1 &&
      requested.handoffs[0].status === 'requested' &&
      requested.handoffs[0].reason === 'customer_request' &&
      requested.handoffs[0].requestedByKind === 'customer' &&
      requested.handoffs[0].accepted === false &&
      requested.handoffs[0].completed === false &&
      requested.case?.status === 'awaiting_operator' &&
      requested.case?.ownerKind === 'automation' &&
      requested.case?.automationPaused === false &&
      onlyRequestAudit(requested),
    handoffFacts(requested),
  );
  check(
    'the published reply is the product\'s own fixed sentence, one assistant turn answering the held request',
    JSON.stringify(requested.members.map((member) => `${member.sequence}:${member.role}:${member.provenance}`)) ===
      JSON.stringify([
        '1:customer:receipt_linked_inbound',
        '2:assistant:issued_prompt',
        '3:assistant:model_reply',
      ]) &&
      requested.reply?.textIsExpected === true &&
      requested.reply.direction === 'outbound' &&
      requested.reply.createdAt === REQUESTED_CLOCK &&
      requested.reply.inReplyToMemberDigest === requested.customerDigest &&
      requested.continuations.length === 1 &&
      requested.continuations[0].state === 'completed' &&
      requested.completions.length === 1 &&
      requested.heldLinks === 0 &&
      requested.openTurns === 0,
    handoffFacts(requested),
  );
  check(
    'the request wrote no operation, no proposal, no booking binding and no quarantine',
    requested.operations === 0 &&
      requested.proposals === 0 &&
      requested.quoteBindings === 0 &&
      requested.caseQuarantines === 0 &&
      JSON.stringify(requested.verdicts) === JSON.stringify(['verified']) &&
      requested.withheldEvents === 0,
    handoffFacts(requested),
  );

  const state = runReadRole('--state', application.url, ledger.url, HANDOFF_REPLAY_CLOCK, {
    conversationId,
    phase: 'handoff-requested',
    textChoice: 'handoff',
  });
  check(
    'the attached State reports the persisted handoff status of the verified case',
    state.ok &&
      state.report?.state?.ok === true &&
      state.report.state.access === 'verified' &&
      state.report.state.handoffPresent === true &&
      state.report.state.handoffStatus === 'requested',
    state.output,
  );

  // 3. A fresh process replays the same request directly: the row the text wrote answers it, unchanged.
  const replay = runHandoff(application.url, ledger.url, HANDOFF_REPLAY_CLOCK, {
    conversationId,
    phase: 'text-first-replay',
    textChoice: 'handoff',
  });
  check(
    'a fresh direct request replays the request the text already queued',
    replay.ok &&
      replay.handoff?.request?.ok === true &&
      replay.handoff.request.kind === 'handoff' &&
      replay.handoff.request.status === 200 &&
      replay.handoff.request.handoffStatus === 'requested',
    replay.output,
  );
  const afterReplay = await readApplicationFacts(application.url, challenge, conversationId);
  check(
    'the replay wrote no second queue item and no second request audit',
    afterReplay.handoffs.length === 1 && onlyRequestAudit(afterReplay),
    handoffFacts(afterReplay),
  );

  // 4. The ordinary operator: a fresh process, the deployment's own operator session and DI use case.
  const operator = runOperator(application.url, ledger.url, OPERATOR_CLOCK);
  check(
    'an ordinary operator session discovers exactly the one waiting case and its requested item',
    operator.ok &&
      operator.operator?.session === 'authenticated' &&
      operator.operator.discovered === 1 &&
      operator.operator.handoffStatus === 'requested' &&
      operator.operator.ownerKind === 'automation',
    operator.output,
  );
  check(
    'that session claims the case at version two, which accepts exactly that queue item',
    operator.operator?.claim?.ok === true &&
      operator.operator.claim.ownerKind === 'operator' &&
      operator.operator.claim.claimVersion === 2 &&
      operator.operator.claim.handoffStatus === 'accepted',
    operator.output,
  );
  check(
    'the claimed case reads back as the operator\'s own, still the same open case',
    operator.operator?.read?.ok === true &&
      operator.operator.read.status === 'awaiting_operator' &&
      operator.operator.read.ownerKind === 'operator' &&
      operator.operator.read.handoffStatus === 'accepted',
    operator.output,
  );
  check(
    'the same session releases it at version three: automation owns the case and that answer names no active transfer',
    operator.operator?.release?.ok === true &&
      operator.operator.release.ownerKind === 'automation' &&
      operator.operator.release.claimVersion === 3 &&
      operator.operator.release.handoffStatus === null,
    operator.output,
  );

  const afterOperator = await readApplicationFacts(application.url, challenge, conversationId);
  check(
    'the claim and the release are each audited twice beside the request, on the one transfer row that is now completed',
    afterOperator.handoffs.length === 1 &&
      afterOperator.handoffs[0].status === 'completed' &&
      afterOperator.handoffs[0].accepted === true &&
      afterOperator.handoffs[0].completed === true &&
      requestAndOperatorAudits(afterOperator) &&
      afterOperator.case?.status === 'awaiting_operator' &&
      afterOperator.case?.ownerKind === 'automation' &&
      afterOperator.operations === 0 &&
      afterOperator.proposals === 0,
    handoffFacts(afterOperator),
  );

  // 5. The terminal answer on the still-open case: the ended transfer is never re-queued.
  const ended = runHandoff(application.url, ledger.url, TERMINAL_CLOCK, {
    conversationId,
    phase: 'text-first-terminal',
    textChoice: 'handoff',
  });
  check(
    'a later direct request is refused `409 handoff_closed` and writes no second transfer',
    ended.ok &&
      ended.handoff?.request?.ok === false &&
      ended.handoff.request.status === 409 &&
      ended.handoff.request.code === 'handoff_closed',
    ended.output,
  );
  const final = await readApplicationFacts(application.url, challenge, conversationId);
  check(
    'the terminal refusal changed nothing: one completed transfer, the same five appends, three turns',
    final.handoffs.length === 1 &&
      final.handoffs[0].status === 'completed' &&
      requestAndOperatorAudits(final) &&
      final.members.length === 3 &&
      final.case?.status === 'awaiting_operator',
    handoffFacts(final),
  );
}

/**
 * `--explicit-first`: the direct request comes first — made once with its audit dependency genuinely
 * unavailable, then on the ordinary retry — an ordinary operator session accepts and releases it after a
 * restart, and the still-queued held turn then publishes the ended request's own fixed sentence.
 */
async function explicitFirstJourney(application, ledger) {
  HELD_REPLY_TEXT = HANDOFF_ENDED_REPLY;
  const verified = await verifiedCase(application, ledger, { textChoice: 'handoff' });
  if (verified === null) return;
  const { conversationId, challenge } = verified;

  // The audit dependency is genuinely unavailable for exactly one direct request: the queue item, its
  // audit event and the case status all belong to that one transaction, so the refusal has to leave
  // nothing behind and the ordinary retry is what commits.
  const unavailable = await withAuditWriteUnavailable(application.url, async () =>
    runHandoff(application.url, ledger.url, UNAVAILABLE_CLOCK, {
      conversationId,
      phase: 'explicit-first-unavailable',
    }),
  );
  check(
    'with the audit dependency unavailable a direct request is one bounded 503 and writes nothing',
    unavailable.ok &&
      unavailable.handoff?.request?.ok === false &&
      unavailable.handoff.request.status === 503 &&
      unavailable.handoff.request.code === 'temporarily_unavailable',
    unavailable.output,
  );
  const afterUnavailable = await readApplicationFacts(application.url, challenge, conversationId);
  check(
    'the unavailable request rolled back its queue item, its transfer audit and the case transition',
    afterUnavailable.handoffs.length === 0 &&
      noHandoffAudits(afterUnavailable) &&
      afterUnavailable.case?.status === 'open' &&
      afterUnavailable.case?.ownerKind === 'automation' &&
      afterUnavailable.replyDigestPresent === false &&
      afterUnavailable.members.length === 2 &&
      afterUnavailable.continuations.length === 1 &&
      afterUnavailable.continuations[0].state === 'queued',
    handoffFacts(afterUnavailable),
  );

  const direct = runHandoff(application.url, ledger.url, REQUESTED_CLOCK, {
    conversationId,
    phase: 'explicit-first-direct',
  });
  check(
    'a direct request on the verified case queues one handoff at its persisted status',
    direct.ok &&
      direct.handoff?.request?.ok === true &&
      direct.handoff.request.kind === 'handoff' &&
      direct.handoff.request.status === 200 &&
      direct.handoff.request.handoffStatus === 'requested',
    direct.output,
  );
  const requested = await readApplicationFacts(application.url, challenge, conversationId);
  check(
    'the retried request wrote one requested queue item and its one request audit, and published nothing',
    requested.handoffs.length === 1 &&
      requested.handoffs[0].status === 'requested' &&
      requested.handoffs[0].requestedByKind === 'customer' &&
      requested.case?.status === 'awaiting_operator' &&
      requested.case?.ownerKind === 'automation' &&
      onlyRequestAudit(requested) &&
      requested.members.length === 2 &&
      requested.replyDigestPresent === false &&
      requested.continuations.length === 1 &&
      requested.continuations[0].state === 'queued',
    handoffFacts(requested),
  );

  // The restart: a new process composes the ordinary module again and claims, reads and releases.
  const operator = runOperator(application.url, ledger.url, OPERATOR_CLOCK);
  check(
    'after the restart an ordinary operator session discovers the one waiting case',
    operator.ok &&
      operator.operator?.session === 'authenticated' &&
      operator.operator.discovered === 1 &&
      operator.operator.ownerKind === 'automation',
    operator.output,
  );
  check(
    'it claims the case at version two and accepts that queue item, reads it as its own, then releases it at version three',
    operator.operator?.claim?.ok === true &&
      operator.operator.claim.ownerKind === 'operator' &&
      operator.operator.claim.claimVersion === 2 &&
      operator.operator.claim.handoffStatus === 'accepted' &&
      operator.operator.read?.ok === true &&
      operator.operator.read.ownerKind === 'operator' &&
      operator.operator.read.handoffStatus === 'accepted' &&
      operator.operator.release?.ok === true &&
      operator.operator.release.ownerKind === 'automation' &&
      operator.operator.release.claimVersion === 3 &&
      operator.operator.release.handoffStatus === null,
    operator.output,
  );
  const afterOperator = await readApplicationFacts(application.url, challenge, conversationId);
  check(
    'the release completed the one transfer on a still-open case, audited twice for the claim and twice for the release',
    afterOperator.handoffs.length === 1 &&
      afterOperator.handoffs[0].status === 'completed' &&
      afterOperator.handoffs[0].completed === true &&
      requestAndOperatorAudits(afterOperator) &&
      afterOperator.case?.status === 'awaiting_operator' &&
      afterOperator.case?.ownerKind === 'automation' &&
      afterOperator.operations === 0 &&
      afterOperator.proposals === 0,
    handoffFacts(afterOperator),
  );

  // The still-queued held turn, through the real assistant: the ended request's own fixed sentence.
  const continued = runReadRole('--maintain', application.url, ledger.url, ENDED_CLOCK, {
    conversationId,
    heldModel: 'assistant',
  });
  check(
    'the held turn continues through the real assistant and publishes one guarded reply, nothing paused',
    continued.ok &&
      continued.heldView?.heldModel === 'assistant' &&
      continued.maintenance?.errors === 0 &&
      continued.maintenance.proof?.scanned === 1 &&
      continued.maintenance.proof.replied === 1 &&
      continued.maintenance.proof.withheld === 0 &&
      continued.maintenance.proof.paused === 0 &&
      continued.maintenance.booking?.operations === 0,
    continued.output,
  );

  const terminal = await readApplicationFacts(application.url, challenge, conversationId);
  check(
    'the continuation published the ended request\'s fixed terminal sentence and queued no second transfer',
    terminal.reply?.textIsExpected === true &&
      terminal.reply.createdAt === ENDED_CLOCK &&
      terminal.reply.inReplyToMemberDigest === terminal.customerDigest &&
      terminal.members.length === 3 &&
      terminal.handoffs.length === 1 &&
      terminal.handoffs[0].status === 'completed' &&
      terminal.case?.status === 'awaiting_operator' &&
      terminal.continuations.length === 1 &&
      terminal.continuations[0].state === 'completed' &&
      terminal.heldLinks === 0 &&
      terminal.openTurns === 0 &&
      terminal.operations === 0 &&
      terminal.proposals === 0,
    JSON.stringify({ reply: terminal.reply, facts: handoffFacts(terminal) }),
  );

  const state = runReadRole('--state', application.url, ledger.url, TERMINAL_CLOCK, {
    conversationId,
    phase: 'explicit-first-terminal',
  });
  check(
    'the State of the still-open case reports the completed handoff',
    state.ok &&
      state.report?.state?.ok === true &&
      state.report.state.access === 'verified' &&
      state.report.state.handoffPresent === true &&
      state.report.state.handoffStatus === 'completed',
    state.output,
  );

  const ended = runHandoff(application.url, ledger.url, ENDED_CLOCK, {
    conversationId,
    phase: 'explicit-first-terminal-replay',
  });
  check(
    'a later direct request answers `409 handoff_closed` and writes no second transfer',
    ended.ok &&
      ended.handoff?.request?.ok === false &&
      ended.handoff.request.status === 409 &&
      ended.handoff.request.code === 'handoff_closed',
    ended.output,
  );
  const final = await readApplicationFacts(application.url, challenge, conversationId);
  check(
    'the refusal changed nothing: one completed transfer, the same five appends, three turns, no operation',
    final.handoffs.length === 1 &&
      requestAndOperatorAudits(final) &&
      final.members.length === 3 &&
      final.operations === 0 &&
      final.proposals === 0,
    handoffFacts(final),
  );
}

// ------------------------------------------------------------------------------ the membership lane

/**
 * One walked page held against the committed slice it must be.
 *
 * Membership and order are compared through the page's own per-member digests, the page's single
 * identity digest and its single instants digest, and the roles through the projection's own enum —
 * the same three facts the independent readback reports for the same rows, so a page that reordered,
 * repeated, dropped or re-stamped a member cannot match its slice.
 */
function pageMatchesSlice(page, slice) {
  return (
    page?.ok === true &&
    page.count === slice.length &&
    JSON.stringify(page.memberDigests) === JSON.stringify(slice.map((member) => member.messageDigest)) &&
    page.idDigest === digest(slice.map((member) => member.messageId).join(':')) &&
    page.createdAtDigest === digest(slice.map((member) => member.createdAt).join(':')) &&
    JSON.stringify(page.roles) === JSON.stringify(slice.map((member) => member.role))
  );
}

/**
 * The opt-in membership lane: one already authorized case, `237+` committed members, `37`-member pages.
 *
 * The order is the lane's whole point: the case is authorized first through the ordinary children, the
 * members are committed second through the existing writers, and only then is the first page asked, so
 * the high water its cursor captures is a real committed order and not a number this driver chose. The
 * append after that page is what makes the comparison mean something — the same walk must exclude it
 * *and* the complete walk must equal an independent readback of the rows below it — and the fresh walk
 * afterwards is what shows the repository's later publication is visible to a walk that starts after it.
 *
 * Nothing here probes a foreign identity, tampers with a cursor, replays a paused step or runs an
 * adversarial flow: every request is the same trusted local customer's, every member is written by a
 * production writer, and the only facts compared are identities, order, roles, instants and counts.
 */
async function membershipWalkJourney(application, ledger) {
  // 1. The ordinary admission and the case's own authority: the same trusted local customer, the same
  // proof scope and the same fixture children the read journey spawns, at the same instants.
  const admission = runAdmission(application.url);
  check('the trusted smoke admitted one conversation with the proof scope', admission.ok, admission.output);
  if (!admission.ok) return;
  const conversationId = admission.conversationId;
  if (conversationId === null) {
    check('the admitted conversation is named', false, 'the smoke printed no synthetic C');
    return;
  }
  console.log(`synthetic C=${conversationId}`);

  const prepared = runIssuanceRole('--prepare', application.url, ledger.url, PREPARE_CLOCK);
  const issued = runIssuanceRole('--issue', application.url, ledger.url, ISSUE_CLOCK);
  const matched = runProofRole('--submit', application.url, ledger.url, MATCH_CLOCK, {
    submissionId: SUBMISSION_MATCH,
  });
  const completed = runProofRole('--complete', application.url, ledger.url, COMPLETE_CLOCK, {
    submissionId: SUBMISSION_MATCH,
  });
  check(
    'the ordinary issuance and proof settled one activated challenge and its verified completion for the case',
    prepared.ok &&
      prepared.report?.work?.prepared === 1 &&
      issued.ok &&
      (issued.report?.issuance?.activated ?? 0) >= 1 &&
      matched.ok &&
      matched.report?.outcome === 'verified' &&
      completed.ok &&
      completed.report?.kind === 'completed',
    `${prepared.output} | ${issued.output} | ${matched.output} | ${completed.output}`,
  );
  if (!completed.ok) return;

  const authorized = runReadRole('--state', application.url, ledger.url, MEMBERSHIP_WALK_CLOCKS[0], {
    conversationId,
    phase: 'membership-authorized',
  });
  check(
    'the case is already authorized before anything is seeded: its attached State is verified and its page is the two committed turns',
    authorized.ok &&
      authorized.report?.state?.ok === true &&
      authorized.report.state.access === 'verified' &&
      authorized.report.state.verificationState === 'verified' &&
      authorized.report.page?.ok === true &&
      authorized.report.page.count === 2,
    authorized.output,
  );
  if (authorized.report?.state?.access !== 'verified') return;

  // 2. The members themselves: one seed child, one tied instant, the repository's own committed order.
  const seeded = runSeed(application.url, ledger.url, MEMBERSHIP_TIED_CLOCK, {
    conversationId,
    seedCount: MEMBERSHIP_SEEDED_MEMBERS,
    seedLabel: 'seed',
    phase: 'membership-seed',
  });
  const committedBeforeWalk = 2 + MEMBERSHIP_SEEDED_MEMBERS;
  check(
    'the membership repository stamped every seeded member in committed order, at one stored instant, and advanced the high water once per member',
    seeded.ok &&
      seeded.report?.stamped === MEMBERSHIP_SEEDED_MEMBERS &&
      seeded.report.alreadyStamped === 0 &&
      Object.keys(seeded.report.refusals ?? {}).length === 0 &&
      seeded.report.firstSequence === 3 &&
      seeded.report.lastSequence === committedBeforeWalk &&
      seeded.report.watermark === committedBeforeWalk &&
      seeded.report.storedAt === MEMBERSHIP_TIED_CLOCK &&
      seeded.report.tiedMembers === MEMBERSHIP_SEEDED_MEMBERS,
    seeded.output,
  );
  if (!seeded.ok) return;

  // 3. The first page of the walk, and the high water its own cursor carries.
  const first = runReadRole('--page', application.url, ledger.url, MEMBERSHIP_WALK_CLOCKS[0], {
    conversationId,
    limit: MEMBERSHIP_PAGE,
  });
  const cursor = first.report?.page?.nextCursor ?? null;
  check(
    'the first page is 37 projected members and hands out a cursor that captured the committed high water',
    first.ok &&
      first.report?.page?.ok === true &&
      first.report.page.count === MEMBERSHIP_PAGE &&
      first.report.requestedLimit === MEMBERSHIP_PAGE &&
      first.report.page.memberDigests.length === MEMBERSHIP_PAGE &&
      first.report.page.roles.every((role) => role === 'customer' || role === 'assistant') &&
      typeof cursor === 'string',
    first.output,
  );
  if (cursor === null) return;
  const pages = [first.report.page];

  // 4. One further valid fixture member, published above the high water that cursor captured.
  const appended = runSeed(application.url, ledger.url, MEMBERSHIP_APPEND_CLOCK, {
    conversationId,
    seedCount: 1,
    seedLabel: 'later',
    phase: 'membership-append',
  });
  const committedAfterAppend = committedBeforeWalk + 1;
  check(
    'one further repository-valid member took the next committed position above the captured high water',
    appended.ok &&
      appended.report?.stamped === 1 &&
      appended.report.firstSequence === committedAfterAppend &&
      appended.report.watermark === committedAfterAppend &&
      appended.report.storedAt === MEMBERSHIP_APPEND_CLOCK &&
      appended.report.tiedMembers === 1,
    appended.output,
  );
  if (!appended.ok) return;

  // 5. The same cursor continued to the end of its walk: every later page inherits the size the walk
  // was started with, and the walk stops at the null cursor.
  let next = cursor;
  for (let index = 1; index < MEMBERSHIP_WALK_CLOCKS.length && next !== null; index += 1) {
    const page = runReadRole('--page', application.url, ledger.url, MEMBERSHIP_WALK_CLOCKS[index], {
      conversationId,
      cursor: next,
    });
    if (page.ok !== true || page.report?.page?.ok !== true) {
      check('every continuation of the walk is a projected page of this case', false, page.output);
      return;
    }
    check(
      `continuation ${index} inherits the walk's own 37-member size`,
      page.report.requestedLimit === null && page.report.page.count <= MEMBERSHIP_PAGE,
      page.output,
    );
    pages.push(page.report.page);
    next = page.report.page.nextCursor;
  }
  const walked = pages.flatMap((page) => page.memberDigests ?? []);
  check(
    'the walk reaches its own end at a null cursor, having handed out no further position',
    next === null && pages.length === MEMBERSHIP_WALK_CLOCKS.length && walked.length === committedBeforeWalk,
    JSON.stringify({ pages: pages.length, members: walked.length, ended: next === null }),
  );

  // 6. The independent readback of the same rows, and the complete walk held against it.
  const committed = await readMembership(application.url, conversationId);
  const belowWater = committed.members.slice(0, committedBeforeWalk);
  const laterMember = committed.members[committedBeforeWalk] ?? null;
  const pageSlices = [];
  for (let offset = 0; offset < walked.length; offset += MEMBERSHIP_PAGE) {
    pageSlices.push(belowWater.slice(offset, offset + MEMBERSHIP_PAGE));
  }
  check(
    'the complete walk is the committed membership of this conversation, in committed order, page by page',
    committed.counter === committedAfterAppend &&
      committed.members.length === committedAfterAppend &&
      belowWater.length === walked.length &&
      pageSlices.length === pages.length &&
      pages.every((page, index) => pageMatchesSlice(page, pageSlices[index])),
    JSON.stringify({
      counter: committed.counter,
      committed: committed.members.length,
      walked: walked.length,
      pagesMatched: pages.map((page, index) => pageMatchesSlice(page, pageSlices[index])),
    }),
  );
  check(
    'no member is reported twice and no page widens a role beyond the two proven ones this case holds',
    new Set(walked).size === walked.length &&
      walked.length === committedBeforeWalk &&
      belowWater.every((member) => member.role === 'customer' || member.role === 'assistant') &&
      belowWater.every((member, index) => member.sequence === index + 1) &&
      pages.every((page) => page.count === page.roles.length && page.roles.every((role) =>
        role === 'customer' || role === 'assistant')),
    JSON.stringify({ unique: new Set(walked).size, walked: walked.length }),
  );
  check(
    'the seeded window is one tied instant and the later member is a later one, so the order is the committed sequence and not a timestamp',
    belowWater.filter((member) => member.sequence > 2).every((member) => member.createdAt === MEMBERSHIP_TIED_CLOCK) &&
      belowWater.filter((member) => member.sequence > 2).length === MEMBERSHIP_SEEDED_MEMBERS &&
      laterMember !== null &&
      laterMember.createdAt === MEMBERSHIP_APPEND_CLOCK &&
      laterMember.sequence === committedAfterAppend &&
      laterMember.provenance === 'model_reply' &&
      laterMember.role === 'assistant',
    JSON.stringify({ later: laterMember, tied: MEMBERSHIP_TIED_CLOCK }),
  );

  // 7. A fresh walk started after that publication: its own first page captures the newer high water,
  // and the later member is what its walk ends on.
  const freshPages = [];
  let freshNext = null;
  for (let index = 0; index < MEMBERSHIP_FRESH_CLOCKS.length; index += 1) {
    const page = runReadRole('--page', application.url, ledger.url, MEMBERSHIP_FRESH_CLOCKS[index], {
      conversationId,
      ...(index === 0 ? { limit: MEMBERSHIP_PAGE } : { cursor: freshNext }),
    });
    if (page.ok !== true || page.report?.page?.ok !== true) {
      check('every page of the fresh walk is a projected page of this case', false, page.output);
      return;
    }
    freshPages.push(page.report.page);
    freshNext = page.report.page.nextCursor;
    if (freshNext === null) break;
  }
  const freshWalked = freshPages.flatMap((page) => page.memberDigests ?? []);
  check(
    'a fresh first-page walk after the publication sees the later member: it is the walk\'s last member and its total is one more',
    freshNext === null &&
      freshWalked.length === committedAfterAppend &&
      committed.members.length === committedAfterAppend &&
      freshWalked.slice(0, walked.length).join(':') === walked.join(':') &&
      freshWalked[freshWalked.length - 1] === laterMember?.messageDigest &&
      freshPages[0].count === MEMBERSHIP_PAGE,
    JSON.stringify({ fresh: freshWalked.length, later: laterMember?.messageDigest ?? null }),
  );

  note(
    'this lane claims the membership half of the group only: one trusted local customer, one already authorized case, 236 repository-stamped members at one tied instant and one later member, walked in 37-member pages against an independent readback',
    'no foreign-identity probe, no cursor tampering, no concurrent insert, no crossed or tampered cursor matrix, no paused step replayed and no separate projection outage: the group stays partial',
  );
}

// ------------------------------------------------------------------------------------- main

async function main() {
  const application = checkedDsn('DATABASE_URL');
  const ledger = checkedDsn('CONVERSATIONS_FIXTURE_LEDGER_DSN');
  distinctStores(application, ledger);
  // The read journey drafts with its in-process model, or through the real assistant in `--assistant`.
  const heldModel = MODE === '--assistant' ? 'assistant' : 'model';
  if (heldModel === 'assistant') HELD_REPLY_TEXT = ASSISTANT_DECLINE_REPLY;

  console.log(
    `fixture read acceptance: posture=local_fixture company=${COMPANY_ID} endpoint=${ENDPOINT} clock=${ADMISSION_CLOCK} held=${heldModel}`,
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

  // 1b. The same authorized caller asks for a person before any case is bound: a request with no case
  // to prove is the contract's one `403`, and it has to leave no queue item, no audit and no case.
  const preCaseHandoff = runHandoff(application.url, ledger.url, ADMISSION_CLOCK, {
    conversationId,
    phase: 'pre-case-direct',
  });
  check(
    'before the first case is bound an authorized same-owner direct request is refused `403 verification_required`',
    preCaseHandoff.ok &&
      preCaseHandoff.handoff?.request?.ok === false &&
      preCaseHandoff.handoff.request.status === 403 &&
      preCaseHandoff.handoff.request.code === 'verification_required' &&
      preCaseHandoff.handoff.request.reason === 'case_unproven',
    preCaseHandoff.output,
  );
  const preCaseFacts = await readApplicationFacts(application.url, null, conversationId);
  check(
    'the refused pre-case request wrote no handoff, no transfer audit and no case',
    preCaseFacts.handoffs.length === 0 &&
      noHandoffAudits(preCaseFacts) &&
      preCaseFacts.case === null &&
      preCaseFacts.members.length === 0,
    handoffFacts(preCaseFacts),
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

  // The Page cannot disclose the two guarded turns it holds, so they are read as rows: this driver's
  // own connection, the committed membership index at this instant, no authorized read. The same
  // authorized caller's direct request is refused on the same ground, and must change nothing either.
  const beforeProofHandoff = runHandoff(application.url, ledger.url, BEFORE_PROOF_CLOCK, {
    conversationId,
    phase: 'before-proof-direct',
  });
  check(
    'before any proof an authorized same-owner direct request is refused `403 verification_required`',
    beforeProofHandoff.ok &&
      beforeProofHandoff.handoff?.request?.ok === false &&
      beforeProofHandoff.handoff.request.status === 403 &&
      beforeProofHandoff.handoff.request.code === 'verification_required' &&
      beforeProofHandoff.handoff.request.reason === 'case_unproven',
    beforeProofHandoff.output,
  );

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
  check(
    'the refused direct request left no handoff, no transfer audit and no case movement',
    beforeProofFacts.handoffs.length === 0 &&
      noHandoffAudits(beforeProofFacts) &&
      beforeProofFacts.case?.status === 'open' &&
      beforeProofFacts.case?.ownerKind === 'automation',
    handoffFacts(beforeProofFacts),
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
    heldModel,
  });
  const heldView = maintained.heldView;
  if (heldModel === 'assistant') {
    check(
      'the maintenance pass drafted through the real signed loopback assistant and called no in-process model',
      maintained.ok && heldView?.calls === 0 && heldView?.heldModel === 'assistant',
      maintained.output,
    );
  } else check(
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
      maintained.maintenance?.errors === 0 &&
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
        // The trusted name of the model that drafted the reply, so this page child compares the stored
        // text against the sentence that model was configured to write.
        heldModel,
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
    'the SQL Seek demonstration over >200 synthetic members is not made by this default journey: every member here is written by a trusted stamp-backed writer (the case bind, the issued prompt and the model reply), each of which needs a real admitted turn, and this run seeds no visibility row of its own',
    'the opt-in `--membership` lane is where a 237+ membership is committed through the transcript membership repository and walked in 37-member pages; it runs on its own fresh pair and changes nothing of this journey',
  );
}

/**
 * `--publication-interruption`: the held turn's publication stopped inside its own model port.
 *
 * The ordinary admission, preparation, issuance, matching proof and completion settle one verified case
 * whose continuation is queued, whose slot is held and whose transcript is the two committed turns. One
 * compiled maintenance child then composes the same foundation with this file's own in-process held
 * reply and stops at `WORKER_PUBLICATION_SEAM=before-draft`: its one model dispatch is recorded, its
 * fixed marker is written and the process leaves before a draft exists, which is outside the
 * publication transaction by construction and needs no signal from this driver.
 *
 * Around that stop the parent reads the application's own rows and the provider's own ledger on its own
 * connections, before and after, and compares bounded facts: the same queued continuation, the same
 * held slot, no reply, the same receipt, the same one verdict, completion, identity audit and provider
 * effect. A fresh normal child then publishes the one guarded reply and releases exactly that slot, and
 * one repeated pass afterwards changes no identity, invocation or effect.
 *
 * Because this lane's claim is about the receipt and the slot themselves and not just about their
 * presence, the read beside the reduced facts is a narrow snapshot of the exact rows: the accepted
 * receipt with its caller `M`, its server message identity, its acceptance instant and the
 * checkpoint/decision it bound; the one turn that holds the slot with its owner and its `reservedAt`;
 * and the continuation, completion, proof-scope and issuance-intent identities behind that turn, plus
 * the provider's own issue and check counts. Every identifier in that snapshot is a digest, so the
 * before and after reads are compared exactly and nothing is printed. The interrupted child alone is
 * given a bounded wait, and a wait that expires is reported as such rather than read back as an exit.
 *
 * This is a service-port interruption on a local model port. It is not a mounted HTTP lane and it makes
 * no claim about a stop inside a database transaction.
 */
async function publicationInterruptionJourney(application, ledger) {
  const verified = await verifiedCase(application, ledger, { textChoice: 'standard' });
  if (verified === null) return;
  const { conversationId, challenge } = verified;

  const members = (facts) =>
    JSON.stringify(facts.members.map((member) => `${member.sequence}:${member.role}:${member.provenance}`));
  /** The bounded facts one read states about the queued continuation and the held slot. */
  const held = (facts) =>
    `${facts.continuations.length} continuation(s) state=${facts.continuations[0]?.state ?? 'none'}`
    + ` openTurns=${facts.openTurns} reply=${facts.replyDigestPresent}`;
  /** How many final replies the transcript holds: the normal pass drafts one, every later pass none. */
  const replies = (facts) => facts.members.filter((member) => member.provenance === 'model_reply').length;
  /** The bounded facts one snapshot states: shapes and counts, never an identifier. */
  const snapshotOf = (state) =>
    state === null
      ? 'observation_unavailable'
      : `receipts=${state.receipts.length} turns=${state.turns.length}`
        + ` scopes=${state.scopes.length} intents=${state.intents.length}`
        + ` continuations=${state.continuations.length} completions=${state.completions.length}`
        + ` slots=${state.slots.join('|') || 'none'} heldLinks=${state.heldLinks}`;
  /** Whether the provider's own ledger is still exactly one entry and one realized match. */
  const oneCheck = (counts) =>
    counts !== null
    && counts.invocations === 1
    && counts.results === 1
    && JSON.stringify(counts.outcomes) === JSON.stringify(['matched']);
  /**
   * The facts of one snapshot the interruption and every later pass must leave exactly as they found
   * them: the receipt, the turn that holds the slot, the challenge and intent identities, the
   * continuation's own state and the completion's.
   *
   * A pass's own scheduling counters are deliberately not part of it — the intent generation, the
   * continuation's `dueAt` and `attemptCount` are what a scan may move while it works, and reading a
   * move of those as a moved identity would make this lane assert something the claim never says.
   */
  const stable = (state) =>
    state === null
      ? null
      : JSON.stringify({
          receipts: state.receipts,
          turns: state.turns,
          scopes: state.scopes,
          intents: state.intents.map((intent) => ({
            verificationDigest: intent.verificationDigest,
            aliasDigest: intent.aliasDigest,
            issueKeyDigest: intent.issueKeyDigest,
            ownerDigest: intent.ownerDigest,
            state: intent.state,
            activatedAt: intent.activatedAt,
            promptedAt: intent.promptedAt,
          })),
          continuations: state.continuations.map((continuation) => ({
            ownerDigest: continuation.ownerDigest,
            aliasDigest: continuation.aliasDigest,
            state: continuation.state,
            queuedAt: continuation.queuedAt,
            completedAt: continuation.completedAt,
            retiredAt: continuation.retiredAt,
          })),
          completions: state.completions,
          verdicts: state.verdicts,
          slots: state.slots,
          heldLinks: state.heldLinks,
        });
  /** Whether the provider realized exactly one issue under exactly one key for this tenant. */
  const oneIssue = (counts) =>
    counts !== null && counts.acceptances === 1 && counts.keys === 1 && counts.invocations >= 1;

  const before = await readApplicationFacts(application.url, challenge, conversationId);
  const ledgerBefore = await readProviderLedger(ledger.url, challenge);
  const issuanceBefore = await readProviderIssuanceCounts(ledger.url);
  const snapshotBefore = await readPublicationSnapshot(application.url, conversationId, challenge);
  check(
    'the verified case holds one queued continuation, the held slot and no final reply',
    members(before) === JSON.stringify(['1:customer:receipt_linked_inbound', '2:assistant:issued_prompt']) &&
      before.continuations.length === 1 &&
      before.continuations[0].state === 'queued' &&
      before.continuations[0].completedAt === null &&
      before.openTurns === 1 &&
      before.replyDigestPresent === false &&
      JSON.stringify(before.verdicts) === JSON.stringify(['verified']) &&
      before.completions.length === 1 &&
      before.identityVerifiedEvents === 1 &&
      oneCheck(ledgerBefore) &&
      oneIssue(issuanceBefore),
    held(before),
  );

  // The exact rows the interruption must not move: one accepted receipt, one turn owning the slot, and
  // the one challenge, intent and continuation of that held turn.
  check(
    'the held turn is one accepted receipt with its server message, instant, checkpoint and decision',
    snapshotBefore !== null &&
      snapshotBefore.receipts.length === 1 &&
      snapshotBefore.receipts[0].state === 'accepted' &&
      snapshotBefore.receipts[0].serverMessageDigest === before.customerDigest &&
      snapshotBefore.receipts[0].acceptedAt !== null &&
      Number.isInteger(snapshotBefore.receipts[0].admissionOrdinal) &&
      snapshotBefore.receipts[0].admissionOrdinal >= 1 &&
      snapshotBefore.receipts[0].checkpointDigest !== null &&
      snapshotBefore.receipts[0].decisionDigest !== null &&
      snapshotBefore.receipts[0].witnessPresent === true &&
      snapshotBefore.receipts[0].disposedAt === null &&
      snapshotBefore.turns.length === 1 &&
      snapshotBefore.turns[0].state === 'accepted' &&
      snapshotBefore.turns[0].ownerDigest === snapshotBefore.receipts[0].callerDigest &&
      snapshotBefore.turns[0].reservedAt !== null,
    snapshotOf(snapshotBefore),
  );

  check(
    'that held turn owns one proof scope, one issuance intent, one completion and one queued continuation',
    snapshotBefore !== null &&
      snapshotBefore.scopes.length === 1 &&
      snapshotBefore.scopes[0].verificationDigest === digest(challenge?.verificationId ?? '') &&
      snapshotBefore.scopes[0].aliasDigest === digest(challenge?.challengeAlias ?? '') &&
      snapshotBefore.intents.length === 1 &&
      snapshotBefore.intents[0].state === 'active' &&
      snapshotBefore.intents[0].verificationDigest === snapshotBefore.scopes[0].verificationDigest &&
      snapshotBefore.intents[0].issueKeyDigest === snapshotBefore.scopes[0].issueKeyDigest &&
      snapshotBefore.intents[0].ownerDigest === snapshotBefore.receipts[0].callerDigest &&
      snapshotBefore.completions.length === 1 &&
      snapshotBefore.completions[0].state === 'completed' &&
      typeof snapshotBefore.completions[0].completedAt === 'string' &&
      snapshotBefore.completions[0].verificationDigest === snapshotBefore.scopes[0].verificationDigest &&
      snapshotBefore.continuations.length === 1 &&
      snapshotBefore.continuations[0].state === 'queued' &&
      snapshotBefore.continuations[0].ownerDigest === snapshotBefore.receipts[0].callerDigest &&
      snapshotBefore.continuations[0].aliasDigest === snapshotBefore.scopes[0].aliasDigest &&
      snapshotBefore.continuations[0].completedAt === null &&
      snapshotBefore.continuations[0].retiredAt === null &&
      snapshotBefore.heldLinks === 1 &&
      snapshotBefore.verdicts.length === 1 &&
      snapshotBefore.verdicts[0].startsWith('verified:') &&
      JSON.stringify(snapshotBefore.slots) === JSON.stringify(['matched']),
    snapshotOf(snapshotBefore),
  );

  // 1. The interruption: one compiled maintenance child, stopped inside its own model port. It is the
  // one child of this file given a bounded wait, and the marker it leaves is held against the
  // conversation and the customer member this driver read on its own connection.
  const interrupted = runReadRole('--maintain', application.url, ledger.url, PUBLICATION_DISPATCH_CLOCK, {
    conversationId,
    heldModel: 'model',
    publicationSeam: 'before-draft',
    timeoutMs: PUBLICATION_DISPATCH_WAIT_MS,
  });
  check(
    'the interrupted pass stopped at its own model port after exactly one dispatch and before any draft',
    interrupted.timedOut === false &&
      interrupted.ok === true &&
      interrupted.dispatch?.seam === 'before-draft' &&
      interrupted.dispatch.calls === 1 &&
      interrupted.dispatch.view?.conversationMatches === true &&
      interrupted.dispatch.view?.conversationIdDigest === digest(conversationId) &&
      interrupted.dispatch.view?.messageIdDigest === before.customerDigest &&
      interrupted.dispatch.view?.textMatchesCustomer === true &&
      interrupted.dispatch.clock === PUBLICATION_DISPATCH_CLOCK &&
      interrupted.heldView === null &&
      interrupted.maintenance === null,
    interrupted.timedOut ? PUBLICATION_DISPATCH_TIMEOUT : interrupted.output,
  );

  const after = await readApplicationFacts(application.url, challenge, conversationId);
  const ledgerAfter = await readProviderLedger(ledger.url, challenge);
  const issuanceAfter = await readProviderIssuanceCounts(ledger.url);
  const snapshotAfter = await readPublicationSnapshot(application.url, conversationId, challenge);
  check(
    'the interruption changed nothing: the same receipt, turn, continuation, queued slot and proof',
    JSON.stringify(after.continuations) === JSON.stringify(before.continuations) &&
      after.openTurns === before.openTurns &&
      after.heldLinks === before.heldLinks &&
      after.replyDigestPresent === false &&
      members(after) === members(before) &&
      after.customerDigest === before.customerDigest &&
      after.promptDigest === before.promptDigest &&
      after.conversation?.admissionCounter === before.conversation?.admissionCounter &&
      after.conversation?.visibilityCounter === before.conversation?.visibilityCounter &&
      JSON.stringify(after.completions) === JSON.stringify(before.completions) &&
      JSON.stringify(after.verdicts) === JSON.stringify(before.verdicts) &&
      JSON.stringify(after.slots) === JSON.stringify(before.slots) &&
      JSON.stringify(after.slotSubmissionBindings) === JSON.stringify(before.slotSubmissionBindings) &&
      after.identityVerifiedEvents === 1 &&
      oneCheck(ledgerAfter) &&
      JSON.stringify(issuanceAfter) === JSON.stringify(issuanceBefore) &&
      oneIssue(issuanceAfter) &&
      stable(snapshotAfter) === stable(snapshotBefore) &&
      stable(snapshotAfter) !== null,
    held(after),
  );

  // 2. A fresh normal child publishes the one guarded reply and releases exactly that slot.
  const published = runReadRole('--maintain', application.url, ledger.url, HELD_REPLY_CLOCK, {
    conversationId,
    heldModel: 'model',
  });
  check(
    'a fresh normal pass publishes the one guarded reply and pauses or withholds nothing',
    published.ok === true &&
      published.timedOut === false &&
      published.maintenance?.heldModel === 'model' &&
      published.maintenance.errors === 0 &&
      published.maintenance.proof?.scanned === 1 &&
      published.maintenance.proof.replied === 1 &&
      published.maintenance.proof.withheld === 0 &&
      published.maintenance.proof.paused === 0 &&
      // The one draft this lane allows: the normal pass's own model port was asked exactly once.
      published.heldView?.calls === 1,
    published.output,
  );

  const publishedFacts = await readApplicationFacts(application.url, challenge, conversationId);
  const ledgerPublished = await readProviderLedger(ledger.url, challenge);
  const issuancePublished = await readProviderIssuanceCounts(ledger.url);
  const snapshotPublished = await readPublicationSnapshot(application.url, conversationId, challenge);
  check(
    'the published reply is the guarded held sentence answering that receipt, and the slot is released',
    publishedFacts.replyDigestPresent === true &&
      publishedFacts.reply?.textIsExpected === true &&
      publishedFacts.reply.direction === 'outbound' &&
      publishedFacts.reply.createdAt === HELD_REPLY_CLOCK &&
      publishedFacts.reply.inReplyToMemberDigest === publishedFacts.customerDigest &&
      members(publishedFacts) ===
        JSON.stringify([
          '1:customer:receipt_linked_inbound',
          '2:assistant:issued_prompt',
          '3:assistant:model_reply',
        ]) &&
      replies(publishedFacts) === 1 &&
      publishedFacts.continuations.length === 1 &&
      publishedFacts.continuations[0].state === 'completed' &&
      publishedFacts.continuations[0].completedAt !== null &&
      publishedFacts.openTurns === 0 &&
      publishedFacts.heldLinks === 0 &&
      JSON.stringify(publishedFacts.verdicts) === JSON.stringify(['verified']) &&
      publishedFacts.completions.length === 1 &&
      oneCheck(ledgerPublished) &&
      oneIssue(issuancePublished),
    held(publishedFacts),
  );

  // The receipt survives publication unchanged and the slot it held is gone; publishing issued nothing,
  // so the provider's own issue and check counts are where the interrupted pass left them.
  check(
    'publication retained that exact receipt and released its slot without a second issue',
    snapshotPublished !== null &&
      JSON.stringify(snapshotPublished.receipts) === JSON.stringify(snapshotBefore.receipts) &&
      snapshotPublished.turns.length === 0 &&
      snapshotPublished.continuations.length === 1 &&
      snapshotPublished.continuations[0].state === 'completed' &&
      snapshotPublished.continuations[0].completedAt !== null &&
      snapshotPublished.continuations[0].ownerDigest === snapshotBefore.continuations[0]?.ownerDigest &&
      snapshotPublished.continuations[0].aliasDigest === snapshotBefore.continuations[0]?.aliasDigest &&
      JSON.stringify(snapshotPublished.verdicts) === JSON.stringify(snapshotBefore.verdicts) &&
      JSON.stringify(snapshotPublished.slots) === JSON.stringify(snapshotBefore.slots) &&
      snapshotPublished.heldLinks === 0 &&
      JSON.stringify(issuancePublished) === JSON.stringify(issuanceBefore) &&
      oneCheck(ledgerPublished) &&
      oneIssue(issuancePublished),
    snapshotOf(snapshotPublished),
  );

  // 3. One repeated pass: no second reply, and no identity, invocation or effect moved.
  const repeated = runReadRole('--maintain', application.url, ledger.url, REPEAT_CLOCK, {
    conversationId,
    heldModel: 'model',
  });
  check(
    'the repeated pass replies nothing and withholds nothing',
    repeated.ok === true &&
      repeated.timedOut === false &&
      repeated.maintenance?.errors === 0 &&
      repeated.maintenance.proof?.replied === 0 &&
      repeated.maintenance.proof.withheld === 0 &&
      repeated.maintenance.heldModel === 'model' &&
      // The one draft belongs to the publishing pass alone: this pass's port was never asked.
      repeated.heldView?.calls === 0,
    repeated.output,
  );
  const repeatedFacts = await readApplicationFacts(application.url, challenge, conversationId);
  const ledgerRepeated = await readProviderLedger(ledger.url, challenge);
  const issuanceRepeated = await readProviderIssuanceCounts(ledger.url);
  const snapshotRepeated = await readPublicationSnapshot(application.url, conversationId, challenge);
  check(
    'the repeated pass changed no identity, invocation or effect',
    JSON.stringify(repeatedFacts.members) === JSON.stringify(publishedFacts.members) &&
      replies(repeatedFacts) === 1 &&
      repeatedFacts.customerDigest === publishedFacts.customerDigest &&
      repeatedFacts.promptDigest === publishedFacts.promptDigest &&
      repeatedFacts.replyDigest === publishedFacts.replyDigest &&
      JSON.stringify(repeatedFacts.reply) === JSON.stringify(publishedFacts.reply) &&
      JSON.stringify(repeatedFacts.continuations) === JSON.stringify(publishedFacts.continuations) &&
      JSON.stringify(repeatedFacts.completions) === JSON.stringify(publishedFacts.completions) &&
      repeatedFacts.openTurns === 0 &&
      repeatedFacts.heldLinks === 0 &&
      repeatedFacts.conversation?.visibilityCounter === publishedFacts.conversation?.visibilityCounter &&
      JSON.stringify(ledgerRepeated) === JSON.stringify(ledgerPublished) &&
      JSON.stringify(issuanceRepeated) === JSON.stringify(issuanceBefore) &&
      oneIssue(issuanceRepeated) &&
      stable(snapshotRepeated) === stable(snapshotPublished) &&
      stable(snapshotRepeated) !== null,
    held(repeatedFacts),
  );

  note(
    'the publication interruption is a service-port stop on this file\'s own local model port, before any draft and outside the publication transaction: it is separate from the mounted HTTP lanes and claims nothing about a stop inside a database transaction, a lost final reply or a rollback',
  );
}

const ROLE_RUNNERS = {
  '--state': runStateChild,
  '--page': runPageChild,
  '--seed': runSeedChild,
  '--maintain': runMaintenanceChild,
  '--handoff': runHandoffChild,
  '--operator': runOperatorChild,
};

/** The chosen mode's journey, on a pair checked exactly as the read journey checks its own. */
async function runMode() {
  if (MODE === null || MODE === '--assistant') return main();
  const application = checkedDsn('DATABASE_URL');
  const ledger = checkedDsn('CONVERSATIONS_FIXTURE_LEDGER_DSN');
  distinctStores(application, ledger);
  console.log(
    `fixture read acceptance: mode=${MODE} posture=local_fixture company=${COMPANY_ID} endpoint=${ENDPOINT} clock=${ADMISSION_CLOCK}`,
  );
  // The membership lane drafts nothing, so it needs none of the assistant's two fixture values.
  if (MODE === '--membership') return membershipWalkJourney(application, ledger);
  // The publication-interruption lane drafts through this file's own in-process model port, so it needs
  // no assistant either: the only values it reads are the two DSNs and the offline provisioner.
  if (MODE === '--publication-interruption') return publicationInterruptionJourney(application, ledger);
  // Each handoff journey drafts through the real assistant, so its two fixture values are a precondition.
  assistantEndpoint();
  return MODE === '--text-first'
    ? textFirstJourney(application, ledger)
    : explicitFirstJourney(application, ledger);
}

if (isChild) {
  const role = ROLE_RUNNERS[ROLE];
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
    await runMode();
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
