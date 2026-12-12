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
 * Four opt-in modes run one trusted handoff journey each, on their own fresh pair, instead of the read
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
 *    sentence through the real assistant;
 *  * `--operator-progression` — one requested transfer followed through the same case by separately
 *    restarted, authenticated operator sessions: discovery, the claim at the version that discovery
 *    named, a fresh discovery-and-claim replay at the accepted current owner version, the release that
 *    completes the transfer, a later observation, and the customer's typed terminal refusal — each at
 *    its own exact instant, with an independent readback of the same case between the steps and no
 *    injected fault anywhere.
 *
 * The first three read `CONVERSATIONS_LOCAL_ASSISTANT_PORT` and `CONVERSATIONS_LOCAL_ASSISTANT_TOKEN`:
 * the already running assistant's loopback port and its synthetic bearer. Those two values, and no other
 * host or service setting, are forwarded to the children that draft a reply. The fourth drafts nothing,
 * so it reads neither of them.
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
 *    walk afterwards reaches the later member. One ordinary held continuation of that same already
 *    authorized conversation then publishes the guard's model reply through the product's own writer,
 *    above the `239` members that walk read; the last page cursor that walk issued is used once more
 *    against the bound it captured, and one fresh `37`-member walk of the `240` members that result is
 *    compared page by page with an independent readback of the same rows. Nothing about the default
 *    run changes: its own journey, clocks, fixtures and report are the ones documented above.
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
 * One further opt-in mode drives the continuation queue itself, on its own fresh pair:
 *
 *  * `--continuation-queue` — the ordinary admission, then one child that starts 32 further conversations
 *    through the real start and guarded send services and offers one message on each, so the tenant holds
 *    33 genuinely distinct admissions on the same owned synthetic subject and credential; the existing
 *    preparation-only and full issuance roles then drain all 33 turns into 33 active scoped issuance
 *    tuples with a prompt each, in their own bounded pages and at the same fixed instants; one child at
 *    the match instant offers the configured code and completes 32 of them and a second child completes
 *    the last one an instant later — the last being named by its own predetermined start key, never by an
 *    identifier the database generated. That leaves 32 continuations queued at the earlier instant and one
 *    queued later, every one of them written by the ordinary completer. Two model-free passes at one
 *    later instant each take the compiled page of 16 due rows and pause them (schedule version and
 *    attempt count to one, due instant plus fifteen seconds), and two independently composed contexts at
 *    that same instant then run the compiled queue pass with this file's own in-process model port: one
 *    of them publishes the one remaining due turn — the guarded reply, its transcript stamp and the
 *    released hold — and exactly one draft is made between the two passes. A fresh process at that
 *    instant finds nothing due and changes nothing, and one more model-free pass at the next due instant
 *    pauses one older page again, to version two and the doubled wait. Between those passes the parent
 *    reads the application's own queue, completion, proof and audit rows and the provider's own ledger on
 *    its own connections: the exact scheduled fields of every row, the deterministic `identity_verified`
 *    event id of every completion, the one visible reply and its reply-to, the released turn, and the
 *    provider's one issue and one match per verification, each correlated with the reservation it was
 *    counted for. Every identifier is compared as a digest and none is printed.
 *
 * Two further opt-in modes are the retention group's own service-port observations, each on a fresh pair
 * of its own and neither mounting, listening on or contacting anything:
 *
 *  * `--retention-bound` — `130` pre-case admissions whose one recovery deadline is exactly the same
 *    instant: the trusted admission's baseline turn and `129` further ordinary starts and guarded sends at
 *    the anchor, so no case, no issuance and no provider row exists at all. One ordinary
 *    `foundation.retention.tick()` child at the 24-hour deadline spends exactly the pass's own bound of
 *    `128` candidates — four pages of thirty-two — a fresh child spends the two the bound did not reach,
 *    and a third fresh child finds no candidate and writes nothing. The bound is held against the rows,
 *    one child at a time: each admission keeps its caller and server message identity, its decision, its
 *    admission order and its two instants across every phase, its start row never moves, and the
 *    provider's own ledger holds no row in any of its four tenant-scoped record sets, read whole before
 *    and after and equal.
 *  * `--retention-held` — one owned conversation created at the anchor by the ordinary start service
 *    alone, whose first guarded send is admitted five minutes before the thirty-day deadline, so that
 *    admission's window and the conversation's retirement deadline are both genuinely ahead of it. The
 *    ordinary lifecycle issues its challenge, the ordinary proof children verify it and complete its
 *    grant, a page of size one issues a real cursor and that cursor continues one member a minute before
 *    the deadline. At the documented cutoff the unchanged cursor is refused the contract's own `404`
 *    while the retirement column is still null, one ordinary maintenance pass at that same instant then
 *    stamps the retirement in its own transaction and disposes of the admission in a separate one —
 *    spending it, releasing the one occupied turn and retiring the queued continuation — a fresh child
 *    retrying the very same cursor is refused `404` again with nothing processed and no reply drafted,
 *    and a further fresh child at the same clock finds nothing of this conversation to do. The provider's
 *    four tenant-scoped record sets hold the same one row each throughout, bound to that conversation's
 *    own verification, issue key and reservation; no two passes of this lane overlap.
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
 * The continuation-queue lane asks for the same three things once more, again on a fresh pair and no
 * other variable: the two DSNs, the offline provisioner's directory, and the compiled artifacts.
 *
 *   node tests/acceptance/conversations/fixture-read-acceptance.mjs --continuation-queue
 *
 * The operator-progression lane asks for those same three things once more, again on a fresh pair and no
 * other variable. It drafts nothing, so it needs no assistant: every call it makes is one of the
 * composition's own ports — the customer's handoff and State, and the compiled operator case service.
 *
 *   node tests/acceptance/conversations/fixture-read-acceptance.mjs --operator-progression
 *
 * The two retention lanes ask for those same three things, each on its own fresh pair and no other
 * variable, and neither reads the assistant's two values.
 *
 *   node tests/acceptance/conversations/fixture-read-acceptance.mjs --retention-bound
 *   node tests/acceptance/conversations/fixture-read-acceptance.mjs --retention-held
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
 * The whole sha256 of one value, computed the same way on both sides of a comparison.
 *
 * A truncated diagnostic digest is not an identity — two distinct rows could share it — so a binding
 * held across two stores is compared through this instead, with the value itself never reported.
 */
function fullDigest(value) {
  return createHash('sha256').update(`${value}`, 'utf8').digest('hex');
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

/**
 * The continuation-queue lane's own numbers and instants.
 *
 * `QUEUE_BATCH_SIZE` further conversations are started and admitted through the ordinary services, so the
 * tenant holds `33` genuinely distinct admissions. The last of them is the fixture this lane publishes:
 * it is named by its own predetermined start key and its own predetermined message identity, never by an
 * identifier the database generated, so "the last one" means the same row in every read of this run.
 *
 * `QUEUE_LAST_CLOCK` is one second after the match instant, so the 32 earlier completions queue their
 * continuations strictly before the last one and the queue's own order is decided by the instant the
 * completer wrote, not by this driver.
 *
 * `QUEUE_PASS_PAGE` is the page one compiled queue pass takes: the service's own default scan limit. A
 * pass pauses at most that many rows, which is why two model-free passes cover the 32 older rows and the
 * later row is the only one left for the publishing pass.
 *
 * The two wait instants are the published schedule of the compiled pause: `15s` for the first counted
 * pause and `30s` for the second, so `+135` and `+165` are the instants the rows themselves name.
 */
const QUEUE_BATCH_SIZE = 32;
const QUEUE_LAST_INDEX = QUEUE_BATCH_SIZE;
const QUEUE_LAST_CLOCK = at(91);
const QUEUE_TICK_CLOCK = at(120);
const QUEUE_RESUME_CLOCK = at(135);
const QUEUE_NEXT_DUE_CLOCK = at(165);
const QUEUE_PASS_PAGE = 16;
/** One preparation or lifecycle child drains at most two compiled pages; 33 turns are two children. */
const QUEUE_DRAIN_LIMIT = 4;
/** The most independently composed contexts one publishing child may hold, and it holds two. */
const QUEUE_TICK_CONTEXTS = 2;

/** The handoff journeys' own instants, all after the proof settled: nothing here reads a wall clock. */
const UNAVAILABLE_CLOCK = at(210);
const REQUESTED_CLOCK = at(240);
const HANDOFF_REPLAY_CLOCK = at(270);
const OPERATOR_CLOCK = at(300);
const TERMINAL_CLOCK = at(330);
const ENDED_CLOCK = at(360);

/**
 * The operator-progression lane's own instants: the request, the repeat of that same request, the
 * operator's discovery, its claim, the fresh discovery-and-claim replay, the release, the later
 * observation and the customer's terminal refusal.
 *
 * Every one is distinct, so the request, the acceptance and the completion of the one transfer, and the
 * appends of each step, each land at an instant no other step of this lane writes. All of them sit
 * inside the issued challenge's own window, so the verified case authority still holds throughout.
 */
const PROGRESSION_REQUEST_CLOCK = at(240);
const PROGRESSION_REQUEST_REPLAY_CLOCK = at(270);
const PROGRESSION_DISCOVERY_CLOCK = at(300);
const PROGRESSION_CLAIM_CLOCK = at(330);
const PROGRESSION_CLAIM_REPLAY_CLOCK = at(360);
const PROGRESSION_RELEASE_CLOCK = at(390);
const PROGRESSION_OBSERVE_CLOCK = at(420);
const PROGRESSION_CLOSED_CLOCK = at(450);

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
/**
 * The product's own reply, the one re-use of the last issued page cursor, and the walk that follows.
 *
 * `MEMBERSHIP_REPLY_CLOCK` is one ordinary maintenance pass of the same conversation: the continuation
 * the ordinary admission queued is still held, so the pass drafts once and publishes the guard's reply
 * through the product's own writer, which takes the next committed position above `239`.
 * `MEMBERSHIP_REPLAY_CLOCK` is the last page cursor of the `239`-member walk used once more, held
 * against the `239` bound it captured. The seven instants after it are one fresh walk of the `240`
 * members in `37`-member pages, all inside the issued challenge's own window.
 */
const MEMBERSHIP_REPLY_CLOCK = at(580);
const MEMBERSHIP_REPLAY_CLOCK = at(590);
const MEMBERSHIP_FINAL_CLOCKS = [at(600), at(610), at(620), at(630), at(640), at(650), at(660)];

/**
 * The retention lanes' own numbers, deadlines and instants.
 *
 * A conversation created at the anchor carries both deadlines as exact functions of that instant: its
 * one admission's replay window closes twenty-four hours later, and the conversation itself is due for
 * retirement thirty days later — the two deadlines the compiled retention pass walks, computed here
 * rather than read back from a row so a check can name the instant it expected.
 *
 * `RETENTION_TICK_BOUND` is that pass's own default bound per deadline per tick: `DEFAULT_PASSES` of
 * four pages of `DEFAULT_SCAN_LIMIT` thirty-two candidates, so one tick reads at most one hundred and
 * twenty-eight candidates of one deadline. `RETENTION_BOUND_BATCH` is one further ordinary conversation
 * beyond that bound, so a run of the bound lane is one hundred and thirty due admissions and the first
 * tick can only reach the bound.
 *
 * `beforeCutoff` names an instant a whole number of minutes before the retirement deadline: the held
 * lane's first message, its lifecycle, its matching proof, its first page and that page's one
 * continuation all sit inside the last five minutes. Every cursor this file encodes lives fifteen
 * minutes from its first page (`TRANSCRIPT_CURSOR_TTL_SECONDS`, the compiled value the read journey's
 * own expiry instant already encodes), so a page issued three minutes before the deadline is still
 * valid after it and a refusal there can only be the deadline.
 */
const RETENTION_DISPOSAL_CLOCK = new Date(Date.parse(ADMISSION_CLOCK) + 24 * 60 * 60 * 1000).toISOString();
const RETENTION_CUTOFF = new Date(Date.parse(ADMISSION_CLOCK) + 30 * 24 * 60 * 60 * 1000).toISOString();
const beforeCutoff = (minutes) => new Date(Date.parse(RETENTION_CUTOFF) - minutes * 60 * 1000).toISOString();
/** The compiled pass's own bound per deadline per tick: four pages of thirty-two candidates. */
const RETENTION_TICK_BOUND = 4 * 32;
/** The further ordinary conversations the bound lane adds to the one the admission already holds. */
const RETENTION_BOUND_BATCH = 129;
/** The most conversations one `--admit-batch` child admits: the retention lane's matrix is the largest. */
const BATCH_MAX = RETENTION_BOUND_BATCH;
/** The held lane's own five instants, each inside the last five minutes before the retirement deadline. */
const HELD_ADMIT_CLOCK = beforeCutoff(5);
const HELD_ISSUE_CLOCK = beforeCutoff(4);
const HELD_MATCH_CLOCK = beforeCutoff(3);
const HELD_PAGE_CLOCK = beforeCutoff(2);
const HELD_CONTINUE_CLOCK = beforeCutoff(1);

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
 * One predetermined canonical lowercase UUIDv4 of the continuation-queue lane, derived from its label.
 *
 * The shape is the one `memberMessageId` builds — the digest of a fixture label, cut into the UUID fields
 * with the version and variant nibbles fixed — so an identifier this lane hands to a product service is
 * the same kind of value the product itself accepts, and every run derives the same value from the same
 * literal. Nothing here is random and nothing is read back from the database.
 */
function queueFixtureId(label) {
  const hex = createHash('sha256')
    .update(`teekirol/synthetic/conversations/continuation-queue/${label}`)
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** K of one batched conversation: the start key its own start is idempotent on. */
const queueStartKey = (index) => queueFixtureId(`start-key/${index}`);
/** M of one batched conversation: the one client message identity this lane admits. */
const queueMessageId = (index) => queueFixtureId(`client-message/${index}`);
/**
 * The public submission identity one challenge is proved under.
 *
 * It is derived from the challenge's own public alias `H`, so it is fixed before the request is made, it
 * is unique per challenge, and the parent derives the same value the child used without either of them
 * reading a verdict back. A shared identity would be scoped too, but one submission per challenge keeps
 * the provider's own correlation one-to-one.
 */
const queueSubmissionId = (challengeAlias) => queueFixtureId(`submission/${challengeAlias}`);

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
const MODE = [
  '--assistant',
  '--text-first',
  '--explicit-first',
  '--operator-progression',
  '--membership',
  '--publication-interruption',
  '--continuation-queue',
  '--retention-bound',
  '--retention-held',
  '--retention-active-hold',
].find((flag) => argv.includes(flag)) ?? null;

/** The roles this file also serves as its own children. Each one is one ordinary process. */
const ROLE = [
  '--state',
  '--page',
  '--seed',
  '--maintain',
  '--handoff',
  '--operator',
  '--admit-batch',
  '--prove',
  '--tick',
  '--retention-tick',
].find((flag) => argv.includes(flag)) ?? null;
const isChild = ROLE !== null;

/**
 * The compiled artifacts this file loads in either mode: a stale tree is refused, not half-loaded.
 *
 * Both roles load the same three: the database rule each one checks its DSNs with, the read service
 * whose own fixed withholding sentence the parent compares a child's page against, and the intake
 * service that owns the derivation of a handoff request's audit identity. A parent copy of any of them
 * would be a second implementation of a product rule, so none is redefined here.
 */
for (const artifact of [
  'conversations/database-url.js',
  'conversations/read-service.js',
  'handoffs/handoff-intake.service.js',
]) {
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
 * The ordinary operator session: one authenticated process that discovers the queue, claims the entry it
 * found there, reads that case and releases it again, all at this process's one instant.
 */
async function ordinaryOperatorSession(composed, clock) {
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
}

/** The four staged calls of the operator-progression lane; each one is a process of its own. */
const OPERATOR_STAGES = ['discover', 'claim', 'release', 'observe'];

/**
 * One staged operator call of the operator-progression lane.
 *
 * `WORKER_OPERATOR_CASE_ID` is the concrete case this driver read back for itself, and it is the only
 * thing any of these calls acts on: the queue is searched for that case rather than taken by position,
 * the claim carries the owner version that same discovery reported for it, and the release carries the
 * version its own fresh read reported. `discover` and `observe` write nothing at all: they are one
 * authenticated session's look at the queue and the case.
 *
 * A process is given `WORKER_OPERATOR_STAGE`, so several restarts of the same ordinary role walk one
 * case through its ownership versions at instants this driver chose, never at the host's.
 */
async function progressionOperatorSession(composed, clock, stage) {
  if (!OPERATOR_STAGES.includes(stage)) {
    fatal('WORKER_OPERATOR_STAGE must name one of the four staged operator calls.');
  }
  const caseId = process.env.WORKER_OPERATOR_CASE_ID?.trim() ?? '';
  if (!CANONICAL_UUID.test(caseId)) fatal('WORKER_OPERATOR_CASE_ID must be the canonical UUID of one case.');
  const { OperatorCaseService } = apiRequire('./dist/handoffs/operator-case.service.js');
  const cases = composed.app.get(OperatorCaseService);
  const principal = await composed.composition.operator.authenticator.authenticate(
    composed.config.operator.token,
  );
  const report = {
    clock,
    stage,
    caseDigest: digest(caseId),
    session: principal === null ? 'none' : 'authenticated',
    discovered: 0,
    containsCase: false,
    handoffStatus: null,
    ownerKind: null,
    claimVersion: null,
    claim: null,
    read: null,
    release: null,
  };
  const finish = () => console.log(`OPERATOR_REPORT ${JSON.stringify(report)}`);
  if (principal === null) {
    finish();
    return;
  }
  const queue = await cases.listQueue(principal, { statuses: ['awaiting_operator'], limit: 5 });
  if (queue.ok !== true) {
    report.queueFailure = queue.error.code;
    finish();
    return;
  }
  const entry = queue.value.entries.find((candidate) => candidate.caseId === caseId) ?? null;
  report.discovered = queue.value.entries.length;
  report.containsCase = entry !== null;
  report.ownerKind = entry?.owner?.kind ?? null;
  report.claimVersion = entry?.owner?.claimVersion ?? null;
  report.handoffStatus = entry?.handoff?.status ?? null;

  /** The case as this session's own detail answers it: status, owner, version and any current transfer. */
  const readCase = async () => {
    const detail = await cases.getCase(principal, caseId);
    report.read =
      detail.ok === true
        ? {
            ok: true,
            status: detail.value.status,
            ownerKind: detail.value.ownership.owner.kind,
            claimVersion: detail.value.ownership.claimVersion,
            isYours: detail.value.ownership.isYours,
            releaseAllowed: detail.value.ownership.release.allowed,
            handoffStatus: detail.value.handoff?.status ?? null,
          }
        : { ok: false, code: detail.error.code };
    return report.read;
  };

  if (stage === 'discover') {
    finish();
    return;
  }
  if (stage === 'claim') {
    if (entry === null) {
      report.claim = { ok: false, code: 'not_discovered' };
      finish();
      return;
    }
    report.claim = ownershipReport(
      await cases.claimCase(principal, caseId, { expectedClaimVersion: entry.owner.claimVersion }),
    );
    await readCase();
    finish();
    return;
  }
  if (stage === 'release') {
    const observed = await readCase();
    if (observed.ok !== true) {
      finish();
      return;
    }
    report.release = ownershipReport(
      await cases.releaseCase(principal, caseId, { expectedClaimVersion: observed.claimVersion }),
    );
    finish();
    return;
  }
  // `observe` writes nothing: it is one later session's read of the same case.
  await readCase();
  finish();
}

/**
 * `--operator`: one ordinary operator session over the same composition, its own DI use case and the
 * deployment's configured operator principal — discover, claim, read, then release.
 *
 * This process is the restart: it composes the ordinary module again from nothing but the same
 * environment, and every answer is reported as enum members, counts and booleans only.
 *
 * With `WORKER_OPERATOR_STAGE` set it makes one staged call of the operator-progression lane instead,
 * against the one case that call names; with no stage it is the ordinary session above, unchanged.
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
      const stage = process.env.WORKER_OPERATOR_STAGE?.trim() || null;
      if (stage === null) await ordinaryOperatorSession(composed, clock);
      else await progressionOperatorSession(composed, clock, stage);
    } finally {
      await composed.app.close().catch(() => undefined);
      await composed.composition.stop().catch(() => undefined);
    }
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}

/**
 * `--admit-batch`: `WORKER_BATCH_SIZE` ordinary starts and guarded sends of the same owned subject.
 *
 * Nothing is seeded: each conversation is the composition's own atomic start, and each message is the
 * ordinary guarded send, so every admission this child makes is the one a partner deployment would make —
 * the credential, the subject alias, the start binding, the content gate's checkpoint and decision, the
 * receipt and the occupied turn are all the product's. The child reports counts and member digests only.
 *
 * Two optional controls let one child serve a bounded matrix of its own. `WORKER_BATCH_OFFSET` moves the
 * predetermined index window, so two runs of the child can name disjoint conversations without either of
 * them reading an identifier the database generated. `WORKER_BATCH_SEND=start-only` stops after each
 * start and offers no message, which is how a lane creates one named owned conversation at its anchor and
 * admits its first message later: the same start key then replays that conversation and the guarded send
 * is its first `M`.
 */
async function runBatchAdmitChild() {
  apiRequire('reflect-metadata');
  const application = checkedDsn('DATABASE_URL');
  const ledger = checkedDsn('WORKER_FIXTURE_LEDGER_DSN');
  distinctStores(application, ledger);
  const clock = clockFromEnv();
  applyTextChoice();
  const rawCount = process.env.WORKER_BATCH_SIZE?.trim() ?? '';
  const count = rawCount === '' ? QUEUE_BATCH_SIZE : Number(rawCount);
  if (!Number.isInteger(count) || count < 1 || count > BATCH_MAX) {
    fatal(`WORKER_BATCH_SIZE must be one whole number of conversations, 1-${BATCH_MAX}.`);
  }
  const rawOffset = process.env.WORKER_BATCH_OFFSET?.trim() ?? '';
  const offset = rawOffset === '' ? 0 : Number(rawOffset);
  if (!Number.isInteger(offset) || offset < 0 || offset > BATCH_MAX) {
    fatal(`WORKER_BATCH_OFFSET must be one whole number of conversations, 0-${BATCH_MAX}.`);
  }
  const sendPhase = process.env.WORKER_BATCH_SEND?.trim() || 'start-and-send';
  if (sendPhase !== 'start-and-send' && sendPhase !== 'start-only') {
    fatal('WORKER_BATCH_SEND must name `start-and-send` or `start-only`.');
  }
  const fixtureDir = mkdtempSync(join(tmpdir(), 'teekirol-conversations-queue-admit-'));

  try {
    const composed = await composeReadFoundation({
      databaseUrl: application.url,
      ledgerDsn: ledger.url,
      clock,
      fixtureDir,
      heldReply: null,
    });
    try {
      const { foundation } = composed;
      if (typeof foundation?.start?.start !== 'function' || typeof foundation?.send?.send !== 'function') {
        throw new Error('the start and guarded send services did not resolve from DI');
      }
      const report = {
        role: ROLE,
        clock,
        requested: count,
        offset,
        send: sendPhase,
        started: 0,
        created: 0,
        replayed: 0,
        sent: 0,
        accepted: 0,
        refusals: {},
        conversationDigests: [],
        receiptDigests: [],
      };
      for (let index = 1; index <= count; index += 1) {
        const slot = offset + index;
        const started = await foundation.start.start({
          authorization: AUTHORIZATION,
          subject: SUBJECT,
          idempotencyKey: queueStartKey(slot),
        });
        if (started.ok !== true) {
          const key = `start:${typeof started.code === 'string' ? started.code : 'unknown_failure'}`;
          report.refusals[key] = (report.refusals[key] ?? 0) + 1;
          continue;
        }
        report.started += 1;
        if (started.disposition === 'created') report.created += 1;
        else report.replayed += 1;
        if (sendPhase === 'start-only') continue;
        report.sent += 1;
        const sent = await foundation.send.send({
          authorization: AUTHORIZATION,
          subject: SUBJECT,
          conversationId: started.conversationId,
          clientMessageId: queueMessageId(slot),
          text: CUSTOMER_TEXT,
        });
        if (sent.ok !== true) {
          const key = `send:${typeof sent.code === 'string' ? sent.code : 'unknown_failure'}`;
          report.refusals[key] = (report.refusals[key] ?? 0) + 1;
          continue;
        }
        report.accepted += 1;
        report.conversationDigests.push(digest(started.conversationId));
        report.receiptDigests.push(digest(sent.receipt.messageId));
      }
      console.log(`READ_BATCH ${JSON.stringify(report)}`);
    } finally {
      await composed.app.close().catch(() => undefined);
      await composed.composition.stop().catch(() => undefined);
    }
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}

/**
 * `--prove`: the ordinary submit and completion of the active scoped issuance tuples, in one process.
 *
 * The tuples are read from the immutable intents the lifecycle already committed and activated — one per
 * admission, each with its public `H` and its own deadline — and never from a row this child writes. One
 * of the two scopes is selected: `others` proves every active tuple but the last batched conversation,
 * which is named by its own predetermined start key; `last` proves exactly that one. Each submission is
 * offered the composition's own configured synthetic code under its own derived public submission
 * identity, its verified answer is awaited, and only then is the completion called for the same tuple.
 * No proof is ever offered twice and nothing is retried here.
 */
async function runProveChild() {
  apiRequire('reflect-metadata');
  const application = checkedDsn('DATABASE_URL');
  const ledger = checkedDsn('WORKER_FIXTURE_LEDGER_DSN');
  distinctStores(application, ledger);
  const clock = clockFromEnv();
  const phase = process.env.WORKER_PHASE?.trim() || 'unspecified';
  const scopeName = process.env.WORKER_PROVE_SCOPE?.trim() || 'others';
  if (scopeName !== 'others' && scopeName !== 'last') fatal('WORKER_PROVE_SCOPE must name `others` or `last`.');
  const fixtureDir = mkdtempSync(join(tmpdir(), 'teekirol-conversations-queue-prove-'));

  try {
    const composed = await composeReadFoundation({
      databaseUrl: application.url,
      ledgerDsn: ledger.url,
      clock,
      fixtureDir,
      heldReply: null,
    });
    try {
      const proof = composed.foundation?.proof ?? null;
      const store = composed.composition?.store ?? null;
      if (proof === null || typeof proof.submit !== 'function' || typeof proof.complete !== 'function') {
        throw new Error('the guarded proof service did not resolve from DI');
      }
      if (store === null || store.prisma === undefined) throw new Error('the composition exposed no store');

      const intents = await store.prisma.conversationIssuanceIntent.findMany({
        where: { companyId: COMPANY_ID, state: 'active' },
        orderBy: [{ challengeAlias: 'asc' }],
      });
      const lastConversation = await store.prisma.conversation.findFirst({
        where: { companyId: COMPANY_ID, startKey: queueStartKey(QUEUE_LAST_INDEX) },
      });
      const lastConversationId = lastConversation === null ? null : lastConversation.conversationId;
      const selected = intents.filter((intent) =>
        scopeName === 'last'
          ? intent.conversationId === lastConversationId
          : intent.conversationId !== lastConversationId,
      );
      const code = composed.config.verification.code;
      const report = {
        role: ROLE,
        phase,
        scope: scopeName,
        clock,
        activeTuples: intents.length,
        lastNamed: lastConversationId !== null,
        selected: selected.length,
        verified: 0,
        completed: 0,
        refusals: {},
        aliasDigests: [],
      };
      for (const intent of selected) {
        const request = {
          authorization: AUTHORIZATION,
          subject: SUBJECT,
          conversationId: intent.conversationId,
          challengeAlias: intent.challengeAlias,
          submissionId: queueSubmissionId(intent.challengeAlias),
        };
        const submitted = await proof.submit({ ...request, proof: code });
        if (submitted.ok !== true) {
          const key = `submit:${typeof submitted.code === 'string' ? submitted.code : 'unknown_failure'}`;
          report.refusals[key] = (report.refusals[key] ?? 0) + 1;
          continue;
        }
        if (submitted.outcome !== 'verified') {
          const key = `verdict:${submitted.outcome}`;
          report.refusals[key] = (report.refusals[key] ?? 0) + 1;
          continue;
        }
        report.verified += 1;
        const completed = await proof.complete(request);
        if (completed.ok !== true) {
          const key = `complete:${typeof completed.code === 'string' ? completed.code : 'unknown_failure'}`;
          report.refusals[key] = (report.refusals[key] ?? 0) + 1;
          continue;
        }
        if (completed.kind !== 'completed' || completed.continuationQueued !== true) {
          const key = `completion:${typeof completed.kind === 'string' ? completed.kind : 'unknown_kind'}`;
          report.refusals[key] = (report.refusals[key] ?? 0) + 1;
          continue;
        }
        report.completed += 1;
        report.aliasDigests.push(digest(intent.challengeAlias));
      }
      console.log(`READ_PROVE ${JSON.stringify(report)}`);
    } finally {
      await composed.app.close().catch(() => undefined);
      await composed.composition.stop().catch(() => undefined);
    }
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
}

/**
 * `--tick`: one call of the compiled continuation-queue service port, in `WORKER_TICK_CONTEXTS` contexts.
 *
 * With `WORKER_TICK_MODEL=none` the composition has no held-reply option at all, so the pass can decide
 * and schedule but never drafts: that is the model-free pass. With `model` every context shares this one
 * process's own in-process port, which records each dispatch — the field names it was handed, the channel,
 * digest-only identities, whether the text was the admitted one — and answers with this file's fixed
 * reply. The contexts are composed independently and their passes are started together with `Promise.all`;
 * nothing imposes a database interleaving between them, so whatever the two passes did is what happened.
 */
async function runQueueTickChild() {
  apiRequire('reflect-metadata');
  const application = checkedDsn('DATABASE_URL');
  const ledger = checkedDsn('WORKER_FIXTURE_LEDGER_DSN');
  distinctStores(application, ledger);
  const clock = clockFromEnv();
  const phase = process.env.WORKER_PHASE?.trim() || 'unspecified';
  const tickModel = process.env.WORKER_TICK_MODEL?.trim() || 'none';
  if (tickModel !== 'none' && tickModel !== 'model') {
    fatal('WORKER_TICK_MODEL must name `none` or `model`.');
  }
  const rawContexts = process.env.WORKER_TICK_CONTEXTS?.trim() ?? '';
  const contexts = rawContexts === '' ? 1 : Number(rawContexts);
  if (!Number.isInteger(contexts) || contexts < 1 || contexts > QUEUE_TICK_CONTEXTS) {
    fatal(`WORKER_TICK_CONTEXTS must be one whole number of contexts, 1-${QUEUE_TICK_CONTEXTS}.`);
  }
  applyTextChoice();

  /** Every dispatch of this process, from every context, counted once. No text is kept. */
  const model = { calls: 0, views: [] };
  const port = {
    async draft(view) {
      model.calls += 1;
      model.views.push({
        fieldNames: Object.keys(view).sort(),
        channel: view.channel,
        conversationIdDigest: digest(view.conversationId),
        messageIdDigest: digest(view.messageId),
        requestedAt: view.requestedAt,
        textLength: view.text.length,
        textMatchesCustomer: view.text === CUSTOMER_TEXT,
        summaryPresent: view.requestSummary !== null,
      });
      return { kind: 'reply', text: MODEL_REPLY_TEXT };
    },
  };

  const composed = [];
  const fixtureDirs = [];
  try {
    for (let index = 0; index < contexts; index += 1) {
      const fixtureDir = mkdtempSync(join(tmpdir(), 'teekirol-conversations-queue-tick-'));
      fixtureDirs.push(fixtureDir);
      composed.push(
        await composeReadFoundation({
          databaseUrl: application.url,
          ledgerDsn: ledger.url,
          clock,
          fixtureDir,
          heldReply: tickModel === 'model' ? { model: port } : null,
        }),
      );
    }
    const services = composed.map((entry) => entry.foundation?.proof ?? null);
    if (services.some((service) => service === null || typeof service.tick !== 'function')) {
      throw new Error('the continuation queue service did not resolve from DI');
    }
    const passes = await Promise.all(services.map((service) => service.tick()));
    console.log(
      `READ_TICK ${JSON.stringify({
        role: ROLE,
        phase,
        clock,
        tickModel,
        contexts,
        passes,
        modelCalls: model.calls,
        views: model.views,
      })}`,
    );
  } finally {
    for (const entry of composed) {
      await entry.app.close().catch(() => undefined);
      await entry.composition.stop().catch(() => undefined);
    }
    for (const dir of fixtureDirs) rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * `--retention-tick`: one ordinary retention pass of the same compiled composition, at one instant.
 *
 * This is the service port itself and nothing beside it: no work pass, no issuance role, no proof call
 * and no request, so the counts this process prints are the retention service's own and nothing else's.
 * The composition is the one every other child composes, and the pass is `foundation.retention.tick()`
 * exactly as the compiled maintenance cadence calls it — the same pages, the same per-conversation
 * session locks and the same transitions. The child reports the pass's bounded summary only; whether a
 * disposal, a retirement or a pause moved a row is decided by the parent's own readback, never by this
 * line. One process makes one tick, so a lane that needs two passes composes two children.
 */
async function runRetentionTickChild() {
  apiRequire('reflect-metadata');
  const application = checkedDsn('DATABASE_URL');
  const ledger = checkedDsn('WORKER_FIXTURE_LEDGER_DSN');
  distinctStores(application, ledger);
  const clock = clockFromEnv();
  const phase = process.env.WORKER_PHASE?.trim() || 'unspecified';
  const fixtureDir = mkdtempSync(join(tmpdir(), 'teekirol-conversations-retention-tick-'));

  try {
    const composed = await composeReadFoundation({
      databaseUrl: application.url,
      ledgerDsn: ledger.url,
      clock,
      fixtureDir,
      heldReply: null,
    });
    try {
      const retention = composed.foundation?.retention ?? null;
      if (retention === null || typeof retention.tick !== 'function') {
        throw new Error('the retention service did not resolve from DI');
      }
      const summary = await retention.tick();
      console.log(`READ_RETENTION ${JSON.stringify({ role: ROLE, phase, clock, summary })}`);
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
  // The smoke prints `synthetic C=<uuid>; text=...` on a line of its own, and the token before that
  // `; ` suffix is the whole id: the line is read from stdout at the marker's prefix, while a token
  // carrying a suffix of its own names no conversation once the whole token is validated.
  const marker = 'synthetic C=';
  const markerLine = run.line(marker);
  const [admittedId] = (markerLine?.slice(marker.length) ?? '').split(';');
  const conversationId = CANONICAL_UUID.test(admittedId) ? admittedId : null;
  const summary = `${run.output}`.split('\n').find((line) => line.startsWith('application-boundary smoke:'));
  const output = boundedOutput(run.output, run.status);
  // A zero exit is not an admission on its own: the smoke also has to have named the canonical
  // conversation it admitted, so a child that left cleanly without doing so failed the run and its
  // own output is not repeated as the reason.
  const ok = run.status === 0 && conversationId !== null;
  return {
    ok,
    conversationId,
    summary: summary ?? `status=${run.status}`,
    output: ok || run.status !== 0 ? output : 'status=0 with no canonical synthetic C marker',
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
      // The one explicit tuple a dedicated run may name, so a child is pointed at the challenge of the
      // conversation this lane is about rather than at whichever active tuple is read first.
      WORKER_PROOF_CONVERSATION_ID: extra.tuple?.conversationId ?? null,
      WORKER_PROOF_CHALLENGE_ALIAS: extra.tuple?.challengeAlias ?? null,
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
      WORKER_OPERATOR_STAGE: extra.operatorStage ?? null,
      WORKER_OPERATOR_CASE_ID: extra.operatorCaseId ?? null,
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

/**
 * One staged operator call of the progression lane, in a process of its own: every step is a restart of
 * the same ordinary role, and each names the concrete case this driver read back for itself.
 */
function runOperatorStep(databaseUrl, ledgerDsn, clock, { stage, operatorCaseId }) {
  return runReadRole('--operator', databaseUrl, ledgerDsn, clock, {
    operatorStage: stage,
    operatorCaseId,
  });
}

/**
 * One continuation-queue or retention role of this file, in a process of its own, with this lane's
 * explicit inputs.
 */
function runQueueChild(role, databaseUrl, ledgerDsn, clock, extra = {}) {
  const run = runNode(
    SELF,
    [role],
    childEnv({
      DATABASE_URL: databaseUrl,
      WORKER_FIXTURE_LEDGER_DSN: ledgerDsn,
      WORKER_CLOCK: clock,
      WORKER_PHASE: extra.phase ?? null,
      WORKER_TEXT_CHOICE: extra.textChoice ?? null,
      WORKER_BATCH_SIZE: extra.batchSize === undefined || extra.batchSize === null ? null : `${extra.batchSize}`,
      WORKER_BATCH_OFFSET: extra.batchOffset === undefined || extra.batchOffset === null ? null : `${extra.batchOffset}`,
      WORKER_BATCH_SEND: extra.batchSend ?? null,
      WORKER_PROVE_SCOPE: extra.proveScope ?? null,
      WORKER_TICK_MODEL: extra.tickModel ?? null,
      WORKER_TICK_CONTEXTS:
        extra.tickContexts === undefined || extra.tickContexts === null ? null : `${extra.tickContexts}`,
    }),
  );
  const prefix = { '--admit-batch': 'READ_BATCH ', '--prove': 'READ_PROVE ', '--retention-tick': 'READ_RETENTION ' }[role] ?? 'READ_TICK ';
  return {
    ok: run.status === 0,
    report: run.json(prefix),
    output: boundedOutput(run.output, run.status),
  };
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
 *
 * `expected` names the instants this run expects a claim and a release to be written at. Both default to
 * the one operator instant the ordinary journeys make their whole session at, so a lane that walks the
 * operator through several restarts passes its own two instants and nothing else changes.
 */
function handoffAuditFacts(rows, handoff, caseId, expected = {}) {
  const claimAt = expected.claimAt ?? OPERATOR_CLOCK;
  const releaseAt = expected.releaseAt ?? OPERATOR_CLOCK;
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
  const atClaimInstant = (row) => isoOrNull(row.occurredAt) === claimAt;
  const atReleaseInstant = (row) => isoOrNull(row.occurredAt) === releaseAt;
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
      atReleaseInstant(row)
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
      atClaimInstant(row)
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
      atClaimInstant(row)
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
      atReleaseInstant(row)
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
      atReleaseInstant(row)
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
 * for it, its proven role and provenance, and the instant the relation stored.
 *
 * The counter and the ordered members are read inside one read-only `RepeatableRead` transaction scoped
 * to this tenant and this C, so a snapshot is of one instant and a page can never be held against a
 * longer membership read a moment later. The message each member was stamped from is read in that same
 * snapshot — its own case, direction, channel and stored reply-to — so a later reply's answers are the
 * rows themselves rather than a second read's. Nothing here is text: identities, enum members, digests
 * and instants only.
 */
async function readMembership(databaseUrl, conversationId) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const snapshot = await prisma.$transaction(
      async (tx) => {
        const conversation = await tx.conversation.findFirst({
          where: { companyId: COMPANY_ID, conversationId },
          select: { caseId: true, visibilityCounter: true },
        });
        const members = await tx.conversationMessageVisibility.findMany({
          where: { companyId: COMPANY_ID, conversationId },
          orderBy: { sequence: 'asc' },
          select: {
            sequence: true,
            messageId: true,
            caseId: true,
            role: true,
            provenance: true,
            createdAt: true,
            message: {
              select: { caseId: true, direction: true, channel: true, inReplyToMessageId: true },
            },
          },
        });
        return { conversation, members };
      },
      { isolationLevel: 'RepeatableRead', maxWait: 10_000, timeout: 20_000 },
    );
    return {
      counter: snapshot.conversation === null ? null : Number(snapshot.conversation.visibilityCounter),
      caseId: snapshot.conversation === null ? null : snapshot.conversation.caseId,
      members: snapshot.members.map((member) => ({
        sequence: Number(member.sequence),
        messageId: member.messageId,
        messageDigest: digest(member.messageId),
        role: member.role,
        provenance: member.provenance,
        createdAt: isoOrNull(member.createdAt),
        // The stored message's own facts: the membership row's case and its message's must be one.
        caseDigest: digest(member.caseId),
        caseMatches: member.message !== null && member.caseId === member.message.caseId,
        direction: member.message?.direction ?? null,
        channel: member.message?.channel ?? null,
        inReplyToMemberDigest:
          member.message?.inReplyToMessageId === null || member.message?.inReplyToMessageId === undefined
            ? null
            : digest(member.message.inReplyToMessageId),
      })),
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/**
 * The continuation queue's own rows, read on this driver's own connection and reduced to bounded facts.
 *
 * The parent never composes the application for this: what it compares is what the compiled services
 * committed — one accepted receipt per conversation, the active scoped issuance tuple, its prompt, the
 * held turn and the held link, the proof scope, the counted slot and its verdict, the completion, the
 * deterministic `identity_verified` audit the completion appended, and the continuation with its exact
 * scheduled fields. A conversation is named by the fixture that created it (`smoke`, `batch-1` …) from its
 * start key, and every identity inside a fact is a digest, so nothing here prints a row identifier, a
 * text, an address or a proof.
 *
 * The expected `identity_verified` event id of each completion is derived here with the compiled
 * product's own helper, from exactly the three facts that granted it, and nothing else is accepted in its
 * place.
 *
 * The expected opaque submission identity of each grant is derived here too, with the compiled helper
 * the slot store and the completer both use, from the row's own scoped verification and the public `S`
 * this run derives for that verification's own challenge alias. The stored reference is opaque, so it is
 * compared as a digest with that derivation, with the slot's own reference digest of the same label and
 * reservation, and with the verdict's; the slot's exact public `S` is compared as a digest against the
 * same intended value, and never reported.
 *
 * The intent and slot facts also carry the whole digest of the exact verification, issue key and
 * reservation each row holds, so the provider's own records can be bound to this application's rows
 * exactly, while a truncated diagnostic digest stays what it is: a label-to-label comparison.
 */
const byLabel = (a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0);

/** Ascending order of one binding tuple: the one sequence two stores' rows are compared in. */
const byTuple = (left, right) => {
  for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
    if (left[index] === right[index]) continue;
    return left[index] < right[index] ? -1 : 1;
  }
  return left.length - right.length;
};

/** The same order over whole rows, read through the named fields. */
const byFields =
  (...names) =>
  (left, right) =>
    byTuple(
      names.map((name) => `${left[name]}`),
      names.map((name) => `${right[name]}`),
    );

async function readQueueFacts(databaseUrl) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const { challengeSubmissionRequestId } = apiRequire('@teekirol/guardrails');
  const { identityVerifiedEventId } = apiRequire('./dist/conversations/proof-service.js');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const conversations = await prisma.conversation.findMany({ where: { companyId: COMPANY_ID } });
    const receipts = await prisma.conversationReceipt.findMany({ where: { companyId: COMPANY_ID } });
    const continuations = await prisma.conversationContinuation.findMany({ where: { companyId: COMPANY_ID } });
    const completions = await prisma.conversationProofCompletion.findMany({ where: { companyId: COMPANY_ID } });
    const intents = await prisma.conversationIssuanceIntent.findMany({ where: { companyId: COMPANY_ID } });
    const scopes = await prisma.conversationProofScope.findMany({ where: { companyId: COMPANY_ID } });
    const reservations = await prisma.verificationAttemptReservation.findMany({
      where: { companyId: COMPANY_ID },
    });
    const verdicts = await prisma.conversationProofVerdict.findMany({ where: { companyId: COMPANY_ID } });
    const turns = await prisma.conversationTurn.findMany({ where: { companyId: COMPANY_ID } });
    const deliveries = await prisma.inboundDelivery.findMany({ where: { companyId: COMPANY_ID } });
    const members = await prisma.conversationMessageVisibility.findMany({
      where: { companyId: COMPANY_ID },
      orderBy: [{ conversationId: 'asc' }, { sequence: 'asc' }],
    });
    const messages = await prisma.caseMessage.findMany({
      where: { companyId: COMPANY_ID, messageId: { in: members.map((member) => member.messageId) } },
      select: {
        messageId: true,
        direction: true,
        text: true,
        inReplyToMessageId: true,
        createdAt: true,
        caseId: true,
      },
    });
    const events = await prisma.auditEventRecord.findMany({
      where: { companyId: COMPANY_ID, kind: 'identity_verified' },
      orderBy: [{ occurredAt: 'asc' }, { eventId: 'asc' }],
      select: { eventId: true, caseId: true, occurredAt: true },
    });
    const caseCount = await prisma.serviceCase.count({ where: { companyId: COMPANY_ID } });
    const handoffs = await prisma.handoffRecord.count({ where: { companyId: COMPANY_ID } });
    const operations = await prisma.operation.count({ where: { companyId: COMPANY_ID } });
    const proposals = await prisma.actionProposalRecord.count({ where: { companyId: COMPANY_ID } });
    const quoteBindings = await prisma.guardQuoteBinding.count({ where: { companyId: COMPANY_ID } });
    const quarantines = await prisma.caseOriginQuarantine.count({ where: { companyId: COMPANY_ID } });

    const batchLabels = new Map();
    for (let index = 1; index <= QUEUE_BATCH_SIZE; index += 1) {
      batchLabels.set(queueStartKey(index), `batch-${index}`);
    }
    const labelByConversation = new Map(
      conversations.map((conversation) => [
        conversation.conversationId,
        batchLabels.get(conversation.startKey) ?? 'smoke',
      ]),
    );
    const label = (conversationId) => labelByConversation.get(conversationId) ?? 'unknown';
    const labelByVerification = new Map(
      intents.map((intent) => [intent.verificationId, label(intent.conversationId)]),
    );
    const messageById = new Map(messages.map((message) => [message.messageId, message]));
    /**
     * The intended public `S` of each verification, and the two opaque identities the product derives
     * from it: the public `S` itself as a digest, and the scoped submission reference the slot store and
     * the completer both write, computed by the compiled helper from that verification and that `S`
     * alone. Nothing is read back from a row to build it.
     */
    const intendedSubmission = new Map(
      intents.map((intent) => {
        const publicS = queueSubmissionId(intent.challengeAlias);
        return [
          intent.verificationId,
          {
            publicDigest: digest(publicS),
            opaqueDigest: digest(challengeSubmissionRequestId(COMPANY_ID, intent.verificationId, publicS)),
          },
        ];
      }),
    );

    const continuationFacts = continuations
      .map((row) => ({
        label: label(row.conversationId),
        conversationId: row.conversationId,
        clientMessageId: row.clientMessageId,
        challengeAlias: row.challengeAlias,
        caseDigest: digest(row.caseId),
        ownerDigest: digest(row.clientMessageId),
        aliasDigest: digest(row.challengeAlias),
        state: row.state,
        queuedAt: isoOrNull(row.queuedAt),
        dueAt: isoOrNull(row.dueAt),
        attemptCount: row.attemptCount,
        scheduleVersion: row.scheduleVersion,
        completedAt: isoOrNull(row.completedAt),
        retiredAt: isoOrNull(row.retiredAt),
      }))
      .sort(byLabel);
    const completionFacts = completions
      .map((row) => ({
        label: label(row.conversationId),
        verificationDigest: digest(row.verificationId),
        submissionDigest: digest(row.submissionRef),
        expectedSubmissionDigest: intendedSubmission.get(row.verificationId)?.opaqueDigest ?? null,
        publicSubmissionDigest: intendedSubmission.get(row.verificationId)?.publicDigest ?? null,
        attemptNumber: row.attemptNumber,
        state: row.state,
        grantedAt: isoOrNull(row.grantedAt),
        completedAt: isoOrNull(row.completedAt),
        caseDigest: digest(row.caseId),
        eventDigest: digest(identityVerifiedEventId(COMPANY_ID, row.verificationId, row.submissionRef)),
      }))
      .sort(byLabel);
    const intentFacts = intents
      .map((row) => ({
        label: label(row.conversationId),
        verificationDigest: digest(row.verificationId),
        verificationFull: fullDigest(row.verificationId),
        issueKeyFull: fullDigest(row.issueKey),
        aliasDigest: digest(row.challengeAlias),
        issueKeyDigest: digest(row.issueKey),
        state: row.state,
        generation: row.generation,
        activatedAt: isoOrNull(row.activatedAt),
        promptedAt: isoOrNull(row.promptedAt),
        terminalAt: isoOrNull(row.terminalAt),
      }))
      .sort(byLabel);
    const scopeFacts = scopes
      .map((row) => ({
        label: label(row.conversationId),
        verificationDigest: digest(row.verificationId),
        aliasDigest: digest(row.challengeAlias),
        issueKeyDigest: digest(row.issueKey),
        attemptLimit: row.attemptLimit,
        expiresAt: isoOrNull(row.expiresAt),
        recordedAt: isoOrNull(row.recordedAt),
      }))
      .sort(byLabel);
    const slotFacts = reservations
      .map((row) => ({
        label: labelByVerification.get(row.verificationId) ?? 'unknown',
        verificationDigest: digest(row.verificationId),
        verificationFull: fullDigest(row.verificationId),
        outcome: row.outcome,
        attemptNumber: row.attemptNumber,
        bound: row.apiSubmissionId !== null,
        submissionDigest: digest(row.submissionRef),
        apiSubmissionDigest: row.apiSubmissionId === null ? null : digest(row.apiSubmissionId),
        publicSubmissionDigest: intendedSubmission.get(row.verificationId)?.publicDigest ?? null,
        reservationFull: fullDigest(row.reservationId),
        reservedAt: isoOrNull(row.reservedAt),
      }))
      .sort((a, b) => byLabel(a, b) || a.attemptNumber - b.attemptNumber);
    const verdictFacts = verdicts
      .map((row) => ({
        label: labelByVerification.get(row.verificationId) ?? 'unknown',
        verificationDigest: digest(row.verificationId),
        submissionDigest: digest(row.submissionRef),
        result: row.result,
        attemptNumber: row.attemptNumber,
      }))
      .sort((a, b) => byLabel(a, b) || a.attemptNumber - b.attemptNumber);
    const turnFacts = turns
      .map((row) => ({
        label: label(row.conversationId),
        ownerDigest: digest(row.clientMessageId),
        state: row.state,
        reservedAt: isoOrNull(row.reservedAt),
      }))
      .sort(byLabel);
    const heldByLabel = {};
    for (const delivery of deliveries) {
      if (delivery.heldVerificationId === null) continue;
      const key = labelByVerification.get(delivery.heldVerificationId) ?? 'unknown';
      heldByLabel[key] = (heldByLabel[key] ?? 0) + 1;
    }
    const heldTotal = Object.values(heldByLabel).reduce((sum, count) => sum + count, 0);
    const receiptFacts = conversations
      .map((conversation) => {
        const rows = receipts.filter((row) => row.conversationId === conversation.conversationId);
        const first = rows[0] ?? null;
        return {
          label: label(conversation.conversationId),
          total: rows.length,
          accepted: rows.filter((row) => row.state === 'accepted').length,
          callerDigest: first === null ? null : digest(first.clientMessageId),
          serverMessageDigest: first === null || first.messageId === null ? null : digest(first.messageId),
          acceptedAt: first === null ? null : isoOrNull(first.acceptedAt),
          admissionOrdinal: first === null || first.admissionOrdinal === null ? null : Number(first.admissionOrdinal),
        };
      })
      .sort(byLabel);
    const memberFacts = conversations
      .map((conversation) => {
        const rows = members.filter((member) => member.conversationId === conversation.conversationId);
        const reply = rows.find((member) => member.provenance === 'model_reply') ?? null;
        const replyMessage = reply === null ? null : messageById.get(reply.messageId) ?? null;
        return {
          label: label(conversation.conversationId),
          conversationId: conversation.conversationId,
          shape: rows.map((member) => `${Number(member.sequence)}:${member.role}:${member.provenance}`),
          memberDigests: rows.map((member) => digest(member.messageId)),
          idDigest: digest(rows.map((member) => member.messageId).join(':')),
          createdAtDigest: digest(rows.map((member) => isoOrNull(member.createdAt)).join(':')),
          customerDigest: rows[0] === undefined ? null : digest(rows[0].messageId),
          customerCount: rows.filter((member) => member.role === 'customer').length,
          replyCount: rows.filter((member) => member.provenance === 'model_reply').length,
          replyDigest: reply === null ? null : digest(reply.messageId),
          reply:
            replyMessage === null
              ? null
              : {
                  direction: replyMessage.direction,
                  createdAt: isoOrNull(replyMessage.createdAt),
                  inReplyToDigest:
                    replyMessage.inReplyToMessageId === null ? null : digest(replyMessage.inReplyToMessageId),
                  textIsExpected: replyMessage.text === MODEL_REPLY_TEXT,
                  caseDigest: digest(replyMessage.caseId),
                },
        };
      })
      .sort(byLabel);
    const conversationFacts = conversations
      .map((conversation) => ({
        label: label(conversation.conversationId),
        conversationId: conversation.conversationId,
        casePresent: conversation.caseId !== null,
        caseDigest: conversation.caseId === null ? null : digest(conversation.caseId),
        admissionCounter: Number(conversation.admissionCounter),
        visibilityCounter: Number(conversation.visibilityCounter),
        retired: conversation.retiredAt !== null,
      }))
      .sort(byLabel);
    const eventFacts = events.map((row) => ({
      eventDigest: digest(row.eventId),
      caseDigest: digest(row.caseId),
      occurredAt: isoOrNull(row.occurredAt),
    }));
    const found = new Set(conversationFacts.map((conversation) => conversation.label));
    const missingBatch = [];
    for (let index = 1; index <= QUEUE_BATCH_SIZE; index += 1) {
      if (!found.has(`batch-${index}`)) missingBatch.push(`batch-${index}`);
    }

    return {
      conversationCount: conversations.length,
      smokeCount: conversationFacts.filter((conversation) => conversation.label === 'smoke').length,
      missingBatch,
      receipts: { total: receipts.length, distinctPairs: new Set(receipts.map((row) => `${row.conversationId}:${row.clientMessageId}`)).size, perConversation: receiptFacts },
      continuations: continuationFacts,
      completions: completionFacts,
      intents: intentFacts,
      scopes: scopeFacts,
      slots: slotFacts,
      verdicts: verdictFacts,
      turns: turnFacts,
      heldByLabel,
      heldTotal,
      members: memberFacts,
      conversations: conversationFacts,
      identityEvents: eventFacts,
      cases: caseCount,
      handoffs,
      operations,
      proposals,
      quoteBindings,
      quarantines,
      detail: JSON.stringify({
        conversations: conversations.length,
        acceptedReceipts: receiptFacts.reduce((sum, row) => sum + row.accepted, 0),
        continuations: continuationFacts.length,
        completions: completionFacts.length,
        intents: intentFacts.length,
        scopes: scopeFacts.length,
        slots: slotFacts.length,
        verdicts: verdictFacts.length,
        turns: turnFacts.length,
        heldLinks: heldTotal,
        identityEvents: eventFacts.length,
        replies: memberFacts.reduce((sum, row) => sum + row.replyCount, 0),
        cases: caseCount,
      }),
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/**
 * The provider's own ledger across every verification of this tenant, on this driver's own connection.
 *
 * Four independent, row-preserving reads — the issue entries, the realized acceptances, the check entries
 * and the realized results — each scoped to this tenant and each returned whole: no join, no group and no
 * count taken over another table, so no record can be hidden by, or invented from, its neighbour.
 *
 * Every row keeps the exact verification, issue key and — for the proof half — the correlation it was
 * realized under, with the instants and the typed verdict the acceptance reads: the issue entry clock, the
 * acceptance clock and the deadline it wrote, the check entry clock, and the result's outcome and
 * observed instant. The identity values are whole digests, so the parent binds them to this application's
 * own rows exactly while nothing here prints a key, an instant's owner or a proof.
 */
async function readQueueLedger(ledgerDsn) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: ledgerDsn });
  try {
    const issueEntries = await prisma.$queryRaw`
      SELECT verification_id, issue_key, entered_at
        FROM conversations_fixture.issuance_invocation
       WHERE company_id = ${COMPANY_ID}::uuid`;
    const issueAcceptances = await prisma.$queryRaw`
      SELECT verification_id, issue_key, accepted_at, expires_at
        FROM conversations_fixture.issuance_acceptance
       WHERE company_id = ${COMPANY_ID}::uuid`;
    const checkEntries = await prisma.$queryRaw`
      SELECT verification_id, issue_key, correlation, entered_at
        FROM conversations_fixture.proof_check_invocation
       WHERE company_id = ${COMPANY_ID}::uuid`;
    const checkResults = await prisma.$queryRaw`
      SELECT verification_id, issue_key, correlation, outcome, observed_at
        FROM conversations_fixture.proof_check_result
       WHERE company_id = ${COMPANY_ID}::uuid`;
    return {
      issueEntries: issueEntries
        .map((row) => ({
          verificationDigest: fullDigest(row.verification_id),
          issueKeyDigest: fullDigest(row.issue_key),
          enteredAt: isoOrNull(row.entered_at),
        }))
        .sort(byFields('verificationDigest', 'issueKeyDigest', 'enteredAt')),
      issueAcceptances: issueAcceptances
        .map((row) => ({
          verificationDigest: fullDigest(row.verification_id),
          issueKeyDigest: fullDigest(row.issue_key),
          acceptedAt: isoOrNull(row.accepted_at),
          expiresAt: isoOrNull(row.expires_at),
        }))
        .sort(byFields('verificationDigest', 'issueKeyDigest', 'acceptedAt')),
      checkEntries: checkEntries
        .map((row) => ({
          verificationDigest: fullDigest(row.verification_id),
          issueKeyDigest: fullDigest(row.issue_key),
          correlationDigest: fullDigest(row.correlation),
          enteredAt: isoOrNull(row.entered_at),
        }))
        .sort(byFields('verificationDigest', 'issueKeyDigest', 'correlationDigest', 'enteredAt')),
      checkResults: checkResults
        .map((row) => ({
          verificationDigest: fullDigest(row.verification_id),
          issueKeyDigest: fullDigest(row.issue_key),
          correlationDigest: fullDigest(row.correlation),
          outcome: row.outcome,
          observedAt: isoOrNull(row.observed_at),
        }))
        .sort(byFields('verificationDigest', 'issueKeyDigest', 'correlationDigest')),
    };
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/** The four provider record sets, in the order every comparison of them names them. */
const LEDGER_SETS = ['issueEntries', 'issueAcceptances', 'checkEntries', 'checkResults'];

/** How many whole rows each of those sets holds, as the one bounded value a check may report. */
const ledgerCounts = (ledger) =>
  JSON.stringify(Object.fromEntries(LEDGER_SETS.map((set) => [set, ledger[set].length])));

/** The binding tuple each of the four provider record sets carries, as one sorted sequence per set. */
const ledgerEvidence = (ledger) => {
  const fields = {
    issueEntries: ['verificationDigest', 'issueKeyDigest'],
    issueAcceptances: ['verificationDigest', 'issueKeyDigest'],
    checkEntries: ['verificationDigest', 'issueKeyDigest', 'correlationDigest'],
    checkResults: ['verificationDigest', 'issueKeyDigest', 'correlationDigest'],
  };
  return Object.fromEntries(
    Object.entries(fields).map(([set, names]) => [
      set,
      ledger[set].map((row) => names.map((name) => row[name])).sort(byTuple),
    ]),
  );
};

/**
 * Whether the provider's four whole record sets are exactly this application's own binding: one issue
 * entry and one acceptance per scoped issued intent, one check entry and one realized result per counted
 * reservation, each under that intent's own verification and issue key.
 *
 * The expectation comes from the application's rows alone — never from a provider row — and both sides
 * are compared as sorted multisets of whole tuples, so a duplicated provider record is never collapsed by
 * a deduplication and a truncated diagnostic digest is never mistaken for an identity.
 */
const sameEvidence = (ledger, facts) => {
  const issueKeyByVerification = new Map(
    facts.intents.map((row) => [row.verificationFull, row.issueKeyFull]),
  );
  const issues = facts.intents.map((row) => [row.verificationFull, row.issueKeyFull]).sort(byTuple);
  const proofs = facts.slots
    .map((row) => [
      row.verificationFull,
      issueKeyByVerification.get(row.verificationFull) ?? 'unbound',
      row.reservationFull,
    ])
    .sort(byTuple);
  const expected = { issueEntries: issues, issueAcceptances: issues, checkEntries: proofs, checkResults: proofs };
  const actual = ledgerEvidence(ledger);
  return Object.keys(expected).every((set) => JSON.stringify(actual[set]) === JSON.stringify(expected[set]));
};

/**
 * The one conversation's own binding for `sameEvidence`, taken from a retention snapshot.
 *
 * The intents and reservations are the snapshot's whole digests, selected and bound here by that
 * conversation alone: its issuance tuple and, through the verification that tuple names, the attempt
 * slots reserved under it. The tenant's other rows never enter, so one conversation's provider records
 * are compared as its own singletons rather than against a count of the tenant.
 */
const heldEvidence = (facts, conversationId) => {
  const intents = facts.intents.filter((row) => row.conversationId === conversationId);
  const verifications = new Set(intents.map((row) => row.verificationFull));
  return {
    intents,
    slots: facts.reservations.filter((row) => verifications.has(row.verificationFull)),
  };
};

// --------------------------------------------------------------------------- retention readback

/**
 * The retention lanes' own scoped snapshot, read independently on this driver's own connection.
 *
 * The compiled pass reports counts; this states the rows those counts are about. Everything is read
 * inside one `RepeatableRead` transaction scoped to this tenant, as read queries alone: no statement of
 * that transaction is issued in read-only mode, so the isolation is what keeps each snapshot of one
 * instant and no phase can be held against rows read a moment later. Every array is ordered by its own
 * unique key — and the cursor's membership keeps the order a walk reads it in — so two snapshots compare
 * wholesale. Every identifier leaves this function as a short digest except where a lane needs the value
 * itself to name a child's input — the conversation a `--page` child walks and the start key that names
 * it — and except the decision, checkpoint and logical-request bindings, which leave as whole digests so
 * that a checkpoint row's physical disappearance and a spent admission's decision survival are judged by
 * full equality and not by a truncated one. None of those values is ever printed.
 *
 * What it states is what retention is allowed to move and what it is not: the conversation's own start
 * row and its two deadlines, the accepted receipt with the checkpoint, decision and server message
 * identity it bound, whether the witness material and the checkpoint pointer are still there, the
 * disposal instant, the one occupied turn, that admission's own checkpoint row and its decision, the
 * replay fingerprints that decision originated at the `intake` stage, the queued continuation, the
 * committed transcript membership, the case origin, the scoped issuance tuple with the whole digest of
 * its verification and issue key, and the attempt reservation of that verification. Those whole digests
 * are what binds the provider's own record sets to this application's rows, and they are never printed.
 * A read that fails is `null`, never an empty snapshot.
 */
async function readRetentionFacts(databaseUrl) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const snapshot = await prisma.$transaction(
      async (db) => ({
        conversations: await db.conversation.findMany({
          where: { companyId: COMPANY_ID },
          orderBy: { conversationId: 'asc' },
          select: {
            conversationId: true,
            startKey: true,
            caseId: true,
            createdAt: true,
            retireAt: true,
            retiredAt: true,
            admissionCounter: true,
            visibilityCounter: true,
          },
        }),
        receipts: await db.conversationReceipt.findMany({
          where: { companyId: COMPANY_ID },
          orderBy: [{ conversationId: 'asc' }, { clientMessageId: 'asc' }],
          select: {
            conversationId: true,
            clientMessageId: true,
            messageId: true,
            decisionId: true,
            checkpointId: true,
            state: true,
            acceptedAt: true,
            replayExpiresAt: true,
            disposedAt: true,
            witnessDigest: true,
            admissionOrdinal: true,
          },
        }),
        turns: await db.conversationTurn.findMany({
          where: { companyId: COMPANY_ID },
          orderBy: { conversationId: 'asc' },
          select: { conversationId: true, clientMessageId: true, state: true, reservedAt: true },
        }),
        checkpoints: await db.guardInboxCheckpoint.findMany({
          where: { companyId: COMPANY_ID },
          orderBy: { checkpointId: 'asc' },
          select: { checkpointId: true, decisionId: true, messageId: true, intakeStatus: true },
        }),
        decisions: await db.guardDecisionRecord.findMany({
          where: { companyId: COMPANY_ID },
          orderBy: { decisionId: 'asc' },
          select: { decisionId: true, logicalRequestId: true, stage: true, evaluationSequence: true },
        }),
        fingerprints: await db.guardReplayFingerprint.findMany({
          where: { companyId: COMPANY_ID },
          orderBy: { scope: 'asc' },
          select: { logicalRequestId: true, stage: true, scope: true },
        }),
        continuations: await db.conversationContinuation.findMany({
          where: { companyId: COMPANY_ID },
          orderBy: [{ conversationId: 'asc' }, { clientMessageId: 'asc' }, { challengeAlias: 'asc' }],
          select: {
            conversationId: true,
            clientMessageId: true,
            state: true,
            queuedAt: true,
            dueAt: true,
            completedAt: true,
            retiredAt: true,
          },
        }),
        members: await db.conversationMessageVisibility.findMany({
          where: { companyId: COMPANY_ID },
          orderBy: [{ conversationId: 'asc' }, { sequence: 'asc' }],
          select: { conversationId: true, sequence: true, messageId: true, role: true, provenance: true, createdAt: true },
        }),
        origins: await db.caseOriginRecord.findMany({
          where: { companyId: COMPANY_ID },
          orderBy: { caseId: 'asc' },
          select: { caseId: true, origin: true, capability: true, classification: true, classifiedAt: true, writerGeneration: true },
        }),
        intents: await db.conversationIssuanceIntent.findMany({
          where: { companyId: COMPANY_ID },
          orderBy: { intentId: 'asc' },
          select: {
            conversationId: true,
            challengeAlias: true,
            verificationId: true,
            issueKey: true,
            state: true,
            generation: true,
            expiresAt: true,
            activatedAt: true,
            promptedAt: true,
            terminalAt: true,
          },
        }),
        reservations: await db.verificationAttemptReservation.findMany({
          where: { companyId: COMPANY_ID },
          orderBy: { reservationId: 'asc' },
          select: { verificationId: true, reservationId: true, attemptNumber: true, outcome: true, reservedAt: true },
        }),
      }),
      { isolationLevel: 'RepeatableRead', maxWait: 10_000, timeout: 20_000 },
    );

    const conversationDigest = new Map(
      snapshot.conversations.map((row) => [row.conversationId, digest(row.conversationId)]),
    );
    const facts = {
      conversations: snapshot.conversations.map((row) => ({
        conversationId: row.conversationId,
        idDigest: conversationDigest.get(row.conversationId),
        startKey: row.startKey,
        startDigest: digest(row.startKey),
        caseDigest: row.caseId === null ? null : digest(row.caseId),
        createdAt: isoOrNull(row.createdAt),
        retireAt: isoOrNull(row.retireAt),
        retiredAt: isoOrNull(row.retiredAt),
        admissionCounter: Number(row.admissionCounter),
        visibilityCounter: Number(row.visibilityCounter),
      })),
      receipts: snapshot.receipts.map((row) => ({
        conversationId: row.conversationId,
        conversationDigest: conversationDigest.get(row.conversationId),
        callerDigest: digest(row.clientMessageId),
        messageDigest: row.messageId === null ? null : digest(row.messageId),
        decisionDigest: row.decisionId === null ? null : fullDigest(row.decisionId),
        checkpointDigest: row.checkpointId === null ? null : fullDigest(row.checkpointId),
        state: row.state,
        acceptedAt: isoOrNull(row.acceptedAt),
        replayExpiresAt: isoOrNull(row.replayExpiresAt),
        disposedAt: isoOrNull(row.disposedAt),
        witnessPresent: row.witnessDigest !== null,
        admissionOrdinal: row.admissionOrdinal === null ? null : Number(row.admissionOrdinal),
      })),
      turns: snapshot.turns.map((row) => ({
        conversationId: row.conversationId,
        conversationDigest: conversationDigest.get(row.conversationId),
        ownerDigest: digest(row.clientMessageId),
        state: row.state,
        reservedAt: isoOrNull(row.reservedAt),
      })),
      checkpoints: snapshot.checkpoints.map((row) => ({
        checkpointDigest: fullDigest(row.checkpointId),
        decisionDigest: fullDigest(row.decisionId),
        messageDigest: row.messageId === null ? null : digest(row.messageId),
        intakeStatus: row.intakeStatus,
      })),
      decisions: snapshot.decisions.map((row) => ({
        decisionDigest: fullDigest(row.decisionId),
        logicalRequestDigest: fullDigest(row.logicalRequestId),
        stage: row.stage,
        evaluationSequence: row.evaluationSequence,
      })),
      fingerprints: snapshot.fingerprints.map((row) => ({
        logicalRequestDigest: fullDigest(row.logicalRequestId),
        stage: row.stage,
        scopeDigest: digest(row.scope),
      })),
      continuations: snapshot.continuations.map((row) => ({
        conversationId: row.conversationId,
        conversationDigest: conversationDigest.get(row.conversationId),
        ownerDigest: digest(row.clientMessageId),
        state: row.state,
        queuedAt: isoOrNull(row.queuedAt),
        dueAt: isoOrNull(row.dueAt),
        completedAt: isoOrNull(row.completedAt),
        retiredAt: isoOrNull(row.retiredAt),
      })),
      members: snapshot.members.map((row) => ({
        conversationDigest: conversationDigest.get(row.conversationId),
        sequence: Number(row.sequence),
        messageDigest: digest(row.messageId),
        role: row.role,
        provenance: row.provenance,
        createdAt: isoOrNull(row.createdAt),
      })),
      origins: snapshot.origins.map((row) => ({
        caseDigest: digest(row.caseId),
        origin: row.origin,
        capability: row.capability,
        classification: row.classification,
        classifiedAt: isoOrNull(row.classifiedAt),
        writerGeneration: row.writerGeneration,
      })),
      intents: snapshot.intents.map((row) => ({
        conversationId: row.conversationId,
        conversationDigest: conversationDigest.get(row.conversationId),
        challengeAlias: row.challengeAlias,
        aliasDigest: digest(row.challengeAlias),
        verificationId: row.verificationId,
        verificationDigest: digest(row.verificationId),
        verificationFull: fullDigest(row.verificationId),
        issueKeyFull: fullDigest(row.issueKey),
        state: row.state,
        generation: row.generation,
        expiresAt: isoOrNull(row.expiresAt),
        activatedAt: isoOrNull(row.activatedAt),
        promptedAt: isoOrNull(row.promptedAt),
        terminalAt: isoOrNull(row.terminalAt),
      })),
      reservations: snapshot.reservations.map((row) => ({
        verificationFull: fullDigest(row.verificationId),
        reservationFull: fullDigest(row.reservationId),
        attemptNumber: row.attemptNumber,
        outcome: row.outcome,
        reservedAt: isoOrNull(row.reservedAt),
      })),
    };
    const counts = {
      conversations: facts.conversations.length,
      receipts: facts.receipts.length,
      accepted: facts.receipts.filter((row) => row.state === 'accepted').length,
      spent: facts.receipts.filter((row) => row.state === 'spent').length,
      turns: facts.turns.length,
      checkpoints: facts.checkpoints.length,
      decisions: facts.decisions.length,
      intakeFingerprints: facts.fingerprints.filter((row) => row.stage === 'intake').length,
      continuations: facts.continuations.length,
      members: facts.members.length,
      origins: facts.origins.length,
      intents: facts.intents.length,
    };
    return { ...facts, counts, detail: JSON.stringify(counts) };
  } catch {
    return null;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/**
 * One admission of the snapshot, as the rows that decide whether retention moved it.
 *
 * A receipt's decision names the logical request whose `intake` fingerprints that admission covered, so
 * the checkpoint row and the fingerprint count are attributed through the decision the receipt itself
 * bound — never through an identifier this driver wrote or guessed. The immutable half is what disposal
 * may not touch: the caller and server message identities, the decision, the admission order and the two
 * instants it was accepted and is recoverable until.
 */
function retentionAdmissions(facts) {
  return facts.receipts.map((receipt) => {
    const decision = facts.decisions.find((row) => row.decisionDigest === receipt.decisionDigest) ?? null;
    const logicalRequestDigest = decision?.logicalRequestDigest ?? null;
    const turn = facts.turns.find((row) => row.conversationId === receipt.conversationId) ?? null;
    return {
      conversationDigest: receipt.conversationDigest,
      callerDigest: receipt.callerDigest,
      messageDigest: receipt.messageDigest,
      decisionDigest: receipt.decisionDigest,
      admissionOrdinal: receipt.admissionOrdinal,
      acceptedAt: receipt.acceptedAt,
      replayExpiresAt: receipt.replayExpiresAt,
      state: receipt.state,
      disposedAt: receipt.disposedAt,
      witnessPresent: receipt.witnessPresent,
      checkpointLinked: receipt.checkpointDigest !== null,
      checkpointPresent:
        receipt.decisionDigest !== null &&
        facts.checkpoints.some((row) => row.decisionDigest === receipt.decisionDigest),
      decisionPresent: decision !== null,
      intakeFingerprints: facts.fingerprints.filter(
        (row) => row.stage === 'intake' && row.logicalRequestDigest === logicalRequestDigest,
      ).length,
      turnPresent: turn !== null,
      turnOwnedByReceipt: turn !== null && turn.ownerDigest === receipt.callerDigest,
    };
  });
}

/** The immutable half of every admission, for a comparison across two phases. */
const immutableAdmissions = (facts) =>
  JSON.stringify(
    retentionAdmissions(facts)
      .map((row) => [
        row.conversationDigest,
        row.callerDigest,
        row.messageDigest,
        row.decisionDigest,
        row.admissionOrdinal,
        row.acceptedAt,
        row.replayExpiresAt,
      ])
      .sort(byTuple),
  );

/** Every conversation's own start row: what retirement may stamp and what nothing else may move. */
const startRows = (facts) =>
  JSON.stringify(
    facts.conversations
      .map((row) => [
        row.idDigest,
        row.startDigest,
        row.caseDigest,
        row.createdAt,
        row.retireAt,
        row.retiredAt,
        row.admissionCounter,
      ])
      .sort(byTuple),
  );

/** The same start row with the retirement column left out: the half no pass may ever move. */
const startRowBinding = (facts) =>
  JSON.stringify(
    facts.conversations
      .map((row) => [row.idDigest, row.startDigest, row.caseDigest, row.createdAt, row.retireAt, row.admissionCounter])
      .sort(byTuple),
  );

/**
 * One conversation's whole slice of a snapshot, as the held lane compares it across its phases.
 *
 * The lane is about one conversation and the rows behind its one admission, so the slice keeps exactly
 * those and nothing of the tenant's other conversation: its start row, its receipts, its occupied turn,
 * its continuations, its committed members, its own intent, its decision and checkpoint rows with the
 * fingerprints that decision originated at the `intake` stage, and the origin of the case it is bound
 * to. Two slices compare as strings, which is how a repeat that changed nothing is told apart from a
 * pass that did.
 */
function retentionSlice(facts, conversationId) {
  const conversation = facts.conversations.find((row) => row.conversationId === conversationId) ?? null;
  if (conversation === null) return null;
  const receipts = facts.receipts.filter((row) => row.conversationId === conversationId);
  const decisionDigests = new Set(receipts.map((row) => row.decisionDigest).filter((value) => value !== null));
  const decisions = facts.decisions.filter((row) => decisionDigests.has(row.decisionDigest));
  const logicalRequests = new Set(decisions.map((row) => row.logicalRequestDigest));
  return {
    conversation,
    receipts,
    turns: facts.turns.filter((row) => row.conversationId === conversationId),
    continuations: facts.continuations.filter((row) => row.conversationId === conversationId),
    intents: facts.intents.filter((row) => row.conversationId === conversationId),
    members: facts.members.filter((row) => row.conversationDigest === conversation.idDigest),
    decisions,
    checkpoints: facts.checkpoints.filter((row) => decisionDigests.has(row.decisionDigest)),
    intakeFingerprints: facts.fingerprints.filter(
      (row) => row.stage === 'intake' && logicalRequests.has(row.logicalRequestDigest),
    ).length,
    origins:
      conversation.caseDigest === null
        ? []
        : facts.origins.filter((row) => row.caseDigest === conversation.caseDigest),
  };
}

/**
 * What one active, unverified hold holds of itself, read independently on this driver's own connection.
 *
 * `readRetentionFacts` states the admission, the intent and the queue; this states the challenge the
 * intent activated, the hold that challenge keeps and the payload that makes it answerable — the rows
 * retention has to end, clear and remove. It is one `RepeatableRead` transaction of SELECTs scoped to
 * this tenant and this conversation alone:
 *
 *  * how many proof scopes this conversation has: this is the product's legitimate pre-proof path, so
 *    the expected count is zero, no scope row is read as a binding and this driver never writes one;
 *  * the conversation's one intended issuance, resolved by this tenant, this conversation and the exact
 *    admitted message id the calling lane generated, and required to carry that message as its own
 *    client message, with the case, client message, public alias, issue key, attempt ceiling and
 *    deadline it was prepared under — the binding a scope would otherwise be read for;
 *  * the verification record that intent names, required to belong to the same case, with its status,
 *    its attempts and its own deadline — the record whose status is the difference between a challenge
 *    that is still waiting and one that was abandoned;
 *  * how many numbered slots of that verification identity exist, how many verdicts and completions
 *    stand against it, and how many inbound deliveries are held by it, that count bound to the exact
 *    inbound message of the receipt the intent names — the hold itself, read as a count;
 *  * how many linked channels the intent's own case holds under exactly that verification identity —
 *    the grant, read as a count of `CaseLinkedChannel` rows of this tenant, this case and this
 *    verification, which is a different row set from the provider's records below and is never
 *    inferred from the slots, verdicts or completions;
 *  * whether the challenge's protected provider payload is present, read as a count of the payload rows
 *    of that exact intent id, on this tenant, and nothing else: only a canonical intent is counted, and
 *    the handle's value is never selected, so no routing secret of the fixture enters this process at
 *    all;
 *  * the case-scoped `verification_withheld` events, with their event ids, instants and closed details.
 *
 * Identities leave as digests except the two a binding is judged by — the whole verification identity
 * and the whole issue key — and a read that fails is `null` rather than a zero, so an unavailable
 * observation is never mistaken for an empty one.
 */
async function readActiveHoldFacts(databaseUrl, conversationId, admittedMessageId) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const snapshot = await prisma.$transaction(async (db) => {
      // This conversation is on the product's legitimate pre-proof path: no challenge of it was ever
      // proved, so it carries no `ConversationProofScope` row and none is created here. The count is
      // stated as a fact of this read, not worked around as a row that should have been there.
      const proofScopes = await db.conversationProofScope.count({
        where: { companyId: COMPANY_ID, conversationId },
      });
      // The exact intended issuance of this tenant and this conversation, resolved by the admitted
      // message id the calling lane generated and required to carry that message as its own client
      // message, so every count below can only ever be made under a canonical intent of this
      // conversation.
      const intents = await db.conversationIssuanceIntent.findMany({
        where: { companyId: COMPANY_ID, conversationId, clientMessageId: admittedMessageId },
        orderBy: { intentId: 'asc' },
        select: {
          intentId: true,
          conversationId: true,
          clientMessageId: true,
          caseId: true,
          verificationId: true,
          challengeAlias: true,
          issueKey: true,
          attemptLimit: true,
          expiresAt: true,
          preparedAt: true,
        },
      });
      const intent = intents.length === 1 ? intents[0] : null;
      if (intent === null) return null;
      const verification = await db.verificationRecord.findFirst({
        where: { companyId: COMPANY_ID, verificationId: intent.verificationId },
        select: {
          caseId: true,
          status: true,
          attemptsUsed: true,
          attemptsLimit: true,
          startedAt: true,
          expiresAt: true,
          completedAt: true,
          failureReason: true,
          secretsRecorded: true,
        },
      });
      // The Conversation's own case, read here rather than taken from the intent: the intent's case is
      // required to be it, so the binding below is provably this conversation's own and never a
      // neighbour's.
      const conversation = await db.conversation.findFirst({
        where: { companyId: COMPANY_ID, conversationId },
        select: { caseId: true },
      });
      if (conversation === null || conversation.caseId === null || conversation.caseId !== intent.caseId) {
        return null;
      }
      // That verification record must belong to the same case, and the receipt the intent was prepared
      // under must be this conversation's own, on this tenant and under the intent's own client message.
      // The inbound message it holds binds the hold's delivery count, so an intent with no receipt, or
      // with one whose message is not a canonical id, fails the whole snapshot rather than counting
      // every delivery the verification holds.
      if (verification === null || verification.caseId !== intent.caseId) return null;
      // The grants that case holds under exactly that verification. A linked channel is only ever
      // written through a succeeded verification of the same case, so this count is what "the
      // challenge granted nothing" states here, and it is its own row set rather than something
      // inferred from the slots, verdicts and completions above.
      const grants = await db.caseLinkedChannel.count({
        where: { companyId: COMPANY_ID, caseId: intent.caseId, verificationId: intent.verificationId },
      });
      const receipt = await db.conversationReceipt.findFirst({
        where: {
          companyId: COMPANY_ID,
          conversationId: intent.conversationId,
          clientMessageId: intent.clientMessageId,
        },
        select: { messageId: true },
      });
      if (receipt === null || typeof receipt.messageId !== 'string' || receipt.messageId.length === 0) {
        return null;
      }
      const heldWhere = {
        companyId: COMPANY_ID,
        heldVerificationId: intent.verificationId,
        messageId: receipt.messageId,
      };
      const where = { companyId: COMPANY_ID, verificationId: intent.verificationId };
      return {
        proofScopes,
        intent,
        verification,
        grants,
        slots: await db.verificationAttemptReservation.count({ where }),
        verdicts: await db.conversationProofVerdict.count({ where }),
        completions: await db.conversationProofCompletion.count({ where }),
        heldLinks: await db.inboundDelivery.count({ where: heldWhere }),
        handles: await db.conversationIssuanceHandle.count({ where: { intentId: intent.intentId } }),
        withdrawals: await db.auditEventRecord.findMany({
          where: { companyId: COMPANY_ID, caseId: intent.caseId, kind: 'verification_withheld' },
          orderBy: { occurredAt: 'asc' },
          select: { eventId: true, occurredAt: true, details: true, actorId: true, operationId: true },
        }),
      };
    }, { isolationLevel: 'RepeatableRead', maxWait: 10_000, timeout: 20_000 });
    if (snapshot === null || snapshot === undefined) return null;
    const intent = snapshot.intent;
    const verification = snapshot.verification ?? null;
    return {
      /** How many proof-scope rows this conversation carries: zero on this pre-proof path. */
      proofScopes: Number(snapshot.proofScopes),
      /**
       * The exact intended issuance of this conversation, as the identities a binding is judged by.
       *
       * This is the intent's own projection and not a `ConversationProofScope` row: this journey never
       * proved its challenge, so no scope stands behind it and none is claimed here.
       */
      issuanceBinding: {
        verificationDigest: digest(intent.verificationId),
        verificationFull: fullDigest(intent.verificationId),
        callerDigest: digest(intent.clientMessageId),
        caseDigest: digest(intent.caseId),
        aliasDigest: digest(intent.challengeAlias),
        issueKeyFull: fullDigest(intent.issueKey),
        attemptLimit: intent.attemptLimit,
        expiresAt: isoOrNull(intent.expiresAt),
        preparedAt: isoOrNull(intent.preparedAt),
      },
      verification: verification === null
        ? null
        : {
          status: verification.status,
          attemptsUsed: verification.attemptsUsed,
          attemptsLimit: verification.attemptsLimit,
          startedAt: isoOrNull(verification.startedAt),
          expiresAt: isoOrNull(verification.expiresAt),
          completedAt: isoOrNull(verification.completedAt),
          failureReason: verification.failureReason ?? null,
          secretsRecorded: verification.secretsRecorded,
        },
      slots: Number(snapshot.slots),
      verdicts: Number(snapshot.verdicts),
      /** How many linked channels that case holds under that exact verification: the grant, as a count. */
      grants: Number(snapshot.grants),
      completions: Number(snapshot.completions),
      heldLinks: Number(snapshot.heldLinks),
      handles: Number(snapshot.handles),
      withdrawals: snapshot.withdrawals.map((row) => {
        const details = typeof row.details === 'object' && row.details !== null ? row.details : null;
        return {
          eventDigest: fullDigest(row.eventId),
          occurredAt: isoOrNull(row.occurredAt),
          terminal: details === null ? null : details.terminal ?? null,
          /** How many keys that detail closed over: the exactness of its shape, never a key or value. */
          detailFields: details === null ? 0 : Object.keys(details).length,
          actorPresent: row.actorId !== null,
          operationPresent: row.operationId !== null,
        };
      }),
      /** The withdrawal events by their whole id, for a comparison with the product's own derivation. */
      withdrawalIds: snapshot.withdrawals.map((row) => row.eventId),
    };
  } catch {
    return null;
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

/**
 * The operator-progression lane's own exact snapshot of the one case a conversation is bound to.
 *
 * Every statement runs inside one repeatable-read transaction, so the facts are of one
 * instant, and every statement is scoped by this tenant, this C and the case that C is bound to: the
 * case is read back by its own `(companyId, caseId)` key, its transfer and its audit appends by that
 * case, and the transcript, turn and continuation rows by this C. No tenant-wide find-first decides
 * which case this lane is about, and no service DTO decides what that case's own rows are.
 *
 * The request's audit identity is not taken from a row's claim to be the request: the product's own
 * compiled derivation — tenant, case, transfer — is asked for the event id, and exactly one append of
 * this case may carry it.
 *
 * Every identifier leaves this function as a digest. The handoff appends of that case also leave in
 * read order, as event-id digests, so a later step has to extend that list rather than restate it. The
 * case id itself is returned only so this driver can name the concrete case to the operator calls it
 * makes, and it is never printed.
 *
 * `expected` carries the instants this lane's claim and release are written at, and means exactly what
 * it does for `handoffAuditFacts`. A read that fails is `null` rather than an empty snapshot.
 */
async function readProgressionFacts(databaseUrl, conversationId, expected = {}) {
  const { PrismaClient } = apiRequire('@teekirol/db');
  const { conversationHandoffRequestEventId } = apiRequire('./dist/handoffs/handoff-intake.service.js');
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    return await prisma.$transaction(
      async (tx) => {
        const conversation = await tx.conversation.findFirst({
          where: { companyId: COMPANY_ID, conversationId },
          select: { companyId: true, caseId: true, admissionCounter: true, visibilityCounter: true },
        });
        if (conversation === null || conversation.caseId === null) return null;
        const caseId = conversation.caseId;
        const [serviceCase, handoffs, audits, members, turns, continuations, operations, proposals] =
          await Promise.all([
            tx.serviceCase.findUnique({
              where: { companyId_caseId: { companyId: COMPANY_ID, caseId } },
              select: {
                status: true,
                ownerKind: true,
                ownerId: true,
                claimVersion: true,
                automationPaused: true,
              },
            }),
            tx.handoffRecord.findMany({
              where: { companyId: COMPANY_ID, caseId },
              orderBy: { createdAt: 'asc' },
              select: {
                handoffId: true,
                status: true,
                reason: true,
                requestedByKind: true,
                requestedByActorId: true,
                automationPaused: true,
                createdAt: true,
                acceptedAt: true,
                completedAt: true,
              },
            }),
            tx.auditEventRecord.findMany({
              where: { companyId: COMPANY_ID, caseId },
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
            }),
            tx.conversationMessageVisibility.findMany({
              where: { companyId: COMPANY_ID, conversationId },
              orderBy: { sequence: 'asc' },
              select: { sequence: true, messageId: true, role: true, provenance: true },
            }),
            tx.conversationTurn.count({ where: { companyId: COMPANY_ID, conversationId } }),
            tx.conversationContinuation.findMany({
              where: { companyId: COMPANY_ID, conversationId },
              orderBy: { queuedAt: 'asc' },
              select: { state: true },
            }),
            tx.operation.count({ where: { companyId: COMPANY_ID, caseId } }),
            tx.actionProposalRecord.count({ where: { companyId: COMPANY_ID, caseId } }),
          ]);

        const handoff = handoffs[0] ?? null;
        const requestAuditId =
          handoff === null ? null : conversationHandoffRequestEventId(COMPANY_ID, caseId, handoff.handoffId);
        const requestAppends =
          requestAuditId === null ? [] : audits.filter((row) => row.eventId === requestAuditId);
        // Every handoff append of this case in read order (its instant, then its event id), reduced to
        // digests: a later step has to extend this list, never reorder or replace it.
        const handoffEvents = audits
          .filter(
            (row) =>
              row.caseId === caseId &&
              (row.kind === 'handoff_started' || row.kind === 'handoff_completed'),
          )
          .map((row) => digest(row.eventId));

        return {
          caseId,
          caseDigest: digest(caseId),
          conversation: {
            companyMatches: conversation.companyId === COMPANY_ID,
            admissionCounter: Number(conversation.admissionCounter),
            visibilityCounter: Number(conversation.visibilityCounter),
          },
          case:
            serviceCase === null
              ? null
              : {
                  status: serviceCase.status,
                  ownerKind: serviceCase.ownerKind,
                  operatorOwned:
                    serviceCase.ownerKind === 'operator' && serviceCase.ownerId === OPERATOR_ACTOR_ID,
                  ownerIdAbsent: serviceCase.ownerId === null,
                  claimVersion: serviceCase.claimVersion,
                  automationPaused: serviceCase.automationPaused,
                },
          handoffCount: handoffs.length,
          handoff:
            handoff === null
              ? null
              : {
                  handoffDigest: digest(handoff.handoffId),
                  status: handoff.status,
                  reason: handoff.reason,
                  requestedByKind: handoff.requestedByKind,
                  automationPaused: handoff.automationPaused,
                  createdAt: isoOrNull(handoff.createdAt),
                  acceptedAt: isoOrNull(handoff.acceptedAt),
                  completedAt: isoOrNull(handoff.completedAt),
                  requestAuditCount: requestAppends.length,
                  requestAuditMatches:
                    requestAppends.length === 1 &&
                    requestAppends[0].kind === 'handoff_started' &&
                    requestAppends[0].details !== null &&
                    requestAppends[0].details.handoffRequestOnly === true,
                },
          memberShape: members.map(
            (member) => `${Number(member.sequence)}:${member.role}:${member.provenance}`,
          ),
          memberDigest: digest(members.map((member) => member.messageId).join(':')),
          turns: Number(turns),
          continuationStates: continuations.map((row) => row.state),
          operations: Number(operations),
          proposals: Number(proposals),
          auditByKind: audits.reduce((counts, row) => {
            counts[row.kind] = (counts[row.kind] ?? 0) + 1;
            return counts;
          }, {}),
          handoffAudits: handoffAuditFacts(audits, handoff, caseId, expected),
          handoffEvents,
        };
      },
      { isolationLevel: 'RepeatableRead', maxWait: 10_000, timeout: 20_000 },
    );
  } catch {
    return null;
  } finally {
    await prisma.$disconnect().catch(() => undefined);
  }
}

/**
 * Everything a repeat of one step of this lane has to leave exactly where it was: the case and its
 * ownership, the one transfer with its three instants, the appends beside it, the transcript, the
 * counters, the queued continuation and the booking-shaped rows that must stay at zero.
 *
 * Two reads of one unchanged state have the same signature, so a replay, a refusal or a read that wrote
 * nothing is compared as the whole of it and never as one count.
 */
const progressionSignature = (facts) =>
  JSON.stringify({
    case: facts.case,
    handoffCount: facts.handoffCount,
    handoff: facts.handoff,
    audits: facts.handoffAudits,
    events: facts.handoffEvents,
    byKind: facts.auditByKind,
    members: facts.memberShape,
    memberDigest: facts.memberDigest,
    turns: facts.turns,
    admission: facts.conversation.admissionCounter,
    visibility: facts.conversation.visibilityCounter,
    continuations: facts.continuationStates,
    operations: facts.operations,
    proposals: facts.proposals,
  });

/** The same signature, or the bounded absence of the read itself. */
const progressionDetail = (facts) =>
  facts === null ? 'the scoped read did not answer' : progressionSignature(facts);

/**
 * One step's appends are a prefix of the next step's: the same event ids in the same order, extended
 * only. A step that reissued, reordered or rewrote an append fails this even when the totals match.
 */
const progressionExtends = (earlier, later) =>
  earlier.length <= later.length && earlier.every((eventId, index) => later[index] === eventId);

/**
 * `--operator-progression`: one requested transfer followed through the same case by operator sessions
 * that are each a separate, freshly composed process.
 *
 * The case is settled the ordinary way first — the trusted admission, the preparation-only foundation,
 * the lifecycle's issue and activation, the matching proof and its completion — so the case this lane
 * walks is a genuinely verified one. The customer then asks for a person through the composition's own
 * handoff port, and one authenticated operator discovers that exact case, claims it at the version its
 * discovery reported, repeats the discovery and the claim as a fresh process at the accepted current
 * owner version, releases it from a second restart, and observes it once more from a later one; the
 * customer's own later request is the contract's typed terminal refusal.
 *
 * Every step is at an instant this driver supplied and no two steps share one, so the request, the
 * acceptance and the completion of the one transfer are three distinct instants and every append is
 * written at the instant of the step that made it. Between the steps the parent reads the same case back
 * on its own connection, inside one repeatable-read transaction scoped to this tenant, this C and that
 * case, and compares the whole of it: an idempotent repeat and a refusal both leave the signature
 * unchanged, and the two ownership calls move exactly the facts they ought to.
 *
 * This is the compiled service ports of one scratch application database with the installed SDK's own
 * admission. It mounts no operator route, listens on nothing, injects no fault anywhere and claims
 * nothing about mounted operator HTTP, a transactional outage or a same-case overlap.
 */
async function operatorProgressionJourney(application, ledger) {
  const expectedClocks = { claimAt: PROGRESSION_CLAIM_CLOCK, releaseAt: PROGRESSION_RELEASE_CLOCK };
  const verified = await verifiedCase(application, ledger, { textChoice: 'handoff' });
  if (verified === null) return;
  const { conversationId, challenge } = verified;
  const read = () => readProgressionFacts(application.url, conversationId, expectedClocks);
  // The provider's own ledger before anything asks for a person: the whole operator path below may move
  // neither the one issue nor the one proof.
  const issuanceBefore = await readProviderIssuanceCounts(ledger.url);
  const providerBefore = await readProviderLedger(ledger.url, challenge);

  // 1. Nothing has asked for a person yet: the verified case holds no transfer of any kind.
  const baseline = await read();
  if (baseline === null || baseline.case === null) {
    check(
      'the progression lane read the one case this conversation is bound to',
      false,
      'no case row was read for this C',
    );
    return;
  }
  // The concrete case, from this driver's own scoped readback: every operator call below names it.
  const caseId = baseline.caseId;
  check(
    'the verified case starts with no transfer, automation ownership at version one, its two guarded turns and the slot its completion still holds',
    baseline.conversation.companyMatches === true &&
      noHandoffAudits(baseline) &&
      baseline.handoffEvents.length === 0 &&
      baseline.handoffCount === 0 &&
      baseline.case.status === 'open' &&
      baseline.case.ownerKind === 'automation' &&
      baseline.case.claimVersion === 1 &&
      JSON.stringify(baseline.memberShape) ===
        JSON.stringify(['1:customer:receipt_linked_inbound', '2:assistant:issued_prompt']) &&
      baseline.turns === 1 &&
      JSON.stringify(baseline.continuationStates) === JSON.stringify(['queued']) &&
      baseline.conversation.admissionCounter === 1 &&
      baseline.operations === 0 &&
      baseline.proposals === 0,
    progressionDetail(baseline),
  );

  // 2. The customer's request, through the composition's own handoff port.
  const request = runHandoff(application.url, ledger.url, PROGRESSION_REQUEST_CLOCK, {
    conversationId,
    phase: 'progression-request',
    textChoice: 'handoff',
  });
  check(
    'an authorized direct request on the verified case queues one transfer at its persisted status',
    request.ok &&
      request.handoff?.request?.ok === true &&
      request.handoff.request.kind === 'handoff' &&
      request.handoff.request.status === 200 &&
      request.handoff.request.handoffStatus === 'requested',
    request.output,
  );

  const requested = await read();
  check(
    'the requested transfer is one row of this case, requested at that step\'s own instant and matched to the product\'s own request-audit identity',
    requested !== null &&
      requested.caseDigest === baseline.caseDigest &&
      requested.handoffCount === 1 &&
      requested.handoff !== null &&
      requested.handoff.status === 'requested' &&
      requested.handoff.reason === 'customer_request' &&
      requested.handoff.requestedByKind === 'customer' &&
      requested.handoff.automationPaused === false &&
      requested.handoff.createdAt === PROGRESSION_REQUEST_CLOCK &&
      requested.handoff.acceptedAt === null &&
      requested.handoff.completedAt === null &&
      requested.handoff.requestAuditCount === 1 &&
      requested.handoff.requestAuditMatches === true &&
      requested.handoffEvents.length === 1 &&
      onlyRequestAudit(requested) &&
      requested.case?.status === 'awaiting_operator' &&
      requested.case?.ownerKind === 'automation' &&
      requested.case?.claimVersion === 1 &&
      JSON.stringify(requested.memberShape) === JSON.stringify(baseline.memberShape) &&
      requested.conversation.admissionCounter === baseline.conversation.admissionCounter &&
      requested.conversation.visibilityCounter === baseline.conversation.visibilityCounter &&
      requested.turns === 1,
    progressionDetail(requested),
  );

  const requestedState = runReadRole('--state', application.url, ledger.url, PROGRESSION_REQUEST_CLOCK, {
    conversationId,
    phase: 'progression-requested',
    textChoice: 'handoff',
  });
  check(
    'the verified customer State reports that requested transfer',
    requestedState.ok &&
      requestedState.report?.state?.ok === true &&
      requestedState.report.state.access === 'verified' &&
      requestedState.report.state.handoffPresent === true &&
      requestedState.report.state.handoffStatus === 'requested',
    requestedState.output,
  );

  // 3. The same request again, from a fresh process before any operator touched the case: the queue item
  // it already wrote answers it, and nothing is appended a second time.
  const requestReplay = runHandoff(application.url, ledger.url, PROGRESSION_REQUEST_REPLAY_CLOCK, {
    conversationId,
    phase: 'progression-request-replay',
    textChoice: 'handoff',
  });
  check(
    'a fresh process repeats the same request and the one queue item answers it',
    requestReplay.ok &&
      requestReplay.handoff?.request?.ok === true &&
      requestReplay.handoff.request.kind === 'handoff' &&
      requestReplay.handoff.request.status === 200 &&
      requestReplay.handoff.request.handoffStatus === 'requested',
    requestReplay.output,
  );
  const afterRequestReplay = await read();
  check(
    'the repeated request appended no second transfer, no second request audit and no ownership append',
    afterRequestReplay !== null &&
      progressionSignature(afterRequestReplay) === progressionSignature(requested) &&
      afterRequestReplay.handoffCount === 1 &&
      onlyRequestAudit(afterRequestReplay),
    progressionDetail(afterRequestReplay),
  );

  // 4. One separately restarted, authenticated operator discovers that exact case and writes nothing.
  const discovery = runOperatorStep(application.url, ledger.url, PROGRESSION_DISCOVERY_CLOCK, {
    stage: 'discover',
    operatorCaseId: caseId,
  });
  check(
    'a restarted authenticated operator discovers exactly that case, still automation-owned at version one with the transfer requested',
    discovery.ok &&
      discovery.operator?.session === 'authenticated' &&
      discovery.operator.stage === 'discover' &&
      discovery.operator.caseDigest === baseline.caseDigest &&
      discovery.operator.containsCase === true &&
      discovery.operator.ownerKind === 'automation' &&
      discovery.operator.claimVersion === 1 &&
      discovery.operator.handoffStatus === 'requested' &&
      discovery.operator.claim === null &&
      discovery.operator.read === null &&
      discovery.operator.release === null,
    discovery.output,
  );
  const afterDiscovery = await read();
  check(
    'discovery wrote nothing: the case, the transfer and the appends are exactly as the request left them',
    afterDiscovery !== null && progressionSignature(afterDiscovery) === progressionSignature(requested),
    progressionDetail(afterDiscovery),
  );

  // 5. The claim, at the owner version that same discovery named for that exact case.
  const claim = runOperatorStep(application.url, ledger.url, PROGRESSION_CLAIM_CLOCK, {
    stage: 'claim',
    operatorCaseId: caseId,
  });
  check(
    'the operator claims the queued transfer using ownership version one and receives version two',
    claim.ok &&
      claim.operator?.containsCase === true &&
      claim.operator.claimVersion === 1 &&
      claim.operator.claim?.ok === true &&
      claim.operator.claim.ownerKind === 'operator' &&
      claim.operator.claim.claimVersion === 2 &&
      claim.operator.claim.handoffStatus === 'accepted' &&
      claim.operator.read?.ok === true &&
      claim.operator.read.status === 'awaiting_operator' &&
      claim.operator.read.ownerKind === 'operator' &&
      claim.operator.read.claimVersion === 2 &&
      claim.operator.read.isYours === true &&
      claim.operator.read.handoffStatus === 'accepted' &&
      claim.operator.release === null,
    claim.output,
  );

  const claimed = await read();
  check(
    'the claim is that one transfer accepted at its own instant, with one transaction-bound and one supplementary append and nothing released',
    claimed !== null &&
      claimed.caseDigest === baseline.caseDigest &&
      claimed.handoffCount === 1 &&
      claimed.handoff.handoffDigest === requested.handoff.handoffDigest &&
      claimed.handoff.status === 'accepted' &&
      claimed.handoff.createdAt === PROGRESSION_REQUEST_CLOCK &&
      claimed.handoff.acceptedAt === PROGRESSION_CLAIM_CLOCK &&
      claimed.handoff.completedAt === null &&
      claimed.handoff.requestAuditCount === 1 &&
      claimed.handoff.requestAuditMatches === true &&
      claimed.case.status === 'awaiting_operator' &&
      claimed.case.ownerKind === 'operator' &&
      claimed.case.operatorOwned === true &&
      claimed.case.claimVersion === 2 &&
      claimed.handoffAudits.requestOnly === 1 &&
      claimed.handoffAudits.transactionalClaim === 1 &&
      claimed.handoffAudits.supplementaryClaim === 1 &&
      claimed.handoffAudits.transactionalRelease === 0 &&
      claimed.handoffAudits.supplementaryRelease === 0 &&
      claimed.handoffAudits.unclassified === 0 &&
      claimed.handoffAudits.unlinked === 0 &&
      claimed.handoffAudits.offCase === 0 &&
      claimed.auditByKind['handoff_started'] === 3 &&
      claimed.auditByKind['handoff_completed'] === undefined &&
      claimed.handoffEvents.length === 3 &&
      progressionExtends(requested.handoffEvents, claimed.handoffEvents),
    progressionDetail(claimed),
  );

  // 6. A fresh process repeats the discovery and the claim at the accepted current owner version: the
  // product answers the same ownership state and appends nothing.
  const claimReplay = runOperatorStep(application.url, ledger.url, PROGRESSION_CLAIM_REPLAY_CLOCK, {
    stage: 'claim',
    operatorCaseId: caseId,
  });
  check(
    'a fresh discovery and claim at the accepted current owner version takes nothing again',
    claimReplay.ok &&
      claimReplay.operator?.containsCase === true &&
      claimReplay.operator.claimVersion === 2 &&
      claimReplay.operator.claim?.ok === true &&
      claimReplay.operator.claim.ownerKind === 'operator' &&
      claimReplay.operator.claim.claimVersion === 2 &&
      claimReplay.operator.claim.handoffStatus === 'accepted' &&
      claimReplay.operator.read?.ok === true &&
      claimReplay.operator.read.isYours === true &&
      claimReplay.operator.read.handoffStatus === 'accepted',
    claimReplay.output,
  );
  const afterClaimReplay = await read();
  check(
    'the claim replay appended nothing: the same accepted transfer, the same three started appends and none completed',
    afterClaimReplay !== null && progressionSignature(afterClaimReplay) === progressionSignature(claimed),
    progressionDetail(afterClaimReplay),
  );

  // 7. A second restart observes the case it still owns and returns it: the transfer completes and the
  // case is automation's again, still awaiting an operator.
  const release = runOperatorStep(application.url, ledger.url, PROGRESSION_RELEASE_CLOCK, {
    stage: 'release',
    operatorCaseId: caseId,
  });
  check(
    'a second restart observes the case it owns at version two and releases it at that version, leaving automation at version three and no transfer of its own',
    release.ok &&
      release.operator?.read?.ok === true &&
      release.operator.read.ownerKind === 'operator' &&
      release.operator.read.claimVersion === 2 &&
      release.operator.read.isYours === true &&
      release.operator.read.handoffStatus === 'accepted' &&
      release.operator.release?.ok === true &&
      release.operator.release.ownerKind === 'automation' &&
      release.operator.release.claimVersion === 3 &&
      release.operator.release.handoffStatus === null,
    release.output,
  );

  const released = await read();
  check(
    'the release completed that one transfer — requested, accepted and completed at three distinct supplied instants — beside exactly five appends',
    released !== null &&
      released.caseDigest === baseline.caseDigest &&
      released.handoffCount === 1 &&
      released.handoff.handoffDigest === requested.handoff.handoffDigest &&
      released.handoff.status === 'completed' &&
      released.handoff.reason === 'customer_request' &&
      released.handoff.requestedByKind === 'customer' &&
      released.handoff.createdAt === PROGRESSION_REQUEST_CLOCK &&
      released.handoff.acceptedAt === PROGRESSION_CLAIM_CLOCK &&
      released.handoff.completedAt === PROGRESSION_RELEASE_CLOCK &&
      released.handoff.requestAuditCount === 1 &&
      released.handoff.requestAuditMatches === true &&
      released.case.status === 'awaiting_operator' &&
      released.case.ownerKind === 'automation' &&
      released.case.operatorOwned === false &&
      released.case.ownerIdAbsent === true &&
      released.case.claimVersion === 3 &&
      released.handoffEvents.length === 5 &&
      progressionExtends(claimed.handoffEvents, released.handoffEvents) &&
      requestAndOperatorAudits(released),
    progressionDetail(released),
  );
  check(
    'the same members, the same counters, the same queued continuation and no booking-shaped row stand through both operator calls',
    released !== null &&
      JSON.stringify(released.memberShape) === JSON.stringify(requested.memberShape) &&
      released.memberDigest === requested.memberDigest &&
      released.conversation.admissionCounter === requested.conversation.admissionCounter &&
      released.conversation.visibilityCounter === requested.conversation.visibilityCounter &&
      released.turns === 1 &&
      JSON.stringify(released.continuationStates) === JSON.stringify(['queued']) &&
      released.operations === 0 &&
      released.proposals === 0,
    progressionDetail(released),
  );

  // 8. A later, fresh observation of the same case: it is still awaiting an operator, and the transfer it
  // just completed is no longer a current one this operator may act on.
  const observation = runOperatorStep(application.url, ledger.url, PROGRESSION_OBSERVE_CLOCK, {
    stage: 'observe',
    operatorCaseId: caseId,
  });
  check(
    'a later fresh operator session finds that case awaiting an operator under automation, with no transfer current and nothing for it to accept or release',
    observation.ok &&
      observation.operator?.session === 'authenticated' &&
      observation.operator.stage === 'observe' &&
      observation.operator.caseDigest === baseline.caseDigest &&
      observation.operator.read?.ok === true &&
      observation.operator.read.status === 'awaiting_operator' &&
      observation.operator.read.ownerKind === 'automation' &&
      observation.operator.read.claimVersion === 3 &&
      observation.operator.read.isYours === false &&
      observation.operator.read.releaseAllowed === false &&
      observation.operator.read.handoffStatus === null &&
      observation.operator.claim === null &&
      observation.operator.release === null,
    observation.output,
  );

  const completedState = runReadRole('--state', application.url, ledger.url, PROGRESSION_OBSERVE_CLOCK, {
    conversationId,
    phase: 'progression-completed',
    textChoice: 'handoff',
  });
  check(
    'the verified customer State reports that transfer as completed on the still-open case',
    completedState.ok &&
      completedState.report?.state?.ok === true &&
      completedState.report.state.access === 'verified' &&
      completedState.report.state.handoffPresent === true &&
      completedState.report.state.handoffStatus === 'completed',
    completedState.output,
  );

  // 9. The customer's own later request is the contract's typed terminal refusal, and it writes nothing.
  const closed = runHandoff(application.url, ledger.url, PROGRESSION_CLOSED_CLOCK, {
    conversationId,
    phase: 'progression-terminal',
    textChoice: 'handoff',
  });
  check(
    'the customer\'s later request is one typed `409 handoff_closed`',
    closed.ok &&
      closed.handoff?.request?.ok === false &&
      closed.handoff.request.status === 409 &&
      closed.handoff.request.code === 'handoff_closed',
    closed.output,
  );
  const final = await read();
  check(
    'the terminal refusal changed nothing: the same completed transfer, the same five appends and the same transcript',
    final !== null &&
      progressionSignature(final) === progressionSignature(released) &&
      requestAndOperatorAudits(final),
    progressionDetail(final),
  );

  // 10. The provider's own ledger, on its own connection: the issue and the proof of this one case, and
  // nothing the operator path could have added.
  const issuance = await readProviderIssuanceCounts(ledger.url);
  const provider = await readProviderLedger(ledger.url, challenge);
  check(
    'the provider ledger holds one realized issue from one issue invocation under one key and the one matched proof, at exactly the counts read before the request',
    issuance.acceptances === 1 &&
      issuance.keys === 1 &&
      issuance.invocations === 1 &&
      provider.invocations === 1 &&
      provider.results === 1 &&
      JSON.stringify(provider.outcomes) === JSON.stringify(['matched']) &&
      JSON.stringify(issuance) === JSON.stringify(issuanceBefore) &&
      JSON.stringify(provider) === JSON.stringify(providerBefore),
    JSON.stringify({ issuance, provider, issuanceBefore, providerBefore }),
  );

  note(
    'this lane is the compiled service ports of one scratch application database, with the installed SDK\'s own admission: the customer\'s request and State are the composition\'s handoff and read ports, and the operator calls are the compiled `OperatorCaseService` of their own DI context, authenticated with the deployment\'s configured principal',
    'no fault is injected anywhere in this lane, it mounts no operator route and opens no listener, so it is not mounted operator HTTP and it makes no claim about a transactional outage',
  );
  note(
    'no shared-case overlap is claimed: this lane drives one case one step at a time and never presents a text request and an explicit request together, and it uses no empty, locked, foreign or closed case as a control',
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
 * One committed member's own read-back facts, in the order the relation keeps them.
 *
 * Two independent reads of the transcript are compared by these tuples: a `238` prefix read before a
 * walk against the longer read after a later append, and a `239` snapshot against the `240` one a reply
 * made. They are identities, enum members, digests and instants, so a prefix that moved, reordered or
 * re-stamped a member cannot compare equal, and no text or identifier is printed.
 */
const memberTuples = (members) =>
  members.map((member) =>
    [
      member.sequence,
      member.messageId,
      member.role,
      member.provenance,
      member.createdAt,
      member.caseDigest,
      member.caseMatches,
      member.direction,
      member.channel,
      member.inReplyToMemberDigest,
    ].join(':'),
  );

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
 * One ordinary held continuation of that same conversation then does what the read journey's own child
 * does: it drafts once from the proved view and publishes the guard's reply through the product's own
 * writer, which takes the next committed position above the `239` members the fresh walk read. The last
 * page cursor that walk issued is used once more afterwards, against the `239` bound it captured, and
 * compared with the page it answered before; a second fresh walk of the `240` members is then held page
 * by page against an independent readback of the same rows.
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

  // 3. The transcript before the walk asks anything, read independently on this driver's own
  // connection: the two settled turns and every seeded member, in committed order.
  const beforeWalk = await readMembership(application.url, conversationId);
  const inboundDigest = beforeWalk.members[0]?.messageDigest ?? null;
  check(
    'before the first page the independent readback is 238 committed members that begin with the two settled turns',
    beforeWalk.counter === committedBeforeWalk &&
      beforeWalk.members.length === committedBeforeWalk &&
      beforeWalk.members.every((member, index) => member.sequence === index + 1) &&
      JSON.stringify(beforeWalk.members.slice(0, 2).map((member) => member.messageDigest)) ===
        JSON.stringify(authorized.report.page.memberDigests) &&
      typeof inboundDigest === 'string',
    JSON.stringify({ counter: beforeWalk.counter, members: beforeWalk.members.length }),
  );

  // 4. The first page of the walk, and the high water its own cursor carries.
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

  // 5. One further valid fixture member, published above the high water that cursor captured.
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

  // 6. The same cursor continued to the end of its walk: every later page inherits the size the walk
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

  // 7. The independent readback of the same rows, and the complete walk held against it.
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
    'the 238 members read before the first page still hold, member for member, after the one synthetic append',
    committed.members.length === committedAfterAppend &&
      JSON.stringify(memberTuples(committed.members).slice(0, committedBeforeWalk)) ===
        JSON.stringify(memberTuples(beforeWalk.members)),
    JSON.stringify({ prefix: committedBeforeWalk, committed: committed.members.length }),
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

  // 8. A fresh walk started after that publication: its own first page captures the newer high water,
  // and the later member is what its walk ends on. The cursor that walk's last page was asked with is
  // kept, because it is the one continuation this lane uses again afterwards.
  const freshPages = [];
  let freshNext = null;
  let lastPageCursor = null;
  for (let index = 0; index < MEMBERSHIP_FRESH_CLOCKS.length; index += 1) {
    const asked = index === 0 ? null : freshNext;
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
    if (freshNext === null) {
      lastPageCursor = asked;
      break;
    }
  }
  const freshWalked = freshPages.flatMap((page) => page.memberDigests ?? []);
  const lastPage = freshPages[freshPages.length - 1] ?? null;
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
  if (lastPageCursor === null || lastPage === null) {
    check('the fresh walk issued a cursor its last page could be asked with', false);
    return;
  }

  // 9. The transcript before the product's own writer runs: the independent readback of the 239 members
  // that fresh walk just read, and no final reply in it.
  const beforeReply = await readMembership(application.url, conversationId);
  check(
    'the independent readback before the publication is those 239 members, ending on the synthetic one and holding no reply',
    beforeReply.counter === committedAfterAppend &&
      beforeReply.members.length === committedAfterAppend &&
      JSON.stringify(memberTuples(beforeReply.members)) === JSON.stringify(memberTuples(committed.members)) &&
      beforeReply.members[beforeReply.members.length - 1]?.messageDigest === laterMember?.messageDigest &&
      beforeReply.members.every((member) => member.createdAt !== MEMBERSHIP_REPLY_CLOCK),
    JSON.stringify({ counter: beforeReply.counter, members: beforeReply.members.length }),
  );

  // 10. One genuine reply: the ordinary held continuation of this same already authorized conversation,
  // published by the product's own writer through the guard on this file's own in-process model port.
  const published = runReadRole('--maintain', application.url, ledger.url, MEMBERSHIP_REPLY_CLOCK, {
    conversationId,
    heldModel: 'model',
  });
  const heldView = published.heldView;
  check(
    'the fresh compiled maintenance child drafted exactly once, from this same conversation and the stored first admitted inbound',
    published.ok &&
      heldView?.calls === 1 &&
      heldView.heldModel === 'model' &&
      heldView.view?.channel === 'web_chat' &&
      heldView.view.conversationMatches === true &&
      heldView.view.conversationIdDigest === digest(conversationId) &&
      heldView.view.messageIdDigest === inboundDigest &&
      heldView.view.textMatchesCustomer === true &&
      heldView.view.requestedAt === MEMBERSHIP_REPLY_CLOCK,
    published.output,
  );
  check(
    'that one pass published exactly one guarded reply and reported no stage error, withholding or pause',
    published.ok &&
      published.maintenance?.errors === 0 &&
      published.maintenance.proof?.scanned === 1 &&
      published.maintenance.proof.replied === 1 &&
      published.maintenance.proof.withheld === 0 &&
      published.maintenance.proof.paused === 0,
    published.output,
  );

  // 11. The 240 members the writer left, read independently: one added member at the next committed
  // position, answering the stored first admitted inbound of this same scoped case.
  const afterReply = await readMembership(application.url, conversationId);
  const replyMember = afterReply.members[afterReply.members.length - 1] ?? null;
  check(
    'the append is one genuine model reply at commit position 240, in this case, answering the first admitted inbound',
    afterReply.counter === committedAfterAppend + 1 &&
      afterReply.members.length === committedAfterAppend + 1 &&
      JSON.stringify(memberTuples(afterReply.members).slice(0, committedAfterAppend)) ===
        JSON.stringify(memberTuples(beforeReply.members)) &&
      afterReply.members.every((member) => member.caseMatches && member.caseDigest === digest(afterReply.caseId)) &&
      replyMember !== null &&
      replyMember.sequence === committedAfterAppend + 1 &&
      replyMember.role === 'assistant' &&
      replyMember.provenance === 'model_reply' &&
      replyMember.createdAt === MEMBERSHIP_REPLY_CLOCK &&
      replyMember.direction === 'outbound' &&
      replyMember.channel === 'web_chat' &&
      replyMember.inReplyToMemberDigest === inboundDigest,
    JSON.stringify({
      counter: afterReply.counter,
      sequence: replyMember?.sequence ?? null,
      digest: replyMember?.messageDigest ?? null,
    }),
  );

  // 12. The last page cursor of the earlier walk, used once after that publication: the same terminal
  // page it answered before, still bounded by the high water it captured, so the new reply is excluded.
  // The page that walk ended on and the page this cursor answers now are both held against the suffix
  // of the independent `239`-member snapshot that the walk's own page offset names, so the re-use is
  // compared with the committed rows themselves and not only with the earlier answer.
  const replayed = runReadRole('--page', application.url, ledger.url, MEMBERSHIP_REPLAY_CLOCK, {
    conversationId,
    cursor: lastPageCursor,
  });
  const lastPageOffset = (freshPages.length - 1) * MEMBERSHIP_PAGE;
  const lastPageSlice = beforeReply.members.slice(lastPageOffset, lastPageOffset + MEMBERSHIP_PAGE);
  check(
    'the last page cursor answers the page it answered before the publication, the same 239-member suffix, and ends at a null cursor',
    replayed.ok &&
      replayed.report?.page?.ok === true &&
      replayed.report.requestedLimit === null &&
      replayed.report.page.count === lastPage.count &&
      replayed.report.page.idDigest === lastPage.idDigest &&
      JSON.stringify(replayed.report.page.memberDigests) === JSON.stringify(lastPage.memberDigests) &&
      JSON.stringify(replayed.report.page.roles) === JSON.stringify(lastPage.roles) &&
      replayed.report.page.createdAtDigest === lastPage.createdAtDigest &&
      replayed.report.page.replyTextMatches === 0 &&
      replayed.report.page.nextCursor === null &&
      lastPage.nextCursor === null &&
      pageMatchesSlice(lastPage, lastPageSlice) &&
      pageMatchesSlice(replayed.report.page, lastPageSlice),
    replayed.output,
  );
  const afterReplay = await readMembership(application.url, conversationId);
  check(
    'that one re-use changed nothing: the transcript is still the 240 members the reply left',
    JSON.stringify(memberTuples(afterReplay.members)) === JSON.stringify(memberTuples(afterReply.members)) &&
      afterReplay.counter === afterReply.counter,
    JSON.stringify({ counter: afterReplay.counter, members: afterReplay.members.length }),
  );

  // 13. A genuine fresh walk of those 240 members in 37-member pages, every page held against its own
  // slice of the independent snapshot, and the walk ending where that snapshot does.
  const finalSlices = [];
  for (let offset = 0; offset < afterReplay.members.length; offset += MEMBERSHIP_PAGE) {
    finalSlices.push(afterReplay.members.slice(offset, offset + MEMBERSHIP_PAGE));
  }
  const finalPages = [];
  let finalNext = null;
  for (let index = 0; index < MEMBERSHIP_FINAL_CLOCKS.length; index += 1) {
    const page = runReadRole('--page', application.url, ledger.url, MEMBERSHIP_FINAL_CLOCKS[index], {
      conversationId,
      ...(index === 0 ? { limit: MEMBERSHIP_PAGE } : { cursor: finalNext }),
    });
    if (page.ok !== true || page.report?.page?.ok !== true) {
      check('every page of the 240-member walk is a projected page of this case', false, page.output);
      return;
    }
    const slice = finalSlices[index] ?? [];
    check(
      `the 240-member walk's page ${index + 1} is its own ${slice.length} committed members, in order`,
      pageMatchesSlice(page.report.page, slice) &&
        page.report.requestedLimit === (index === 0 ? MEMBERSHIP_PAGE : null),
      page.output,
    );
    finalPages.push(page.report.page);
    finalNext = page.report.page.nextCursor;
    if (finalNext === null) break;
  }
  const finalWalked = finalPages.flatMap((page) => page.memberDigests ?? []);
  const lastFinalPage = finalPages[finalPages.length - 1] ?? null;
  const finalReplyTextMatches = finalPages.reduce((total, page) => total + (page.replyTextMatches ?? 0), 0);
  check(
    'the 240-member walk ends at a null cursor with one member more than the 239 walk, its last member the published reply and the only guarded reply text in its last page',
    finalNext === null &&
      finalPages.length === MEMBERSHIP_FINAL_CLOCKS.length &&
      finalPages.length === finalSlices.length &&
      finalWalked.length === committedAfterAppend + 1 &&
      finalReplyTextMatches === 1 &&
      lastFinalPage?.replyTextMatches === 1 &&
      finalWalked.slice(0, freshWalked.length).join(':') === freshWalked.join(':') &&
      finalWalked[finalWalked.length - 1] === replyMember?.messageDigest,
    JSON.stringify({
      pages: finalPages.length,
      members: finalWalked.length,
      replyTextMatches: finalReplyTextMatches,
      ended: finalNext === null,
    }),
  );

  note(
    'this lane claims the membership half of the group only: one trusted local customer, one already authorized case, 236 repository-stamped members at one tied instant and one later member, walked in 37-member pages against an independent readback, then the product writer\'s own guarded reply at 240, the last issued page cursor used once against its 239 bound, and a fresh 240-member walk compared page by page',
    'no foreign-identity probe, no cursor tampering, no concurrent insert or late attach, no crossed or tampered cursor matrix, no paused step replayed and no separate projection outage: the group stays partial',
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

/**
 * `--continuation-queue`: 33 real admissions, 33 ordinary proofs, and the compiled queue pass itself.
 *
 * The queue this lane reads and moves is the product's own: nothing here inserts, updates or deletes a
 * row, and no SQL of any kind is issued — every write on the application side is a compiled service call
 * and every read on the parent side is a plain SELECT on its own connection. The setup is therefore only
 * an *ordering* of ordinary operations: 33 conversations started and admitted through the real start and
 * guarded send services, drained by the existing preparation-only and full issuance roles at their own
 * fixed instants, and proved by two ordinary children — 32 of them at the match instant and the
 * last-created fixture one second later at its own. What the tests then assert is that the resulting
 * queue, its schedule, its one publication and the provider's ledger match that ordering exactly.
 *
 * The two model-free passes and the publishing pass are separate clean processes. The publishing child
 * composes two independent contexts on the same pair at the same injected instant and starts both passes
 * with `Promise.all`: nothing here imposes an interleaving, arranges a lock order, or claims that the two
 * passes overlapped, serialized or collided. What is claimed is only what the rows say afterwards — one
 * reply, one draft, one finished continuation, one visible member and 32 rows exactly where their own
 * scheduled instants left them.
 */
async function continuationQueueJourney(application, ledger) {
  // The compiled product's own deterministic event helper is what every read of this lane is judged by.
  if (!existsSync(join(API_DIR, 'dist/conversations/proof-service.js'))) {
    fatal('conversations/proof-service.js is missing. Run `pnpm build` first.');
  }

  /**
   * The queue's own total order, exactly as the compiled scan states it: the due instant, then C, M and H.
   * Two passes at one instant therefore read the same page in the same order, which is what makes an
   * expected page comparable with the rows that actually moved.
   */
  const dueOrder = (rows) => [...rows].sort(compareDue);
  function compareDue(left, right) {
    const keys = [
      [left.dueAt ?? '', right.dueAt ?? ''],
      [left.conversationId, right.conversationId],
      [left.clientMessageId, right.clientMessageId],
      [left.challengeAlias, right.challengeAlias],
    ];
    for (const [a, b] of keys) {
      if (a === b) continue;
      return a < b ? -1 : 1;
    }
    return 0;
  }
  /** Every row's scheduling tuple, by fixture label: the only thing a queue pass may move. */
  const schedules = (facts) =>
    JSON.stringify(
      facts.continuations.map((row) => [
        row.label,
        row.state,
        row.dueAt,
        row.attemptCount,
        row.scheduleVersion,
        row.completedAt,
      ]),
    );
  /** Every identity a pass must leave exactly as it found it. */
  const identities = (facts) =>
    JSON.stringify({
      receipts: facts.receipts,
      conversations: facts.conversations,
      intents: facts.intents,
      scopes: facts.scopes,
      slots: facts.slots,
      verdicts: facts.verdicts,
      completions: facts.completions,
      continuations: facts.continuations.map((row) => [
        row.label,
        row.ownerDigest,
        row.aliasDigest,
        row.caseDigest,
        row.queuedAt,
      ]),
      members: facts.members.map((row) => [row.label, row.shape, row.idDigest, row.replyDigest, row.reply]),
      events: facts.identityEvents,
      held: Object.entries(facts.heldByLabel).sort(),
      turns: facts.turns,
      effects: [facts.handoffs, facts.operations, facts.proposals, facts.quoteBindings, facts.quarantines],
    });
  /** The rows a pass moved, by label, with the schedule each of them carries now. */
  const moved = (before, after) => {
    const tuple = (row) =>
      JSON.stringify([row.state, row.dueAt, row.attemptCount, row.scheduleVersion, row.completedAt]);
    const previous = new Map(before.continuations.map((row) => [row.label, tuple(row)]));
    return after.continuations
      .filter((row) => previous.get(row.label) !== tuple(row))
      .map((row) => ({
        label: row.label,
        state: row.state,
        dueAt: row.dueAt,
        attemptCount: row.attemptCount,
        scheduleVersion: row.scheduleVersion,
        completedAt: row.completedAt,
      }));
  };
  const labelsOf = (rows) => JSON.stringify(rows.map((row) => row.label).sort());
  const replyTotal = (facts) => facts.members.reduce((sum, row) => sum + row.replyCount, 0);

  // 1. The one trusted admission: the smoke provisions this pair's principal, kid and proof scope and
  // admits its first turn. Everything below is that same owned synthetic subject and credential.
  const admission = runAdmission(application.url);
  check('the trusted smoke admitted one conversation with the proof scope', admission.ok, admission.output);
  if (!admission.ok) return;
  if (admission.conversationId === null) {
    check('the admitted conversation is named', false, 'the smoke printed no synthetic C');
    return;
  }
  console.log(`synthetic C digest=${digest(admission.conversationId)}`);

  // 2. The 32 further conversations: 32 predetermined start keys, one guarded send each, one instant.
  const batch = runQueueChild('--admit-batch', application.url, ledger.url, ADMISSION_CLOCK, {
    phase: 'queue-admit-batch',
  });
  check(
    '32 further ordinary starts were created and 32 ordinary guarded sends were accepted, with no replay and no refusal',
    batch.ok === true &&
      batch.report?.requested === QUEUE_BATCH_SIZE &&
      batch.report.started === QUEUE_BATCH_SIZE &&
      batch.report.created === QUEUE_BATCH_SIZE &&
      batch.report.replayed === 0 &&
      batch.report.accepted === QUEUE_BATCH_SIZE &&
      batch.report.conversationDigests.length === QUEUE_BATCH_SIZE &&
      batch.report.receiptDigests.length === QUEUE_BATCH_SIZE &&
      new Set(batch.report.conversationDigests).size === QUEUE_BATCH_SIZE &&
      Object.keys(batch.report.refusals ?? {}).length === 0,
    batch.output,
  );
  if (batch.ok !== true) return;

  // 3. 33 genuinely distinct admissions, read on this driver's own connection.
  const admitted = await readQueueFacts(application.url);
  check(
    'the tenant holds exactly 33 distinct conversations with one accepted receipt each, named by their own start keys',
    admitted.conversationCount === 33 &&
      admitted.smokeCount === 1 &&
      admitted.missingBatch.length === 0 &&
      admitted.receipts.total === 33 &&
      admitted.receipts.distinctPairs === 33 &&
      admitted.receipts.perConversation.length === 33 &&
      admitted.receipts.perConversation.every((row) => row.accepted === 1 && row.total === 1) &&
      admitted.receipts.perConversation.every((row) => row.admissionOrdinal === 1) &&
      admitted.cases === 0,
    admitted.detail,
  );
  if (admitted.conversationCount !== 33) return;

  // 4. The existing issuance roles, at their own fixed instants, in their own bounded pages.
  const preparePasses = [];
  let preparedTotal = 0;
  for (let pass = 0; pass < QUEUE_DRAIN_LIMIT; pass += 1) {
    const run = runIssuanceRole('--prepare', application.url, ledger.url, PREPARE_CLOCK);
    const prepared = run.ok ? run.report?.work?.prepared ?? 0 : 0;
    preparePasses.push({ ok: run.ok, prepared, output: run.output });
    if (!run.ok) break;
    preparedTotal += prepared;
    if (prepared === 0) break;
  }
  const prepareSettled =
    preparePasses.every((pass) => pass.ok) &&
    preparePasses.length >= 2 &&
    preparePasses[preparePasses.length - 1].prepared === 0;
  check(
    'the preparation-only passes drained every admitted turn into one prepared intent each, and then found nothing left',
    prepareSettled && preparedTotal === 33,
    `${JSON.stringify(preparePasses.map((pass) => pass.prepared))} | ${
      preparePasses.find((pass) => !pass.ok)?.output ?? ''
    }`,
  );
  if (!prepareSettled || preparedTotal !== 33) return;

  const issuePasses = [];
  let activatedTotal = 0;
  let promptedTotal = 0;
  for (let pass = 0; pass < QUEUE_DRAIN_LIMIT; pass += 1) {
    const run = runIssuanceRole('--issue', application.url, ledger.url, ISSUE_CLOCK);
    const activated = run.ok ? run.report?.issuance?.activated ?? 0 : 0;
    const prompted = run.ok ? run.report?.issuance?.prompted ?? 0 : 0;
    issuePasses.push({ ok: run.ok, activated, prompted, output: run.output });
    if (!run.ok) break;
    activatedTotal += activated;
    promptedTotal += prompted;
    if (activated === 0) break;
  }
  const issueSettled =
    issuePasses.every((pass) => pass.ok) &&
    issuePasses.length >= 2 &&
    issuePasses[issuePasses.length - 1].activated === 0;
  check(
    'the full lifecycle passes issued, activated and prompted exactly the 33 prepared intents, and then found nothing left',
    issueSettled && activatedTotal === 33 && promptedTotal === 33,
    `${JSON.stringify(issuePasses.map((pass) => [pass.activated, pass.prompted]))} | ${
      issuePasses.find((pass) => !pass.ok)?.output ?? ''
    }`,
  );
  if (!issueSettled || activatedTotal !== 33) return;

  // 5. Before any proof: the scoped tuple each lifecycle committed, its prompt, its receipt and its held
  // turn. The scope row and the counted slot are written by the submit itself, so they are read after it.
  const beforeProof = await readQueueFacts(application.url);
  const issuedShape = JSON.stringify(['1:customer:receipt_linked_inbound', '2:assistant:issued_prompt']);
  check(
    'before any proof the 33 cases hold one active scoped issuance tuple with its issued prompt, its accepted receipt and its held turn, and nothing of the proof path',
    beforeProof.conversationCount === 33 &&
      beforeProof.intents.length === 33 &&
      beforeProof.intents.every(
        (row) =>
          row.state === 'active' &&
          row.activatedAt === ISSUE_CLOCK &&
          row.promptedAt === ISSUE_CLOCK &&
          row.terminalAt === null,
      ) &&
      beforeProof.receipts.perConversation.every((row) => row.accepted === 1) &&
      beforeProof.members.length === 33 &&
      beforeProof.members.every((row) => JSON.stringify(row.shape) === issuedShape && row.replyCount === 0) &&
      beforeProof.turns.length === 33 &&
      beforeProof.heldTotal === 33 &&
      beforeProof.scopes.length === 0 &&
      beforeProof.slots.length === 0 &&
      beforeProof.verdicts.length === 0 &&
      beforeProof.completions.length === 0 &&
      beforeProof.continuations.length === 0 &&
      beforeProof.identityEvents.length === 0 &&
      beforeProof.cases === 33,
    beforeProof.detail,
  );
  note(
    'the proof scope and the counted slot are written by the submit, so before it they do not exist: the pre-proof facts are the active scoped tuple, its prompt, its receipt and its held turn',
  );
  if (beforeProof.intents.length !== 33) return;

  // 6. The ordinary proofs: 32 at the match instant, and the last-created fixture one instant later.
  const provedOthers = runQueueChild('--prove', application.url, ledger.url, MATCH_CLOCK, {
    phase: 'queue-prove-others',
    proveScope: 'others',
  });
  check(
    'one child offered the configured code to the 32 ordinary issued challenges and completed each grant',
    provedOthers.ok === true &&
      provedOthers.report?.activeTuples === 33 &&
      provedOthers.report.lastNamed === true &&
      provedOthers.report.selected === 32 &&
      provedOthers.report.verified === 32 &&
      provedOthers.report.completed === 32 &&
      provedOthers.report.aliasDigests.length === 32 &&
      new Set(provedOthers.report.aliasDigests).size === 32 &&
      Object.keys(provedOthers.report.refusals ?? {}).length === 0,
    provedOthers.output,
  );
  if (provedOthers.ok !== true) return;

  const provedLast = runQueueChild('--prove', application.url, ledger.url, QUEUE_LAST_CLOCK, {
    phase: 'queue-prove-last',
    proveScope: 'last',
  });
  check(
    'a separate child at the next instant proved and completed the last-created fixture, named by its own start key',
    provedLast.ok === true &&
      provedLast.report?.selected === 1 &&
      provedLast.report.verified === 1 &&
      provedLast.report.completed === 1 &&
      Object.keys(provedLast.report.refusals ?? {}).length === 0,
    provedLast.output,
  );
  if (provedLast.ok !== true) return;

  // 7. What the proofs committed, and the queue the ordinary completer wrote: 32 older rows and one later.
  const queued = await readQueueFacts(application.url);
  const targetLabel = `batch-${QUEUE_LAST_INDEX}`;
  const target = queued.continuations.find((row) => row.label === targetLabel) ?? null;
  const targetMember = queued.members.find((row) => row.label === targetLabel) ?? null;
  const olderRows = queued.continuations.filter((row) => row.label !== targetLabel);
  check(
    'each of the 33 cases settled exactly one verified proof: one scope of its own active tuple, one counted slot bound to its submission, one verified verdict',
    queued.scopes.length === 33 &&
      queued.slots.length === 33 &&
      queued.slots.every((slot) => slot.outcome === 'matched' && slot.bound === true && slot.attemptNumber === 1) &&
      queued.verdicts.length === 33 &&
      queued.verdicts.every((row) => row.result === 'verified' && row.attemptNumber === 1) &&
      queued.scopes.every((scope) => {
        const intent = queued.intents.find((row) => row.label === scope.label);
        return (
          intent !== undefined &&
          intent.state === 'active' &&
          intent.verificationDigest === scope.verificationDigest &&
          intent.aliasDigest === scope.aliasDigest &&
          intent.issueKeyDigest === scope.issueKeyDigest
        );
      }),
    queued.detail,
  );
  check(
    'each completion is completed exactly once, and its one deterministic identity audit names its own case at the grant instant',
    queued.completions.length === 33 &&
      queued.completions.every(
        (row) => row.state === 'completed' && row.attemptNumber === 1 && typeof row.completedAt === 'string',
      ) &&
      queued.identityEvents.length === 33 &&
      new Set(queued.identityEvents.map((event) => event.eventDigest)).size === 33 &&
      queued.identityEvents.every((event) => {
        const completion = queued.completions.find((row) => row.eventDigest === event.eventDigest);
        return (
          completion !== undefined &&
          completion.caseDigest === event.caseDigest &&
          completion.grantedAt === event.occurredAt
        );
      }),
    JSON.stringify({ completions: queued.completions.length, events: queued.identityEvents.length }),
  );
  check(
    'each grant stored the opaque submission reference this run derives from that challenge\'s own alias, and the slot and verdict it was counted for carry that same reference with the slot naming that public S',
    queued.completions.every((completion) => {
      const slot =
        queued.slots.find(
          (row) => row.label === completion.label && row.attemptNumber === completion.attemptNumber,
        ) ?? null;
      const verdict =
        queued.verdicts.find(
          (row) => row.label === completion.label && row.attemptNumber === completion.attemptNumber,
        ) ?? null;
      return (
        completion.expectedSubmissionDigest !== null &&
        completion.publicSubmissionDigest !== null &&
        completion.submissionDigest === completion.expectedSubmissionDigest &&
        slot !== null &&
        slot.submissionDigest === completion.submissionDigest &&
        slot.apiSubmissionDigest === completion.publicSubmissionDigest &&
        slot.publicSubmissionDigest === completion.publicSubmissionDigest &&
        verdict !== null &&
        verdict.submissionDigest === completion.submissionDigest
      );
    }),
    JSON.stringify({ completions: queued.completions.length }),
  );
  check(
    'the 33 continuations are the completer\'s own: queued, never attempted, 32 at the match instant and the last one later, still held, and no reply or handoff anywhere',
    queued.continuations.length === 33 &&
      queued.continuations.every(
        (row) =>
          row.state === 'queued' &&
          row.attemptCount === 0 &&
          row.scheduleVersion === 0 &&
          row.completedAt === null &&
          row.retiredAt === null,
      ) &&
      target !== null &&
      target.dueAt === QUEUE_LAST_CLOCK &&
      olderRows.length === 32 &&
      olderRows.every((row) => row.dueAt === MATCH_CLOCK) &&
      queued.turns.length === 33 &&
      queued.heldTotal === 33 &&
      queued.members.every((row) => row.replyCount === 0 && JSON.stringify(row.shape) === issuedShape) &&
      replyTotal(queued) === 0 &&
      queued.handoffs === 0 &&
      queued.operations === 0 &&
      queued.proposals === 0 &&
      queued.quoteBindings === 0 &&
      queued.quarantines === 0,
    queued.detail,
  );
  if (target === null || targetMember === null) return;

  // 8. The provider's own ledger, on its own connection: its four whole record sets, each bound to this
  // application's own issued intents and counted reservations, and nothing derived from them instead.
  const ledgerBefore = await readQueueLedger(ledger.url);
  check(
    'the provider realized exactly 33 issue entries, 33 acceptances, 33 check entries and 33 matched results, each under the verification, issue key and reservation this application bound',
    queued.intents.length === 33 &&
      queued.slots.length === 33 &&
      new Set(queued.intents.map((row) => row.verificationFull)).size === 33 &&
      new Set(queued.intents.map((row) => row.issueKeyFull)).size === 33 &&
      new Set(queued.slots.map((row) => row.verificationFull)).size === 33 &&
      ledgerBefore.issueEntries.length === 33 &&
      ledgerBefore.issueAcceptances.length === 33 &&
      ledgerBefore.checkEntries.length === 33 &&
      ledgerBefore.checkResults.length === 33 &&
      sameEvidence(ledgerBefore, queued) &&
      ledgerBefore.issueAcceptances.every((entry) => entry.acceptedAt === ISSUE_CLOCK) &&
      ledgerBefore.checkResults.every((entry) => entry.outcome === 'matched') &&
      ledgerBefore.checkResults.filter((entry) => entry.observedAt === MATCH_CLOCK).length === 32 &&
      ledgerBefore.checkResults.filter((entry) => entry.observedAt === QUEUE_LAST_CLOCK).length === 1,
    JSON.stringify({
      issueEntries: ledgerBefore.issueEntries.length,
      issueAcceptances: ledgerBefore.issueAcceptances.length,
      checkEntries: ledgerBefore.checkEntries.length,
      checkResults: ledgerBefore.checkResults.length,
    }),
  );

  // 9. The expected due pages, computed from the persisted rows themselves: the two model-free passes take
  // them in the queue's own order, and the later row is what is left for the publishing pass.
  const firstPage = dueOrder(olderRows).slice(0, QUEUE_PASS_PAGE);
  const secondPage = dueOrder(olderRows).slice(QUEUE_PASS_PAGE);
  check(
    'the queue names two ordered pages of 16 older continuations, and the later row is still due at its own instant',
    firstPage.length === QUEUE_PASS_PAGE &&
      secondPage.length === QUEUE_PASS_PAGE &&
      firstPage.every((row) => row.dueAt === MATCH_CLOCK) &&
      secondPage.every((row) => row.dueAt === MATCH_CLOCK) &&
      new Set(firstPage.map((row) => row.label)).size === QUEUE_PASS_PAGE &&
      new Set(secondPage.map((row) => row.label)).size === QUEUE_PASS_PAGE &&
      [...firstPage, ...secondPage].length === 32 &&
      target.dueAt !== null,
    JSON.stringify({ older: olderRows.length, page: QUEUE_PASS_PAGE }),
  );

  const passOne = runQueueChild('--tick', application.url, ledger.url, QUEUE_TICK_CLOCK, {
    phase: 'queue-tick-1',
    tickModel: 'none',
  });
  check(
    'the first model-free pass scanned one compiled page of 16 due rows and paused each of them, drafting nothing',
    passOne.ok === true &&
      passOne.report?.tickModel === 'none' &&
      passOne.report.contexts === 1 &&
      passOne.report.passes?.length === 1 &&
      passOne.report.passes[0].scanned === QUEUE_PASS_PAGE &&
      passOne.report.passes[0].paused === QUEUE_PASS_PAGE &&
      passOne.report.passes[0].replied === 0 &&
      passOne.report.passes[0].withheld === 0 &&
      passOne.report.modelCalls === 0,
    passOne.output,
  );
  if (passOne.ok !== true) return;

  const afterOne = await readQueueFacts(application.url);
  const movedOne = moved(queued, afterOne);
  check(
    'exactly the expected ordered due page moved: scheduleVersion 0 to 1, attemptCount 0 to 1 and due +135 on each, and nothing else',
    movedOne.length === QUEUE_PASS_PAGE &&
      labelsOf(movedOne) === labelsOf(firstPage) &&
      movedOne.every(
        (row) =>
          row.state === 'queued' &&
          row.dueAt === QUEUE_RESUME_CLOCK &&
          row.attemptCount === 1 &&
          row.scheduleVersion === 1 &&
          row.completedAt === null,
      ),
    JSON.stringify({ moved: movedOne.length, expected: firstPage.length }),
  );
  check(
    'that pass published nothing, released nothing and changed no identity',
    afterOne.members.every((row) => row.replyCount === 0) &&
      afterOne.turns.length === 33 &&
      afterOne.heldTotal === 33 &&
      replyTotal(afterOne) === 0 &&
      identities(afterOne) === identities(queued),
    afterOne.detail,
  );

  const passTwo = runQueueChild('--tick', application.url, ledger.url, QUEUE_TICK_CLOCK, {
    phase: 'queue-tick-2',
    tickModel: 'none',
  });
  check(
    'the second model-free pass at the same instant took the next page of 16 and paused each of them too',
    passTwo.ok === true &&
      passTwo.report?.contexts === 1 &&
      passTwo.report.passes?.length === 1 &&
      passTwo.report.passes[0].scanned === QUEUE_PASS_PAGE &&
      passTwo.report.passes[0].paused === QUEUE_PASS_PAGE &&
      passTwo.report.passes[0].replied === 0 &&
      passTwo.report.modelCalls === 0,
    passTwo.output,
  );
  if (passTwo.ok !== true) return;

  const afterTwo = await readQueueFacts(application.url);
  const movedTwo = moved(afterOne, afterTwo);
  const targetAfterTwo = afterTwo.continuations.find((row) => row.label === targetLabel) ?? null;
  check(
    'exactly the second expected page moved, the later eligible row was left untouched for its own pass, and nothing was published or released',
    movedTwo.length === QUEUE_PASS_PAGE &&
      labelsOf(movedTwo) === labelsOf(secondPage) &&
      movedTwo.every(
        (row) =>
          row.state === 'queued' &&
          row.dueAt === QUEUE_RESUME_CLOCK &&
          row.attemptCount === 1 &&
          row.scheduleVersion === 1,
      ) &&
      targetAfterTwo !== null &&
      targetAfterTwo.state === 'queued' &&
      targetAfterTwo.dueAt === QUEUE_LAST_CLOCK &&
      targetAfterTwo.attemptCount === 0 &&
      targetAfterTwo.scheduleVersion === 0 &&
      replyTotal(afterTwo) === 0 &&
      afterTwo.turns.length === 33 &&
      afterTwo.heldTotal === 33 &&
      identities(afterTwo) === identities(queued),
    afterTwo.detail,
  );

  // 10. The publishing pass: two independently composed contexts, started together, sharing one local
  // model port so that a second draft would be counted as a second call.
  const publishing = runQueueChild('--tick', application.url, ledger.url, QUEUE_TICK_CLOCK, {
    phase: 'queue-tick-publish',
    tickModel: 'model',
    tickContexts: QUEUE_TICK_CONTEXTS,
  });
  const passes = publishing.report?.passes ?? [];
  const repliedTotal = passes.reduce((sum, pass) => sum + (pass?.replied ?? 0), 0);
  const withheldTotal = passes.reduce((sum, pass) => sum + (pass?.withheld ?? 0), 0);
  check(
    'two independently composed contexts ran the compiled queue pass together at one instant: one reply between their summaries and exactly one draft, for the eligible remaining row',
    publishing.ok === true &&
      publishing.report?.tickModel === 'model' &&
      publishing.report.contexts === QUEUE_TICK_CONTEXTS &&
      passes.length === QUEUE_TICK_CONTEXTS &&
      repliedTotal === 1 &&
      withheldTotal === 0 &&
      publishing.report.modelCalls === 1 &&
      publishing.report.views?.length === 1 &&
      publishing.report.views[0].conversationIdDigest === digest(target.conversationId) &&
      publishing.report.views[0].messageIdDigest === targetMember.customerDigest &&
      publishing.report.views[0].channel === 'web_chat' &&
      publishing.report.views[0].textMatchesCustomer === true &&
      publishing.report.views[0].requestedAt === QUEUE_TICK_CLOCK &&
      JSON.stringify(publishing.report.views[0].fieldNames) ===
        JSON.stringify(['caseId', 'channel', 'conversationId', 'messageId', 'requestSummary', 'requestedAt', 'text']),
    publishing.output,
  );
  check(
    'the other context either scanned nothing or found its one candidate gone or paused, and it published nothing at all',
    passes.filter((pass) => (pass?.replied ?? 0) === 0).every(
      (pass) => (pass?.withheld ?? 0) === 0 && (pass?.scanned ?? 0) <= 1,
    ) && (passes[0]?.scanned ?? 0) <= 1 && (passes[1]?.scanned ?? 0) <= 1,
    JSON.stringify(passes),
  );

  // 11. The one publication, and everything it must and must not have left behind.
  const published = await readQueueFacts(application.url);
  const publishedTarget = published.continuations.find((row) => row.label === targetLabel) ?? null;
  const publishedMember = published.members.find((row) => row.label === targetLabel) ?? null;
  check(
    'that continuation finished with the terminal schedule the queue itself writes: due cleared, one instant stamped, no attempt counted and no retirement',
    publishedTarget !== null &&
      publishedTarget.state === 'completed' &&
      publishedTarget.completedAt === QUEUE_TICK_CLOCK &&
      publishedTarget.dueAt === null &&
      publishedTarget.attemptCount === 0 &&
      publishedTarget.scheduleVersion === 0 &&
      publishedTarget.retiredAt === null,
    JSON.stringify({ state: publishedTarget?.state ?? null }),
  );
  check(
    'exactly one visible model reply answers the held receipt message of that case, and the turn and link it held are released',
    publishedMember !== null &&
      JSON.stringify(publishedMember.shape) ===
        JSON.stringify([
          '1:customer:receipt_linked_inbound',
          '2:assistant:issued_prompt',
          '3:assistant:model_reply',
        ]) &&
      publishedMember.replyCount === 1 &&
      publishedMember.reply?.textIsExpected === true &&
      publishedMember.reply.direction === 'outbound' &&
      publishedMember.reply.createdAt === QUEUE_TICK_CLOCK &&
      publishedMember.reply.inReplyToDigest === publishedMember.customerDigest &&
      publishedTarget !== null &&
      publishedMember.reply.caseDigest === publishedTarget.caseDigest &&
      published.turns.filter((row) => row.label === targetLabel).length === 0 &&
      (published.heldByLabel[targetLabel] ?? 0) === 0 &&
      (published.conversations.find((row) => row.label === targetLabel)?.visibilityCounter ?? 0) === 3,
    published.detail,
  );
  check(
    'the 32 older continuations are exactly where their passes left them, and no proof, scope, slot, verdict, completion or audit moved',
    JSON.stringify(published.continuations.filter((row) => row.label !== targetLabel)) ===
      JSON.stringify(afterTwo.continuations.filter((row) => row.label !== targetLabel)) &&
      published.continuations
        .filter((row) => row.label !== targetLabel)
        .every((row) => row.state === 'queued' && row.completedAt === null && row.retiredAt === null) &&
      JSON.stringify(published.completions) === JSON.stringify(queued.completions) &&
      JSON.stringify(published.identityEvents) === JSON.stringify(queued.identityEvents) &&
      JSON.stringify(published.scopes) === JSON.stringify(queued.scopes) &&
      JSON.stringify(published.slots) === JSON.stringify(queued.slots) &&
      JSON.stringify(published.verdicts) === JSON.stringify(queued.verdicts) &&
      JSON.stringify(published.intents) === JSON.stringify(queued.intents) &&
      published.turns.filter((row) => row.label !== targetLabel).length === 32 &&
      published.heldTotal === 32 &&
      replyTotal(published) === 1 &&
      published.handoffs === 0 &&
      published.operations === 0 &&
      published.proposals === 0 &&
      published.quoteBindings === 0 &&
      published.quarantines === 0,
    published.detail,
  );

  // The compiled attached read of that one conversation, held against this driver's own read of the same
  // committed membership. This is a compiled port on the same composition, not a mounted route.
  const page = runReadRole('--page', application.url, ledger.url, QUEUE_TICK_CLOCK, {
    conversationId: target.conversationId,
    heldModel: 'model',
    phase: 'queue-published-page',
  });
  const committed = await readMembership(application.url, target.conversationId);
  check(
    'the compiled attached read serves that conversation\'s three turns as one page, member for member against this driver\'s own read',
    page.ok === true &&
      page.report?.page?.ok === true &&
      page.report.page.count === 3 &&
      page.report.page.replyTextMatches === 1 &&
      page.report.page.customerTextMatches === 1 &&
      pageMatchesSlice(page.report.page, committed.members),
    page.output,
  );

  // 12. A new process at the same instant: nothing due, nothing drafted, nothing changed.
  const repeatedPass = runQueueChild('--tick', application.url, ledger.url, QUEUE_TICK_CLOCK, {
    phase: 'queue-tick-repeat',
    tickModel: 'model',
  });
  check(
    'a new process at the same instant finds no due work, drafts nothing and publishes nothing',
    repeatedPass.ok === true &&
      repeatedPass.report?.passes?.length === 1 &&
      repeatedPass.report.passes[0].scanned === 0 &&
      repeatedPass.report.passes[0].paused === 0 &&
      repeatedPass.report.passes[0].replied === 0 &&
      repeatedPass.report.passes[0].withheld === 0 &&
      repeatedPass.report.modelCalls === 0,
    repeatedPass.output,
  );
  const afterRepeat = await readQueueFacts(application.url);
  check(
    'that pass changed no row: the same schedules, the same identities, one reply and no duplicate visible output',
    schedules(afterRepeat) === schedules(published) &&
      identities(afterRepeat) === identities(published) &&
      replyTotal(afterRepeat) === 1,
    afterRepeat.detail,
  );
  const ledgerRepeat = await readQueueLedger(ledger.url);
  check(
    'the provider ledger still holds the four whole record sets at the same bindings after that pass, each still exactly this application\'s own verification, issue key and reservation',
    JSON.stringify(ledgerRepeat) === JSON.stringify(ledgerBefore) && sameEvidence(ledgerRepeat, afterRepeat),
    JSON.stringify({
      issueEntries: ledgerRepeat.issueEntries.length,
      issueAcceptances: ledgerRepeat.issueAcceptances.length,
      checkEntries: ledgerRepeat.checkEntries.length,
      checkResults: ledgerRepeat.checkResults.length,
    }),
  );

  // 13. One more model-free pass at the next instant the rows themselves name.
  const resumePass = runQueueChild('--tick', application.url, ledger.url, QUEUE_RESUME_CLOCK, {
    phase: 'queue-tick-resume',
    tickModel: 'none',
  });
  check(
    'one model-free pass at the next bounded instant reached one older page again and paused each to the doubled wait, drafting nothing',
    resumePass.ok === true &&
      resumePass.report?.passes?.length === 1 &&
      resumePass.report.passes[0].scanned === QUEUE_PASS_PAGE &&
      resumePass.report.passes[0].paused === QUEUE_PASS_PAGE &&
      resumePass.report.passes[0].replied === 0 &&
      resumePass.report.modelCalls === 0,
    resumePass.output,
  );
  if (resumePass.ok !== true) return;

  const afterResume = await readQueueFacts(application.url);
  const resumeExpected = dueOrder(afterRepeat.continuations.filter((row) => row.label !== targetLabel)).slice(
    0,
    QUEUE_PASS_PAGE,
  );
  const movedResume = moved(afterRepeat, afterResume);
  check(
    'exactly that ordered page moved to scheduleVersion 2, attemptCount 2 and due +165, while the target stayed complete and every other row stood still',
    movedResume.length === QUEUE_PASS_PAGE &&
      labelsOf(movedResume) === labelsOf(resumeExpected) &&
      movedResume.every(
        (row) =>
          row.state === 'queued' &&
          row.dueAt === QUEUE_NEXT_DUE_CLOCK &&
          row.attemptCount === 2 &&
          row.scheduleVersion === 2 &&
          row.completedAt === null,
      ) &&
      (afterResume.continuations.find((row) => row.label === targetLabel)?.state ?? null) === 'completed' &&
      replyTotal(afterResume) === 1 &&
      afterResume.members.find((row) => row.label === targetLabel)?.replyDigest === publishedMember?.replyDigest &&
      afterResume.handoffs === 0 &&
      afterResume.operations === 0 &&
      afterResume.proposals === 0,
    JSON.stringify({ moved: movedResume.length, expected: resumeExpected.length }),
  );

  // 14. The provider's own ledger, once more: no queue pass issued, checked, or realized anything.
  const ledgerAfter = await readQueueLedger(ledger.url);
  check(
    'the provider ledger is exactly where the proofs left it after the later pass: the same four whole record sets, in the same multiplicities, still bound to this application\'s own verifications, issue keys and reservations',
    JSON.stringify(ledgerAfter) === JSON.stringify(ledgerBefore) && sameEvidence(ledgerAfter, afterResume),
    JSON.stringify({
      issueEntries: ledgerAfter.issueEntries.length,
      issueAcceptances: ledgerAfter.issueAcceptances.length,
      checkEntries: ledgerAfter.checkEntries.length,
      checkResults: ledgerAfter.checkResults.length,
    }),
  );

  note(
    'this lane is the compiled conversations composition driven as a service port on one scratch application database and the fixture provider\'s own ledger: it mounts no route, listens on nothing and makes no HTTP claim',
    'the two publishing contexts were started together with Promise.all and nothing here imposed an interleaving between them, so no overlap, serialization, lock order or compare-and-set collision is claimed: only the rows left behind are compared',
  );
  note(
    'the queue\'s own schedule is the compiled one: a first counted pause waits 15s and a second 30s, and the pages are the service\'s own scan limit of 16, so the rows at +135 and +165 are the instants the rows themselves name',
  );
}

/**
 * The bounded-disposal lane: 130 due admissions, and the pass that can only reach 128 of them.
 *
 * One trusted admission settles the credential and one occupied turn at the anchor; one ordinary batch
 * adds `RETENTION_BOUND_BATCH` further conversations, each its own start and its own guarded send, so the
 * tenant holds 130 pre-case admissions whose one recovery deadline is exactly the same instant. No case is
 * bound, nothing is issued and the provider is never contacted, which is what makes the provider's own
 * ledger a zero this lane can hold against.
 *
 * The pass is then run three times, one child at a time: at the 24-hour deadline the compiled retention
 * service walks its own default bound of four pages of thirty-two candidates and spends exactly 128; a
 * fresh child spends the two the bound did not reach; a third fresh child finds no candidate and writes
 * nothing. Nothing is overlapped and nothing is raced — the observation is the bound itself, held against
 * the rows rather than asserted from the pass's own line.
 */
async function retentionBoundJourney(application, ledger) {
  const expectedAdmissions = RETENTION_BOUND_BATCH + 1;

  // 1. The trusted admission: this pair's credential, and the baseline pre-case turn.
  const admission = runAdmission(application.url);
  check('the trusted smoke provisioned the credential and admitted the baseline pre-case turn', admission.ok, admission.output);
  if (!admission.ok) return;

  // 2. The further ordinary conversations, at the anchor, on the same owned subject and credential.
  const batch = runQueueChild('--admit-batch', application.url, ledger.url, ADMISSION_CLOCK, {
    phase: 'retention-bound-batch',
    batchSize: RETENTION_BOUND_BATCH,
    batchOffset: 0,
  });
  check(
    `${RETENTION_BOUND_BATCH} further ordinary starts were created and ${RETENTION_BOUND_BATCH} ordinary guarded sends were accepted, with no replay and no refusal`,
    batch.ok === true &&
      batch.report?.requested === RETENTION_BOUND_BATCH &&
      batch.report.started === RETENTION_BOUND_BATCH &&
      batch.report.created === RETENTION_BOUND_BATCH &&
      batch.report.replayed === 0 &&
      batch.report.sent === RETENTION_BOUND_BATCH &&
      batch.report.accepted === RETENTION_BOUND_BATCH &&
      new Set(batch.report.conversationDigests).size === RETENTION_BOUND_BATCH &&
      Object.keys(batch.report.refusals ?? {}).length === 0,
    batch.output,
  );
  if (batch.ok !== true) return;

  // 3. The phase before any pass: the rows, read on this driver's own connection, and the provider's four
  // record sets read whole on its own.
  const ledgerBefore = await readQueueLedger(ledger.url);
  const before = await readRetentionFacts(application.url);
  if (before === null) {
    check('the tenant snapshot could be read independently', false, 'the scoped repeatable-read snapshot failed');
    return;
  }
  const due = retentionAdmissions(before);
  check(
    `the tenant holds exactly ${expectedAdmissions} pre-case admissions at the anchor: one accepted receipt each, with its witness, its checkpoint row and its decision, and one occupied turn per conversation`,
    before.counts.conversations === expectedAdmissions &&
      before.counts.receipts === expectedAdmissions &&
      before.counts.accepted === expectedAdmissions &&
      before.counts.spent === 0 &&
      before.counts.turns === expectedAdmissions &&
      before.counts.intents === 0 &&
      before.counts.continuations === 0 &&
      before.counts.members === 0 &&
      before.counts.origins === 0 &&
      due.length === expectedAdmissions &&
      due.every(
        (row) =>
          row.state === 'accepted' &&
          row.disposedAt === null &&
          row.witnessPresent === true &&
          row.checkpointLinked === true &&
          row.checkpointPresent === true &&
          row.decisionPresent === true &&
          row.intakeFingerprints >= 1 &&
          row.turnOwnedByReceipt === true &&
          row.admissionOrdinal === 1 &&
          row.acceptedAt === ADMISSION_CLOCK &&
          row.replayExpiresAt === RETENTION_DISPOSAL_CLOCK,
      ),
    before.detail,
  );
  check(
    'every one of them is unretired, is bound to no case, was created at the anchor and carries its retirement deadline thirty days later',
    before.conversations.length === expectedAdmissions &&
      before.conversations.every(
        (row) =>
          row.retiredAt === null &&
          row.caseDigest === null &&
          row.createdAt === ADMISSION_CLOCK &&
          row.retireAt === RETENTION_CUTOFF &&
          row.admissionCounter === 1,
      ),
    before.detail,
  );
  check(
    'the same provider ledger holds no row at all in its four tenant-scoped record sets before any pass: no issue entry, no acceptance, no check entry and no realized result',
    LEDGER_SETS.every((set) => ledgerBefore[set].length === 0),
    ledgerCounts(ledgerBefore),
  );
  if (before.counts.accepted !== expectedAdmissions) return;

  // 4. The first ordinary pass at the 24-hour deadline: exactly the compiled bound, and not one more.
  const first = runQueueChild('--retention-tick', application.url, ledger.url, RETENTION_DISPOSAL_CLOCK, {
    phase: 'retention-bound-first',
  });
  const firstSummary = first.report?.summary ?? null;
  check(
    `one ordinary retention tick at the 24-hour deadline spent exactly the bound of ${RETENTION_TICK_BOUND} candidates and released their turns, with nothing deferred, paused, withheld or retired`,
    first.ok === true &&
      firstSummary !== null &&
      firstSummary.scannedReplay === RETENTION_TICK_BOUND &&
      firstSummary.spent === RETENTION_TICK_BOUND &&
      firstSummary.released === RETENTION_TICK_BOUND &&
      firstSummary.withheld === 0 &&
      firstSummary.deferred === 0 &&
      firstSummary.replayed === 0 &&
      firstSummary.paused === 0 &&
      firstSummary.scannedRetirements === 0 &&
      firstSummary.retired === 0,
    `${JSON.stringify(firstSummary)} | ${first.output}`,
  );
  if (firstSummary === null) return;

  const afterFirst = await readRetentionFacts(application.url);
  if (afterFirst === null) {
    check('the tenant snapshot after the first pass could be read independently', false, 'the scoped snapshot failed');
    return;
  }
  const spentFirst = retentionAdmissions(afterFirst);
  const unspentFirst = spentFirst.filter((row) => row.state !== 'spent');
  check(
    `exactly ${RETENTION_TICK_BOUND} receipts are spent at the disposal instant with their witness material and checkpoint pointer cleared, their checkpoint row and their decision's intake fingerprints deleted, and their occupied turn released`,
    spentFirst.filter((row) => row.state === 'spent').length === RETENTION_TICK_BOUND &&
      spentFirst
        .filter((row) => row.state === 'spent')
        .every(
          (row) =>
            row.disposedAt === RETENTION_DISPOSAL_CLOCK &&
            row.witnessPresent === false &&
            row.checkpointLinked === false &&
            row.checkpointPresent === false &&
            row.intakeFingerprints === 0 &&
            row.turnPresent === false &&
            row.decisionPresent === true &&
            row.callerDigest !== null &&
            row.messageDigest !== null,
        ),
    afterFirst.detail,
  );
  check(
    `the ${expectedAdmissions - RETENTION_TICK_BOUND} admissions the bound did not reach are untouched: still accepted, still witnessed, their checkpoint row and their occupied turn still in place`,
    unspentFirst.length === expectedAdmissions - RETENTION_TICK_BOUND &&
      unspentFirst.every(
        (row) =>
          row.state === 'accepted' &&
          row.disposedAt === null &&
          row.witnessPresent === true &&
          row.checkpointLinked === true &&
          row.checkpointPresent === true &&
          row.intakeFingerprints >= 1 &&
          row.turnOwnedByReceipt === true,
      ),
    afterFirst.detail,
  );
  const spentDecisionDigests = new Set(
    spentFirst.filter((row) => row.state === 'spent').map((row) => row.decisionDigest),
  );
  const untouchedDecisionDigests = new Set(unspentFirst.map((row) => row.decisionDigest));
  check(
    `the physical checkpoint table holds exactly the ${expectedAdmissions - RETENTION_TICK_BOUND} untouched admissions' rows after the first pass, with no row left for a spent decision`,
    afterFirst.counts.checkpoints === expectedAdmissions - RETENTION_TICK_BOUND &&
      afterFirst.checkpoints.length === unspentFirst.length &&
      afterFirst.checkpoints.every((row) => untouchedDecisionDigests.has(row.decisionDigest)) &&
      afterFirst.checkpoints.every((row) => !spentDecisionDigests.has(row.decisionDigest)),
    afterFirst.detail,
  );
  check(
    'the immutable half of every admission is the one this lane admitted, and no start row moved or was retired',
    immutableAdmissions(afterFirst) === immutableAdmissions(before) &&
      startRowBinding(afterFirst) === startRowBinding(before) &&
      afterFirst.conversations.every((row) => row.retiredAt === null),
    afterFirst.detail,
  );

  // 5. A fresh child for the two the bound did not reach.
  const second = runQueueChild('--retention-tick', application.url, ledger.url, RETENTION_DISPOSAL_CLOCK, {
    phase: 'retention-bound-second',
  });
  const secondSummary = second.report?.summary ?? null;
  check(
    `a fresh child at the same instant read the ${expectedAdmissions - RETENTION_TICK_BOUND} admissions the bound had left and spent both of them`,
    second.ok === true &&
      secondSummary !== null &&
      secondSummary.scannedReplay === expectedAdmissions - RETENTION_TICK_BOUND &&
      secondSummary.spent === expectedAdmissions - RETENTION_TICK_BOUND &&
      secondSummary.released === expectedAdmissions - RETENTION_TICK_BOUND &&
      secondSummary.deferred === 0 &&
      secondSummary.paused === 0 &&
      secondSummary.retired === 0,
    `${JSON.stringify(secondSummary)} | ${second.output}`,
  );
  const afterSecond = await readRetentionFacts(application.url);
  if (afterSecond === null) {
    check('the tenant snapshot after the second pass could be read independently', false, 'the scoped snapshot failed');
    return;
  }
  check(
    `all ${expectedAdmissions} receipts are spent at the one disposal instant, no occupied turn and no admission checkpoint remains, and every start row is still the same one`,
    afterSecond.counts.accepted === 0 &&
      afterSecond.counts.spent === expectedAdmissions &&
      afterSecond.counts.turns === 0 &&
      afterSecond.receipts.every((row) => row.disposedAt === RETENTION_DISPOSAL_CLOCK) &&
      afterSecond.checkpoints.length === 0 &&
      afterSecond.fingerprints.filter((row) => row.stage === 'intake').length === 0 &&
      immutableAdmissions(afterSecond) === immutableAdmissions(before) &&
      startRowBinding(afterSecond) === startRowBinding(before),
    afterSecond.detail,
  );

  // 6. A third fresh child at the same instant: no candidate at all, and no row written.
  const repeat = runQueueChild('--retention-tick', application.url, ledger.url, RETENTION_DISPOSAL_CLOCK, {
    phase: 'retention-bound-repeat',
  });
  const repeatSummary = repeat.report?.summary ?? null;
  const afterRepeat = await readRetentionFacts(application.url);
  if (afterRepeat === null) {
    check('the tenant snapshot after the repeated pass could be read independently', false, 'the scoped snapshot failed');
    return;
  }
  check(
    'a third fresh child at the same instant found no candidate on either deadline and wrote nothing',
    repeat.ok === true &&
      repeatSummary !== null &&
      [
        'scannedReplay',
        'spent',
        'released',
        'withheld',
        'deferred',
        'replayed',
        'paused',
        'scannedRetirements',
        'retired',
        'retirementsReplayed',
        'retirementsPaused',
        'scannedHandles',
        'handlesDisposed',
        'handlesRetained',
        'handlesReplayed',
        'handlesPaused',
      ].every((field) => repeatSummary[field] === 0),
    `${JSON.stringify(repeatSummary)} | ${repeat.output}`,
  );
  check(
    'that repeated pass changed no row of this tenant: the whole snapshot after it is the one before it',
    JSON.stringify(afterRepeat) === JSON.stringify(afterSecond),
    afterRepeat.detail,
  );

  // 7. The provider's four record sets, read whole again on its own connection after every pass.
  const ledgerAfter = await readQueueLedger(ledger.url);
  check(
    'the provider ledger still holds no row in any of its four tenant-scoped sets, and reads back exactly as it did before the first pass',
    LEDGER_SETS.every((set) => ledgerAfter[set].length === 0) &&
      JSON.stringify(ledgerAfter) === JSON.stringify(ledgerBefore),
    ledgerCounts(ledgerAfter),
  );

  console.log(
    `RETENTION_BOUND ${JSON.stringify({
      clock: RETENTION_DISPOSAL_CLOCK,
      admissions: expectedAdmissions,
      bound: RETENTION_TICK_BOUND,
      ticks: [firstSummary, secondSummary, repeatSummary],
    })} provider.before=${ledgerCounts(ledgerBefore)} provider.after=${ledgerCounts(ledgerAfter)}`,
  );
  note(
    'the bound is an observation of one pass at a time, not a concurrency claim',
    'each child ran alone, in the order listed, and no two passes of this lane overlapped: the pages are the service\'s own four of thirty-two, and what a second simultaneous pass would do is not measured here',
  );
  note(
    'the disposal instant is the receipt\'s own read deadline, judged on the injected clock',
    `the pass wrote ${RETENTION_DISPOSAL_CLOCK} into every spent receipt's disposal column; no receipt was spent early and none was left to a later wall clock`,
  );
}

/**
 * The ordinary setup the two held lanes share, and nothing either of them decides.
 *
 * The trusted admission settles this pair's credential and leaves its own baseline conversation
 * behind; that baseline is not the subject, because a conversation created at the anchor cannot hold
 * an admission with a recovery window of its own past the cutoff. So one further owned conversation is
 * created at the anchor by the ordinary start service alone, and its first guarded send is admitted
 * five minutes before the thirty-day deadline, so that admission's own twenty-four-hour window and the
 * conversation's retirement deadline are both genuinely ahead of it. The ordinary preparation-only and
 * full lifecycle children then issue, activate and prompt its one challenge at the fixed instant, and
 * nothing is proved here.
 *
 * It answers that conversation's identifier and its one active issuance tuple, or `null` when a step
 * did not hold — in which case the failing check has already said why and the caller stops.
 */
async function retentionHeldSetup(application, ledger) {
  const startKey = queueStartKey(RETENTION_BOUND_BATCH + 1);

  // 1. The trusted admission: the credential this lane presents, and its own baseline conversation.
  const admission = runAdmission(application.url);
  check('the trusted smoke provisioned the credential and admitted its own baseline conversation', admission.ok, admission.output);
  if (!admission.ok) return null;

  // 2. One separately named owned conversation, created at the anchor through the ordinary start only.
  const created = runQueueChild('--admit-batch', application.url, ledger.url, ADMISSION_CLOCK, {
    phase: 'retention-held-start',
    batchSize: 1,
    batchOffset: RETENTION_BOUND_BATCH,
    batchSend: 'start-only',
  });
  check(
    'one further owned conversation was created at the anchor by the ordinary start service, with no message offered and no receipt written',
    created.ok === true &&
      created.report?.requested === 1 &&
      created.report.started === 1 &&
      created.report.created === 1 &&
      created.report.replayed === 0 &&
      created.report.sent === 0 &&
      created.report.accepted === 0 &&
      created.report.receiptDigests.length === 0,
    created.output,
  );
  if (created.ok !== true) return null;

  const born = await readRetentionFacts(application.url);
  const named = born === null ? [] : born.conversations.filter((row) => row.startKey === startKey);
  const heldStart = named.length === 1 ? named[0] : null;
  check(
    'exactly one conversation answers that start key, created at the anchor with its retirement deadline exactly thirty days later, still empty',
    heldStart !== null &&
      heldStart.createdAt === ADMISSION_CLOCK &&
      heldStart.retireAt === RETENTION_CUTOFF &&
      heldStart.retiredAt === null &&
      heldStart.caseDigest === null &&
      born.receipts.filter((row) => row.conversationId === heldStart.conversationId).length === 0,
    born === null ? 'the scoped snapshot failed' : JSON.stringify({ named: named.length, createdAt: heldStart?.createdAt }),
  );
  if (heldStart === null) return null;
  const heldId = heldStart.conversationId;
  console.log(`synthetic C digest=${heldStart.idDigest}`);

  // 3. Its first M five minutes before the cutoff: the same start key replays, the send is its first.
  const admitted = runQueueChild('--admit-batch', application.url, ledger.url, HELD_ADMIT_CLOCK, {
    phase: 'retention-held-admit',
    batchSize: 1,
    batchOffset: RETENTION_BOUND_BATCH,
  });
  check(
    'the same start key replayed that one conversation and its first guarded send was accepted five minutes before the cutoff, with no new conversation',
    admitted.ok === true &&
      admitted.report?.started === 1 &&
      admitted.report.replayed === 1 &&
      admitted.report.created === 0 &&
      admitted.report.sent === 1 &&
      admitted.report.accepted === 1 &&
      Object.keys(admitted.report.refusals ?? {}).length === 0,
    admitted.output,
  );
  if (admitted.ok !== true) return null;

  // 4. The ordinary lifecycle, four minutes before the cutoff: the one turn still inside its window
  // prepared, issued and active, and the baseline's own closed window left alone.
  const prepared = runIssuanceRole('--prepare', application.url, ledger.url, HELD_ISSUE_CLOCK);
  check(
    'one preparation-only pass scanned and prepared exactly one of the two admitted turns: the trusted baseline was admitted at the anchor, so its own 24-hour recovery deadline closed before this instant',
    prepared.ok && prepared.report?.work?.scanned === 1 && prepared.report?.work?.prepared === 1,
    prepared.output,
  );
  const issued = runIssuanceRole('--issue', application.url, ledger.url, HELD_ISSUE_CLOCK);
  check(
    'the full lifecycle issued, activated and prompted exactly that one prepared intent, so that conversation carries one active scoped tuple and the baseline carries none',
    issued.ok && issued.report?.issuance?.activated === 1 && issued.report?.issuance?.prompted === 1,
    issued.output,
  );
  if (!issued.ok) return null;

  const issuedFacts = await readRetentionFacts(application.url);
  const intent = issuedFacts === null ? null : issuedFacts.intents.find((row) => row.conversationId === heldId) ?? null;
  check(
    'that conversation holds one active scoped issuance tuple with its public alias and its own deadline before any proof',
    intent !== null &&
      intent.state === 'active' &&
      intent.activatedAt === HELD_ISSUE_CLOCK &&
      intent.promptedAt === HELD_ISSUE_CLOCK,
    intent === null ? 'the scoped issuance tuple was not read' : JSON.stringify({ state: intent.state, generation: intent.generation }),
  );
  if (intent === null) return null;

  return { conversationId: heldId, startKey, intent };
}

/**
 * The held-cursor lane: one conversation whose first admission is inside its last five minutes.
 *
 * The trusted admission settles this pair's credential and leaves its own baseline conversation behind;
 * the baseline is not this lane's subject, because a conversation created at the anchor cannot hold an
 * admission with a recovery window of its own past the cutoff. So one further owned conversation is
 * created at the anchor by the ordinary start service alone, and its first guarded send is admitted five
 * minutes before the thirty-day deadline: that admission's own window (twenty-four hours) and the
 * conversation's retirement deadline are then both genuinely ahead of it, which is what makes a walk of
 * it, a cursor of that walk and the cutoff itself temporally meaningful.
 *
 * The ordinary preparation-only and full lifecycle children issue and activate its challenge, and the
 * ordinary proof children verify it and complete its grant, so its continuation is queued under the one
 * turn the send still occupies, at instants the rows themselves carry. A first page of size one then
 * issues a real cursor, and that cursor continues one member a minute before the deadline.
 *
 * At the documented cutoff the unchanged cursor is refused the contract's own `404` while the
 * conversation's retirement column is still null: the read obeys the deadline, not the stamp. One
 * ordinary maintenance pass at that same instant then stamps the retirement in its own transaction and
 * disposes of the admission in a separate one — spending it, ending the challenge, releasing that turn
 * and retiring the queued continuation — all judged on the one injected clock that pass was given. The
 * retry in a fresh child is refused `404` again with nothing processed, and a further fresh child at the
 * same clock finds nothing of this conversation to do. The snapshot is this driver's own read of one
 * conversation before, between and after those steps, bracketing that one pass; no two passes of this
 * lane ever overlapped.
 */
async function retentionHeldJourney(application, ledger) {
  // 1-4. The shared ordinary setup: the trusted admission, the one owned conversation it starts, its
  // first guarded send, and the one challenge that setup leaves active and prompted, with nothing proved.
  const setup = await retentionHeldSetup(application, ledger);
  if (setup === null) return;
  const heldId = setup.conversationId;
  const intent = setup.intent;

  // 5. The ordinary matching proof and its completion, three minutes before the cutoff.
  const tuple = { conversationId: heldId, challengeAlias: intent.challengeAlias };
  const submissionId = queueSubmissionId(intent.challengeAlias);
  const submitted = runProofRole('--submit', application.url, ledger.url, HELD_MATCH_CLOCK, {
    tuple,
    submissionId,
  });
  check(
    'one ordinary matching submission verified that challenge three minutes before the cutoff',
    submitted.ok && submitted.report?.outcome === 'verified',
    submitted.output,
  );
  const completed = runProofRole('--complete', application.url, ledger.url, HELD_MATCH_CLOCK, { tuple, submissionId });
  check(
    'its completion granted the continuation and left that turn queued, with nothing published',
    completed.ok && completed.report?.kind === 'completed' && completed.report?.continuationQueued === true,
    completed.output,
  );
  if (!completed.ok) return;

  // 6. The state the walk is about: two committed members, one queued continuation of the receipt and
  // the one turn that receipt still occupies.
  const beforePageFacts = await readRetentionFacts(application.url);
  const beforePage = beforePageFacts === null ? null : retentionSlice(beforePageFacts, heldId);
  const heldMembers = beforePage?.members ?? [];
  const memberShape = JSON.stringify(heldMembers.map((row) => `${row.sequence}:${row.role}:${row.provenance}`));
  check(
    'the case is verified: its two committed members, its one accepted receipt, its one granted completion and its queued continuation of exactly that receipt, its one occupied turn held by that receipt since the send, and one case origin',
    beforePage !== null &&
      memberShape === JSON.stringify(['1:customer:receipt_linked_inbound', '2:assistant:issued_prompt']) &&
      beforePage.receipts.length === 1 &&
      beforePage.receipts[0].state === 'accepted' &&
      beforePage.receipts[0].disposedAt === null &&
      beforePage.turns.length === 1 &&
      beforePage.turns[0].state === 'accepted' &&
      beforePage.turns[0].ownerDigest === beforePage.receipts[0].callerDigest &&
      beforePage.turns[0].reservedAt === HELD_ADMIT_CLOCK &&
      beforePage.continuations.length === 1 &&
      beforePage.continuations[0].ownerDigest === beforePage.receipts[0].callerDigest &&
      beforePage.continuations[0].state === 'queued' &&
      beforePage.continuations[0].queuedAt === HELD_MATCH_CLOCK &&
      beforePage.continuations[0].dueAt === HELD_MATCH_CLOCK &&
      beforePage.continuations[0].completedAt === null &&
      beforePage.continuations[0].retiredAt === null &&
      beforePage.origins.length === 1,
    beforePage === null ? 'the scoped snapshot failed' : memberShape,
  );
  if (beforePage === null || heldMembers.length !== 2) return;

  // 7. A page of size one issues a real cursor, and that cursor continues one minute before the deadline.
  const firstPage = runReadRole('--page', application.url, ledger.url, HELD_PAGE_CLOCK, {
    conversationId: heldId,
    limit: 1,
  });
  const cursor = firstPage.report?.page?.nextCursor ?? null;
  check(
    'a page of size one two minutes before the cutoff answers the first stored member and issues a real cursor',
    firstPage.ok === true &&
      firstPage.report?.page?.ok === true &&
      firstPage.report.page.count === 1 &&
      firstPage.report.page.memberDigests[0] === heldMembers[0].messageDigest &&
      typeof cursor === 'string' &&
      cursor !== '',
    firstPage.output,
  );
  if (cursor === null) return;

  const continued = runReadRole('--page', application.url, ledger.url, HELD_CONTINUE_CLOCK, {
    conversationId: heldId,
    limit: 1,
    cursor,
  });
  check(
    'that same cursor one minute before the cutoff walks the second stored member and its own derived null end',
    continued.ok === true &&
      continued.report?.page?.ok === true &&
      continued.report.page.count === 1 &&
      continued.report.page.memberDigests[0] === heldMembers[1].messageDigest &&
      continued.report.page.nextCursor === null,
    continued.output,
  );

  // 8. At the documented cutoff, the unchanged cursor is refused before any pass has run.
  const atCutoff = runReadRole('--page', application.url, ledger.url, RETENTION_CUTOFF, {
    conversationId: heldId,
    limit: 1,
    cursor,
  });
  check(
    "at the documented cutoff the unchanged cursor's owner is refused the contract's own 404 before any pass has run",
    atCutoff.ok === true &&
      atCutoff.report?.page?.ok === false &&
      atCutoff.report.page.status === 404 &&
      atCutoff.report.page.code === 'not_found',
    `${JSON.stringify(atCutoff.report?.page ?? null)} | ${atCutoff.output}`,
  );
  const beforePassFacts = await readRetentionFacts(application.url);
  const beforePass = beforePassFacts === null ? null : retentionSlice(beforePassFacts, heldId);
  check(
    'that refusal wrote nothing: the conversation is not yet retired, and every row this lane had read is the one it reads again',
    beforePass !== null &&
      beforePass.conversation.retiredAt === null &&
      JSON.stringify(beforePass) === JSON.stringify(beforePage),
    beforePass === null ? 'the scoped snapshot failed' : JSON.stringify({ retiredAt: beforePass?.conversation.retiredAt }),
  );
  if (beforePass === null) return;

  // 8b. What that snapshot — the one this lane's ordinary pass is judged against — holds of the
  // admission itself, before anything has touched it.
  const receiptBefore = beforePass.receipts[0] ?? null;
  const boundDecisionDigest = receiptBefore?.decisionDigest ?? null;
  const boundCheckpointDigest = receiptBefore?.checkpointDigest ?? null;
  const replayDeadline = new Date(Date.parse(HELD_ADMIT_CLOCK) + 24 * 60 * 60 * 1000).toISOString();
  const boundCheckpoints = beforePass.checkpoints.filter(
    (row) => row.checkpointDigest === boundCheckpointDigest && row.decisionDigest === boundDecisionDigest,
  );
  check(
    'before the pass this conversation holds exactly one accepted receipt, accepted at the admitted instant with its own deadline exactly twenty-four hours later and still beyond the cutoff, its witness material, a non-null checkpoint pointer and a non-null decision, one physical checkpoint row bound to exactly that pointer and that decision, and the single `intake` fingerprint that decision originated',
    beforePass.receipts.length === 1 &&
      receiptBefore !== null &&
      receiptBefore.state === 'accepted' &&
      receiptBefore.acceptedAt === HELD_ADMIT_CLOCK &&
      receiptBefore.replayExpiresAt === replayDeadline &&
      receiptBefore.replayExpiresAt > RETENTION_CUTOFF &&
      receiptBefore.witnessPresent === true &&
      boundCheckpointDigest !== null &&
      boundDecisionDigest !== null &&
      beforePass.checkpoints.length === 1 &&
      boundCheckpoints.length === 1 &&
      beforePass.intakeFingerprints === 1,
    JSON.stringify({
      receipts: beforePass.receipts.length,
      state: receiptBefore?.state ?? null,
      acceptedAt: receiptBefore?.acceptedAt ?? null,
      replayExpiresAt: receiptBefore?.replayExpiresAt ?? null,
      witnessPresent: receiptBefore?.witnessPresent ?? null,
      checkpoints: beforePass.checkpoints.length,
      boundCheckpoints: boundCheckpoints.length,
      intakeFingerprints: beforePass.intakeFingerprints,
    }),
  );

  // 9. One ordinary maintenance pass at the exact cutoff.
  const ledgerBefore = await readQueueLedger(ledger.url);
  const heldBinding = heldEvidence(beforePassFacts, heldId);
  check(
    "the ledger's four tenant-scoped sets each hold exactly one row — the issue entry and the acceptance under this conversation's own verification and issue key, the check entry and its one matched result under that verification and reservation, with the application's own selected reservation matched too — and every row binds to the held conversation's own tuple",
    LEDGER_SETS.every((set) => ledgerBefore[set].length === 1) &&
      ledgerBefore.checkResults[0].outcome === 'matched' &&
      heldBinding.slots.length === 1 &&
      heldBinding.slots[0].outcome === 'matched' &&
      sameEvidence(ledgerBefore, heldBinding),
    ledgerCounts(ledgerBefore),
  );

  const pass = runReadRole('--maintain', application.url, ledger.url, RETENTION_CUTOFF, {
    conversationId: heldId,
    phase: 'retention-held-cutoff',
  });
  check(
    'one ordinary maintenance pass at the exact cutoff ran the compiled cadences without an error and drafted no reply',
    pass.ok === true && pass.maintenance?.errors === 0 && pass.heldView?.calls === 0,
    pass.output,
  );

  const afterPassFacts = await readRetentionFacts(application.url);
  const afterPass = afterPassFacts === null ? null : retentionSlice(afterPassFacts, heldId);
  const afterReceipt = afterPass?.receipts[0] ?? null;
  check(
    'that pass retired the conversation at exactly the cutoff and spent its one admission at the same instant: witness, checkpoint pointer, checkpoint row and its decision\'s intake fingerprints all gone',
    afterPass !== null &&
      afterPass.conversation.retiredAt === RETENTION_CUTOFF &&
      afterReceipt !== null &&
      afterReceipt.state === 'spent' &&
      afterReceipt.disposedAt === RETENTION_CUTOFF &&
      afterReceipt.witnessPresent === false &&
      afterReceipt.checkpointDigest === null &&
      afterPass.checkpoints.length === 0 &&
      afterPass.intakeFingerprints === 0,
    afterPass === null ? 'the scoped snapshot failed' : JSON.stringify({ retiredAt: afterPass?.conversation.retiredAt, receipt: afterReceipt?.state }),
  );
  check(
    'the original decision identity survives that pass: the spent receipt still names the decision it was admitted under, and that one decision row, with its own logical request, is still the row the snapshot reads',
    afterPass !== null &&
      afterReceipt !== null &&
      boundDecisionDigest !== null &&
      afterReceipt.decisionDigest === boundDecisionDigest &&
      afterPass.decisions.length === 1 &&
      afterPass.decisions[0].decisionDigest === boundDecisionDigest &&
      afterPass.decisions[0].logicalRequestDigest === beforePass.decisions[0]?.logicalRequestDigest,
    afterPass === null
      ? 'the scoped snapshot failed'
      : JSON.stringify({ receiptBound: afterReceipt?.decisionDigest !== null, decisions: afterPass.decisions.length }),
  );
  check(
    'nothing of the two committed members, the case origin or the admission identity was rewritten, and the one occupied turn was released',
    afterPass !== null &&
      beforePage !== null &&
      afterPass.members.length === 2 &&
      JSON.stringify(afterPass.members) === JSON.stringify(beforePage.members) &&
      JSON.stringify(afterPass.origins) === JSON.stringify(beforePage.origins) &&
      afterPass.turns.length === 0 &&
      JSON.stringify(
        afterPass.receipts.map((row) => [
          row.callerDigest,
          row.messageDigest,
          row.decisionDigest,
          row.admissionOrdinal,
          row.acceptedAt,
          row.replayExpiresAt,
        ]),
      ) ===
        JSON.stringify(
          (beforePage?.receipts ?? []).map((row) => [
            row.callerDigest,
            row.messageDigest,
            row.decisionDigest,
            row.admissionOrdinal,
            row.acceptedAt,
            row.replayExpiresAt,
          ]),
        ),
    afterPass === null ? 'the scoped snapshot failed' : afterPass.conversation.retiredAt,
  );
  const afterContinuation = afterPass?.continuations[0] ?? null;
  const beforeContinuation = beforePage?.continuations[0] ?? null;
  check(
    'the same held continuation is retired at exactly the cutoff on the owner and the queue instant it already had, with its schedule cleared, no completion and no reply drafted: only its state, its terminal column and the due instant the terminal rule clears moved',
    afterContinuation !== null &&
      beforeContinuation !== null &&
      afterPass.continuations.length === 1 &&
      afterContinuation.state === 'retired' &&
      afterContinuation.retiredAt === RETENTION_CUTOFF &&
      afterContinuation.completedAt === null &&
      afterContinuation.dueAt === null &&
      afterContinuation.ownerDigest === beforeContinuation.ownerDigest &&
      afterContinuation.queuedAt === beforeContinuation.queuedAt,
    afterContinuation === null
      ? 'the scoped snapshot failed'
      : JSON.stringify({ state: afterContinuation.state, retiredAt: afterContinuation.retiredAt }),
  );

  // 10. The same cursor again, in a fresh ordinary process, after that pass.
  const retried = runReadRole('--page', application.url, ledger.url, RETENTION_CUTOFF, {
    conversationId: heldId,
    limit: 1,
    cursor,
  });
  check(
    'after that pass a fresh child calling the same unchanged cursor is refused 404 again, on the same owner and the same members',
    retried.ok === true &&
      retried.report?.page?.ok === false &&
      retried.report.page.status === 404 &&
      retried.report.page.code === 'not_found',
    `${JSON.stringify(retried.report?.page ?? null)} | ${retried.output}`,
  );
  const afterRetryFacts = await readRetentionFacts(application.url);
  const afterRetry = afterRetryFacts === null ? null : retentionSlice(afterRetryFacts, heldId);
  check(
    'that retried read processed nothing: the conversation reads back exactly as the pass left it',
    afterRetry !== null && afterPass !== null && JSON.stringify(afterRetry) === JSON.stringify(afterPass),
    afterRetry === null ? 'the scoped snapshot failed' : afterRetry.conversation.retiredAt,
  );

  // 11. A further fresh retention child at the same cutoff: nothing of this conversation again.
  const repeat = runQueueChild('--retention-tick', application.url, ledger.url, RETENTION_CUTOFF, {
    phase: 'retention-held-repeat',
  });
  const repeatSummary = repeat.report?.summary ?? null;
  const afterRepeatFacts = await readRetentionFacts(application.url);
  const afterRepeat = afterRepeatFacts === null ? null : retentionSlice(afterRepeatFacts, heldId);
  check(
    'a further fresh retention child at the same cutoff retired nothing again and left this conversation exactly as it was',
    repeat.ok === true &&
      repeatSummary !== null &&
      repeatSummary.retired === 0 &&
      repeatSummary.retirementsReplayed === 0 &&
      afterRepeat !== null &&
      afterRetry !== null &&
      JSON.stringify(afterRepeat) === JSON.stringify(afterRetry),
    `${JSON.stringify(repeatSummary)} | ${repeat.output}`,
  );

  // 12. The provider's four record sets, read whole again on its own connection after the pass and the
  // repeat, and bound to the rows this application holds after that repeat.
  const ledgerAfter = await readQueueLedger(ledger.url);
  const afterRepeatBinding = afterRepeatFacts === null ? null : heldEvidence(afterRepeatFacts, heldId);
  check(
    "the provider ledger's four tenant-scoped sets hold the same one row each after the pass and the repeat, exactly as before the cutoff, and still bind to the held conversation's own verification, issue key and reservation",
    JSON.stringify(ledgerAfter) === JSON.stringify(ledgerBefore) &&
      LEDGER_SETS.every((set) => ledgerAfter[set].length === 1) &&
      afterRepeatBinding !== null &&
      sameEvidence(ledgerAfter, afterRepeatBinding),
    afterRepeatBinding === null ? 'the scoped snapshot failed' : ledgerCounts(ledgerAfter),
  );

  console.log(
    `RETENTION_HELD ${JSON.stringify({
      cutoff: RETENTION_CUTOFF,
      admit: HELD_ADMIT_CLOCK,
      cursorPage: HELD_PAGE_CLOCK,
      retiredAt: afterRepeat?.conversation.retiredAt ?? null,
      receipt: afterRepeat?.receipts[0]?.state ?? null,
    })} provider.before=${ledgerCounts(ledgerBefore)} provider.after=${ledgerCounts(ledgerAfter)}`,
  );
  note(
    'the refusal is the deadline, not the cursor and not the stamp',
    `the page was issued at ${HELD_PAGE_CLOCK} and a cursor lives fifteen minutes from its first page, so it was still valid at ${RETENTION_CUTOFF}; the retirement column was still null when the first 404 was answered, and the same 404 came back after the pass stamped it`,
  );
  note(
    'nothing here is a shutdown, a restart race or an overlapping pass',
    'the "restart" is one further ordinary process and no child was signalled or killed; every pass of this lane ran alone in its own child at the one injected clock, and the later retention child at that same clock is a repeat in a fresh process whose only claim is that it changed no row of this conversation, so no two passes overlapped and this lane measures no concurrency',
  );
  note(
    "the lane's own baseline is not its subject",
    'the admission also leaves the trusted smoke\'s own conversation on this pair; it was admitted at the anchor, so it carries no admission of its own past the cutoff, and every readback above is scoped to the one conversation this lane created and named',
  );
}

/**
 * The active-hold lane: one issued and still unverified challenge at its conversation's cutoff.
 *
 * It shares the held lane's ordinary setup and stops at the one point that lane proves past: the
 * challenge is genuinely `active`, its verification record is still `pending` with no attempt used and
 * no slot, verdict, completion or linked channel against it, the exact admitted receipt still occupies the turn under
 * the challenge that holds it, and the conversation's own thirty-day deadline is exactly the same
 * instant as the challenge's deadline — the work processor prepared that intent as the earlier of the
 * locked receipt's recovery window and this conversation's retirement, and for a send admitted a few
 * minutes before the deadline it is the retirement that is earlier — while the receipt the send was
 * admitted under is still strictly inside its own recovery window. That issuance is held by its own
 * intent and by no proof scope — this is the product's legitimate pre-proof path, so the count of this
 * conversation's `ConversationProofScope` rows is read as zero at every step and no row of it is
 * ever written — and the intent's own case, client message, alias, verification, issue key and deadline
 * are the binding this lane states. That tie is what the shared terminal rule judges: `expired` at or
 * after the intent's own deadline and `unavailable` only before it, and this lane's rows put the judged
 * instant and that deadline at one and the same instant, so the pass ends the challenge `expired`. The
 * coincidence is checked here rather than assumed: a run whose rows did not hold it stops instead of
 * asserting a state the product would not have written.
 *
 * One ordinary compiled `retention.tick()` at that cutoff is then the whole observation, run directly
 * and first: no challenge-expiry pass precedes it, so the retirement is what reaches the tie. It is the
 * service port's own cadence, never a mounted route: the conversation deadline closes the admission,
 * the pass ends the challenge through the shared terminal withholding (one deterministic case-scoped
 * `verification_withheld` event, the verification expired at that instant, the exact hold cleared and
 * the exact turn released), spends the receipt with its witness, checkpoint pointer, checkpoint row and
 * intake fingerprints gone, removes the protected provider payload, and stamps the retirement — all at
 * the one injected instant and all read back on
 * this driver's own connection. The intent, its identities, its terminal stage, the receipt's identity
 * and decision and the case origin are the history that survives, and the provider's four tenant-scoped
 * record sets are unchanged: no check was ever offered, so nothing of it reached the ledger.
 *
 * A fresh child then repeats that same tick at the same clock, and its whole claim is that it changed
 * no row of this conversation and no provider record.
 *
 * The preservation and cleanup claims are judged from a baseline this lane states before the tick: the
 * exact two members the admission and its issuance committed, the receipt's non-null checkpoint pointer
 * with the one checkpoint row bound to that pointer, that decision and that server message, and the one
 * `intake` fingerprint the same decision's logical request originated. A baseline that does not hold
 * that shape stops the journey there rather than crediting a transition from nothing.
 */
async function retentionActiveHoldJourney(application, ledger) {
  // 1-4. The shared ordinary setup: the trusted admission, the one owned conversation, its first
  // guarded send, and its one challenge issued, activated and prompted four minutes before the cutoff.
  const setup = await retentionHeldSetup(application, ledger);
  if (setup === null) return;
  const heldId = setup.conversationId;
  const messageId = queueMessageId(RETENTION_BOUND_BATCH + 1);

  // 5. The challenge as the ordinary lifecycle left it: active, unverified and genuinely held.
  const factsBefore = await readRetentionFacts(application.url);
  const before = factsBefore === null ? null : retentionSlice(factsBefore, heldId);
  const holdBefore = await readActiveHoldFacts(application.url, heldId, messageId);
  const intentBefore = before?.intents[0] ?? null;
  const receiptBefore = before?.receipts[0] ?? null;
  const turnBefore = before?.turns[0] ?? null;
  const bindingBefore = holdBefore?.issuanceBinding ?? null;
  const verificationBefore = holdBefore?.verification ?? null;
  const heldActive = before !== null &&
    holdBefore !== null &&
    intentBefore !== null &&
    bindingBefore !== null &&
    verificationBefore !== null &&
    receiptBefore !== null &&
    turnBefore !== null &&
    intentBefore.state === 'active' &&
    intentBefore.terminalAt === null &&
    verificationBefore.status === 'pending' &&
    verificationBefore.attemptsUsed === 0 &&
    verificationBefore.completedAt === null &&
    holdBefore.slots === 0 &&
    holdBefore.verdicts === 0 &&
    holdBefore.completions === 0 &&
    holdBefore.grants === 0 &&
    holdBefore.heldLinks === 1 &&
    holdBefore.handles === 1 &&
    holdBefore.withdrawals.length === 0 &&
    receiptBefore.state === 'accepted' &&
    receiptBefore.disposedAt === null &&
    receiptBefore.witnessPresent === true &&
    receiptBefore.acceptedAt === HELD_ADMIT_CLOCK &&
    turnBefore.state === 'accepted' &&
    turnBefore.ownerDigest === receiptBefore.callerDigest &&
    turnBefore.reservedAt === HELD_ADMIT_CLOCK &&
    before.continuations.length === 0 &&
    before.conversation.retiredAt === null &&
    before.conversation.retireAt === RETENTION_CUTOFF;
  check(
    'the issued challenge is active and unverified at its own instant, with zero slots, verdicts and grants, the held link and the protected payload present, the exact receipt still occupying the turn it was admitted on, no continuation and no withholding yet',
    heldActive,
    before === null || holdBefore === null
      ? 'the scoped snapshot failed'
      : JSON.stringify({
        state: intentBefore?.state ?? null,
        verification: verificationBefore?.status ?? null,
        slots: holdBefore?.slots ?? null,
        grants: holdBefore?.grants ?? null,
        heldLinks: holdBefore?.heldLinks ?? null,
        handles: holdBefore?.handles ?? null,
        receipt: receiptBefore?.state ?? null,
        turns: before?.turns.length ?? null,
        continuations: before?.continuations.length ?? null,
      }),
  );
  if (!heldActive) return;
  check(
    'this pre-proof journey carries no proof scope of its own: the conversation is held by its one intended issuance and by nothing a proof scope would have recorded',
    holdBefore.proofScopes === 0,
    'scope_present',
  );
  check(
    "the conversation's one intended issuance names its own case, the admitted receipt's own caller message, its own public alias, its own verification identity and issue key, and its own deadline",
    bindingBefore.caseDigest === before.conversation.caseDigest &&
      bindingBefore.callerDigest === receiptBefore.callerDigest &&
      bindingBefore.aliasDigest === intentBefore.aliasDigest &&
      bindingBefore.verificationFull === intentBefore.verificationFull &&
      bindingBefore.issueKeyFull === intentBefore.issueKeyFull &&
      bindingBefore.expiresAt === intentBefore.expiresAt,
    'issuance_unbound',
  );

  // The baseline the preservation and cleanup claims below are judged against, read from the same
  // scoped snapshot: the two members the admission and its issuance committed, in their own order,
  // the receipt's non-null pointer with the one checkpoint row bound to it and to its decision and its
  // server message, and the single `intake` fingerprint that decision's logical request originated.
  // Without these rows the later equality and absence checks would credit a transition from nothing.
  const inboundMember = before?.members[0] ?? null;
  const promptMember = before?.members[1] ?? null;
  const baselineCheckpointDigest = receiptBefore?.checkpointDigest ?? null;
  const baselineDecisionDigest = receiptBefore?.decisionDigest ?? null;
  const baselineCheckpoints = before === null || baselineCheckpointDigest === null || baselineDecisionDigest === null
    ? []
    : before.checkpoints.filter(
      (row) => row.checkpointDigest === baselineCheckpointDigest && row.decisionDigest === baselineDecisionDigest,
    );
  const baselineHeld = before !== null &&
    receiptBefore !== null &&
    before.members.length === 2 &&
    inboundMember !== null &&
    inboundMember.sequence === 1 &&
    inboundMember.role === 'customer' &&
    inboundMember.provenance === 'receipt_linked_inbound' &&
    inboundMember.messageDigest === receiptBefore.messageDigest &&
    promptMember !== null &&
    promptMember.sequence === 2 &&
    promptMember.role === 'assistant' &&
    promptMember.provenance === 'issued_prompt' &&
    intentBefore !== null &&
    promptMember.createdAt === intentBefore.promptedAt &&
    baselineCheckpointDigest !== null &&
    baselineDecisionDigest !== null &&
    baselineCheckpoints.length === 1 &&
    baselineCheckpoints[0].messageDigest === receiptBefore.messageDigest &&
    before.decisions.length === 1 &&
    before.decisions[0].decisionDigest === baselineDecisionDigest &&
    before.intakeFingerprints === 1;
  check(
    "before the tick this conversation holds exactly the two members the admission and its issuance committed — the receipt-linked inbound first, the issued prompt second, the inbound bound to the receipt's own server message and the prompt at the intent's own prompt instant — with a non-null checkpoint pointer, one checkpoint row bound to that pointer, that receipt decision and that server message, and the single `intake` fingerprint the same decision's logical request originated",
    baselineHeld,
    before === null || receiptBefore === null || intentBefore === null
      ? 'the scoped snapshot failed'
      : JSON.stringify({
        members: before.members.length,
        inboundRole: inboundMember?.role ?? null,
        inboundBound: inboundMember?.messageDigest === receiptBefore.messageDigest,
        promptRole: promptMember?.role ?? null,
        promptProvenance: promptMember?.provenance ?? null,
        checkpointPointer: baselineCheckpointDigest !== null,
        boundCheckpoints: baselineCheckpoints.length,
        fingerprints: before.intakeFingerprints,
      }),
  );
  if (!baselineHeld) return;

  // The shared rule's own input, stated before the pass runs: the terminal stage is `expired` at or
  // after the intent's deadline, and this lane's issuance was prepared as the earlier of the receipt's
  // recovery window and the conversation's retirement, so the challenge's deadline is exactly the
  // cutoff the pass runs at while the receipt itself is still inside its own later window.
  const cutoffCoincident = typeof intentBefore.expiresAt === 'string' &&
    intentBefore.expiresAt === RETENTION_CUTOFF &&
    typeof receiptBefore.replayExpiresAt === 'string' &&
    Date.parse(RETENTION_CUTOFF) < Date.parse(receiptBefore.replayExpiresAt);
  check(
    'the conversation cutoff is exactly the challenge deadline this issuance was prepared under — the earlier of that retirement and the receipt recovery deadline — and strictly earlier than the receipt recovery deadline itself, so the shared terminal rule answers `expired` at the tie',
    cutoffCoincident,
    JSON.stringify({
      cutoff: RETENTION_CUTOFF,
      challengeDeadline: intentBefore.expiresAt ?? null,
      receiptDeadline: receiptBefore.replayExpiresAt ?? null,
    }),
  );
  if (!cutoffCoincident) return;

  const ledgerBefore = await readQueueLedger(ledger.url);
  check(
    "the provider's four tenant-scoped record sets hold exactly the one issue entry and the one acceptance of this conversation's own verification and issue key, no check entry and no realized result",
    LEDGER_SETS.every((set) => (set === 'issueEntries' || set === 'issueAcceptances'
      ? ledgerBefore[set].length === 1
      : ledgerBefore[set].length === 0)) &&
      sameEvidence(ledgerBefore, heldEvidence(factsBefore, heldId)),
    ledgerCounts(ledgerBefore),
  );

  // 6. One ordinary compiled retention tick at the exact cutoff.
  const pass = runQueueChild('--retention-tick', application.url, ledger.url, RETENTION_CUTOFF, {
    phase: 'retention-active-hold-cutoff',
  });
  const passSummary = pass.report?.summary ?? null;
  check(
    "one ordinary compiled retention tick at the exact cutoff ran without an error, deferred and paused nothing, ended exactly one challenge with its withholding, removed exactly one protected payload and retired the due conversation",
    pass.ok === true &&
      passSummary !== null &&
      passSummary.deferred === 0 &&
      passSummary.paused === 0 &&
      passSummary.handlesRetained === 0 &&
      passSummary.handlesPaused === 0 &&
      passSummary.spent >= 1 &&
      passSummary.released >= 1 &&
      passSummary.withheld === 1 &&
      passSummary.handlesDisposed === 1 &&
      passSummary.retired >= 1,
    `${JSON.stringify(passSummary)} | ${pass.output}`,
  );

  const factsAfter = await readRetentionFacts(application.url);
  const after = factsAfter === null ? null : retentionSlice(factsAfter, heldId);
  const holdAfter = await readActiveHoldFacts(application.url, heldId, messageId);
  const intentAfter = after?.intents[0] ?? null;
  const receiptAfter = after?.receipts[0] ?? null;
  check(
    'that pass ended exactly that intent `expired` at the cutoff, on the same identities, generation, alias, verification, issue key and activation it already had',
    intentAfter !== null &&
      intentAfter.state === 'expired' &&
      intentAfter.terminalAt === RETENTION_CUTOFF &&
      intentAfter.conversationDigest === intentBefore.conversationDigest &&
      intentAfter.aliasDigest === intentBefore.aliasDigest &&
      intentAfter.verificationFull === intentBefore.verificationFull &&
      intentAfter.issueKeyFull === intentBefore.issueKeyFull &&
      intentAfter.generation === intentBefore.generation &&
      intentAfter.activatedAt === intentBefore.activatedAt &&
      intentAfter.promptedAt === intentBefore.promptedAt &&
      intentAfter.expiresAt === intentBefore.expiresAt,
    intentAfter === null
      ? 'the scoped snapshot failed'
      : JSON.stringify({ state: intentAfter.state, terminalAt: intentAfter.terminalAt }),
  );

  // The ordinary generated message id this lane states the withdrawal under is bound to the caller
  // identity of the receipt that message was admitted as before any audit is derived from it, so the
  // derivation below can only name a row of this conversation.
  const callerBound = receiptBefore !== null && digest(messageId) === receiptBefore.callerDigest;
  check(
    "the generated message id this lane derives the withdrawal under is the admitted receipt's own caller identity",
    callerBound,
    'message_unbound',
  );
  if (!callerBound) return;

  // The one withdrawal: the product's own deterministic event of this tenant, verification, conversation
  // and message, at the cutoff, with the closed terminal detail. The derivation is the compiled
  // service's, never restated here, and the row is compared against it.
  const { retentionWithheldEventId } = (() => {
    try {
      return apiRequire('./dist/conversations/retention-service.js');
    } catch {
      return {};
    }
  })();
  const expectedWithdrawal = typeof retentionWithheldEventId === 'function'
    ? retentionWithheldEventId({
      companyId: COMPANY_ID,
      verificationId: intentBefore.verificationId,
      conversationId: heldId,
      clientMessageId: messageId,
    })
    : null;
  check(
    'the compiled retention service names the deterministic withdrawal of this exact challenge',
    expectedWithdrawal !== null,
    'withheld_derivation_unavailable',
  );
  const withdrawal = holdAfter?.withdrawals[0] ?? null;
  check(
    'that pass wrote exactly one case-scoped `verification_withheld` audit, at the cutoff and under the event id this challenge derives, with the exact closed one-key `expired` detail and no actor or operation',
    holdAfter !== null &&
      holdAfter.withdrawals.length === 1 &&
      expectedWithdrawal !== null &&
      holdAfter.withdrawalIds[0] === expectedWithdrawal &&
      withdrawal !== null &&
      withdrawal.occurredAt === RETENTION_CUTOFF &&
      withdrawal.terminal === 'expired' &&
      withdrawal.detailFields === 1 &&
      withdrawal.actorPresent === false &&
      withdrawal.operationPresent === false,
    holdAfter === null
      ? 'the scoped snapshot failed'
      : JSON.stringify({ withdrawals: holdAfter.withdrawals.length, at: withdrawal?.occurredAt ?? null }),
  );
  check(
    'the challenge that was still waiting is expired at the same instant, with no attempt used and the closed `expired` reason, and its intended issuance is the history it was',
    holdAfter !== null &&
      holdAfter.verification !== null &&
      holdAfter.verification.status === 'expired' &&
      holdAfter.verification.completedAt === RETENTION_CUTOFF &&
      holdAfter.verification.failureReason === 'expired' &&
      holdAfter.verification.attemptsUsed === 0 &&
      holdAfter.issuanceBinding !== null &&
      holdAfter.issuanceBinding.verificationFull === bindingBefore.verificationFull &&
      holdAfter.slots === 0 &&
      holdAfter.verdicts === 0 &&
      holdAfter.completions === 0,
    holdAfter === null ? 'the scoped snapshot failed' : JSON.stringify({ status: holdAfter?.verification?.status ?? null }),
  );
  check(
    'the exact hold and the protected provider payload are gone: no delivery is held by that challenge and no payload row stands for that intent',
    holdAfter !== null && holdAfter.heldLinks === 0 && holdAfter.handles === 0,
    holdAfter === null ? 'the scoped snapshot failed' : JSON.stringify({ heldLinks: holdAfter.heldLinks, handles: holdAfter.handles }),
  );
  check(
    'the receipt of that message is spent at the cutoff, its witness, checkpoint pointer, checkpoint row and intake fingerprints gone, with its decision, order, caller and server identity kept',
    after !== null &&
      receiptAfter !== null &&
      receiptAfter.state === 'spent' &&
      receiptAfter.disposedAt === RETENTION_CUTOFF &&
      receiptAfter.witnessPresent === false &&
      receiptAfter.checkpointDigest === null &&
      receiptAfter.decisionDigest === receiptBefore.decisionDigest &&
      receiptAfter.admissionOrdinal === receiptBefore.admissionOrdinal &&
      receiptAfter.callerDigest === receiptBefore.callerDigest &&
      receiptAfter.messageDigest === receiptBefore.messageDigest &&
      after.checkpoints.length === 0 &&
      after.intakeFingerprints === 0 &&
      after.decisions.length === 1 &&
      after.decisions[0].decisionDigest === before.decisions[0]?.decisionDigest,
    after === null ? 'the scoped snapshot failed' : JSON.stringify({ receipt: receiptAfter?.state ?? null }),
  );
  check(
    'the exact occupied turn is released, the conversation is retired at its own deadline, and its two committed members, case origin and start row are untouched',
    after !== null &&
      after.turns.length === 0 &&
      after.conversation.retiredAt === RETENTION_CUTOFF &&
      after.conversation.retireAt === RETENTION_CUTOFF &&
      after.members.length === 2 &&
      JSON.stringify(after.members) === JSON.stringify(before.members) &&
      JSON.stringify(after.origins) === JSON.stringify(before.origins) &&
      after.conversation.idDigest === before.conversation.idDigest &&
      after.conversation.startDigest === before.conversation.startDigest &&
      after.conversation.createdAt === before.conversation.createdAt,
    after === null ? 'the scoped snapshot failed' : JSON.stringify({ turns: after.turns.length, retiredAt: after.conversation.retiredAt }),
  );
  check(
    'the two members the pass kept are still only the receipt-linked inbound and its issued prompt: no member of this conversation carries a model reply, and none was appended behind the retired hold',
    after !== null &&
      after.members.length === 2 &&
      after.members.every((row) => row.provenance !== 'model_reply') &&
      after.members[0]?.messageDigest === inboundMember.messageDigest &&
      after.members[1]?.provenance === 'issued_prompt',
    after === null
      ? 'the scoped snapshot failed'
      : JSON.stringify({
        members: after.members.length,
        replyMembers: after.members.filter((row) => row.provenance === 'model_reply').length,
      }),
  );
  check(
    'no continuation was ever queued for it and none was published, so the unverified hold carried no reply',
    after !== null && before.continuations.length === 0 && after.continuations.length === 0,
    after === null ? 'the scoped snapshot failed' : JSON.stringify({ continuations: after.continuations.length }),
  );

  // 7. One fresh child at the same clock: it changes nothing, of this conversation or of the ledger.
  const repeat = runQueueChild('--retention-tick', application.url, ledger.url, RETENTION_CUTOFF, {
    phase: 'retention-active-hold-repeat',
  });
  const repeatSummary = repeat.report?.summary ?? null;
  const factsRepeat = await readRetentionFacts(application.url);
  const repeated = factsRepeat === null ? null : retentionSlice(factsRepeat, heldId);
  const holdRepeat = await readActiveHoldFacts(application.url, heldId, messageId);
  check(
    'a fresh retention child at the same cutoff answered cleanly, spent nothing, ended nothing, removed nothing and retired nothing again',
    repeat.ok === true &&
      repeatSummary !== null &&
      repeatSummary.spent === 0 &&
      repeatSummary.released === 0 &&
      repeatSummary.withheld === 0 &&
      repeatSummary.deferred === 0 &&
      repeatSummary.paused === 0 &&
      repeatSummary.handlesDisposed === 0 &&
      repeatSummary.handlesRetained === 0 &&
      repeatSummary.retired === 0,
    `${JSON.stringify(repeatSummary)} | ${repeat.output}`,
  );
  check(
    'that repeat left every compared application row of this conversation exactly as the first pass wrote it',
    repeated !== null && after !== null && JSON.stringify(repeated) === JSON.stringify(after),
    repeated === null ? 'the scoped snapshot failed' : 'state_moved',
  );
  check(
    'the expired challenge, its released hold and its one withdrawal are the same facts after the repeat',
    holdRepeat !== null &&
      holdAfter !== null &&
      JSON.stringify(holdRepeat) === JSON.stringify(holdAfter),
    holdRepeat === null ? 'the scoped snapshot failed' : 'state_moved',
  );
  // The intended issuance is the history the proof path resolves a challenge by, so the whole of its
  // binding — not only the verification identity — is required to be the same projection in the pending
  // snapshot, after the pass and after the repeat.
  check(
    'the whole issuance binding is one unchanged projection in the pending snapshot, after the pass and after the repeat',
    holdBefore !== null &&
      bindingBefore !== null &&
      holdAfter !== null &&
      holdRepeat !== null &&
      JSON.stringify(holdAfter.issuanceBinding) === JSON.stringify(bindingBefore) &&
      JSON.stringify(holdRepeat.issuanceBinding) === JSON.stringify(bindingBefore),
    holdBefore === null || holdAfter === null || holdRepeat === null
      ? 'the scoped snapshot failed'
      : 'issuance_moved',
  );
  check(
    'the app still records no proof scope for this conversation after the pass and after the repeat: nothing of the hold ever became settled',
    holdAfter !== null && holdRepeat !== null && holdAfter.proofScopes === 0 && holdRepeat.proofScopes === 0,
    holdAfter === null || holdRepeat === null
      ? 'the scoped snapshot failed'
      : JSON.stringify({ after: holdAfter.proofScopes, repeat: holdRepeat.proofScopes }),
  );
  check(
    'the case holds no linked channel under this challenge\'s own verification before the tick, after the pass or after the same-clock repeat: the pre-proof challenge granted nothing, and nothing about it was settled later',
    holdBefore !== null &&
      holdAfter !== null &&
      holdRepeat !== null &&
      holdBefore.grants === 0 &&
      holdAfter.grants === 0 &&
      holdRepeat.grants === 0,
    holdBefore === null || holdAfter === null || holdRepeat === null
      ? 'the scoped snapshot failed'
      : JSON.stringify({ before: holdBefore.grants, after: holdAfter.grants, repeat: holdRepeat.grants }),
  );

  // 8. The provider's four record sets again, read whole on its own connection: unchanged, and still
  // bound to the issuance singleton of this conversation with no check or result of its own.
  const ledgerAfter = await readQueueLedger(ledger.url);
  const repeatBinding = factsRepeat === null ? null : heldEvidence(factsRepeat, heldId);
  check(
    "the provider ledger's four tenant-scoped sets are exactly the ones read before the cutoff — one issue entry and one acceptance under that verification and issue key, and no check entry and no realized result — and bind to this conversation's own issuance singleton",
    JSON.stringify(ledgerAfter) === JSON.stringify(ledgerBefore) &&
      LEDGER_SETS.every((set) => (set === 'issueEntries' || set === 'issueAcceptances'
        ? ledgerAfter[set].length === 1
        : ledgerAfter[set].length === 0)) &&
      repeatBinding !== null &&
      sameEvidence(ledgerAfter, repeatBinding),
    repeatBinding === null ? 'the scoped snapshot failed' : ledgerCounts(ledgerAfter),
  );

  console.log(
    `RETENTION_ACTIVE_HOLD ${JSON.stringify({
      cutoff: RETENTION_CUTOFF,
      issue: HELD_ISSUE_CLOCK,
      conversation: before.conversation.idDigest,
      verification: bindingBefore.verificationDigest,
      proofScopes: holdAfter?.proofScopes ?? null,
      alias: intentBefore.aliasDigest,
      intent: intentAfter?.state ?? null,
      verificationStatus: holdAfter?.verification?.status ?? null,
      receipts: after?.receipts.length ?? null,
      withdrawals: holdAfter?.withdrawals.length ?? null,
      retiredAt: repeated?.conversation.retiredAt ?? null,
    })} provider.before=${ledgerCounts(ledgerBefore)} provider.after=${ledgerCounts(ledgerAfter)}`,
  );
  note(
    'this is the compiled service port, not a mounted route',
    'one retention tick child composed the composition\'s own retention service on its one injected clock and mounted nothing: no listener, route, request or proxy is part of this observation',
  );
  note(
    "the cutoff and the challenge deadline are the same instant, and the pass that reached it ran first",
    `the conversation was due at ${RETENTION_CUTOFF} and the challenge it still held was prepared to exactly that instant — the earlier of that retirement and a receipt recovery window it never reached — and the compiled retention tick ran directly there with no challenge-expiry pass before it, so the shared rule judged the tie at its own deadline and answered \`expired\``,
  );
}

const ROLE_RUNNERS = {
  '--state': runStateChild,
  '--page': runPageChild,
  '--seed': runSeedChild,
  '--maintain': runMaintenanceChild,
  '--handoff': runHandoffChild,
  '--operator': runOperatorChild,
  '--admit-batch': runBatchAdmitChild,
  '--prove': runProveChild,
  '--tick': runQueueTickChild,
  '--retention-tick': runRetentionTickChild,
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
  // The continuation-queue lane drafts through that same in-process port and needs nothing else.
  if (MODE === '--continuation-queue') return continuationQueueJourney(application, ledger);
  // Neither retention lane drafts, mounts a route or contacts a service: both are the compiled
  // composition's own service ports on one pair, so neither needs the assistant's two values.
  if (MODE === '--retention-bound') return retentionBoundJourney(application, ledger);
  if (MODE === '--retention-held') return retentionHeldJourney(application, ledger);
  if (MODE === '--retention-active-hold') return retentionActiveHoldJourney(application, ledger);
  // The operator-progression lane requests and reads through the customer's own ports and drives the
  // compiled operator case service from its own children: it drafts nothing, so it needs no assistant.
  if (MODE === '--operator-progression') return operatorProgressionJourney(application, ledger);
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
