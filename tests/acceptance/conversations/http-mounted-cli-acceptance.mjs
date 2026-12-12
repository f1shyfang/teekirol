#!/usr/bin/env node
/**
 * Conversations mounted CLI mode: **the installed quickstart against the real compiled listener**.
 *
 * This is one ordinary command of the mandatory `offline-consumer` group in
 * `tests/acceptance/conversations/run.mjs`, on a fresh application database and a fresh provider
 * ledger of its own. It is the mounted half of that group: the earlier unit drives the same
 * executable against a scripted loopback peer it composes in memory, so the service that really
 * commits is never contacted; here the peer is the normal compiled application and nothing is
 * scripted or read in-process.
 *
 * Each selectable mode is named explicitly on the command line — `--mounted-cli` for the recovery
 * lanes below, `--mounted-cli-terminal` for the ordinary terminal repeat, `--mounted-cli-operator`
 * for the operator progression of one journal — so this file never runs implicitly and a mode is
 * added beside the others rather than instead of them. The recovery mode proves, in order:
 *
 *   1. **Preconditions it refuses to guess.** The compiled listener and provisioner exist; the
 *      external offline installation resolves the published package inside its own `node_modules`
 *      and exposes the packaged binary; the configured interpreter can run the deterministic
 *      assistant; the two DSNs name two different literal-loopback databases, the application one
 *      freshly migrated and empty for this tenant and the ledger one carrying its own four tables;
 *      and the literal loopback ports this mode binds do not already answer.
 *   2. **The ordinary mounted composition.** The flag-off compiled process answers health and the
 *      Guardrails default revision is published through the ordinary operator route; the compiled
 *      provisioner provisions this fixture's principal and kid from a private `0600` manifest; the
 *      deterministic assistant runs with its held-reply fixture on its own port; and the flag-on
 *      compiled process reports its readiness line. Nothing of that composition is composed here.
 *   3. **A fixed trusted loopback response observer between the binary and that listener.** It is a
 *      small `node:http` server on a literal loopback port of its own. It forwards *only* this
 *      synthetic fixture's own ordinary v1 requests — its exact bearer, its exact subject and one of
 *      the eight declared route shapes — to the known loopback listener, and refuses anything else
 *      locally without forwarding it. A request body and a response entity travel as opaque bytes:
 *      it never records, parses or prints either one.
 *   4. **Real response loss, never a replaced backend status.** The observer reads one *normal
 *      committed success answer* of start, of send and of the trusted proof to the last byte — so
 *      the listener really committed — and then closes the socket with no answer at all. Nothing is
 *      synthesised, re-timed or re-statused: the caller's own view is "no response", which is the
 *      ambiguous POST outcome the quickstart pauses on (`status commit-unknown`, exit 75).
 *   5. **Durable resumption with the exact same identifiers.** Each pause is resumed by a *fresh*
 *      process: the identical start key replays the same conversation, and the saved message and
 *      proof are resumed by their bodyless retries only — no admitted text and no proof code is
 *      presented a second time. The journal is read between processes: `0600`, only the documented
 *      fields, no temporary file beside it, and the same K/C/M/H/S throughout.
 *   6. **One legitimate typed `429` from the backend.** In a dedicated disposable fixture the
 *      principal's own proof bucket is at its real ceiling in the window in force — one persisted,
 *      fully valid budget row, read from the library's actual ceilings, with no load traffic, no
 *      parser evasion, no invalid database state and no application configuration change. The
 *      ordinary bodyless proof retry of a second conversation therefore meets the backend's own `429`
 *      with `Retry-After`; the run reads the actual budget values, proves the refusal wrote no new
 *      admission and no new proof, waits boundedly for the next normal window, and finishes the same
 *      journal with one fresh resume.
 *   7. **Independent readback.** The application's own rows and the fixture provider's own ledger are
 *      read over separate connections: exactly one admitted inbound per conversation, one accepted
 *      receipt per `(C, M)`, one challenge scope naming the journal's `H`, one `verified` verdict, one
 *      reservation naming the journal's `S` whose own outcome is the settlement's `matched` slot, and
 *      — counted separately — the provider's pre-dedup invocation count beside its realised effect
 *      count, each exactly one per ordinary issue and per ordinary proof. No proof value, text, token
 *      or subject is read, compared or printed.
 *   8. **One ordinary send that never reaches the backend, and the definitive negative it leaves.** In
 *      a third dedicated journey the observer holds this fixture's own single normal send — its whole
 *      entity read, this run's own credential, subject and route confirmed — and neither forwards it
 *      nor writes anything back, so the transfer is lost in front of the service and no status is
 *      substituted for it. The quickstart's own 60-second invocation budget aborts that request, which
 *      is the ambiguous write it pauses on with the conversation and message id it had already saved.
 *      That saved id is then resumed bodylessly, which is the only recovery the contract documents for
 *      it: the backend spends it as a content-free negative tombstone and answers the definitive `409
 *      intake_not_committed`, the quickstart reads the state, retires the id and saves fresh-input
 *      work, and a resume with no value supplied asks for that input and writes nothing. One further
 *      resume with the fresh text commits a genuinely new message under a new client message id, so
 *      the tombstone still stands, the retired id carries no admission, scope, verdict or slot, and the
 *      old body is never presented a second time. Nothing is submitted for the fresh challenge, so it
 *      owns no scope, verdict or slot yet either; the proof row a submission would eventually write is
 *      created lazily, so what is read instead is the challenge's own issuance intent — one activated
 *      and prompted intent for the fresh message id, naming exactly the journal's `H`, and none for
 *      the retired id.
 *   9. **The ordinary terminal repeat, with nothing lost, held or throttled.** The second mode,
 *      `--mounted-cli-terminal`, walks one `--state` journey on its own fresh application and provider
 *      pair through the same installed executable, the same compiled listener and provisioner, the
 *      same deterministic assistant and the same bounded capture — and injects nothing. No answer is
 *      discarded, no request is held, no budget row is written and no backend status is replaced. The
 *      conversation commits, the receipt is accepted, the one proof settles `verified` and the
 *      verified page ends that invocation with exit `0`; its bounded output is the conversation, that
 *      receipt, the verified verdict and the page count. The private journal is `0600` and holds
 *      exactly `origin`, `phase`, `k`, `c` and `m`, names the read phase and has retired `H` and `S`.
 *      The ledger it starts on holds nothing at all, so its provider counts are deltas of its own; the
 *      start carried that `K` as its idempotency key, every later call named that `C` in its path, and
 *      each of the four ordinary exchanges was delivered with its own success and none held.
 *      The application's own rows show the same case carrying that receipt, exactly one `verified`
 *      verdict whose counted slot is `matched`, one `completed` completion and continuation with one
 *      published reply, no occupied turn, handoff, proposal or operation. The transcript is that
 *      receipt's linked inbound — the one customer member, and the message that receipt itself names —
 *      the one prompt its challenge issued and the one reply the continuation published: two assistant
 *      members, of which exactly one is a model reply. A `CaseMessage` join, independent of that
 *      ordering, shows that reply answering that receipt's own admitted message in that same case. The
 *      page the invocation itself read is corroborated rather than assumed, and member by member rather
 *      than by its count: the observer keeps the ids and roles that answer actually returned, as one
 *      allowlisted pair list, and those are compared with the ordered scoped visibility rows read on a
 *      separate connection. The journey's page must be exactly two or three rows of that order — its own
 *      durable prefix, at the length the binary printed — and each resume's page must be all of it. What
 *      that claims is the returned prefix and those members, never an instant at which the reply was
 *      published, which is why a shorter page is a prefix rather than a missing member.
 *      The same read-phase journal is then
 *      resumed twice by fresh processes with stdin closed: each reads only State and the page for that
 *      exact `C`, both zero-byte and answered `200`, exits `0` on the same conversation and the same
 *      page count, is answered the whole durable membership in that same order, and leaves the
 *      journal's own bytes, the application's rows and the provider's totals exactly as they were. The
 *      other lanes' rows are never touched by it, and it seeds no budget, no journal and no fixture
 *      state of its own. Its one bounded observation file is kept
 *      when a private `CONVERSATIONS_HTTP_FIXTURE_ROOT` is named, and holds digests, counts and
 *      booleans only; it is written, and its count console printed, only once every check of the run
 *      has held — the listener's and the assistant's own complete close and the scan of both streams of
 *      each included. That file is created exclusively (`wx`, mode `0600`) inside that root, so nothing
 *      an earlier run left can be replaced, and the path it would take is refused before anything is
 *      started when it is already occupied by anything at all — a file, a directory, or a symlink whose
 *      target does not exist. That refusal is the fixed `fixture root prior artifact` label, and it
 *      writes nothing to the entry it names.
 *  10. **The operator progression of one journal**, in the third mode `--mounted-cli-operator`. It
 *      composes the same ordinary fixture — the same flag-off process and Guardrails publication, the
 *      same compiled provisioner reading a private manifest, the same deterministic assistant on its
 *      own port and the same enabled listener reporting its readiness line — and then places nothing
 *      between the installed binary and that listener: the executable is given the literal listener
 *      origin, so every exchange is the binary's own request against the real compiled route and no
 *      per-request trace is claimed, because none is observed. One `--state` invocation sends this
 *      composition's own proved adviser-request utterance with its verification code, settles its one
 *      verified turn and ends at exit `0` on a read-phase journal whose case carries one `requested`
 *      transfer and one request-only audit. That journal is then read back between phases, never
 *      rewritten: a fresh closed-stdin `--resume` exits `0` on `handoff requested`; the ordinary
 *      authenticated operator queue names the same case at claim version `1` and one ordinary
 *      `POST /operator/cases/:caseId/claim` answers `200`; the protected public State reports the
 *      transfer `accepted`; a further closed-stdin `--resume` exits `0` on `handoff accepted`; one
 *      ordinary case detail names version `2` and one ordinary `POST …/release` answers `200`; the
 *      public State reports the transfer `completed`; and the same journal resumed with stdin closed
 *      exits `2` on `status assisted-recovery-required` with the closed-adviser diagnostic on its own
 *      stream. Each phase is read on this driver's own connection: one conversation, one accepted
 *      receipt for that journal's `M`, one challenge scope, one `verified` verdict on one counted
 *      `matched` slot, one completed completion and continuation, the receipt-linked inbound beside
 *      the one issued prompt and the one model reply a `CaseMessage` join binds back to that receipt,
 *      no occupied turn, proposal or operation, and the ownership move automation `1` → operator `2`
 *      → automation `3` over the same transfer with its acceptance and completion in that order. The
 *      claim appends exactly two linked same-actor `handoff_started` events — the transactional one
 *      the ownership port writes beside its transition and the supplementary one that names the
 *      resulting version — and the release appends one linked transactional `handoff_completed`
 *      beside one legitimate same-actor version supplement whose own transfer id is null, which is
 *      the persisted form of that path rather than a second completion. The optional assignee of the
 *      transfer is never required to be populated. Every resume is compared with the snapshot before
 *      it: the journal's own bytes, its private mode and its five fields, and the scoped rows and
 *      provider totals, are unchanged. The normal HTTP budgets those ordinary requests accrue are
 *      outside that comparison: this lane injects no budget row and reads no budget, so it measures no
 *      budget delta and asserts nothing about which rows moved. No fault is injected, no
 *      request is held or dropped, no cancellation is manufactured and no
 *      other lane's rows are touched.
 *
 * Observations are deliberately scoped: a request count is what this observer saw the listener
 * answer (one exact app exchange each), a durable count is one exact row the application wrote, and
 * a provider count is either the pre-dedup entry count or the realised effect count — never one
 * number standing for both. The two settlement vocabularies are never exchanged either: the verdict's
 * own `ConversationProofResult` member is `verified`, while the reservation slot it settled is
 * `matched`.
 *
 * A stage that does not hold ends the run at that stage, so no later step is assumed to have happened
 * and a failed first lane never reaches the second lane's budget row. The held-transfer lane is last
 * for the same reason: its one hold is bounded by the quickstart's own budget and it stands on nothing
 * the earlier lanes left.
 *
 * Output is read as it streams, never as a suffix. Every child of this run — each quickstart process
 * from its first chunk until both of its streams have closed, the compiled provisioner, the compiled
 * listener and the assistant — is captured by `lib/child-stream-capture.mjs`: each stream is decoded
 * streaming, scanned chunk by chunk on its own, and holds one boolean per sentinel and one per fixed
 * output line, so a value that appeared long before the end still counts and one stream can never
 * satisfy the check for the other. Only a bounded tail of each stream is retained, and only for the
 * fixed lines a legitimate assertion reads (`status commit-unknown`, the receipt line, `kid=…`, the
 * readiness line). No concatenated stream is ever searched, and no captured text reaches a report: a
 * diagnostic is a static stage, an exit status and a bounded count, and nothing of it is printed even
 * when the assertion that failed was the one forbidding a secret.
 *
 * A claim about that output is made for a **complete** capture only: the child's own `close` arrived
 * inside the bound that waited for it, and every pipe it was given reached a clean readable end. A
 * shutdown whose final close went unconfirmed, a stream that errored (even after its own clean end, as
 * long as the child had not closed), a close before a stream's end, and an invocation that timed out and
 * was stopped without a confirmed drain are all the one fixed `incomplete_capture` stage — reported as
 * that literal, never as the text or the error that caused it — and the completion claim that rests on
 * them is then not made. A timed-out invocation still records its own bound assertion as that assertion,
 * so the two reasons a lane stopped are never merged into one sentence.
 *
 * What this run does **not** cover is stated, never implied: the group's broader matrix, the
 * operator-provisioned `--cli` stage of the offline helper and every acceptance group's standing
 * stay exactly as they are.
 *
 * ## Prerequisites, exactly
 *
 *   pnpm build                                     # the compiled listener and provisioner
 *   export DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_mounted_cli
 *   export CONVERSATIONS_FIXTURE_LEDGER_DSN=postgresql://postgres:postgres@127.0.0.1:5432/teekirol_mounted_cli_ledger
 *   pnpm db:migrate:deploy                         # including the Conversations HTTP budget migration
 *   psql "$CONVERSATIONS_FIXTURE_LEDGER_DSN" -v ON_ERROR_STOP=1 \
 *     -f tests/acceptance/conversations/fixture-issuance-ledger.sql
 *   export CONVERSATIONS_HTTP_PYTHON=/abs/python             # uvicorn, fastapi and PyYAML
 *   export CONVERSATIONS_OFFLINE_CONSUMER_DIR=/abs/consumer  # `bash offline-consumer.sh` prints one
 *   node tests/acceptance/conversations/http-mounted-cli-acceptance.mjs --mounted-cli
 *   node tests/acceptance/conversations/http-mounted-cli-acceptance.mjs --mounted-cli-terminal
 *   node tests/acceptance/conversations/http-mounted-cli-acceptance.mjs --mounted-cli-operator
 *
 * Either mode needs its own freshly migrated application database and its own provider ledger with
 * that ledger's DDL applied, so the pair above is one mode's, not both at once.
 *
 * Optional, non-secret controls: `CONVERSATIONS_CLI_APP_PORT` (16492), `CONVERSATIONS_CLI_AI_PORT`
 * (16491) and — for the two modes that place an observer — `CONVERSATIONS_CLI_OBSERVER_PORT` (16493).
 * The run refuses a port that already answers rather than sharing a listener, and those two observing
 * modes require their three ports to be three different ports. The operator progression places no
 * observer: it never reads, parses or matches that observer value, requires only that its application
 * and assistant ports differ, and binds and checks exactly those two.
 * `CONVERSATIONS_HTTP_FIXTURE_ROOT` is the terminal repeat's optional private `0700` directory: it is
 * read and never created or emptied, and the one observation file below is written into it only after
 * every check of that run held, the listener's and the assistant's own close among them. The fixed path
 * that file takes is refused as that precondition when the root already holds anything there — a file, a
 * directory, or a symlink whose target does not exist, all checked without following the entry — and the
 * file itself is created exclusively with mode `0600`, so it is private from the instant it exists and no
 * later `chmod` is needed or made. A run that finds the path free and loses it before writing stops on
 * that same fixed label, overwrites nothing, prints no count line and retains no sample.
 *
 * Exit `0` means every assertion passed, `1` means one failed, and `2` means a precondition is
 * missing. No text, code, credential, DSN, key or proof value is printed: reports carry static stages,
 * statuses, enum members, instants and bounded counts only, and neither the captured output of a child
 * nor a value the run's journal holds is ever one of them.
 */
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveInstalledPackage } from './lib/installed-artifact.mjs';
import {
  DEFAULT_TAIL_CHARS,
  attachChildCapture,
  boundedDelay,
  captureIsComplete,
  stopCapturedChild,
} from './lib/child-stream-capture.mjs';
import { PRIOR_ARTIFACT_LABEL, createExclusiveFile, priorArtifactAt } from './lib/exclusive-artifact.mjs';
import { extractPageMembers, isOrderedPrefix, sameOrderedMembers } from './lib/terminal-page-members.mjs';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const API_DIR = join(ROOT, 'apps/api');
const AI_DIR = join(ROOT, 'apps/ai-service');
const apiRequire = createRequire(join(API_DIR, 'package.json'));

// ------------------------------------------------------------------ reporting and bounded failure

const results = [];
let failed = 0;
let preconditionMissing = false;

/**
 * One assertion, its name and its detail both written by this file.
 *
 * A detail is a static label plus an explicit safe value: an exit code, an HTTP status, an enum member
 * this file compares against, or a bounded count. Nothing here filters, trims or redacts — a shape test
 * over the text would accept any short token a child happened to print, so a call site that hands over
 * captured output, a journal phase value or a raw header would be the defect rather than a disclosure
 * this function could prevent. Every call site is therefore held to labels and numbers only.
 */
function check(name, ok, detail = '') {
  results.push(ok === true);
  if (ok !== true) failed += 1;
  console.log(`${ok === true ? 'PASS' : 'FAIL'}  ${name}${ok === true || detail === '' ? '' : ` (${detail})`}`);
}

/**
 * A bounded, non-reversible label for one identifier: the only form of an id or a case this file ever
 * prints. An independent SQL read can recompute the same label from the row it matched, so a printed
 * digest is checkable without any value the run holds being restated in a report.
 */
function digest(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
}

/**
 * A stage that did not hold.
 *
 * It is recorded as the failure it is and then ends the run: every later stage of these lanes assumes
 * the one before it reached the state it left. Nothing is claimed about a surface on the far side of a
 * stage that never held — in particular, a failed first lane never goes on to record the second lane's
 * budget row, so a broken journey can never seed an unrelated throttle.
 */
class PhaseFailure extends Error {}

/**
 * One gating assertion: reported exactly like `check`, and the run stops when it does not hold.
 *
 * `phase` is for the stages the rest of a lane stands on. Observations that only describe a state
 * already reached — counts, enum members, absence of a secret — stay `check`, so one broken count does
 * not hide the other evidence of the same stage.
 */
function phase(name, ok, detail = '') {
  check(name, ok, detail);
  // The name is a literal of this file, so it is carried verbatim: nothing read from a child
  // can reach it, and the stop report then names the one stage that did not hold.
  if (ok !== true) throw new PhaseFailure(name);
}

/**
 * One lane's own boundary: a lane that recorded any failure ends the run when it returns.
 *
 * The stages inside a lane stop it at the first one that does not hold; this closes the same door
 * behind a lane whose observations failed after every stage of it held, so the next lane — which
 * writes a durable budget row and waits for a window — is never reached on a broken journey.
 */
function laneBoundary(label, failedBefore) {
  if (failed > failedBefore) throw new PhaseFailure(`the ${label} lane did not hold`);
}

/** A missing precondition: reported, given its own exit code, and never a claim about the surface. */
class Precondition extends Error {}

function fatal(message) {
  // A precondition sentence is a literal of this file, naming a variable and never its value.
  throw new Precondition(message);
}

// ---------------------------------------------------------------------------------- run material

/**
 * The three selectable modes of this file, named on the command line.
 *
 * `--mounted-cli` is the recovery mode: three lanes whose ordinary answers are deliberately lost,
 * throttled or held. `--mounted-cli-terminal` is the ordinary terminal repeat: one journey with no
 * injected failure at all and the two read-phase resumes that follow it. `--mounted-cli-operator` is
 * the operator progression of one journal: no fault at all, the installed binary against the literal
 * listener, and the ordinary queue, claim, detail and release of the transfer that journey requested.
 * They are separate modes on purpose, so a mode is added beside the others and none is ever inferred
 * from the environment.
 */
const RECOVERY_MODE = '--mounted-cli';
const TERMINAL_MODE = '--mounted-cli-terminal';
const OPERATOR_MODE = '--mounted-cli-operator';
const MODES = [RECOVERY_MODE, TERMINAL_MODE, OPERATOR_MODE];
const argv = process.argv.slice(2);
if (argv.length !== 1 || !MODES.includes(argv[0])) {
  console.error(`mounted cli acceptance: pass exactly one mode: ${MODES.join(' or ')}`);
  process.exit(2);
}
const TERMINAL = argv[0] === TERMINAL_MODE;
const OPERATOR = argv[0] === OPERATOR_MODE;

const HOST = '127.0.0.1';
const HEALTH_TIMEOUT_MS = 2_000;
const READY_TIMEOUT_MS = 120_000;
const REQUEST_TIMEOUT_MS = 20_000;
const INVOCATION_BOUND_MS = 120_000;
/**
 * The bounded wait for the reply the verified turn publishes.
 *
 * The held turn's final reply is the listener's own asynchronous work, so the terminal lane waits for
 * it through a scoped read of the application's rows instead of assuming when it happened. Nothing is
 * written by that wait and a read that fails only ends its own attempt.
 */
const REPLY_BOUND_MS = 120_000;
/** The bounded tail of one stream this run keeps for its own fixed output assertions. */
const CAPTURE_LIMIT = DEFAULT_TAIL_CHARS;
/**
 * The one fixed diagnostic a completion claim carries when its capture was not complete.
 *
 * A check that reads a child's output says nothing at all unless that child's close arrived and every
 * pipe it was given reached a clean readable end: this literal names that fact, so a report never has to
 * carry the captured text, the error or the state that was missing.
 */
const INCOMPLETE_CAPTURE = 'incomplete_capture';
/** The one fixed diagnostic a publication check carries: the revision it refused is never interpolated. */
const UNEXPECTED_REVISION = 'unexpected_revision';
/** One entity this observer ever buffers: a request or an answer of this surface is far smaller. */
const ENTITY_LIMIT = 64 * 1024;
/**
 * The one file the terminal repeat writes, inside a private root the operator named.
 *
 * It is a literal of this file, so a refusal can name the path it did not write without restating
 * anything the environment configured.
 */
const TERMINAL_OBSERVATION_FILE = 'mounted-cli-terminal-observation.json';
/** The journal is a few hundred bytes of identifiers; the quickstart writes nothing else. */
const JOURNAL_MAX_BYTES = 1_024;
const JOURNAL_KEYS = ['origin', 'phase', 'k', 'c', 'm', 'h', 's'];
/**
 * The exact field set of a journal in the read phase, sorted.
 *
 * `H` and `S` belong to the proof phase alone: the quickstart retires that pair the instant the verdict
 * settles, so a settled journal holds the origin, the phase and the three identities and nothing else.
 * The terminal repeat has no paused `proof` read to compare against, so this exact set is what it can
 * honestly assert about the file the one ordinary journey left.
 */
const READ_JOURNAL_KEYS = JSON.stringify(['origin', 'phase', 'k', 'c', 'm'].sort());
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u;

/**
 * The fixed synthetic identities of this mode.
 *
 * One tenant, one principal, one kid carrying the whole scope ceiling, one configured endpoint and
 * one scoped subject, all of them literals so two runs compare the same names. The bearer secret,
 * the operator and service tokens and the verification code are generated per run and travel only in
 * a child's environment, a request header and a private `0600` input file.
 */
const COMPANY_ID = '3c9d1e2f-4a5b-4c6d-8e7f-9a0b1c2d3e4f';
const PRINCIPAL_ID = '5d0e2f3a-6b7c-4d8e-9f0a-1b2c3d4e5f60';
const KID_ID = '6e1f3a4b-7c8d-4e9f-8a1b-2c3d4e5f6071';
const OPERATOR_ID = 'e5c0ffee-0000-4000-8000-00000000c11a';
const ENDPOINT = 'local.fixture.mounted-cli';
const SUBJECT = 'synthetic-mounted-cli-subject-0001';
const SCOPES = ['conversations:start', 'conversations:send', 'conversations:read', 'conversations:verify'];
/**
 * The predetermined synthetic text of every lane.
 *
 * It is the mounted SDK fixture's own approved appointment text, unchanged: an ordinary first turn
 * about the booking this composition serves, so the admitted message genuinely opens a case of it, the
 * backend issues that case's challenge, exactly one proof settles against it and the ordinary verified
 * read completes. A text of this file's own invention would prove only that some message was accepted.
 * Nothing of it is looked up — the case, its booking and its scope are the composition's own — and it
 * is asserted by absence only, never printed.
 */
const LANE_TEXT = 'Synthetic mounted recovery: could I move my appointment to Friday?';
/**
 * The one utterance the operator progression sends: this composition's own approved adviser request.
 *
 * It is the same synthetic sentence the private operator recipe used, unchanged, so the admitted turn
 * asks for a person through the product's own handoff port, the backend records one `requested`
 * transfer against the case that message opened and the quickstart reports it. Nothing of it is looked
 * up and nothing of it is printed: it is asserted by absence only, beside the other fixture values.
 */
const OPERATOR_TEXT = 'Could I speak to a real person, please?';
const KID_SECRET = randomBytes(32).toString('base64url');
const OPERATOR_TOKEN = `synthetic-mounted-cli-operator-${randomBytes(16).toString('hex')}`;
const AI_SERVICE_TOKEN = `synthetic-mounted-cli-assistant-${randomBytes(16).toString('hex')}`;
const VERIFICATION_CODE = String(100_000 + (randomBytes(4).readUInt32BE(0) % 900_000));
const BEARER = `tkc_${KID_ID}.${KID_SECRET}`;
/** Everything no output, journal or captured log of this run may carry. */
const SECRETS = [
  ['message text', LANE_TEXT],
  ['verification code', VERIFICATION_CODE],
  ['bearer token', BEARER],
  ['kid secret', KID_SECRET],
  ['subject', SUBJECT],
  ['operator token', OPERATOR_TOKEN],
  ['service token', AI_SERVICE_TOKEN],
];
/**
 * The one table the compiled provisioner is scanned with: the values above, plus this run's own DSN
 * prefixes, because that process is the one whose output the "no database URL" claim is about. It is
 * passed to that command alone and adds no claim to any other.
 */
const PROVISIONING_SENTINELS = [...SECRETS, ['database url', 'postgresql://']];

function literalPort(variable, fallback) {
  const raw = process.env[variable]?.trim() ?? '';
  if (raw === '') return fallback;
  if (!/^[0-9]{1,5}$/u.test(raw)) fatal(`${variable} must be a decimal port number.`);
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) fatal(`${variable} must be a port a process may bind.`);
  return port;
}

function requiredVariable(variable) {
  const value = process.env[variable]?.trim() ?? '';
  if (value === '') fatal(`${variable} is required.`);
  return value;
}

const APP_PORT = literalPort('CONVERSATIONS_CLI_APP_PORT', 16492);
const AI_PORT = literalPort('CONVERSATIONS_CLI_AI_PORT', 16491);
// The operator progression places no observer, so it never reads, parses or matches that port: a value
// an operator exported for the two observing modes is neither refused nor compared here.
const OBSERVER_PORT = OPERATOR ? null : literalPort('CONVERSATIONS_CLI_OBSERVER_PORT', 16493);
if (OPERATOR ? APP_PORT === AI_PORT : new Set([APP_PORT, AI_PORT, OBSERVER_PORT]).size !== 3) {
  fatal(
    OPERATOR
      ? 'the application and assistant ports must be two different ports.'
      : 'the application, assistant and observer ports must be three different ports.',
  );
}
const APP_ORIGIN = `http://${HOST}:${APP_PORT}`;
const AI_ORIGIN = `http://${HOST}:${AI_PORT}`;
const OBSERVER_ORIGIN = OBSERVER_PORT === null ? null : `http://${HOST}:${OBSERVER_PORT}`;
const BASE_PATH = '/v1/conversations';

// ------------------------------------------------------------------------------------ preconditions

const { checkLoopbackDatabaseUrlFor } = apiRequire('./dist/conversations/database-url.js');
const { DEFAULT_GUARD_SETTINGS } = apiRequire('@teekirol/guardrails');
const { HTTP_BUDGET_CEILINGS, HTTP_BUDGET_WINDOW_MS, PrismaClient } = apiRequire('@teekirol/db');

/** One configured DSN, checked by the rule the compiled process itself will apply to it. */
function checkedDsn(variable) {
  const checked = checkLoopbackDatabaseUrlFor(variable, process.env[variable] ?? '');
  if (!checked.ok) fatal(checked.issue);
  let host;
  try {
    host = new URL(checked.url).hostname;
  } catch {
    host = fatal(`${variable} must be a PostgreSQL URL.`);
  }
  if (host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') {
    fatal(`${variable} must name a literal numeric loopback address.`);
  }
  return checked;
}

/**
 * The optional private root the terminal repeat leaves its one bounded observation in, or `null`.
 *
 * Only the terminal repeat retains an artifact, so the recovery mode resolves nothing here and its
 * behaviour — including every precondition it refuses on — is exactly what it was. A named root is
 * read, never created or emptied: this file writes one file into it and nothing else, and a root that
 * does not exist or is not private is a precondition, named by its variable and never by its value.
 *
 * The one path it would write is resolved here too, and refused when anything at all is already there:
 * a regular file, a directory, any other entry, and a **symlink whose target does not exist** are each
 * a prior artifact of the root rather than an absent path, because `lstat` answers for the entry and
 * not for what it points at. Nothing about that entry is read, opened, removed or replaced — this run
 * simply writes nothing — so a run that stops here cannot have disturbed an earlier one's evidence.
 */
function retainedRoot() {
  if (!TERMINAL) return null;
  const configured = process.env.CONVERSATIONS_HTTP_FIXTURE_ROOT?.trim() ?? '';
  if (configured === '') return null;
  let root;
  try {
    root = realpathSync(configured);
  } catch {
    fatal('CONVERSATIONS_HTTP_FIXTURE_ROOT must be an existing directory.');
  }
  if (!statSync(root).isDirectory()) fatal('CONVERSATIONS_HTTP_FIXTURE_ROOT must be an existing directory.');
  if ((statSync(root).mode & 0o077) !== 0) fatal('CONVERSATIONS_HTTP_FIXTURE_ROOT must be private (0700 or stricter).');
  const prior = priorArtifactAt(join(root, TERMINAL_OBSERVATION_FILE));
  if (prior.present) {
    fatal(
      `CONVERSATIONS_HTTP_FIXTURE_ROOT already holds ${TERMINAL_OBSERVATION_FILE}`
        + ` (${prior.kind}): ${PRIOR_ARTIFACT_LABEL}, which this run refuses to replace.`,
    );
  }
  return root;
}

/**
 * The configured inputs, resolved once before anything is started.
 *
 * These are decided at the top of the file, so a missing precondition is reported as exactly that —
 * one bounded sentence and the documented exit code — and never as an exception from a run that had
 * already begun. Nothing is spawned, created or written before this block succeeds.
 */
const { APPLICATION, LEDGER, PYTHON, INSTALLATION, RETAINED_ROOT } = (() => {
  try {
    const application = checkedDsn('DATABASE_URL');
    const ledger = checkedDsn('CONVERSATIONS_FIXTURE_LEDGER_DSN');
    if (application.database === ledger.database) {
      fatal('DATABASE_URL and CONVERSATIONS_FIXTURE_LEDGER_DSN must name two different databases.');
    }
    const python = requiredVariable('CONVERSATIONS_HTTP_PYTHON');
    if (!existsSync(python)) fatal('CONVERSATIONS_HTTP_PYTHON must be an existing absolute interpreter path.');

    // The external offline installation, and the packaged binary inside it.
    const consumerDir = requiredVariable('CONVERSATIONS_OFFLINE_CONSUMER_DIR');
    let resolved;
    try {
      resolved = resolveInstalledPackage({ consumerDir, repositoryRoot: ROOT });
    } catch (error) {
      fatal(`the external offline installation is not usable: ${error?.code ?? 'refused'}`);
    }
    const packaged = join(resolved.consumerRoot, 'node_modules', '.bin', 'teekirol-conversations-quickstart');
    const declared = join(resolved.installedRoot, 'dist', 'cli', 'main.js');
    const present = [packaged, declared].filter((path) => existsSync(path));
    if (present.length === 0) {
      fatal('the external offline installation exposes no quickstart binary: run the offline helper first.');
    }
    return {
      APPLICATION: application,
      LEDGER: ledger,
      PYTHON: python,
      INSTALLATION: { entry: declared, command: present[0] },
      RETAINED_ROOT: retainedRoot(),
    };
  } catch (error) {
    if (!(error instanceof Precondition)) throw error;
    console.error(`mounted cli acceptance: ${error.message}`);
    process.exit(2);
  }
})();

/**
 * Write the terminal repeat's one bounded observation when a private root was named, never creating it.
 *
 * The file is `0600` inside a root this run never made, holds digests instead of identifiers, and is
 * written only after every check of the run has held: the lane's own, then the listener's and the
 * assistant's complete close and the scan of both streams of each. A run that stopped anywhere, or that
 * left any later check failing, wrote no sample at all, so an earlier run's file is never mistaken for
 * this one's evidence.
 *
 * It is created **exclusively**, in the one call that also writes it: the file is private from the
 * instant it exists — which is why no later `chmod` is needed — and a path that anything occupies is a
 * refusal rather than a replacement. The preflight of that path happened before this run started, so a
 * refusal here is the write race: `false` is answered and whatever is at the path stays byte for byte
 * as it was.
 */
function writeTerminalObservation(observation) {
  if (RETAINED_ROOT === null) return false;
  const { created } = createExclusiveFile(
    join(RETAINED_ROOT, TERMINAL_OBSERVATION_FILE),
    `${JSON.stringify(observation, null, 2)}\n`,
  );
  return created === true;
}

/** One bounded health read of one loopback origin. */
async function health(origin) {
  const response = await fetch(`${origin}/health`, { redirect: 'error', signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: response.status, body };
}

/** A port that already answers belongs to another process, so it is refused rather than shared. */
async function requireFreePorts() {
  // The operator progression places no observer between the binary and the listener, so it binds and
  // checks the application and assistant ports only; the two lanes that observe bind all three.
  const ports = [['application', APP_PORT], ['assistant', AI_PORT]];
  if (!OPERATOR) ports.push(['observer', OBSERVER_PORT]);
  for (const [label, port] of ports) {
    let listening = false;
    try {
      await fetch(`http://${HOST}:${port}/health`, { signal: AbortSignal.timeout(1_000) });
      listening = true;
    } catch {
      listening = false;
    }
    if (listening) fatal(`the ${label} port ${port} already answers: stop that process or name another port.`);
  }
}

async function withClient(url, work) {
  const client = new PrismaClient({ datasourceUrl: url });
  try {
    return await work(client);
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * The application database has to be this fixture's own, empty one.
 *
 * Provisioning is immutable by design, so a database that already holds a provisioned kid for this
 * company can only answer a new manifest with a refusal. That is a precondition, not a finding.
 */
async function requireFreshApplicationDatabase() {
  try {
    const rows = await withClient(APPLICATION.url, (client) =>
      client.$queryRawUnsafe(
        'SELECT count(*)::int AS count FROM "ConversationKid" WHERE "companyId" = $1::uuid',
        COMPANY_ID,
      ),
    );
    if (Number(rows[0]?.count ?? 0) !== 0) {
      fatal('DATABASE_URL already holds a provisioned kid: run this mode against a fresh migrated database.');
    }
  } catch (error) {
    if (error instanceof Precondition) throw error;
    fatal('DATABASE_URL could not be read: it must be the migrated application database.');
  }
}

/** The provider ledger's four tables, proved present on a read-only connection. */
async function requireProviderLedgerTables() {
  try {
    const rows = await withClient(LEDGER.url, (client) =>
      client.$queryRawUnsafe(`
        SELECT to_regclass('conversations_fixture.issuance_invocation') IS NOT NULL AS "issuanceInvocation",
               to_regclass('conversations_fixture.issuance_acceptance') IS NOT NULL AS "issuanceAcceptance",
               to_regclass('conversations_fixture.proof_check_invocation') IS NOT NULL AS "proofInvocation",
               to_regclass('conversations_fixture.proof_check_result') IS NOT NULL AS "proofResult"
      `),
    );
    const row = rows[0] ?? {};
    const present = row.issuanceInvocation === true && row.issuanceAcceptance === true
      && row.proofInvocation === true && row.proofResult === true;
    if (!present) {
      fatal('CONVERSATIONS_FIXTURE_LEDGER_DSN has no four fixture tables: apply fixture-issuance-ledger.sql first.');
    }
    check('the provider ledger carries its own four tables, read only', present);
  } catch (error) {
    if (error instanceof Precondition) throw error;
    fatal('CONVERSATIONS_FIXTURE_LEDGER_DSN could not be read: it must be the dedicated ledger database.');
  }
}
// --------------------------------------------------------------------------------- child processes

/**
 * One child, its bounded per-stream capture, and its own exit facts.
 *
 * `input` is how a child that reads protected input receives it: the bytes are the child's own
 * standard input descriptor and never an argument of the command that runs it.
 *
 * Both streams are captured from the moment they start until they have closed
 * (`lib/child-stream-capture.mjs`): each chunk is decoded streaming and scanned on its own, one boolean
 * per sentinel and one per fixed output line, and only a bounded tail is retained for the legitimate
 * fixed-line assertions. `exited` settles on the child's own `close` — after its stdio has closed and
 * the capture has drained — so no caller can read a tail or a match while bytes are still arriving. A
 * spawn that never started is an ordinary exit fact here (`code -2`, stdio drained) rather than an
 * unhandled `error` event.
 */
function captureProcess({ label, command, args, env, cwd, input = null, sentinels = SECRETS, needles = [] }) {
  const descriptor = input === null ? 'ignore' : openSync(input, 'r');
  let child;
  try {
    child = spawn(command, args, { env, cwd, stdio: [descriptor, 'pipe', 'pipe'] });
  } finally {
    if (input !== null) closeSync(descriptor);
  }
  const attached = attachChildCapture(child, { sentinels, needles, tailChars: CAPTURE_LIMIT });
  const state = {
    label,
    child,
    capture: attached.capture,
    drained: attached.drained,
    code: undefined,
    signal: undefined,
    spawnFailed: false,
  };
  child.once('error', () => {
    // A process that could not be started still closes its stdio and reports its own exit fact; the
    // listener keeps this run from crashing on the event, and nothing of the error is ever printed.
    state.spawnFailed = true;
  });
  state.exited = new Promise((settle) => {
    child.once('close', (code, signal) => {
      state.code = code;
      state.signal = signal;
      // `close` already follows the closed stdio; awaiting the capture makes the ordering explicit and
      // is what "confirmed only after the streams have drained" means for every tail read below.
      state.drained.then(() => settle({ code, signal }));
    });
  });
  return state;
}

/** One ordinary bounded wait a loop keeps: the clearable variant lives beside the capture library. */
function sleep(milliseconds) {
  return new Promise((settle) => setTimeout(settle, milliseconds));
}

// --------------------------------------------------------------------------------- the composition

const RUN_ROOT = mkdtempSync(join(tmpdir(), 'teekirol-mounted-cli-'));
chmodSync(RUN_ROOT, 0o700);
/** Every process this run owns, and every application's captured output, kept for the last check. */
const started = { applications: [], assistants: [], logs: [] };

function privateDir(prefix) {
  const path = mkdtempSync(join(RUN_ROOT, prefix));
  chmodSync(path, 0o700);
  return path;
}

/** The manifest the compiled offline provisioner reads: private, `0600`, inside this run's root. */
const MANIFEST_PATH = join(privateDir('manifest-'), 'provisioning.json');

/**
 * The one keyring set of this run, generated once and shared by every process of it.
 *
 * A per-process value would be a different keyring on each side of the flag: the provisioner would
 * store one digest and the enabled listener would verify against another, so the credential, the
 * scoped subject and the budget's subject digests would all be about different material. These four
 * are therefore resolved exactly once, here, and never re-derived.
 */
const CREDENTIAL_KEYS = `v1=${randomBytes(32).toString('base64url')}`;
const SUBJECT_KEYS = `v1=${randomBytes(32).toString('base64url')}`;
const HANDLE_KEY = randomBytes(32).toString('base64url');
const CURSOR_KEY = randomBytes(32).toString('base64url');

/**
 * The fixture configuration every compiled process of this run shares.
 *
 * The tenant, the keyrings, the two databases, the manifest and the assistant's signing token are
 * identical on both sides of the flag, so what a later process answers is the earlier one's durable
 * state. This is the documented fixture posture unchanged: no setting of this composition is
 * retyped, relaxed or overridden for the lanes below.
 */
function conversationFixtureEnv() {
  return {
    CONCIERGE_MODE: 'fixture',
    CONCIERGE_HOST: HOST,
    CONCIERGE_PILOT_COMPANY_ID: COMPANY_ID,
    CONCIERGE_AI_URL: AI_ORIGIN,
    CONCIERGE_AI_SERVICE_TOKEN: AI_SERVICE_TOKEN,
    CONCIERGE_OPERATOR_TOKEN: OPERATOR_TOKEN,
    CONCIERGE_OPERATOR_ROLE: 'policy_admin',
    CONCIERGE_OPERATOR_ID: OPERATOR_ID,
    CONCIERGE_VERIFICATION_CODE: VERIFICATION_CODE,
    CONCIERGE_VERIFICATION_CONTACT: '+61412345678',
    CONCIERGE_RECOVERY_INTERVAL_MS: '1000',
    DATABASE_URL: APPLICATION.url,
    CONVERSATIONS_FIXTURE_LEDGER_DSN: LEDGER.url,
    CONVERSATIONS_FIXTURE_POSTURE: 'local_fixture',
    CONVERSATIONS_FIXTURE_ENDPOINT: ENDPOINT,
    CONVERSATIONS_FIXTURE_COMPANY_ID: COMPANY_ID,
    CONVERSATIONS_FIXTURE_SCOPE_CEILING: SCOPES.join(','),
    CONVERSATIONS_CREDENTIAL_DIGEST_KEYS: CREDENTIAL_KEYS,
    CONVERSATIONS_CREDENTIAL_DIGEST_CURRENT: 'v1',
    CONVERSATIONS_SUBJECT_KEYS: SUBJECT_KEYS,
    CONVERSATIONS_SUBJECT_CURRENT: 'v1',
    CONVERSATIONS_FIXTURE_HANDLE_KEY: HANDLE_KEY,
    CONVERSATIONS_CURSOR_KEY: CURSOR_KEY,
    CONVERSATIONS_PROVISIONING_FILE: MANIFEST_PATH,
    CONVERSATIONS_START_RETRY_LIMIT: '3',
  };
}

/** One compiled process's explicit environment: its own trusted private fixture directory. */
function appEnv({ flag }) {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    TMPDIR: tmpdir(),
    PORT: String(APP_PORT),
    CONCIERGE_FIXTURE_DIR: privateDir('fixture-'),
    CONCIERGE_CONVERSATIONS_API_ENABLED: flag,
    ...conversationFixtureEnv(),
  };
}

/**
 * The fixed sentences the enabled boot may print, and the stage each one names.
 *
 * The enabled path is held to a closed vocabulary, so a refused boot is recognised by one of these
 * literals and reported as the stage it refused at. Each sentence is a needle of the child's own
 * per-stream capture, which records that it appeared without retaining the text it appeared in: a stage
 * is never inferred from, and no output is ever printed from, whatever else a child wrote.
 */
const READINESS_LINE = 'conversations api: listening';
const STARTUP_STAGES = [
  ['mode', 'conversations api: the enabled surface is a local fixture only'],
  ['config', 'conversations api: the enabled fixture configuration was refused'],
  ['compose', 'conversations api: the enabled fixture composition was refused'],
  ['readiness', 'conversations api: the mount readiness checks did not pass'],
  ['mount', 'conversations api: the mounted surface could not be started'],
];
/** Every fixed sentence a compiled listener of this run may be recognised by, as capture needles. */
const STARTUP_MARKERS = [READINESS_LINE, ...STARTUP_STAGES.map(([, sentence]) => sentence)];

/**
 * The one fixed startup stage this process refused at, or `null` while it has refused nothing.
 *
 * Each stream is asked on its own: the sentences are whole lines a child writes to one stream or the
 * other, and the two streams are never concatenated into a text that was never printed.
 */
function startupStage(state) {
  if (state === null || state === undefined) return null;
  for (const [stage, sentence] of STARTUP_STAGES) {
    if (state.capture.needleFound('stdout', sentence) || state.capture.needleFound('stderr', sentence)) {
      return stage;
    }
  }
  return null;
}

/** A bounded wait for one process's own readiness line, ended early by a refusal or an exit. */
async function waitForStartupLine(state, marker) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    if (state.capture.needleFound('stdout', marker)) return { ready: true, stage: null };
    const stage = startupStage(state);
    if (stage !== null) return { ready: false, stage };
    if (state.code !== undefined) return { ready: false, stage: null };
    if (Date.now() >= deadline) return { ready: false, stage: null };
    await sleep(100);
  }
}

async function waitForHealth(state, origin, label) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    if (state.code !== undefined) {
      const stage = startupStage(state);
      // A process that never started has its own stage; a bounded exit status is all a report carries.
      fatal(
        `${label} exited before it was ready (code=${state.code ?? 'signal'}`
          + `${state.spawnFailed ? ', stage=spawn' : stage === null ? '' : `, stage=${stage}`}).`,
      );
    }
    try {
      const answer = await health(origin);
      if (answer.status === 200 && answer.body?.status === 'ok') return;
    } catch {
      // Not listening yet: the next attempt after the interval.
    }
    if (Date.now() >= deadline) fatal(`${label} did not answer its health route within its bound.`);
    await sleep(250);
  }
}

async function startApplication({ label, flag }) {
  const state = captureProcess({
    label,
    command: process.execPath,
    args: [join(API_DIR, 'dist/main.js')],
    env: appEnv({ flag }),
    cwd: ROOT,
    needles: STARTUP_MARKERS,
  });
  started.applications.push(state);
  started.logs.push(state);
  await waitForHealth(state, APP_ORIGIN, label);
  return state;
}

/** The one manifest the offline provisioner reads, written privately and never printed. */
function writeProvisioningManifest() {
  const document = {
    posture: 'local_fixture',
    principalId: PRINCIPAL_ID,
    companyId: COMPANY_ID,
    endpoint: ENDPOINT,
    scopeCeiling: SCOPES,
    kids: [{ kid: KID_ID, secret: KID_SECRET, scopes: SCOPES, expiresAt: null }],
  };
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
  chmodSync(MANIFEST_PATH, 0o600);
  return statSync(MANIFEST_PATH).mode & 0o777;
}

async function runOfflineProvisioning() {
  const mode = writeProvisioningManifest();
  check('the provisioning manifest is private 0600', mode === 0o600, `mode=${mode.toString(8)}`);
  const state = captureProcess({
    label: 'provision',
    command: process.execPath,
    args: [join(API_DIR, 'dist/conversations/provision.js')],
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      TMPDIR: tmpdir(),
      DATABASE_URL: APPLICATION.url,
      ...conversationFixtureEnv(),
    },
    cwd: ROOT,
    sentinels: PROVISIONING_SENTINELS,
    needles: [`kid=${KID_ID}`],
  });
  const { code } = await state.exited;
  phase('offline provisioning succeeds', code === 0, `code=${code ?? 'signal'}`);
  // Its own lines are evidence only if the capture that holds them is whole: the provisioner closed and
  // both of its pipes reached a clean readable end.
  phase(
    'the offline provisioning capture is complete',
    captureIsComplete(state),
    `stage=${INCOMPLETE_CAPTURE}`,
  );
  // The line it must carry is a needle of the stream, so it is found wherever it was printed; a
  // failure names the stage and the bounded sizes of the two streams, never the text of either.
  phase(
    'offline provisioning reports this manifest kid',
    state.capture.needleFound('stdout', `kid=${KID_ID}`),
    `stdout_bytes=${state.capture.bytes('stdout')} stderr_bytes=${state.capture.bytes('stderr')}`,
  );
  check(
    'offline provisioning printed no secret, code or DSN',
    !state.capture.matched('stdout') && !state.capture.matched('stderr'),
    `stdout=${state.capture.matchedLabels('stdout').length}`
      + ` stderr=${state.capture.matchedLabels('stderr').length}`,
  );
}

/** The real Guardrails default revision, as the ordinary operator route publishes it. */
function defaultRevisionBody() {
  return {
    expectedRevision: null,
    limits: DEFAULT_GUARD_SETTINGS.limits,
    pii: Object.entries(DEFAULT_GUARD_SETTINGS.pii).flatMap(([direction, rules]) =>
      Object.entries(rules).map(([piiClass, handling]) => ({ direction, piiClass, handling })),
    ),
  };
}

/** The flag-off process publishes the first revision the enabled surface's readiness requires. */
async function publishDefaultRevision() {
  const response = await fetch(`${APP_ORIGIN}/guard-settings/versions`, {
    method: 'PUT',
    redirect: 'error',
    headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(defaultRevisionBody()),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  phase('the Guardrails default revision publishes', response.status === 200, `status=${response.status}`);
  // The check constrains the value; the detail must not restate it. A body of any shape is the child's
  // own answer, so a failed comparison reports the fixed label rather than the revision it refused.
  const revision = body?.revision?.revision;
  phase('the published revision is the first one', revision === 1, `stage=${UNEXPECTED_REVISION}`);
}

function startAssistant() {
  const state = captureProcess({
    label: 'assistant',
    command: PYTHON,
    args: ['-m', 'uvicorn', 'app.main:app', '--host', HOST, '--port', String(AI_PORT)],
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      TMPDIR: tmpdir(),
      PYTHONDONTWRITEBYTECODE: '1',
      TEEKIROL_AI_PROVIDER: 'deterministic',
      TEEKIROL_AI_HELD_REPLY_FIXTURE: 'true',
      TEEKIROL_AI_SERVICE_TOKEN: AI_SERVICE_TOKEN,
      TEEKIROL_AI_COMPANY_ID: COMPANY_ID,
    },
    cwd: AI_DIR,
  });
  started.assistants.push(state);
  return state;
}

// ----------------------------------------------------------------------------- the response observer

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const route = (suffix) => new RegExp(`^${BASE_PATH}${suffix}$`, 'u');

/** The headers one hop never relays: they describe the connection this observer itself holds. */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'proxy-authorization',
  'proxy-connection',
  'content-length',
  'host',
]);

/**
 * The eight declared route shapes of this surface, matched on the method that was actually sent.
 *
 * A method or a shape outside this list is not this fixture's ordinary request: the observer refuses
 * it locally and never forwards it to the listener. `POST …/messages` is the send and
 * `GET …/messages` the page; neither retry suffix is the submission it retries.
 */
const ROUTES = [
  ['verify_retry', 'POST', route(`/(${UUID})/verification/(${UUID})/submissions/(${UUID})/retry`)],
  ['send_retry', 'POST', route(`/(${UUID})/messages/(${UUID})/retry`)],
  ['handoff', 'POST', route(`/(${UUID})/handoff`)],
  ['verification', 'POST', route(`/(${UUID})/verification`)],
  ['send', 'POST', route(`/(${UUID})/messages`)],
  ['start', 'POST', route('')],
  ['page', 'GET', route(`/(${UUID})/messages`)],
  ['state', 'GET', route(`/(${UUID})`)],
];

function classify(method, pathname) {
  for (const [operation, expected, pattern] of ROUTES) {
    if (method === expected && pattern.test(pathname)) return operation;
  }
  return 'other';
}

/** One request entity, bounded, as opaque bytes: this observer never records or prints its content. */
function collectEntity(request) {
  return new Promise((settle, fail) => {
    const chunks = [];
    let bytes = 0;
    request.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes <= ENTITY_LIMIT) chunks.push(chunk);
    });
    request.on('end', () => settle({ bytes, entity: Buffer.concat(chunks), overflow: bytes > ENTITY_LIMIT }));
    request.on('error', fail);
  });
}

/**
 * The fixed trusted loopback response observer between the packaged binary and the compiled listener.
 *
 * It knows exactly one origin (the listener it forwards to), one bearer and one subject (this
 * fixture's) and a bounded list of answers to discard. The one header it states for itself is the
 * surface's normal `Authorization: Bearer <secret>` — the same credential its own admission check
 * proved, in the scheme that check read — beside this fixture's subject. An ordinary request is
 * forwarded unchanged and the listener's own answer is relayed unchanged; an answer selected for loss
 * is read to its last byte and then the socket is closed with nothing written, which is a genuinely
 * lost response and not a substituted status; a request selected for a hold is read to its last byte
 * and then neither forwarded nor answered, which is a genuinely lost transfer. Each exchange is
 * recorded as a method, a path, an entity size, the listener's own status and whether that answer was
 * delivered — never a header value, a body or a proof value.
 */
function createObserver() {
  const records = [];
  const dropNext = new Map();
  const holdNext = new Map();

  const forward = (incoming, outgoing, operation, record, entity) => {
    // Every ordinary header the caller sent is carried through, apart from the connection-level ones
    // and the three this hop states for itself: the credential and subject it has already proved are
    // this fixture's, and the length is the entity it actually holds.
    const headers = {};
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (HOP_BY_HOP.has(name) || name === 'authorization' || name === 'x-teekirol-subject') continue;
      if (typeof value === 'string') headers[name] = value;
    }
    headers.accept = headers.accept ?? 'application/json';
    // The normal header the surface authenticates with, exactly as the caller proved it above: the
    // scheme and the secret, never the bare secret, which no listener reads as an `Authorization`.
    headers.authorization = `Bearer ${BEARER}`;
    headers['x-teekirol-subject'] = SUBJECT;
    headers['content-length'] = String(entity.length);
    const upstream = httpRequest(
      {
        host: HOST,
        port: APP_PORT,
        method: incoming.method,
        path: `${record.path}${record.query}`,
        headers,
      },
      (answer) => {
        const chunks = [];
        let size = 0;
        answer.on('data', (chunk) => {
          size += chunk.length;
          if (size <= ENTITY_LIMIT) chunks.push(chunk);
        });
        answer.on('error', () => outgoing.destroy());
        answer.on('end', () => {
          const payload = Buffer.concat(chunks);
          record.forwarded = true;
          record.backendStatus = answer.statusCode ?? 0;
          const retryAfter = answer.headers['retry-after'];
          record.retryAfter = typeof retryAfter === 'string' ? retryAfter : null;
          const selected = (dropNext.get(operation) ?? 0) > 0;
          if (selected && record.backendStatus >= 200 && record.backendStatus < 300) {
            // The listener committed and answered; that answer is discarded here. No status, header or
            // entity is invented in its place, so the caller sees no response at all.
            dropNext.set(operation, (dropNext.get(operation) ?? 1) - 1);
            record.delivered = false;
            incoming.socket?.destroy();
            return;
          }
          const relayed = {};
          for (const [name, value] of Object.entries(answer.headers)) {
            if (HOP_BY_HOP.has(name)) continue;
            if (typeof value === 'string') relayed[name] = value;
          }
          relayed['content-length'] = String(payload.length);
          record.delivered = true;
          // The one extraction this relay ever makes, and only for the terminal repeat's own complete
          // successful page answer: the membership it returned as an allowlisted `{messageId, role}`
          // list, in the order it returned it. Nothing else of the entity is kept — no text, no
          // instant, no header, no raw body — and an answer whose byte counter ran past the entity
          // bound was not read whole, so it is recorded as extracted-nothing rather than compared on a
          // truncated body. The pairs are compared with the durable rows and then dropped; neither they
          // nor anything derived from them is printed.
          if (TERMINAL && operation === 'page' && record.backendStatus === 200) {
            record.pageMembers = extractPageMembers({ payload, overflow: size > ENTITY_LIMIT });
          }
          outgoing.writeHead(record.backendStatus, relayed);
          outgoing.end(payload);
        });
      },
    );
    upstream.setTimeout(REQUEST_TIMEOUT_MS, () => upstream.destroy(new Error('bound')));
    upstream.on('error', () => outgoing.destroy());
    upstream.end(entity);
  };

  const server = createServer((incoming, outgoing) => {
    const url = new URL(incoming.url ?? '/', 'http://127.0.0.1');
    const operation = classify(incoming.method ?? '', url.pathname);
    const record = {
      operation,
      method: incoming.method ?? '',
      path: url.pathname,
      query: url.search,
      bodyBytes: 0,
      idempotencyKey: typeof incoming.headers['idempotency-key'] === 'string'
        ? incoming.headers['idempotency-key']
        : '',
      forwarded: false,
      delivered: false,
      backendStatus: null,
      retryAfter: null,
      refused: false,
      held: false,
      heldMs: null,
      heldReleased: false,
      /**
       * The allowlisted membership the terminal repeat's own page answer returned, or `null` when that
       * answer was not read whole or was not a page of this surface. Every other exchange leaves it
       * `undefined`, so "not a page" and "a page that was refused" are never the same fact.
       */
      pageMembers: undefined,
    };
    records.push(record);
    collectEntity(incoming)
      .then(({ bytes, entity, overflow }) => {
        record.bodyBytes = bytes;
        // Only this synthetic fixture's own ordinary request is ever forwarded.
        if (
          operation === 'other'
          || overflow
          || incoming.headers.authorization !== `Bearer ${BEARER}`
          || (incoming.headers['x-teekirol-subject'] ?? '') !== SUBJECT
        ) {
          record.refused = true;
          outgoing.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          outgoing.end('');
          return;
        }
        // A selected request of this fixture's own is held where it is: this hop never forwards it,
        // invents no answer and writes nothing back, so the caller's own invocation budget is what
        // ends the wait. The connection is only watched, so the relay can report when that happened.
        if ((holdNext.get(operation) ?? 0) > 0) {
          holdNext.set(operation, (holdNext.get(operation) ?? 1) - 1);
          record.held = true;
          record.heldAt = Date.now();
          const released = () => {
            if (record.heldReleased) return;
            record.heldReleased = true;
            record.heldMs = Date.now() - record.heldAt;
          };
          // The request object's own close is the end of the message, not of the connection, so the
          // hold is watched on the answer and on the socket: whichever ends first is the caller
          // going away from a request this hop never answered.
          outgoing.once('close', released);
          incoming.socket?.once('close', released);
          incoming.on('error', () => undefined);
          outgoing.on('error', () => undefined);
          return;
        }
        forward(incoming, outgoing, operation, record, entity);
      })
      .catch(() => outgoing.destroy());
  });

  return new Promise((settle, fail) => {
    server.once('error', fail);
    server.listen(OBSERVER_PORT, HOST, () => {
      server.removeListener('error', fail);
      settle({
        records,
        /** Select this operation's next normal success answer to be lost, once. */
        drop(operation) {
          dropNext.set(operation, (dropNext.get(operation) ?? 0) + 1);
        },
        /**
         * Select this operation's next request of this fixture's own to be held, once.
         *
         * It is a transfer that never reaches the listener at all — the entity is read here and then
         * nothing is forwarded and nothing is written — so what the caller sees is its own budget
         * ending an unanswered request, never a substituted answer.
         */
        hold(operation) {
          holdNext.set(operation, (holdNext.get(operation) ?? 0) + 1);
        },
        close: () =>
          new Promise((closed) => {
            server.closeAllConnections();
            server.close(() => closed());
          }),
      });
    });
  });
}

// --------------------------------------------------------------------------------- the quickstart

/**
 * One journey's own private journal directory and its protected inputs.
 *
 * The quickstart consumes one line per prompt in the order it prompts, and a resumed process starts
 * its reader at the first line again, so each invocation is given exactly the lines it will ask for:
 * the text alone, the code alone, the text and then the code, or one blank line, which the contract
 * reads as no value supplied. Every file is `0600` inside this
 * run's own private tree, and the code is only ever in a file whose whole purpose is that one
 * prompt — never beside the text it does not belong with.
 *
 * `text` is the utterance this journey sends — the recovery lanes' approved appointment text unless a
 * lane names its own — and `extraSentinels` are the values that lane alone may never have printed, so
 * the per-stream scan of this journey's own child covers them without widening any other lane's.
 */
function journey(prefix, text = LANE_TEXT, extraSentinels = []) {
  const root = privateDir(`journey-${prefix}-`);
  const journalDirectory = join(root, 'journal');
  mkdirSync(journalDirectory, { mode: 0o700 });
  const protectedInput = (name, supplied) => {
    const path = join(root, name);
    writeFileSync(path, `${supplied.join('\n')}\n`, { mode: 0o600 });
    chmodSync(path, 0o600);
    return path;
  };
  return {
    journal: join(journalDirectory, 'attempt.json'),
    journalDirectory,
    sentinels: [...SECRETS, ...extraSentinels],
    textOnly: protectedInput('text.txt', [text]),
    codeOnly: protectedInput('code.txt', [VERIFICATION_CODE]),
    textThenCode: protectedInput('input.txt', [text, VERIFICATION_CODE]),
    blankOnly: protectedInput('blank.txt', ['']),
  };
}

/**
 * One invocation of the *installed* packaged binary, as a child of this ordinary process.
 *
 * The protected input travels as the child's standard input descriptor, so neither the text nor the
 * code is ever an argument or an environment value. The origin the executable is given is the
 * observer — never the listener — unless a lane names the listener itself, which is what the operator
 * progression does: it observes no request of its own and places nothing between the two.
 */
async function runQuickstart(lane, mode, input, origin = OBSERVER_ORIGIN) {
  const state = captureProcess({
    label: `quickstart-${mode}`,
    command: INSTALLATION.command,
    args: mode === 'state' ? ['--state', lane.journal] : ['--resume', lane.journal],
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: lane.journalDirectory,
      TMPDIR: lane.journalDirectory,
      TEEKIROL_URL: origin,
      TEEKIROL_TOKEN: BEARER,
      TEEKIROL_SUBJECT: SUBJECT,
    },
    cwd: lane.journalDirectory,
    input,
    sentinels: lane.sentinels,
  });
  const bound = boundedDelay(INVOCATION_BOUND_MS);
  const settled = await Promise.race([state.exited, bound.promise]);
  bound.clear();
  if (settled === null) {
    const shutdown = await stopCapturedChild(state);
    // A started run that never settles is a failure, not a missing precondition: nothing is claimed. Its
    // own timeout is the distinct assertion this path exists for, so it is recorded as itself, and the
    // shutdown that followed is reported for what it confirmed — a capture that never drained names the
    // one fixed stage instead of passing for a clean stop.
    check(`the ${mode} invocation finished inside its bound`, false);
    check(
      `the timed-out ${mode} invocation was stopped with a complete capture`,
      shutdown.complete,
      `stage=${INCOMPLETE_CAPTURE}`,
    );
    throw new Error('invocation bound');
  }
  // Everything read below is evidence of a complete capture only: the invocation exited by itself and
  // each of its pipes reached a clean readable end, rather than one of them erroring or closing early.
  phase(
    `the ${mode} invocation's capture is complete`,
    captureIsComplete(state),
    `stage=${INCOMPLETE_CAPTURE}`,
  );
  // `exited` settles only after the child's stdio closed and both streams drained, so what follows is
  // read from a complete capture: the bounded tail for this lane's fixed lines, and the per-stream
  // booleans for what the process must never have printed anywhere.
  const invocation = {
    mode,
    code: settled.code,
    signal: settled.signal,
    /** The bounded end of each stream, for the fixed output lines a lane legitimately asserts. */
    stdout: state.capture.tail('stdout'),
    stderr: state.capture.tail('stderr'),
  };
  check(
    `the ${mode} invocation exited by itself and carried no secret`,
    invocation.signal === null
      && !state.capture.matched('stdout')
      && !state.capture.matched('stderr'),
    `code=${invocation.code ?? 'signal'}`
      + ` stdout=${state.capture.matchedLabels('stdout').length}`
      + ` stderr=${state.capture.matchedLabels('stderr').length}`,
  );
  return invocation;
}

function lines(text) {
  return text.split('\n').filter((line) => line !== '');
}

/**
 * The journal exactly as the quickstart may have written it: private, bounded and closed.
 *
 * `origin` is the one origin that journey's journal must name — the observer for the recovery and
 * terminal lanes, and the literal listener itself for the operator progression, whose binary was
 * given that origin directly.
 */
function readJournal(lane, origin = OBSERVER_ORIGIN) {
  const stats = statSync(lane.journal);
  const text = readFileSync(lane.journal, 'utf8');
  const journal = JSON.parse(text);
  const closed = readdirSync(lane.journalDirectory).sort();
  check(
    'the attempt journal is a private 0600 regular file of only the documented fields',
    stats.isFile()
      && (stats.mode & 0o777) === 0o600
      && Buffer.byteLength(text, 'utf8') <= JOURNAL_MAX_BYTES
      && Object.keys(journal).every((key) => JOURNAL_KEYS.includes(key))
      && journal.origin === origin
      && lane.sentinels.every(([, value]) => !text.includes(value)),
    `mode=${(stats.mode & 0o777).toString(8)}`,
  );
  check('nothing was left beside the journal', closed.length === 1 && closed[0] === 'attempt.json', `files=${closed.length}`);
  return journal;
}

/**
 * The journal's own bytes, read once.
 *
 * A read-phase resume has nothing to write, so the only honest evidence for that is the file it left:
 * this returns the bytes to compare, never to print, and a comparison reports a length and a boolean.
 */
function readJournalBytes(lane) {
  return readFileSync(lane.journal);
}

// ------------------------------------------------------------------------------- the database oracle

/**
 * What the application itself durably holds for one conversation and one admitted message.
 *
 * Only identifiers this run already published, enum members and counts leave this function: no text,
 * address, handle, digest or proof value is selected, so nothing of that kind can be printed. The
 * receipt's `messageId` is the server's own message identity, which is what the quickstart reports on
 * its `receipt` line — never the caller's client message id — so the reported line is compared with
 * this row and the journal's own `M` stays a separate fact.
 */
async function readApplicationFacts(conversationId, clientMessageId) {
  return await withClient(APPLICATION.url, async (client) => {
    const receipts = await client.$queryRawUnsafe(
      `SELECT "state"::text AS state, "admissionOrdinal"::int AS ordinal,
              "messageId"::text AS "messageId",
              ("messageId" IS NOT NULL) AS "hasMessageId"
         FROM "ConversationReceipt"
        WHERE "conversationId" = $1::uuid AND "clientMessageId" = $2::uuid`,
      conversationId,
      clientMessageId,
    );
    const admitted = await client.$queryRawUnsafe(
      `SELECT count(*)::int AS count FROM "ConversationReceipt" WHERE "conversationId" = $1::uuid`,
      conversationId,
    );
    const visibility = await client.$queryRawUnsafe(
      `SELECT count(*)::int AS count
         FROM "ConversationMessageVisibility"
        WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
          AND provenance = 'receipt_linked_inbound'`,
      COMPANY_ID,
      conversationId,
    );
    const scopes = await client.$queryRawUnsafe(
      `SELECT "challengeAlias"::text AS alias, "verificationId"::text AS verification
         FROM "ConversationProofScope"
        WHERE "conversationId" = $1::uuid AND "clientMessageId" = $2::uuid`,
      conversationId,
      clientMessageId,
    );
    const verdicts = await client.$queryRawUnsafe(
      `SELECT "result"::text AS result
         FROM "ConversationProofVerdict"
        WHERE "conversationId" = $1::uuid AND "clientMessageId" = $2::uuid`,
      conversationId,
      clientMessageId,
    );
    const slots = scopes.length === 0
      ? []
      : await client.$queryRawUnsafe(
        `SELECT "apiSubmissionId"::text AS submission, "outcome"::text AS outcome
           FROM "VerificationAttemptReservation"
          WHERE "companyId" = $1::uuid AND "verificationId" = $2::uuid
          ORDER BY "attemptNumber"`,
        COMPANY_ID,
        scopes[0].verification,
      );
    const conversations = await client.$queryRawUnsafe(
      'SELECT count(*)::int AS count FROM "Conversation" WHERE "companyId" = $1::uuid',
      COMPANY_ID,
    );
    return {
      receipt: receipts.length === 1
        ? {
          state: receipts[0].state,
          ordinal: Number(receipts[0].ordinal),
          messageId: receipts[0].messageId,
          hasMessageId: receipts[0].hasMessageId === true,
        }
        : null,
      receipts: receipts.length,
      admittedReceipts: Number(admitted[0]?.count ?? 0),
      admittedInbound: Number(visibility[0]?.count ?? 0),
      challenge: scopes.length === 1 ? scopes[0].alias : null,
      scopes: scopes.length,
      verdicts: verdicts.map((row) => row.result),
      submissions: slots.map((row) => row.submission),
      slotOutcomes: slots.map((row) => row.outcome),
      conversations: Number(conversations[0]?.count ?? 0),
    };
  });
}

/**
 * The application's own settled record of one verified turn, read narrowly.
 *
 * The terminal lane never sees a paused journal, so it cannot compare the retired `H` and `S` against
 * a saved phase. What it reads instead is the binding those identifiers produced: one challenge scope
 * for this exact `(C, M)`, one completion and one continuation that name that same scope, the
 * conversation's own case and that message id, and — joined on the same rows — the one reply the
 * completed continuation published. Two statements on this driver's connection, each scoped by this
 * tenant, this conversation and this message id; the case is compared inside the statement, never
 * carried between reads.
 *
 * Counts, enum members, booleans and the transcript's own committed order leave this function, plus
 * the case id, which is only ever digested. No text, address, credential, key or proof value is
 * selected, and nothing read here is printed as a value.
 */
async function readSettledFacts(conversationId, clientMessageId) {
  return await withClient(APPLICATION.url, async (client) => {
    const counts = await client.$queryRawUnsafe(
      `WITH bound AS (
         SELECT "caseId" FROM "Conversation"
          WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
       )
       SELECT (SELECT count(*)::int FROM bound) AS conversations,
              (SELECT count(*)::int FROM bound WHERE "caseId" IS NOT NULL) AS "boundCases",
              (SELECT "caseId"::text FROM bound) AS "caseId",
              (SELECT count(*)::int FROM "ConversationReceipt" r
                WHERE r."conversationId" = $2::uuid AND r."clientMessageId" = $3::uuid
                  AND r."state" = 'accepted' AND r."messageId" IS NOT NULL) AS "acceptedReceipts",
              (SELECT count(*)::int FROM "ConversationProofCompletion"
                WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid) AS "completions",
              (SELECT count(*)::int FROM "ConversationContinuation"
                WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid) AS "continuations",
              (SELECT count(*)::int FROM "ConversationTurn"
                WHERE "conversationId" = $2::uuid) AS "turns",
              (SELECT count(*)::int FROM "HandoffRecord" h
                WHERE h."companyId" = $1::uuid AND h."caseId" = (SELECT "caseId" FROM bound)) AS "handoffs",
              (SELECT count(*)::int FROM "ActionProposalRecord" p
                WHERE p."companyId" = $1::uuid AND p."caseId" = (SELECT "caseId" FROM bound)) AS "proposals",
              (SELECT count(*)::int FROM "Operation" o
                WHERE o."companyId" = $1::uuid AND o."caseId" = (SELECT "caseId" FROM bound)) AS "operations"`,
      COMPANY_ID,
      conversationId,
      clientMessageId,
    );
    const settled = await client.$queryRawUnsafe(
      `WITH bound AS (
         SELECT "caseId" FROM "Conversation"
          WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
       ),
       scope AS (
         SELECT "verificationId", "challengeAlias" FROM "ConversationProofScope"
          WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid AND "clientMessageId" = $3::uuid
       )
       SELECT (SELECT count(*)::int FROM scope) AS "scopes",
              (SELECT count(*)::int FROM "ConversationProofCompletion" p
                WHERE p."companyId" = $1::uuid AND p."conversationId" = $2::uuid
                  AND p."clientMessageId" = $3::uuid
                  AND p."caseId" = (SELECT "caseId" FROM bound)
                  AND p."state" = 'completed' AND p."completedAt" IS NOT NULL
                  AND EXISTS (SELECT 1 FROM scope
                               WHERE scope."verificationId" = p."verificationId"
                                 AND scope."challengeAlias" = p."challengeAlias")) AS "settledCompletions",
              (SELECT count(*)::int FROM "ConversationContinuation" k
                JOIN "ConversationProofCompletion" p
                  ON p."companyId" = k."companyId" AND p."conversationId" = k."conversationId"
                 AND p."clientMessageId" = k."clientMessageId" AND p."challengeAlias" = k."challengeAlias"
                WHERE k."companyId" = $1::uuid AND k."conversationId" = $2::uuid
                  AND k."clientMessageId" = $3::uuid
                  AND k."caseId" = (SELECT "caseId" FROM bound)
                  AND k."state" = 'completed' AND k."completedAt" IS NOT NULL
                  AND EXISTS (SELECT 1 FROM scope
                               WHERE scope."verificationId" = p."verificationId"
                                 AND scope."challengeAlias" = p."challengeAlias")) AS "settledContinuations",
              (SELECT count(*)::int
                 FROM "ConversationMessageVisibility" v
                 JOIN "CaseMessage" reply
                   ON reply."companyId" = v."companyId" AND reply."messageId" = v."messageId"
                WHERE v."companyId" = $1::uuid AND v."conversationId" = $2::uuid
                  AND v."role" = 'assistant' AND v."provenance" = 'model_reply'
                  AND reply."caseId" = (SELECT "caseId" FROM bound)
                  AND reply."inReplyToMessageId" = (
                    SELECT r."messageId" FROM "ConversationReceipt" r
                     WHERE r."conversationId" = $2::uuid AND r."clientMessageId" = $3::uuid
                       AND r."messageId" IS NOT NULL)) AS "boundReplies"`,
      COMPANY_ID,
      conversationId,
      clientMessageId,
    );
    const members = await client.$queryRawUnsafe(
      `SELECT v."messageId"::text AS "messageId", v."sequence"::text AS sequence,
              v."role"::text AS role, v."provenance"::text AS provenance,
              (v."messageId" = receipt."messageId") AS "isReceipt"
         FROM "ConversationMessageVisibility" v
         LEFT JOIN "ConversationReceipt" receipt
           ON receipt."conversationId" = v."conversationId" AND receipt."clientMessageId" = $3::uuid
        WHERE v."companyId" = $1::uuid AND v."conversationId" = $2::uuid
        ORDER BY v."sequence"`,
      COMPANY_ID,
      conversationId,
      clientMessageId,
    );
    const row = counts[0] ?? {};
    const settledRow = settled[0] ?? {};
    return {
      conversations: Number(row.conversations ?? 0),
      boundCases: Number(row.boundCases ?? 0),
      caseId: row.caseId,
      acceptedReceipts: Number(row.acceptedReceipts ?? 0),
      completions: Number(row.completions ?? 0),
      continuations: Number(row.continuations ?? 0),
      turns: Number(row.turns ?? 0),
      handoffs: Number(row.handoffs ?? 0),
      proposals: Number(row.proposals ?? 0),
      operations: Number(row.operations ?? 0),
      scopes: Number(settledRow.scopes ?? 0),
      settledCompletions: Number(settledRow.settledCompletions ?? 0),
      settledContinuations: Number(settledRow.settledContinuations ?? 0),
      /** The one reply a `CaseMessage` join proves answers this receipt's own admitted message. */
      boundReplies: Number(settledRow.boundReplies ?? 0),
      members: members.length,
      /** The committed order itself, as role and provenance only — never a sequence or a message id. */
      memberOrder: members.map((member) => `${member.role}:${member.provenance}`),
      /**
       * The same membership as the exact ids the page is projected from, in the sequence it is ordered
       * by, each beside its role — and nothing else, so it is the one shape a delivered page's own
       * allowlisted pairs can be compared with. This is an ephemeral value: it is compared and dropped,
       * never printed, and the only place it survives a check is the stable snapshot each read resume
       * is compared against.
       */
      memberRows: members.map((member) => ({ messageId: member.messageId, role: member.role })),
      customerMembers: members.filter((member) => member.role === 'customer').length,
      assistantMembers: members.filter((member) => member.role === 'assistant').length,
      replyMembers: members.filter((member) => member.role === 'assistant' && member.provenance === 'model_reply').length,
      /** The one customer member, which must be the receipt's own admitted message and nothing else. */
      receiptMembers: members.filter((member) => member.role === 'customer' && member.isReceipt === true).length,
    };
  });
}

/**
 * One bounded read-only poll for the reply the verified turn published.
 *
 * The held turn's final reply is the listener's own asynchronous work, so the terminal lane waits for
 * the completion and its one reply instead of assuming the instant they were written. The wait writes
 * nothing and a read that fails ends only its own attempt.
 */
async function waitForSettledReply(conversationId, clientMessageId) {
  const deadline = Date.now() + REPLY_BOUND_MS;
  for (;;) {
    const facts = await readSettledFacts(conversationId, clientMessageId).catch(() => null);
    if (facts !== null && facts.settledContinuations === 1 && facts.replyMembers === 1) return facts;
    if (Date.now() >= deadline) return null;
    await sleep(500);
  }
}

/**
 * What the application durably holds for the whole conversation of the held-transfer lane.
 *
 * `saved` is the message id the quickstart had on disk when its send was held, so the tombstone the
 * bodyless retry spends is looked up by exactly that key, and `fresh` is the conversation's other
 * message id once a later send committed under it. Only counts, enum members and booleans leave this
 * function: no identifier, text, digest or instant is selected or printed.
 */
async function readHeldTransferFacts(conversationId, savedMessageId) {
  return await withClient(APPLICATION.url, async (client) => {
    const receipts = await client.$queryRawUnsafe(
      `SELECT "clientMessageId"::text AS "clientMessageId", "state"::text AS state,
              "messageId"::text AS "messageId",
              ("messageId" IS NOT NULL) AS "hasMessageId",
              ("admissionOrdinal" IS NOT NULL) AS "hasOrdinal"
         FROM "ConversationReceipt"
        WHERE "conversationId" = $1::uuid`,
      conversationId,
    );
    const visibility = await client.$queryRawUnsafe(
      `SELECT count(*)::int AS count
         FROM "ConversationMessageVisibility"
        WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
          AND provenance = 'receipt_linked_inbound'`,
      COMPANY_ID,
      conversationId,
    );
    const scopes = await client.$queryRawUnsafe(
      `SELECT "clientMessageId"::text AS "clientMessageId"
         FROM "ConversationProofScope"
        WHERE "conversationId" = $1::uuid`,
      conversationId,
    );
    const verdicts = await client.$queryRawUnsafe(
      'SELECT count(*)::int AS count FROM "ConversationProofVerdict" WHERE "conversationId" = $1::uuid',
      conversationId,
    );
    const slots = await client.$queryRawUnsafe(
      `SELECT count(*)::int AS count
         FROM "VerificationAttemptReservation" slot
         JOIN "ConversationProofScope" proofScope
           ON proofScope."companyId" = slot."companyId"
          AND proofScope."verificationId" = slot."verificationId"
        WHERE proofScope."conversationId" = $1::uuid`,
      conversationId,
    );
    const conversations = await client.$queryRawUnsafe(
      'SELECT count(*)::int AS count FROM "Conversation" WHERE "companyId" = $1::uuid',
      COMPANY_ID,
    );
    const one = (row) => ({
      state: row.state,
      messageId: row.messageId,
      hasMessageId: row.hasMessageId === true,
      hasOrdinal: row.hasOrdinal === true,
    });
    const saved = receipts.find((row) => row.clientMessageId === savedMessageId) ?? null;
    const others = receipts.filter((row) => row.clientMessageId !== savedMessageId);
    return {
      receipts: receipts.length,
      saved: saved === null ? null : one(saved),
      savedScopes: scopes.filter((row) => row.clientMessageId === savedMessageId).length,
      others: others.length,
      fresh: others.length === 1 ? one(others[0]) : null,
      admittedInbound: Number(visibility[0]?.count ?? 0),
      scopes: scopes.length,
      verdicts: Number(verdicts[0]?.count ?? 0),
      slots: Number(slots[0]?.count ?? 0),
      conversations: Number(conversations[0]?.count ?? 0),
    };
  });
}

/**
 * The challenge the held-transfer lane's fresh turn is holding, proved from its own issuance intent.
 *
 * The proof scope, its verdict and its slot are written only once something is submitted, so before a
 * proof exists the durable record of the fresh turn's challenge is the issuance intent the backend
 * prepared, activated and prompted for one admitted message id — this is the row the listener's own
 * challenge read is anchored on when it publishes `H`. This read is that binding and nothing wider:
 * the intent is joined to this conversation's own case and to the receipt of its own message id, so
 * neither the case nor the admitted turn can be borrowed from another conversation, and the journal's
 * own public alias and message id are compared inside the statement rather than by a later step. The
 * retired message id is asked for separately, so its absence is a fact about that id and not an
 * inference from the fresh one. Only counts, enum members and booleans leave this function.
 */
async function readHeldTransferIssuance(conversationId, retiredMessageId, freshMessageId, challengeAlias) {
  return await withClient(APPLICATION.url, async (client) => {
    const intents = await client.$queryRawUnsafe(
      `SELECT (intent."clientMessageId" = $2::uuid) AS "freshMessage",
              (intent."challengeAlias" = $3::uuid) AS "journalChallenge",
              intent."state"::text AS state,
              (intent."activatedAt" IS NOT NULL) AS activated,
              (intent."promptedAt" IS NOT NULL) AS prompted,
              receipt."state"::text AS "receiptState",
              (conversation."caseId" = intent."caseId") AS "caseBound"
         FROM "ConversationIssuanceIntent" intent
         JOIN "ConversationReceipt" receipt
           ON receipt."conversationId" = intent."conversationId"
          AND receipt."clientMessageId" = intent."clientMessageId"
         JOIN "Conversation" conversation
           ON conversation."companyId" = intent."companyId"
          AND conversation."conversationId" = intent."conversationId"
        WHERE intent."conversationId" = $1::uuid`,
      conversationId,
      freshMessageId,
      challengeAlias,
    );
    const retired = await client.$queryRawUnsafe(
      `SELECT count(*)::int AS count
         FROM "ConversationIssuanceIntent"
        WHERE "conversationId" = $1::uuid AND "clientMessageId" = $2::uuid`,
      conversationId,
      retiredMessageId,
    );
    const fresh = intents.find((row) => row.freshMessage === true) ?? null;
    return {
      intents: intents.length,
      fresh: fresh === null
        ? null
        : {
          journalChallenge: fresh.journalChallenge === true,
          state: fresh.state,
          activated: fresh.activated === true,
          prompted: fresh.prompted === true,
          receiptState: fresh.receiptState,
          caseBound: fresh.caseBound === true,
        },
      retired: Number(retired[0]?.count ?? 0),
    };
  });
}

/**
 * The budget state of one group as the application stores it.
 *
 * The ceilings themselves come from the library the listener enforces — never a number retyped here —
 * so the row this run records is this fixture's own consumption of a real ceiling.
 */
async function readBudget(group) {
  // Only the window in force is read: a retained prior window is a fact about the window it left, so
  // it is not what the next request will be decided against.
  const rows = await withClient(APPLICATION.url, (client) =>
    client.$queryRawUnsafe(
      `SELECT ("subjectDigest" = '') AS "principalBucket", "count"::int AS count,
              "windowStart"::text AS window
         FROM "ConversationHttpBudget"
        WHERE "companyId" = $1::uuid AND "principalId" = $2::uuid AND "endpoint" = $3
          AND "bucketGroup" = $4::"ConversationHttpBucketGroup"
          AND "windowStart" = date_trunc('minute', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'
        ORDER BY "subjectDigest"`,
      COMPANY_ID,
      PRINCIPAL_ID,
      ENDPOINT,
      group,
    ),
  );
  const principal = rows.find((row) => row.principalBucket === true) ?? null;
  return {
    rows: rows.length,
    principalCount: principal === null ? 0 : Number(principal.count),
    window: principal === null ? null : principal.window,
  };
}

/**
 * Record the principal's own bucket of one group at its real ceiling in the window in force.
 *
 * This is the only write this driver makes, and it is a fully valid persisted row of the relation's
 * own shape: the principal scope it belongs to exists, the window is the exact UTC minute, the count is
 * the library's own ceiling, and the foreign key, digest, alignment and non-negative constraints all
 * hold. No traffic is generated, no request is shaped differently and no configuration changes.
 */
async function recordPrincipalCeiling(group) {
  const ceiling = HTTP_BUDGET_CEILINGS[group].principal;
  await withClient(APPLICATION.url, (client) =>
    client.$executeRawUnsafe(
      `INSERT INTO "ConversationHttpBudget"
         ("companyId", "principalId", "endpoint", "bucketGroup", "subjectDigest", "windowStart", "count", "updatedAt")
       VALUES ($1::uuid, $2::uuid, $3::varchar, $4::"ConversationHttpBucketGroup", '',
               date_trunc('minute', now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC', $5::int, now())
       ON CONFLICT ("companyId", "principalId", "endpoint", "bucketGroup", "subjectDigest", "windowStart")
       DO UPDATE SET "count" = EXCLUDED."count", "updatedAt" = EXCLUDED."updatedAt"`,
      COMPANY_ID,
      PRINCIPAL_ID,
      ENDPOINT,
      group,
      ceiling,
    ),
  );
  return ceiling;
}

/** The provider's own counts, read from its ledger: pre-dedup entries beside realised effects. */
async function readProviderCounts() {
  const rows = await withClient(LEDGER.url, (client) =>
    client.$queryRawUnsafe(`
      SELECT (SELECT count(*) FROM conversations_fixture.issuance_invocation)::int AS "issuanceInvocations",
             (SELECT count(*) FROM conversations_fixture.issuance_acceptance)::int AS "issuanceAcceptances",
             (SELECT count(*) FROM conversations_fixture.proof_check_invocation)::int AS "proofInvocations",
             (SELECT count(*) FROM conversations_fixture.proof_check_result)::int AS "proofResults"
    `),
  );
  const row = rows[0] ?? {};
  return {
    issuanceInvocations: Number(row.issuanceInvocations ?? 0),
    issuanceAcceptances: Number(row.issuanceAcceptances ?? 0),
    proofInvocations: Number(row.proofInvocations ?? 0),
    proofResults: Number(row.proofResults ?? 0),
  };
}

/** The provider's counts for one lane: what its requests added, not the run's running total. */
function providerDelta(before, after) {
  return {
    issuanceInvocations: after.issuanceInvocations - before.issuanceInvocations,
    issuanceAcceptances: after.issuanceAcceptances - before.issuanceAcceptances,
    proofInvocations: after.proofInvocations - before.proofInvocations,
    proofResults: after.proofResults - before.proofResults,
  };
}

/**
 * The provider's own four record sets, whole and in their own order.
 *
 * The operator progression binds each of them to the transfer's own issue and verdict, so this read
 * returns the scope columns beside the two metadata slots: the counted reservation for a proof record
 * and the realised outcome of the one effect. Nothing is selected that could be printed — no handle,
 * proof, contact or request — and the rows are compared as they stand.
 */
async function readProviderRecords() {
  return await withClient(LEDGER.url, (client) =>
    client.$queryRawUnsafe(`
      SELECT 'issue-call' AS kind, company_id::text AS "companyId", verification_id::text AS "verificationId",
             issue_key::text AS "issueKey", NULL::text AS slot, NULL::text AS outcome
        FROM conversations_fixture.issuance_invocation
      UNION ALL
      SELECT 'issue-effect', company_id::text, verification_id::text, issue_key::text, NULL::text, NULL::text
        FROM conversations_fixture.issuance_acceptance
      UNION ALL
      SELECT 'proof-call', company_id::text, verification_id::text, issue_key::text, correlation::text, NULL::text
        FROM conversations_fixture.proof_check_invocation
      UNION ALL
      SELECT 'proof-effect', company_id::text, verification_id::text, issue_key::text, correlation::text, outcome::text
        FROM conversations_fixture.proof_check_result
      ORDER BY kind`),
  );
}

/**
 * Whether the provider holds exactly one record of each kind, all of them this transfer's own.
 *
 * The four sets are one entry and one realised effect on each side, scoped to this company, the issue's
 * verification and issue key, the counted reservation the verdict names and that one matched outcome.
 * A second entry, a second effect or a row of another tenant is a failure rather than a widened count.
 */
function providerHoldsOneOfEach(records, scope) {
  return records.length === 4
    && records.map((row) => row.kind).join('|') === 'issue-call|issue-effect|proof-call|proof-effect'
    && records.every((row) => row.companyId === COMPANY_ID
      && row.verificationId === scope.verificationId
      && row.issueKey === scope.issueKey
      && row.slot === (row.kind.startsWith('proof') ? scope.reservationId : null)
      && row.outcome === (row.kind === 'proof-effect' ? 'matched' : null));
}

/**
 * The case, its transfer, its issuance and its audit trail — the operator progression's own scope.
 *
 * One conversation of this tenant joined to the case it opened; that case's rows, ownership, claim
 * version and automation pause; the transfer with its three instants and nothing about who it was
 * assigned to beyond whether that optional field is populated; the one issuance intent that binds the
 * verification and issue key the provider's records must name; the one verdict and the counted
 * reservation it settled; the trusted subject actor the verification record of that same verdict and
 * case carries, joined through the verdict's tenant, challenge and submission rather than named by this
 * file; and every handoff audit of the case with its own details object. Instants are returned as epoch
 * milliseconds so two reads compare as numbers rather than as strings, and the transfer id, the case id
 * and that actor are only ever digested or compared by a caller.
 */
async function readOperatorScope(conversationId, clientMessageId) {
  return await withClient(APPLICATION.url, async (client) => {
    const bound = await client.$queryRawUnsafe(
      `SELECT c."caseId"::text AS "caseId", c."startKey"::text AS "startKey",
              s."ownerKind"::text AS "ownerKind", s."ownerId"::text AS "ownerId",
              s."claimVersion"::int AS "claimVersion", s."automationPaused" AS "automationPaused"
         FROM "Conversation" c
         JOIN "ServiceCase" s ON s."companyId" = c."companyId" AND s."caseId" = c."caseId"
        WHERE c."companyId" = $1::uuid AND c."conversationId" = $2::uuid
          AND c."principalId" = $3::uuid`,
      COMPANY_ID,
      conversationId,
      PRINCIPAL_ID,
    );
    if (bound.length !== 1) return { cases: bound.length };
    const caseId = bound[0].caseId;
    const handoffs = await client.$queryRawUnsafe(
      `SELECT "handoffId"::text AS "handoffId", "status"::text AS status,
              "createdAt" AS "createdAt", "acceptedAt" AS "acceptedAt", "completedAt" AS "completedAt",
              ("assignedOperatorId" IS NOT NULL) AS assigned
         FROM "HandoffRecord"
        WHERE "companyId" = $1::uuid AND "caseId" = $2::uuid
        ORDER BY "createdAt"`,
      COMPANY_ID,
      caseId,
    );
    const intents = await client.$queryRawUnsafe(
      `SELECT "verificationId"::text AS "verificationId", "issueKey"::text AS "issueKey",
              "challengeAlias"::text AS "challengeAlias", "state"::text AS state
         FROM "ConversationIssuanceIntent"
        WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid AND "clientMessageId" = $3::uuid`,
      COMPANY_ID,
      conversationId,
      clientMessageId,
    );
    const verdicts = await client.$queryRawUnsafe(
      `SELECT "verificationId"::text AS "verificationId", "reservationId"::text AS "reservationId",
              "result"::text AS result
         FROM "ConversationProofVerdict"
        WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid AND "clientMessageId" = $3::uuid`,
      COMPANY_ID,
      conversationId,
      clientMessageId,
    );
    const audits = await client.$queryRawUnsafe(
      `SELECT "eventId"::text AS "eventId", kind::text AS kind, "actorId"::text AS "actorId", details
         FROM "AuditEventRecord"
        WHERE "companyId" = $1::uuid AND "caseId" = $2::uuid
          AND kind IN ('handoff_started', 'handoff_completed')
        ORDER BY "occurredAt", "eventId"`,
      COMPANY_ID,
      caseId,
    );
    // The verified subject itself, joined through the one exact scoped verdict: the tenant and the
    // challenge id the verdict carries, this case on the record, and the submission the record's own
    // success names. Its `subjectActorId` is the authority the product's final reply read that case
    // under, so it is what a request-only audit of the customer has to name. Only that actor leaves
    // this read, and it is compared, never printed.
    const subjects = await client.$queryRawUnsafe(
      `SELECT v."subjectActorId"::text AS "subjectActorId"
         FROM "ConversationProofVerdict" pv
         JOIN "VerificationRecord" v
           ON v."companyId" = pv."companyId" AND v."verificationId" = pv."verificationId"
        WHERE pv."companyId" = $1::uuid AND pv."conversationId" = $2::uuid
          AND pv."clientMessageId" = $3::uuid
          AND v."caseId" = $4::uuid
          AND v.status = 'succeeded'
          AND pv.result = 'verified'
          AND v."successfulSubmissionRef" = pv."submissionRef"`,
      COMPANY_ID,
      conversationId,
      clientMessageId,
      caseId,
    );
    const instant = (value) => (value === null || value === undefined ? null : new Date(value).getTime());
    return {
      cases: bound.length,
      caseId,
      startKey: bound[0].startKey,
      ownerKind: bound[0].ownerKind,
      ownerId: bound[0].ownerId,
      claimVersion: Number(bound[0].claimVersion),
      automationPaused: bound[0].automationPaused === true,
      handoffs: handoffs.length,
      handoff: handoffs.length === 1
        ? {
          handoffId: handoffs[0].handoffId,
          status: handoffs[0].status,
          createdAt: instant(handoffs[0].createdAt),
          acceptedAt: instant(handoffs[0].acceptedAt),
          completedAt: instant(handoffs[0].completedAt),
          assigned: handoffs[0].assigned === true,
        }
        : null,
      intent: intents.length === 1
        ? {
          verificationId: intents[0].verificationId,
          issueKey: intents[0].issueKey,
          challengeAlias: intents[0].challengeAlias,
          state: intents[0].state,
        }
        : null,
      verdict: verdicts.length === 1
        ? {
          verificationId: verdicts[0].verificationId,
          reservationId: verdicts[0].reservationId,
          result: verdicts[0].result,
        }
        : null,
      audits: audits.map((row) => ({
        eventId: row.eventId,
        kind: row.kind,
        actorId: row.actorId,
        details: row.details,
      })),
      verifiedSubjectActorId: subjects.length === 1 ? subjects[0].subjectActorId : null,
    };
  });
}

/** The three scoped reads of the operator progression, kept apart by the function each one answered. */
async function readOperatorFacts(conversationId, clientMessageId) {
  return {
    application: await readApplicationFacts(conversationId, clientMessageId),
    settled: await readSettledFacts(conversationId, clientMessageId),
    scope: await readOperatorScope(conversationId, clientMessageId),
  };
}

/**
 * One bounded read-only wait for the reply and the adviser request this composition records for the
 * operator progression's one journey.
 *
 * The held turn's reply and the transfer the product records after it are the listener's own
 * asynchronous work, so the lane waits for them instead of assuming the instant they were written: the
 * wait is one repeated scoped read, it writes nothing, and a read that fails ends only its own attempt.
 */
async function waitForRequestedTransfer(conversationId, clientMessageId) {
  const deadline = Date.now() + REPLY_BOUND_MS;
  for (;;) {
    const facts = await readOperatorFacts(conversationId, clientMessageId).catch(() => null);
    if (facts !== null
      && facts.settled.settledContinuations === 1
      && facts.settled.replyMembers === 1
      && facts.scope.handoff?.status === 'requested') {
      return facts;
    }
    if (Date.now() >= deadline) return null;
    await sleep(500);
  }
}

/**
 * The snapshot every resume of the operator progression is compared against.
 *
 * It names only what the ownership move must not touch: the journal's own bindings, the receipt, the
 * challenge, the verdict and its counted slot, the completion, the continuation and the transcript, the
 * absence of an occupied turn, proposal or operation, the one transfer and the instant it was created,
 * and the issuance the provider's records are scoped by. The case's owner, claim version, pause and
 * status and the transfer's own status, acceptance and completion are deliberately outside it: those
 * are exactly what this lane moves, and each of them is asserted at its own phase instead. No HTTP
 * budget is read here at all, because these very reads spend ordinary ones.
 */
function stableOperatorFacts(facts) {
  return digest(JSON.stringify({
    caseId: facts.scope.caseId,
    startKey: facts.scope.startKey,
    receipt: facts.application.receipt,
    challenge: facts.application.challenge,
    verdicts: facts.application.verdicts,
    submissions: facts.application.submissions,
    slotOutcomes: facts.application.slotOutcomes,
    counts: {
      conversations: facts.application.conversations,
      receipts: facts.application.receipts,
      admittedReceipts: facts.application.admittedReceipts,
      admittedInbound: facts.application.admittedInbound,
      scopes: facts.application.scopes,
      completions: facts.settled.completions,
      settledCompletions: facts.settled.settledCompletions,
      continuations: facts.settled.continuations,
      settledContinuations: facts.settled.settledContinuations,
      turns: facts.settled.turns,
      handoffs: facts.settled.handoffs,
      proposals: facts.settled.proposals,
      operations: facts.settled.operations,
      members: facts.settled.members,
      boundReplies: facts.settled.boundReplies,
      cases: facts.scope.cases,
    },
    members: facts.settled.memberRows,
    intent: facts.scope.intent,
    handoffId: facts.scope.handoff?.handoffId ?? null,
    handoffCreatedAt: facts.scope.handoff?.createdAt ?? null,
  }));
}

/** The audit rows one phase appended, in the order the trail carries them. */
function appendedAudits(before, after) {
  const known = new Set(before.map((row) => row.eventId));
  return after.filter((row) => !known.has(row.eventId));
}

/** Whether every audit row the earlier read held is still exactly as it was, on its own digest. */
function auditsUnchanged(before, after) {
  const prior = new Map(before.map((row) => [row.eventId, digest(JSON.stringify(row))]));
  return after.every((row) => !prior.has(row.eventId) || prior.get(row.eventId) === digest(JSON.stringify(row)));
}

/** One ordinary authenticated operator request: the bearer is this fixture's own and is never printed. */
async function operatorRequest(path, { method = 'GET', body } = {}) {
  const headers = { authorization: `Bearer ${OPERATOR_TOKEN}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${APP_ORIGIN}/operator/cases${path}`, {
    method,
    headers,
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let answer;
  try {
    answer = JSON.parse(text);
  } catch {
    answer = undefined;
  }
  // Only the envelope's own data leaves this function: a refusal is reported as its status alone.
  return { status: response.status, data: answer?.data };
}

/** The protected public State of one conversation, as the fixture principal's own credential reads it. */
async function publicState(conversationId) {
  const response = await fetch(`${APP_ORIGIN}${BASE_PATH}/${conversationId}`, {
    method: 'GET',
    headers: { authorization: `Bearer ${BEARER}`, 'x-teekirol-subject': SUBJECT },
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  // Three facts only: the status, the conversation it named and the transfer's own status.
  return {
    status: response.status,
    conversationId: body?.conversationId ?? null,
    handoffStatus: body?.handoff?.status ?? null,
  };
}

// ----------------------------------------------------------------------------------- lane checks

/**
 * The count observations of one lane, scoped to what that lane's requests actually did.
 *
 * A request count is one exact exchange this observer saw the listener answer; a provider count is the
 * ledger's own pre-dedup entry count beside its realised effect count. The two are never exchanged.
 */
function checkLaneCounts(label, records, provider) {
  const of = (operation) => records.filter((record) => record.operation === operation);
  const bodies = (operation) => of(operation).map((record) => record.bodyBytes);
  check(
    `${label}: every request travelled with this fixture's own credential and subject`,
    records.every((record) => record.refused === false && record.forwarded === true),
    `refused=${records.filter((record) => record.refused === true).length}`,
  );
  check(
    `${label}: the admitted text travelled exactly once and every later attempt was bodyless`,
    bodies('send').length === 1 && bodies('send')[0] > 0 && bodies('send_retry').every((bytes) => bytes === 0),
    `send=${bodies('send').join(',')} retry=${bodies('send_retry').join(',')}`,
  );
  check(
    `${label}: the proof code travelled exactly once and every proof retry was bodyless`,
    bodies('verification').length === 1
      && bodies('verification')[0] > 0
      && bodies('verify_retry').every((bytes) => bytes === 0),
    `submit=${bodies('verification').join(',')} retry=${bodies('verify_retry').join(',')}`,
  );
  check(
    `${label}: no bodyless retry carried an idempotency key`,
    [...of('send_retry'), ...of('verify_retry')].every((record) => record.idempotencyKey === ''),
  );
  check(
    `${label}: the provider was entered once and realised exactly one effect on each side`,
    provider.issuanceInvocations === 1
      && provider.issuanceAcceptances === 1
      && provider.proofInvocations === 1
      && provider.proofResults === 1,
    `entered=${provider.issuanceInvocations},${provider.proofInvocations}`
      + ` effect=${provider.issuanceAcceptances},${provider.proofResults}`,
  );
}

/**
 * The durable resumption of one lane, read from the application's own rows.
 *
 * `settled` is the finished journal (K, C and M), and `proof` is the same journal as it stood in the
 * proof phase, the only moment it names `H` and `S`: the quickstart retires that pair the instant the
 * verdict is settled, so the settled file can never be the evidence for them.
 */
function checkLaneDurability(label, settled, proof, facts) {
  check(
    `${label}: this conversation holds one admitted receipt of the first order, accepted, with a message`,
    facts.receipts === 1 && facts.admittedReceipts === 1 && facts.receipt?.state === 'accepted'
      && facts.receipt?.hasMessageId === true && facts.receipt?.ordinal === 1,
    `receipts=${facts.admittedReceipts} state=${facts.receipt?.state ?? 'none'}`,
  );
  check(
    `${label}: the admitted inbound was written exactly once`,
    facts.admittedInbound === 1,
    `inbound=${facts.admittedInbound}`,
  );
  check(
    `${label}: the challenge scope names the journal's own H, once`,
    facts.scopes === 1 && facts.challenge === proof.h && UUID_V4.test(String(proof.h)),
    `scopes=${facts.scopes} match=${facts.challenge === proof.h}`,
  );
  check(
    `${label}: the verdict is the one verified settlement and no second slot was taken`,
    facts.verdicts.length === 1 && facts.verdicts[0] === 'verified' && facts.submissions.length === 1,
    `verdicts=${facts.verdicts.length} slots=${facts.submissions.length}`,
  );
  check(
    `${label}: the counted slot names the journal's own S and holds the matched outcome`,
    facts.submissions[0] === proof.s && UUID_V4.test(String(proof.s)) && facts.slotOutcomes[0] === 'matched',
    `match=${facts.submissions[0] === proof.s}`,
  );
  check(
    `${label}: the settled journal named the same conversation and client message`,
    settled.c !== undefined && proof.c === settled.c && proof.m === settled.m,
    `match=${proof.c === settled.c && proof.m === settled.m}`,
  );
}

// ---------------------------------------------------------------------------------------- the lanes

/**
 * Lane A: the installed binary's whole ordinary journey across three real response losses.
 *
 * Four fresh processes, each resuming the one journal: a lost start answer, a lost accepted-send
 * answer and a lost trusted proof answer. The only recovery used is the one the contract documents —
 * the identical start key and the two bodyless retries — so no admitted text and no proof code is ever
 * presented twice.
 *
 * Each process is also given exactly the protected lines it will prompt for: the second asks for the
 * fresh message text, and the third — resumed at the proof phase — asks for the code as the *first*
 * line of its own input, because the quickstart's reader starts at the beginning of the stream again.
 */
async function runResponseLossLane(observer, providerBefore) {
  const from = observer.records.length;
  const lane = journey('loss');

  observer.drop('start');
  const first = await runQuickstart(lane, 'state', lane.textThenCode);
  phase(
    'a lost start answer pauses as an ambiguous, resumable write',
    first.code === 75
      && lines(first.stdout).join('|') === 'status commit-unknown'
      && first.stderr.includes('paused: the start was not acknowledged'),
    `code=${first.code ?? 'none'} lines=${lines(first.stdout).length}`,
  );
  const afterStart = readJournal(lane);
  phase(
    'the paused journal names the start phase and only the start key',
    afterStart.phase === 'start' && UUID_V4.test(String(afterStart.k)) && afterStart.c === undefined,
  );

  // ---- the identical start key replays the same conversation; the accepted send answer is then lost.
  observer.drop('send');
  const second = await runQuickstart(lane, 'resume', lane.textOnly);
  phase(
    'the replayed start was the same conversation and the lost send answer paused its write',
    second.code === 75
      && lines(second.stdout).at(-1) === 'status commit-unknown'
      && second.stderr.includes('paused: sendMessage commit unknown'),
    `code=${second.code ?? 'none'} lines=${lines(second.stdout).length}`,
  );
  const afterSend = readJournal(lane);
  phase(
    'the lost send left the journal in the send phase with one conversation and one message',
    lines(second.stdout).join('|') === `conversation ${afterSend.c}|status commit-unknown`
      && afterSend.phase === 'send'
      && UUID_V4.test(String(afterSend.m))
      && afterSend.h === undefined
      && afterSend.s === undefined,
    `code=${second.code ?? 'none'}`,
  );
  phase(
    'the same start key was kept across the lost start answer',
    afterSend.k === afterStart.k && afterSend.c !== undefined,
    `match=${afterSend.k === afterStart.k}`,
  );

  // ---- the bodyless receipt retry, then the answerable challenge, then a lost proof answer.
  observer.drop('verification');
  const third = await runQuickstart(lane, 'resume', lane.codeOnly);
  phase(
    'the bodyless receipt retry was answered and the lost proof answer paused its write',
    third.code === 75
      && lines(third.stdout).at(-1) === 'status commit-unknown'
      && third.stderr.includes('paused: submitVerification commit unknown'),
    `code=${third.code ?? 'none'} lines=${lines(third.stdout).length}`,
  );
  const afterProof = readJournal(lane);
  // The quickstart's `receipt` line carries the server's message identity of the one admitted
  // receipt, not the journal's own client `M`; both are checked, each against its own source.
  const proofFacts = await readApplicationFacts(afterProof.c, afterProof.m);
  phase(
    'the lost proof answer left the journal in the proof phase naming this lane\'s own H and S',
    lines(third.stdout).join('|')
      === `conversation ${afterProof.c}|receipt ${proofFacts.receipt?.messageId} accepted|status commit-unknown`
      && proofFacts.receipts === 1
      && proofFacts.receipt?.state === 'accepted'
      && UUID_V4.test(String(proofFacts.receipt?.messageId))
      && afterProof.phase === 'proof'
      && afterProof.m === afterSend.m
      && UUID_V4.test(String(afterProof.m))
      && UUID_V4.test(String(afterProof.h))
      && UUID_V4.test(String(afterProof.s)),
    `code=${third.code ?? 'none'} lines=${lines(third.stdout).length}`,
  );

  // ---- the bodyless proof retry settles the verdict and the verified page ends the journey.
  const fourth = await runQuickstart(lane, 'resume', lane.textThenCode);
  const settled = readJournal(lane);
  const settledLines = lines(fourth.stdout);
  phase(
    'the bodyless proof retry settled the verdict and the verified page finished the journey',
    fourth.code === 0
      && settledLines[0] === `conversation ${settled.c}`
      && settledLines[1] === 'verification verified'
      && /^messages \d+$/u.test(settledLines[2] ?? '')
      && settledLines.length === 3,
    `code=${fourth.code ?? 'none'} lines=${settledLines.length}`,
  );
  phase(
    'the settled journal keeps the same K, C and M and retires H and S',
    settled.k === afterStart.k && settled.c === afterProof.c && settled.m === afterProof.m
      && settled.phase === 'read' && settled.h === undefined && settled.s === undefined,
  );

  const records = observer.records.slice(from);
  const of = (operation) => records.filter((record) => record.operation === operation);
  const shown = (operation) => of(operation).map((record) => `${record.backendStatus}/${record.delivered}`).join(',');
  check(
    "the lost answers were the listener's own committed successes, discarded without a substitute",
    of('start')[0]?.backendStatus === 201 && of('start')[0]?.delivered === false
      && of('start')[1]?.backendStatus === 201 && of('start')[1]?.delivered === true
      && of('send')[0]?.backendStatus === 202 && of('send')[0]?.delivered === false
      && of('verification')[0]?.backendStatus === 200 && of('verification')[0]?.delivered === false,
    `start=${shown('start')} send=${shown('send')} proof=${shown('verification')}`,
  );
  check(
    'the start was repeated under the identical key and nothing else was repeated',
    of('start').length === 2
      && of('start').every((record) => record.idempotencyKey === afterStart.k)
      && of('send').length === 1
      && of('send_retry').length === 1
      && of('verification').length === 1
      && of('verify_retry').length === 1
      && of('send_retry').every((record) => record.backendStatus === 202 && record.delivered === true),
    `start=${of('start').length} send=${of('send').length} retry=${of('send_retry').length}`
      + ` submit=${of('verification').length} proofretry=${of('verify_retry').length}`,
  );
  check(
    'every request after the start named the one conversation of this lane',
    records.filter((record) => record.operation !== 'start').every((record) => record.path.includes(settled.c)),
  );
  check(
    'the verified page was read once, with one bounded limit and no cursor',
    of('page').length === 1 && /^\?limit=\d+$/u.test(of('page')[0].query),
    `page=${of('page').length} query_chars=${of('page')[0]?.query.length ?? 0}`,
  );

  const facts = await readApplicationFacts(settled.c, settled.m);
  checkLaneDurability('response loss', settled, afterProof, facts);
  const provider = providerDelta(providerBefore, await readProviderCounts());
  checkLaneCounts('response loss', records, provider);
  return { journal: settled, facts, provider, requests: records.length };
}

/**
 * Lane B: one ordinary bodyless retry that the backend itself refuses with a typed `429`.
 *
 * The proof bucket of this principal is at its real ceiling in the window in force — one valid
 * persisted row and no traffic at all — so the retry is refused before any ownership or settlement
 * work. The refusal is proved to have written nothing at all, the run waits boundedly for the next
 * normal window, and the same journal then finishes with one fresh resume.
 */
async function runRateLimitLane(observer, providerBefore) {
  const from = observer.records.length;
  const lane = journey('limit');
  const ceiling = HTTP_BUDGET_CEILINGS.proof.principal;
  const windowMs = Number(HTTP_BUDGET_WINDOW_MS);

  // The trusted proof of this lane must commit first: only its bodyless retry meets the full bucket.
  observer.drop('verification');
  const first = await runQuickstart(lane, 'state', lane.textThenCode);
  phase(
    'a second conversation was admitted, proved and paused on its lost proof answer',
    first.code === 75
      && lines(first.stdout).at(-1) === 'status commit-unknown'
      && first.stderr.includes('paused: submitVerification commit unknown'),
    `code=${first.code ?? 'none'} lines=${lines(first.stdout).length}`,
  );
  const paused = readJournal(lane);
  // As in the first lane, the `receipt` line names the server's message identity of the one admitted
  // receipt, never the journal's own client `M`: each is checked against its own source, and this
  // read is the admission snapshot the refusal below is compared with.
  const beforeRefusal = await readApplicationFacts(paused.c, paused.m);
  phase(
    'that pause left the journal in the proof phase of this lane\'s own conversation and message',
    paused.phase === 'proof'
      && beforeRefusal.receipts === 1
      && beforeRefusal.receipt?.state === 'accepted'
      && UUID_V4.test(String(beforeRefusal.receipt?.messageId))
      && UUID_V4.test(String(paused.m))
      && lines(first.stdout).join('|')
        === `conversation ${paused.c}|receipt ${beforeRefusal.receipt?.messageId} accepted|status commit-unknown`,
    `code=${first.code ?? 'none'} lines=${lines(first.stdout).length}`,
  );

  // A whole window is left in front of the refusal, so the retry and the reset both fall inside it.
  const remaining = windowMs - (Date.now() % windowMs);
  if (remaining < 12_000) await sleep(remaining + 250);

  const before = await readBudget('proof');
  const recorded = await recordPrincipalCeiling('proof');
  const spent = await readBudget('proof');
  phase(
    "the proof bucket of this principal is at the library's real ceiling in the window in force",
    recorded === ceiling && spent.principalCount === ceiling && ceiling > 0 && spent.rows >= 1,
    `ceiling=${ceiling} count=${spent.principalCount} rows=${spent.rows}`,
  );
  phase(
    'the window began below that ceiling, so the full bucket is this run\'s own record',
    before.principalCount >= 0 && before.principalCount < ceiling && spent.window !== null && spent.rows >= 1,
    `before=${before.principalCount} after=${spent.principalCount} rows=${spent.rows}`,
  );

  const refused = await runQuickstart(lane, 'resume', lane.textThenCode);
  phase(
    "the ordinary bodyless proof retry met the backend's own typed 429 and paused its write",
    refused.code === 75
      && lines(refused.stdout).at(-1) === 'status paused'
      && refused.stderr.includes('paused: the service is rate limiting this client'),
    `code=${refused.code ?? 'none'} lines=${lines(refused.stdout).length}`,
  );
  const stillPaused = readJournal(lane);
  const attempt = observer.records
    .slice(from)
    .filter((record) => record.operation === 'verify_retry')
    .at(-1) ?? null;
  phase(
    'the refused resume left the journal exactly as the window opened it',
    lines(refused.stdout).join('|') === `conversation ${stillPaused.c}|status paused`
      && JSON.stringify(stillPaused) === JSON.stringify(paused),
    `code=${refused.code ?? 'none'} lines=${lines(refused.stdout).length}`,
  );
  check(
    "that answer was the listener's own rate-limited status, relayed with its Retry-After",
    attempt?.backendStatus === 429
      && attempt?.delivered === true
      && Number(attempt?.retryAfter) >= 1
      && Number(attempt?.retryAfter) <= windowMs / 1_000,
    `status=${attempt?.backendStatus ?? 'none'}`,
  );

  const afterRefusal = await readBudget('proof');
  const refusedFacts = await readApplicationFacts(stillPaused.c, stillPaused.m);
  check(
    'the refusal wrote no new admission: the one accepted receipt and admitted inbound are unchanged',
    afterRefusal.principalCount === ceiling
      && refusedFacts.receipts === 1
      && refusedFacts.admittedReceipts === beforeRefusal.admittedReceipts
      && refusedFacts.admittedInbound === beforeRefusal.admittedInbound
      && refusedFacts.admittedReceipts === 1
      && refusedFacts.admittedInbound === 1
      && refusedFacts.receipt?.state === 'accepted'
      && refusedFacts.receipt?.messageId === beforeRefusal.receipt?.messageId,
    `count=${afterRefusal.principalCount} receipts=${refusedFacts.admittedReceipts}`
      + ` inbound=${refusedFacts.admittedInbound}`,
  );
  check(
    'the refusal wrote no new proof: the one challenge, verdict and counted slot are unchanged',
    afterRefusal.principalCount === ceiling
      && refusedFacts.scopes === beforeRefusal.scopes
      && refusedFacts.scopes === 1
      && refusedFacts.verdicts.length === beforeRefusal.verdicts.length
      && refusedFacts.verdicts.length === 1
      && refusedFacts.submissions.length === beforeRefusal.submissions.length
      && refusedFacts.submissions.length === 1,
    `scopes=${refusedFacts.scopes} verdicts=${refusedFacts.verdicts.length}`
      + ` slots=${refusedFacts.submissions.length}`,
  );
  check(
    'the budget itself did not move, so the refusal was a pure read',
    afterRefusal.rows === spent.rows && afterRefusal.window === spent.window
      && afterRefusal.principalCount === spent.principalCount,
    `rows=${afterRefusal.rows} count=${afterRefusal.principalCount}`,
  );

  // ---- one bounded wait for the next normal window: a window is one whole UTC minute.
  const waited = windowMs - (Date.now() % windowMs) + 500;
  await sleep(waited);
  check(
    'the next normal window arrived inside the bounded wait',
    waited <= windowMs + 500 && windowMs - (Date.now() % windowMs) >= 1_000,
    `waited=${waited}`,
  );

  const finished = await runQuickstart(lane, 'resume', lane.textThenCode);
  const settled = readJournal(lane);
  const settledLines = lines(finished.stdout);
  phase(
    'the fresh resume settled the verdict in the next window and finished the verified page',
    finished.code === 0
      && settledLines[0] === `conversation ${settled.c}`
      && settledLines[1] === 'verification verified'
      && /^messages \d+$/u.test(settledLines[2] ?? '')
      && settledLines.length === 3,
    `code=${finished.code ?? 'none'} lines=${settledLines.length}`,
  );
  check(
    'the finished journal keeps the same K, C and M and retires H and S',
    settled.k === paused.k && settled.c === paused.c && settled.m === paused.m
      && settled.phase === 'read' && settled.h === undefined && settled.s === undefined,
  );

  const records = observer.records.slice(from);
  const of = (operation) => records.filter((record) => record.operation === operation);
  check(
    'the retry was made exactly twice — one 429 and then the settled verdict — and the proof once',
    of('verify_retry').length === 2
      && of('verify_retry')[0].backendStatus === 429
      && of('verify_retry')[1].backendStatus === 200
      && of('verification').length === 1
      && of('send_retry').length === 0
      && of('start').length === 1,
    `retry=${of('verify_retry').map((record) => record.backendStatus).join(',')}`
      + ` submit=${of('verification').length}`,
  );

  const facts = await readApplicationFacts(settled.c, settled.m);
  checkLaneDurability('rate limit', settled, paused, facts);
  const provider = providerDelta(providerBefore, await readProviderCounts());
  checkLaneCounts('rate limit', records, provider);
  return { journal: settled, facts, provider, requests: records.length, ceiling };
}

/**
 * Lane C: one ordinary send that never reaches the backend, and the definitive negative it leaves.
 *
 * The transfer itself is lost in front of the service rather than after it: the observer holds this
 * lane's one normal send — this fixture's own credential, subject and route, with its whole entity
 * read — and never forwards it, so the listener cannot have admitted anything and no answer is
 * invented in its place. The wait is the quickstart's own: its 60-second invocation budget aborts the
 * in-flight request, which is the ambiguous write it already pauses on, and the journal keeps exactly
 * the conversation and message id it had saved.
 *
 * Everything after that is the ordinary backend answering ordinary requests. The saved message id is
 * resumed bodylessly, which is the only recovery the contract documents for it, and the backend spends
 * that id as a content-free negative tombstone and answers the definitive `409 intake_not_committed`.
 * The quickstart's own handling of that answer is observed rather than assumed: it reads the state
 * first, retires the message id, saves the journal as fresh-input work and exits by itself. A resume
 * with no value supplied asks for that input and writes nothing at all, and one further resume with a
 * fresh text commits a genuinely new message under a new client message id — so the tombstone stands,
 * nothing of the old body is presented a second time and no prior proof exists to be reused.
 */
async function runHeldTransferLane(observer, providerBefore) {
  const from = observer.records.length;
  const lane = journey('held');
  const records = () => observer.records.slice(from);
  const of = (operation) => records().filter((record) => record.operation === operation);

  // ---- the loss: this lane's one normal send is held, never forwarded and never answered.
  observer.hold('send');
  const openedAt = Date.now();
  const first = await runQuickstart(lane, 'state', lane.textOnly);
  const waited = Date.now() - openedAt;
  phase(
    "the held send ended on the quickstart's own invocation budget as an ambiguous write",
    first.code === 75
      && lines(first.stdout).at(-1) === 'status commit-unknown'
      && first.stderr.includes('paused: sendMessage commit unknown')
      && waited >= 55_000,
    `code=${first.code ?? 'none'} waited=${waited} lines=${lines(first.stdout).length}`,
  );
  const paused = readJournal(lane);
  phase(
    'the paused journal names the send phase of one conversation and one message id',
    paused.phase === 'send'
      && UUID_V4.test(String(paused.k))
      && UUID_V4.test(String(paused.c))
      && UUID_V4.test(String(paused.m))
      && paused.h === undefined
      && paused.s === undefined,
  );

  const held = of('send');
  phase(
    "the one request held was this fixture's own valid send, and it was never forwarded",
    held.length === 1
      && held[0].refused === false
      && held[0].held === true
      && held[0].forwarded === false
      && held[0].backendStatus === null
      && held[0].delivered === false
      && held[0].bodyBytes > 0
      && held[0].path === `${BASE_PATH}/${paused.c}/messages`,
    `send=${held.length} held=${held[0]?.held === true} forwarded=${held[0]?.forwarded === true}`,
  );
  phase(
    'it was held until that budget ended the request, and nothing was written back to it',
    held[0].heldReleased === true
      && typeof held[0].heldMs === 'number'
      && held[0].heldMs >= 50_000
      && held[0].heldMs <= 70_000
      && held[0].backendStatus === null,
    `released=${held[0]?.heldReleased === true} held=${held[0]?.heldMs ?? 'none'}`,
  );

  const unseen = await readHeldTransferFacts(paused.c, paused.m);
  phase(
    'nothing of that transfer reached the backend: no receipt, admission or proof of any kind',
    unseen.receipts === 0
      && unseen.saved === null
      && unseen.admittedInbound === 0
      && unseen.scopes === 0
      && unseen.verdicts === 0
      && unseen.slots === 0,
    `receipts=${unseen.receipts} inbound=${unseen.admittedInbound} scopes=${unseen.scopes}`,
  );

  // ---- the definitive negative: the saved message id's own bodyless retry.
  const resumed = await runQuickstart(lane, 'resume', null);
  phase(
    'the bodyless resume of the saved message was answered the definitive 409 intake_not_committed',
    resumed.code === 2
      && lines(resumed.stdout).join('|') === `conversation ${paused.c}|status intake-not-committed`
      && resumed.stderr.includes('fresh message text and a new client message ID are required on --resume'),
    `code=${resumed.code ?? 'none'} lines=${lines(resumed.stdout).length}`,
  );
  const retired = readJournal(lane);
  phase(
    'that answer retired only M: the same K and C stay in a journal of fresh-input work',
    retired.k === paused.k
      && retired.c === paused.c
      && retired.m === undefined
      && retired.phase === 'read'
      && retired.h === undefined
      && retired.s === undefined,
  );

  const tombstone = await readHeldTransferFacts(retired.c, paused.m);
  phase(
    'the backend committed its negative tombstone for exactly that message id and admitted nothing',
    tombstone.receipts === 1
      && tombstone.saved?.state === 'negative'
      && tombstone.saved?.hasMessageId === false
      && tombstone.saved?.hasOrdinal === false
      && tombstone.admittedInbound === 0
      && tombstone.savedScopes === 0
      && tombstone.scopes === 0
      && tombstone.verdicts === 0
      && tombstone.slots === 0,
    `receipts=${tombstone.receipts} state=${tombstone.saved?.state ?? 'none'}`
      + ` inbound=${tombstone.admittedInbound} scopes=${tombstone.scopes}`,
  );

  const retried = of('send_retry');
  const stateReads = of('state');
  check(
    'the saved message was resumed bodylessly once and its old body was presented no second time',
    retried.length === 1
      && retried[0].bodyBytes === 0
      && retried[0].idempotencyKey === ''
      && retried[0].forwarded === true
      && retried[0].backendStatus === 409
      && of('send').length === 1,
    `retry=${retried.map((record) => `${record.backendStatus}/${record.bodyBytes}`).join(',')}`
      + ` send=${of('send').length}`,
  );
  check(
    'the refusal was followed by the one state read the contract requires before M is retired',
    stateReads.length === 1 && stateReads[0].forwarded === true && stateReads[0].backendStatus === 200,
    `state=${stateReads.map((record) => record.backendStatus).join(',')}`,
  );

  // ---- the contract's own fresh-input requirement: nothing is guessed and nothing is written.
  const beforeInput = observer.records.length;
  const asked = await runQuickstart(lane, 'resume', lane.blankOnly);
  phase(
    'a resume without a supplied value asks for fresh input and exits as documented',
    asked.code === 2
      && lines(asked.stdout).join('|') === `conversation ${retired.c}|status input-required`
      && asked.stderr.includes('fresh input is required: supply it on standard input and continue with --resume')
      && observer.records.length === beforeInput,
    `code=${asked.code ?? 'none'} lines=${lines(asked.stdout).length}`,
  );
  const unmoved = readJournal(lane);
  check(
    'that resume left the journal exactly as the definitive refusal left it',
    JSON.stringify(unmoved) === JSON.stringify(retired),
    'state_moved',
  );

  // ---- the fresh message: a new client message id carrying the fresh text, and nothing else.
  const fresh = await runQuickstart(lane, 'resume', lane.textOnly);
  const freshFacts = await readHeldTransferFacts(unmoved.c, paused.m);
  const freshLines = lines(fresh.stdout);
  phase(
    'a new client message id carried the fresh text, committed, and the next prompt ended the process',
    fresh.code === 2
      && freshLines[0] === `conversation ${unmoved.c}`
      && freshLines[1] === `receipt ${freshFacts.fresh?.messageId} accepted`
      && UUID_V4.test(String(freshFacts.fresh?.messageId))
      && freshLines.at(-1) === 'status input-required'
      && fresh.stderr.includes('fresh input is required')
      && freshFacts.receipts === 2
      && freshFacts.saved?.state === 'negative'
      && freshFacts.others === 1
      && freshFacts.fresh?.state === 'accepted'
      && freshFacts.fresh?.hasMessageId === true
      && freshFacts.fresh?.hasOrdinal === true
      && freshFacts.admittedInbound === 1
      && freshFacts.verdicts === 0
      && freshFacts.slots === 0,
    `code=${fresh.code ?? 'none'} lines=${freshLines.length} receipts=${freshFacts.receipts}`,
  );
  const afterFresh = readJournal(lane);
  check(
    'that send saved its own message id under the same K and C, and the fresh challenge is its own',
    afterFresh.k === retired.k
      && afterFresh.c === retired.c
      && afterFresh.m !== undefined
      && afterFresh.m !== paused.m
      && afterFresh.phase === 'proof'
      && UUID_V4.test(String(afterFresh.h))
      && UUID_V4.test(String(afterFresh.s)),
  );
  check(
    'no proof scope, verdict or slot of either message id exists to be reused',
    freshFacts.savedScopes === 0
      && freshFacts.scopes === 0
      && freshFacts.verdicts === 0
      && freshFacts.slots === 0,
    `saved=${freshFacts.savedScopes} scopes=${freshFacts.scopes}`
      + ` verdicts=${freshFacts.verdicts} slots=${freshFacts.slots}`,
  );
  // ---- the fresh challenge itself, read from the row it is durably anchored on rather than inferred.
  const issuance = await readHeldTransferIssuance(afterFresh.c, paused.m, afterFresh.m, afterFresh.h);
  check(
    "the journal's H is exactly the fresh message's own activated and prompted issuance intent",
    issuance.intents === 1
      && issuance.fresh !== null
      && issuance.fresh.journalChallenge === true
      && issuance.fresh.state === 'active'
      && issuance.fresh.activated === true
      && issuance.fresh.prompted === true
      && issuance.fresh.receiptState === 'accepted'
      && issuance.fresh.caseBound === true,
    `intents=${issuance.intents} state=${issuance.fresh?.state ?? 'none'}`
      + ` activated=${issuance.fresh?.activated === true}`
      + ` prompted=${issuance.fresh?.prompted === true}`
      + ` receipt=${issuance.fresh?.receiptState ?? 'none'}`
      + ` case=${issuance.fresh?.caseBound === true}`,
  );
  check(
    'the retired message id carries no issuance intent at all',
    issuance.retired === 0,
    `retired=${issuance.retired}`,
  );
  check(
    'the only body this lane ever forwarded once more was the fresh one',
    of('send').length === 2
      && of('send')[0].held === true
      && of('send')[0].forwarded === false
      && of('send')[0].bodyBytes > 0
      && of('send')[1].forwarded === true
      && of('send')[1].backendStatus === 202
      && of('send')[1].bodyBytes > 0
      && of('send_retry').length === 1
      && of('send_retry')[0].bodyBytes === 0,
    `send=${of('send').map((record) => `${record.backendStatus}/${record.bodyBytes}`).join(',')}`,
  );

  // ---- the counters of this lane: one admitted inbound, its one case issue, no proof at all.
  const provider = providerDelta(providerBefore, await readProviderCounts());
  check(
    'the refused and retired message ids entered the provider zero times and the admitted one once',
    provider.issuanceInvocations === 1
      && provider.issuanceAcceptances === 1
      && provider.proofInvocations === 0
      && provider.proofResults === 0,
    `entered=${provider.issuanceInvocations},${provider.proofInvocations}`
      + ` effect=${provider.issuanceAcceptances},${provider.proofResults}`,
  );
  return { journal: afterFresh, facts: freshFacts, provider, requests: records().length };
}

/**
 * The terminal repeat: one ordinary journey, then two read-phase resumes that write nothing.
 *
 * Nothing is injected here. Every answer this lane's one `--state` invocation receives is the
 * listener's own ordinary one — not one request is held, dropped, throttled or re-statused, and the
 * harness seeds no artificial budget row and no fixture state is seeded. The invocation commits the
 * conversation, admits one message, settles one `verified` verdict and reads the verified page,
 * which ends it with exit `0`:
 * its bounded output is the conversation, that receipt, the verdict and the page count, and the
 * journal it leaves names the read phase with `H` and `S` already retired.
 *
 * The reply that turn publishes is the listener's own asynchronous work, so this lane waits for the
 * settled continuation and its one reply through a scoped read of the application's rows instead of
 * assuming the instant it was written. That wait is why the count the invocation itself printed is
 * allowed to be two — the admitted inbound and the prompt its challenge published — or three: the reply
 * may have committed between that read and the wait, and the two are never conflated. The page is
 * corroborated member by member rather than by that count alone: its own members are exactly that many
 * rows at the start of the durable order, so a page that ends before the reply is durable is a valid
 * durable prefix, with no instant of publication measured or implied. Each later resume reads its page
 * after the reply settled, so its membership is the whole transcript.
 *
 * Both resumes are fresh processes on that read-phase journal with stdin closed: each reads State and
 * the page for the journal's own `C` and nothing else, both with no entity and both answered `200`,
 * and ends with exit `0` on the same conversation and the same page count. What the journal's bytes,
 * the receipt and proof facts, the transcript and the provider's totals were before the first resume
 * is the baseline compared after each of them.
 *
 * The journey's own exchanges are read back one at a time, because no loss is the claim: the start
 * carries the journal's `K` as its idempotency key and every later call names that one `C` in its path,
 * each of the four was delivered with its own ordinary success — `201`, `202`, `200` and the verified
 * page's `200` — none was held or refused, and the provider ledger it all started on held nothing at
 * all, so the deltas this lane reports are facts about its one issue and its one proof.
 *
 * What it returns is that bounded observation and nothing else: no file is written and no count is
 * printed here, because this lane is not the end of the run. The listener and the assistant are still
 * running at this point, so the caller writes and reports only once every check of the run has held.
 */
async function runTerminalLane(observer) {
  const from = observer.records.length;
  const lane = journey('terminal');
  const providerBefore = await readProviderCounts();
  // Every provider count this lane reports is a delta from this one reading, so the ledger read here
  // has to be empty: on its own fresh pair, an entry count and an effect count of zero are what make
  // the deltas facts about this lane's two ordinary calls rather than about anything before it.
  phase(
    'the lane began on a provider ledger that held no entry and no realised effect at all',
    providerBefore.issuanceInvocations === 0
      && providerBefore.issuanceAcceptances === 0
      && providerBefore.proofInvocations === 0
      && providerBefore.proofResults === 0,
    `issuance=${providerBefore.issuanceInvocations}/${providerBefore.issuanceAcceptances}`
      + ` proof=${providerBefore.proofInvocations}/${providerBefore.proofResults}`,
  );

  // ---- the one ordinary invocation: the whole journey in one process, with no loss at all.
  const sole = await runQuickstart(lane, 'state', lane.textThenCode);
  const journeyRecords = observer.records.slice(from);
  const settled = readJournal(lane);
  phase(
    'the ordinary journey kept a read-phase journal of exactly its five documented fields',
    JSON.stringify(Object.keys(settled).sort()) === READ_JOURNAL_KEYS
      && settled.phase === 'read'
      && UUID_V4.test(String(settled.k))
      && UUID_V4.test(String(settled.c))
      && UUID_V4.test(String(settled.m)),
  );

  const received = await readApplicationFacts(settled.c, settled.m);
  const settledFacts = await waitForSettledReply(settled.c, settled.m);
  phase(
    'the verified turn published its one reply inside the bound that waited for it',
    settledFacts !== null
      && settledFacts.settledCompletions === 1
      && settledFacts.settledContinuations === 1
      && settledFacts.replyMembers === 1,
    `continuations=${settledFacts?.settledContinuations ?? 'none'}`
      + ` replies=${settledFacts?.replyMembers ?? 'none'}`,
  );

  const observed = lines(sole.stdout);
  const page = Number(/^messages (\d+)$/u.exec(observed[3] ?? '')?.[1] ?? 0);
  phase(
    'the journey ended at exit 0 on its conversation, its accepted receipt, the verdict and the page',
    sole.code === 0
      && sole.signal === null
      && observed.length === 4
      && observed[0] === `conversation ${settled.c}`
      && observed[1] === `receipt ${received.receipt?.messageId} accepted`
      && UUID_V4.test(String(received.receipt?.messageId))
      && observed[2] === 'verification verified'
      && (page === 2 || page === 3),
    `code=${sole.code ?? 'none'} lines=${observed.length} page=${page}`,
  );
  // ---- the journey's own exchanges, one at a time: nothing of it was held, refused or answered short.
  const exchange = (operation) => journeyRecords.filter((record) => record.operation === operation);
  const [start] = exchange('start');
  const [send] = exchange('send');
  const [proof] = exchange('verification');
  const [pageRead] = exchange('page');
  phase(
    'the journey exchanged one delivered successful start, send, proof and page, and nothing else',
    journeyRecords.map((record) => record.operation).filter((operation) => operation !== 'state').join('|')
      === 'start|send|verification|page'
      && journeyRecords.every((record) => record.refused === false && record.held === false)
      && start?.delivered === true && start?.backendStatus === 201
      && send?.delivered === true && send?.backendStatus === 202
      && proof?.delivered === true && proof?.backendStatus === 200
      && pageRead?.delivered === true && pageRead?.backendStatus === 200,
    `operations=${journeyRecords.map((record) => record.operation).join('|')}`
      + ` status=${journeyRecords.map((record) => record.backendStatus ?? 'none').join(',')}`,
  );
  // The journal's `K` is the start identity the listener itself saw, and every later exchange named the
  // one conversation of this journey in its path: only the start carries an idempotency key at all, so
  // the two facts are separate assertions and neither stands in for the other.
  phase(
    'the journal carries the true start identity and every later call named that one conversation',
    start?.idempotencyKey === settled.k
      && start?.path === BASE_PATH
      && send?.idempotencyKey === ''
      && proof?.idempotencyKey === ''
      && send?.path === `${BASE_PATH}/${settled.c}/messages`
      && proof?.path === `${BASE_PATH}/${settled.c}/verification`
      && pageRead?.idempotencyKey === ''
      && pageRead?.path === `${BASE_PATH}/${settled.c}/messages`
      && journeyRecords
        .filter((record) => record.operation === 'state')
        .every((record) => record.idempotencyKey === '' && record.path.startsWith(`${BASE_PATH}/${settled.c}`)),
    `start_matches_journal=${start?.idempotencyKey === settled.k}`
      + ` send=${send?.idempotencyKey === ''} proof=${proof?.idempotencyKey === ''}`,
  );
  // That one delivered page read is the answer whose membership is evidence: the ids and roles the
  // listener projected, in the order it projected them, compared with the ordered scoped visibility
  // rows read on a separate connection. It claims only the rows it returned — two or three, at the
  // printed length — and no instant at which the reply became durable, so a shorter answer is the
  // durable prefix it is rather than a missing member.
  const journeyMembers = pageRead?.pageMembers ?? null;
  const journeyMembersMatch = Array.isArray(journeyMembers)
    && journeyMembers.length === page
    && isOrderedPrefix(journeyMembers, settledFacts.memberRows);
  phase(
    'the page it read is that many of the durable members, in the same order and with the same roles',
    journeyMembersMatch,
    `members=${Array.isArray(journeyMembers) ? journeyMembers.length : 'none'}`
      + ` page=${page} durable=${settledFacts.memberRows.length}`,
  );
  check(
    'the transcript is the receipt-linked inbound, its one issued prompt and its one model reply, in order',
    settledFacts.members === 3
      && settledFacts.memberOrder.join('|')
        === 'customer:receipt_linked_inbound|assistant:issued_prompt|assistant:model_reply'
      && settledFacts.customerMembers === 1
      && settledFacts.assistantMembers === 2
      && settledFacts.replyMembers === 1,
    `members=${settledFacts.members} order=${settledFacts.memberOrder.length}`
      + ` assistants=${settledFacts.assistantMembers} replies=${settledFacts.replyMembers}`,
  );
  check(
    'the transcript\'s one customer member is that receipt\'s own admitted message',
    settledFacts.customerMembers === 1 && settledFacts.receiptMembers === 1,
    `receipts=${settledFacts.receiptMembers} customers=${settledFacts.customerMembers}`,
  );
  check(
    "the reply the completed continuation published answers that receipt's own message in its case",
    settledFacts.boundReplies === 1,
    `bound=${settledFacts.boundReplies}`,
  );
  check(
    'the turn left one completed completion and continuation, no occupied turn, handoff, proposal or operation',
    settledFacts.conversations === 1
      && settledFacts.boundCases === 1
      && settledFacts.acceptedReceipts === 1
      && settledFacts.scopes === 1
      && settledFacts.completions === 1
      && settledFacts.settledCompletions === 1
      && settledFacts.continuations === 1
      && settledFacts.settledContinuations === 1
      && settledFacts.turns === 0
      && settledFacts.handoffs === 0
      && settledFacts.proposals === 0
      && settledFacts.operations === 0,
    `completions=${settledFacts.settledCompletions}/${settledFacts.completions}`
      + ` continuations=${settledFacts.settledContinuations}/${settledFacts.continuations}`
      + ` turns=${settledFacts.turns}`
      + ` handoffs=${settledFacts.handoffs} proposals=${settledFacts.proposals}`,
  );
  check(
    'the application holds one accepted receipt of the first order and one admitted inbound',
    received.receipts === 1
      && received.admittedReceipts === 1
      && received.receipt?.state === 'accepted'
      && received.receipt?.ordinal === 1
      && received.receipt?.hasMessageId === true
      && received.admittedInbound === 1,
    `receipts=${received.admittedReceipts} state=${received.receipt?.state ?? 'none'}`,
  );
  check(
    'one challenge scope settled the one verified verdict on one counted slot, which is matched',
    received.scopes === 1
      && UUID_V4.test(String(received.challenge))
      && received.verdicts.length === 1
      && received.verdicts[0] === 'verified'
      && received.submissions.length === 1
      && UUID_V4.test(String(received.submissions[0]))
      && received.slotOutcomes.length === 1
      && received.slotOutcomes[0] === 'matched',
    `scopes=${received.scopes} verdicts=${received.verdicts.length} slots=${received.submissions.length}`,
  );

  // ---- the baseline every resume is compared against: the journal's own bytes and the durable rows.
  const baseline = {
    settled: settledFacts,
    facts: received,
    provider: await readProviderCounts(),
    bytes: readJournalBytes(lane),
  };
  const resumes = [];
  for (const pass of [1, 2]) {
    const fromResume = observer.records.length;
    const resumed = await runQuickstart(lane, 'resume', null);
    const requests = observer.records.slice(fromResume);
    const shown = lines(resumed.stdout);
    const stateReads = requests.filter((record) => record.operation === 'state');
    const pageReads = requests.filter((record) => record.operation === 'page');
    const captured = pageReads[0]?.pageMembers ?? null;
    phase(
      `read resume ${pass} ended at exit 0 on the same conversation and the settled page count`,
      resumed.code === 0
        && resumed.signal === null
        && shown.length === 2
        && shown[0] === `conversation ${settled.c}`
        && shown[1] === `messages ${baseline.settled.members}`,
      `code=${resumed.code ?? 'none'} lines=${shown.length}`,
    );
    phase(
      `read resume ${pass} sent only the scoped State and page reads, bodyless and answered 200`,
      requests.length === 2
        && requests.map((record) => record.operation).join('|') === 'state|page'
        && stateReads.length === 1
        && pageReads.length === 1
        && stateReads[0].path === `${BASE_PATH}/${settled.c}`
        && pageReads[0].path === `${BASE_PATH}/${settled.c}/messages`
        && /^\?limit=\d+$/u.test(pageReads[0].query)
        && requests.every(
          (record) => record.bodyBytes === 0
            && record.idempotencyKey === ''
            && record.refused === false
            && record.held === false
            && record.forwarded === true
            && record.delivered === true
            && record.backendStatus === 200,
        ),
      `requests=${requests.length} operations=${requests.map((record) => record.operation).join('|')}`
        + ` status=${requests.map((record) => record.backendStatus ?? 'none').join(',')}`
        + ` bytes=${requests.map((record) => record.bodyBytes).join(',')}`,
    );
    // A resume reads its page after the reply settled, so the membership it was answered with is the
    // whole transcript, compared once against the durable scoped rows and then dropped.
    const membersMatch = Array.isArray(captured)
      && captured.length === baseline.settled.members
      && sameOrderedMembers(captured, baseline.settled.memberRows);
    phase(
      `read resume ${pass} was answered the whole durable transcript, in order and with its roles`,
      membersMatch,
      `members=${Array.isArray(captured) ? captured.length : 'none'}`
        + ` durable=${baseline.settled.memberRows.length}`,
    );

    const after = {
      settled: await readSettledFacts(settled.c, settled.m),
      facts: await readApplicationFacts(settled.c, settled.m),
      provider: await readProviderCounts(),
      bytes: readJournalBytes(lane),
    };
    const moved = providerDelta(baseline.provider, after.provider);
    phase(
      `read resume ${pass} left the journal's own bytes, the rows and the provider exactly as they were`,
      after.bytes.equals(baseline.bytes)
        && JSON.stringify(after.settled) === JSON.stringify(baseline.settled)
        && JSON.stringify(after.facts) === JSON.stringify(baseline.facts)
        && moved.issuanceInvocations === 0
        && moved.issuanceAcceptances === 0
        && moved.proofInvocations === 0
        && moved.proofResults === 0,
      `bytes=${after.bytes.length} same_bytes=${after.bytes.equals(baseline.bytes)}`
        + ` moved=${moved.issuanceInvocations},${moved.issuanceAcceptances}`
        + `,${moved.proofInvocations},${moved.proofResults}`,
    );
    resumes.push({ count: baseline.settled.members, members: membersMatch });
  }

  const final = readJournal(lane);
  check(
    'both resumes left the one read-phase journal this journey wrote, byte for byte',
    JSON.stringify(final) === JSON.stringify(settled),
    'state_moved',
  );

  // ---- the counters of this lane: one ordinary issue and one ordinary proof, nothing repeated.
  const records = observer.records.slice(from);
  const provider = providerDelta(providerBefore, await readProviderCounts());
  checkLaneCounts('terminal repeat', records, provider);
  const byOperation = (operation) => records.filter((record) => record.operation === operation).length;
  check(
    'the whole lane entered the listener once each for start, send and proof, and only read beyond them',
    byOperation('start') === 1
      && byOperation('send') === 1
      && byOperation('verification') === 1
      && byOperation('send_retry') === 0
      && byOperation('verify_retry') === 0
      && byOperation('handoff') === 0
      && byOperation('other') === 0
      && byOperation('page') === 3
      && byOperation('state') >= 3
      && byOperation('state') + byOperation('page') + 3 === records.length,
    `start=${byOperation('start')} send=${byOperation('send')} proof=${byOperation('verification')}`
      + ` state=${byOperation('state')} page=${byOperation('page')} total=${records.length}`,
  );

  const observation = {
    mode: 'terminal',
    journal: {
      phase: settled.phase,
      keys: Object.keys(settled).sort().join(','),
      bytes: baseline.bytes.length,
    },
    conversation: digest(settled.c),
    clientMessage: digest(settled.m),
    case: digest(settledFacts.caseId),
    receipt: digest(received.receipt.messageId),
    challenge: digest(received.challenge),
    submission: digest(received.submissions[0]),
    transcript: {
      members: settledFacts.members,
      order: settledFacts.memberOrder,
      customer: settledFacts.customerMembers,
      assistants: settledFacts.assistantMembers,
      replies: settledFacts.replyMembers,
      boundReplies: settledFacts.boundReplies,
    },
    proof: {
      verdict: received.verdicts[0],
      slot: received.slotOutcomes[0],
      completions: settledFacts.settledCompletions,
      continuations: settledFacts.settledContinuations,
    },
    pages: {
      journey: page,
      resumes: resumes.map((pass) => pass.count),
      /**
       * The membership comparisons as the booleans they are — which part of the returned page each
       * covered, never which member it was. The journey's own page is the prefix of that length it
       * was answered with; each resume's is the whole durable transcript; and no instant of the
       * reply's publication is named or implied by either.
       */
      members: {
        journeyPrefix: journeyMembersMatch,
        resumes: resumes.every((pass) => pass.members === true),
      },
    },
    requests: {
      total: records.length,
      journey: records.length - resumes.length * 2,
      resumes: resumes.length * 2,
    },
    provider,
    stable: { bytes: true, rows: true, provider: true },
  };
  // The observation itself is returned, not kept and not reported here: it describes a finished run,
  // and this lane is not the end of one — the listener and the assistant are still running and their
  // captured streams have not been scanned yet. What is written and what is counted are decided by the
  // caller, once every check of the run has held.
  return { observation };
}

// ------------------------------------------------------------------------------ the operator lane

/** The one fixed diagnostic the installed binary prints when the adviser request is already closed. */
const CLOSED_DIAGNOSTIC = 'assisted recovery required: the adviser request is closed';

/**
 * Lane D: one installed journal from its requested transfer to the closed read, through the ordinary
 * operator console.
 *
 * Nothing is injected, held, dropped or throttled, and nothing stands between the binary and the
 * listener: each invocation names the literal listener origin, so every exchange is the binary's own
 * request against the real compiled route and no per-request trace is claimed, because none is
 * observed. The one journey sends this composition's own proved adviser request and settles its one
 * verified turn; the product records one `requested` transfer against that message's case. A fresh
 * closed-stdin resume reads the requested state; the ordinary authenticated queue names that case at
 * claim version 1 and one ordinary claim answers 200; the protected public State reports the transfer
 * accepted; a further closed-stdin resume exits 0 on `handoff accepted`; one ordinary case detail names
 * version 2 and one ordinary release answers 200; the public State reports the transfer completed; and
 * the same journal resumed with stdin closed exits 2 with the closed-adviser diagnostic.
 *
 * Every phase is read on this driver's own connections, scoped to this tenant, this conversation, this
 * message id and that case's own transfer: the receipt, the proof scope, the verdict and the counted
 * slot, the completion, the continuation, the visible inbound, prompt and reply with the reply link a
 * `CaseMessage` join proves, the trusted subject actor of that verdict's verification record, the
 * ownership move with its two claim and two release audit appends, and the provider's four record sets,
 * and the ordinary queue, claim and detail answers are compared with those rows rather than trusted on
 * their own labels. Each resume is compared with the snapshot before it: the journal's own bytes, its
 * private mode and its five fields, the durable rows and the provider totals are unchanged. The normal
 * HTTP budgets this lane's ordinary requests accrue are outside that comparison — this lane injects no
 * budget row and reads no budget — so no budget delta is measured either.
 */
async function runOperatorLane() {
  const lane = journey('operator', OPERATOR_TEXT, [['handoff utterance', OPERATOR_TEXT]]);
  const providerBefore = await readProviderCounts();
  // Every provider count below is a fact about this lane's own two ordinary calls, so the ledger it
  // starts on has to hold nothing at all: the pair is fresh and no earlier unit shares it.
  phase(
    'the operator lane began on a provider ledger that held no entry and no realised effect at all',
    providerBefore.issuanceInvocations === 0
      && providerBefore.issuanceAcceptances === 0
      && providerBefore.proofInvocations === 0
      && providerBefore.proofResults === 0,
    `issuance=${providerBefore.issuanceInvocations}/${providerBefore.issuanceAcceptances}`
      + ` proof=${providerBefore.proofInvocations}/${providerBefore.proofResults}`,
  );

  // ---- the one ordinary request: the installed binary's own journey, straight at the listener.
  const request = await runQuickstart(lane, 'state', lane.textThenCode, APP_ORIGIN);
  const journal = readJournal(lane, APP_ORIGIN);
  phase(
    'the requested journey kept a read-phase journal of exactly its five documented fields',
    JSON.stringify(Object.keys(journal).sort()) === READ_JOURNAL_KEYS
      && journal.phase === 'read'
      && UUID_V4.test(String(journal.k))
      && UUID_V4.test(String(journal.c))
      && UUID_V4.test(String(journal.m)),
  );
  const bytes = readJournalBytes(lane);

  const requested = await waitForRequestedTransfer(journal.c, journal.m);
  phase(
    'the transferred turn published its one reply and recorded the adviser request inside its bound',
    requested !== null,
    `continuations=${requested?.settled.settledContinuations ?? 'none'}`
      + ` replies=${requested?.settled.replyMembers ?? 'none'}`
      + ` handoff=${requested?.scope.handoff?.status ?? 'none'}`,
  );
  const requestedShown = lines(request.stdout);
  // One ordinary invocation: the conversation, the receipt of its own admitted message, the verdict
  // that settled, and then either the transfer it was told about or the page it read. Either fourth
  // line is the binary's own answer to the same durable state — the request it reports or the page it
  // read — and the transfer itself is asserted from the rows, never from that line.
  phase(
    'the requested journey ended at exit 0 on its conversation, its receipt and its settlement',
    request.code === 0
      && request.signal === null
      && requestedShown.length === 4
      && requestedShown[0] === `conversation ${journal.c}`
      && requestedShown[1] === `receipt ${requested.application.receipt?.messageId} accepted`
      && UUID_V4.test(String(requested.application.receipt?.messageId))
      && requestedShown[2] === 'verification verified'
      && (requestedShown[3] === 'handoff requested' || /^messages \d+$/u.test(requestedShown[3]))
      && request.stderr === 'message text (not echoed): verification code (not echoed): ',
    `code=${request.code ?? 'none'} lines=${requestedShown.length}`
      + ` stderrMatchesPrompts=${request.stderr
        === 'message text (not echoed): verification code (not echoed): '}`,
  );

  const handoff = requested.scope.handoff;
  phase(
    "the journal's own K, C and M are the durable start key, conversation and admitted message",
    requested.scope.cases === 1
      && requested.application.receipt !== null
      && requested.application.receipt.state === 'accepted'
      && requested.application.receipts === 1
      && requested.application.admittedReceipts === 1
      && requested.settled.conversations === 1
      && requested.scope.startKey === journal.k,
    `cases=${requested.scope.cases} receipts=${requested.application.receipts}`,
  );
  phase(
    'the requested transfer is one automation-owned case at claim version 1, paused by nothing',
    requested.scope.ownerKind === 'automation'
      && requested.scope.ownerId === null
      && requested.scope.claimVersion === 1
      && requested.scope.automationPaused === false
      && requested.scope.handoffs === 1
      && handoff !== null
      && handoff.status === 'requested'
      && handoff.acceptedAt === null
      && handoff.completedAt === null,
    `owner=${requested.scope.ownerKind} version=${requested.scope.claimVersion}`
      + ` handoffs=${requested.scope.handoffs} status=${handoff?.status ?? 'none'}`,
  );
  phase(
    'the verified turn settled one challenge scope, one verified verdict and one counted matched slot',
    requested.application.scopes === 1
      && UUID_V4.test(String(requested.application.challenge))
      && requested.application.verdicts.length === 1
      && requested.application.verdicts[0] === 'verified'
      && requested.application.submissions.length === 1
      && UUID_V4.test(String(requested.application.submissions[0]))
      && requested.application.slotOutcomes.length === 1
      && requested.application.slotOutcomes[0] === 'matched'
      && requested.scope.verdict?.result === 'verified'
      && requested.scope.verdict.reservationId !== null
      && requested.scope.verdict.verificationId === requested.scope.intent?.verificationId,
    `scopes=${requested.application.scopes} verdicts=${requested.application.verdicts.length}`
      + ` slots=${requested.application.submissions.length}`,
  );
  phase(
    'one completion and one continuation settled, and the turn left no occupied slot, proposal or operation',
    requested.settled.settledCompletions === 1
      && requested.settled.completions === 1
      && requested.settled.settledContinuations === 1
      && requested.settled.continuations === 1
      && requested.settled.turns === 0
      && requested.settled.proposals === 0
      && requested.settled.operations === 0,
    `completions=${requested.settled.settledCompletions}`
      + ` continuations=${requested.settled.settledContinuations}`
      + ` turns=${requested.settled.turns} proposals=${requested.settled.proposals}`
      + ` operations=${requested.settled.operations}`,
  );
  phase(
    'the transcript is the receipt-linked inbound, its one issued prompt and its one model reply',
    requested.settled.members === 3
      && requested.settled.memberOrder.join('|')
        === 'customer:receipt_linked_inbound|assistant:issued_prompt|assistant:model_reply'
      && requested.settled.customerMembers === 1
      && requested.settled.receiptMembers === 1
      && requested.settled.assistantMembers === 2
      && requested.settled.replyMembers === 1,
    `members=${requested.settled.members} assistants=${requested.settled.assistantMembers}`
      + ` replies=${requested.settled.replyMembers}`,
  );
  phase(
    "the published reply answers that receipt's own message in its case",
    requested.settled.boundReplies === 1,
    `bound=${requested.settled.boundReplies}`,
  );
  const requestAudits = requested.scope.audits;
  // The event's actor is checked against the verified subject itself, never against a label: the
  // subject comes from the verification record that verdict settled, and the product's own final reply
  // read this case under exactly that authority before it wrote the request.
  phase(
    'the request appended one request-only handoff_started event of the verified customer',
    requested.scope.verifiedSubjectActorId !== null
      && requestAudits.length === 1
      && requestAudits[0].kind === 'handoff_started'
      && requestAudits[0].actorId === requested.scope.verifiedSubjectActorId
      && requestAudits[0].actorId !== OPERATOR_ID
      && requestAudits[0].details?.handoffId === handoff.handoffId
      && requestAudits[0].details?.reason === 'customer_request'
      && requestAudits[0].details?.requestedByKind === 'customer'
      && requestAudits[0].details?.handoffRequestOnly === true,
    `audits=${requestAudits.length}`
      + ` verifiedSubject=${requested.scope.verifiedSubjectActorId === null ? 'none' : 'one'}`
      + ` sameActor=${requestAudits[0]?.actorId === requested.scope.verifiedSubjectActorId}`,
  );

  const records = await readProviderRecords();
  const providerScope = {
    verificationId: requested.scope.intent?.verificationId,
    issueKey: requested.scope.intent?.issueKey,
    reservationId: requested.scope.verdict?.reservationId,
  };
  phase(
    'each of the four provider record sets holds that one issue and that one proof, and nothing else',
    providerHoldsOneOfEach(records, providerScope),
    `records=${records.length}`,
  );

  // The snapshot every resume is compared against, and the one comparison built on it. It names what
  // the ownership move must not touch; the case's owner, version and pause and the transfer's own
  // status and instants are exactly what this lane changes and are asserted at their own phases.
  const baseline = stableOperatorFacts(requested);
  const stableAfter = async (label, before) => {
    const after = {
      facts: await readOperatorFacts(journal.c, journal.m),
      records: await readProviderRecords(),
      bytes: readJournalBytes(lane),
      mode: statSync(lane.journal).mode & 0o777,
    };
    const sameRows = stableOperatorFacts(after.facts) === baseline;
    const sameProvider = digest(JSON.stringify(after.records)) === digest(JSON.stringify(records));
    const sameBytes = after.bytes.equals(bytes);
    phase(
      `${label} left the journal, the durable rows and the provider exactly as they were`,
      sameBytes && after.mode === 0o600 && sameRows && sameProvider
        && JSON.stringify(after.facts) === JSON.stringify(before),
      `bytes=${after.bytes.length} same=${sameBytes} mode=${after.mode.toString(8)}`
        + ` rows=${sameRows} provider=${sameProvider}`,
    );
    return after.facts;
  };

  // ---- the requested read: the protected public State directly, then a fresh process, closed stdin.
  const requestedState = await publicState(journal.c);
  phase(
    'the protected public State reports the transfer requested',
    requestedState.status === 200
      && requestedState.conversationId === journal.c
      && requestedState.handoffStatus === 'requested',
    `status=${requestedState.status}`,
  );
  const requestedResume = await runQuickstart(lane, 'resume', null, APP_ORIGIN);
  const requestedLines = lines(requestedResume.stdout);
  phase(
    'the requested read resume ended at exit 0 on the same conversation and `handoff requested`',
    requestedResume.code === 0
      && requestedResume.signal === null
      && requestedLines.length === 2
      && requestedLines[0] === `conversation ${journal.c}`
      && requestedLines[1] === 'handoff requested'
      && lines(requestedResume.stderr).length === 0,
    `code=${requestedResume.code ?? 'none'} lines=${requestedLines.length}`,
  );
  await stableAfter('the requested read resume', requested);

  // ---- the ordinary operator queue, then the ordinary claim at the version the queue named.
  const queue = await operatorRequest('?status=awaiting_operator&limit=5');
  const entries = Array.isArray(queue.data?.entries) ? queue.data.entries : [];
  const entry = entries.find((row) => row.caseId === requested.scope.caseId) ?? null;
  phase(
    'the ordinary operator queue answers 200 and names this case as a requested transfer at version 1',
    queue.status === 200
      && entry !== null
      && entry.status === 'awaiting_operator'
      && entry.handoff?.handoffId === handoff.handoffId
      && entry.handoff?.status === 'requested'
      && entry.owner?.kind === 'automation'
      && entry.owner?.claimVersion === 1,
    `status=${queue.status} entries=${entries.length}`
      + ` sameTransfer=${entry?.handoff?.handoffId === handoff.handoffId}`
      + ` version=${entry?.owner?.claimVersion ?? 'none'}`,
  );
  const claim = await operatorRequest(`/${requested.scope.caseId}/claim`, {
    method: 'POST',
    body: { expectedClaimVersion: entry.owner.claimVersion },
  });
  phase(
    'the ordinary claim answers 200 for this case with the transfer accepted by this operator at version 2',
    claim.status === 200
      && claim.data?.caseId === requested.scope.caseId
      && claim.data?.handoff?.handoffId === handoff.handoffId
      && claim.data?.handoff?.status === 'accepted'
      && claim.data?.owner?.kind === 'operator'
      && claim.data?.owner?.ownerId === OPERATOR_ID
      && claim.data?.claimVersion === 2,
    `status=${claim.status} sameCase=${claim.data?.caseId === requested.scope.caseId}`
      + ` sameTransfer=${claim.data?.handoff?.handoffId === handoff.handoffId}`
      + ` own=${claim.data?.owner?.ownerId === OPERATOR_ID}`
      + ` version=${claim.data?.claimVersion ?? 'none'}`,
  );

  // ---- the protected public State, read with this fixture principal's own credential.
  const acceptedState = await publicState(journal.c);
  phase(
    'the protected public State reports the transfer accepted',
    acceptedState.status === 200
      && acceptedState.conversationId === journal.c
      && acceptedState.handoffStatus === 'accepted',
    `status=${acceptedState.status}`,
  );
  const accepted = await readOperatorFacts(journal.c, journal.m);
  phase(
    'the case is owned by the authenticated operator at version 2 with the transfer accepted once',
    accepted.scope.ownerKind === 'operator'
      && accepted.scope.ownerId === OPERATOR_ID
      && accepted.scope.claimVersion === 2
      && accepted.scope.automationPaused === true
      && accepted.scope.handoffs === 1
      && accepted.scope.handoff?.handoffId === handoff.handoffId
      && accepted.scope.handoff?.status === 'accepted'
      && accepted.scope.handoff?.completedAt === null
      && Number(accepted.scope.handoff?.acceptedAt) >= Number(accepted.scope.handoff?.createdAt),
    `owner=${accepted.scope.ownerKind} version=${accepted.scope.claimVersion}`
      + ` status=${accepted.scope.handoff?.status ?? 'none'}`,
  );
  const claimEvents = appendedAudits(requested.scope.audits, accepted.scope.audits);
  const transactionalClaim = claimEvents.find((row) => row.details?.claimedBy === OPERATOR_ID);
  const versionedClaim = claimEvents.find((row) => row.details?.claimVersion !== undefined);
  phase(
    'the claim appended two linked same-actor events: the transactional one and its version supplement',
    claimEvents.length === 2
      && auditsUnchanged(requested.scope.audits, accepted.scope.audits)
      && claimEvents.every((row) => row.kind === 'handoff_started'
        && row.actorId === OPERATOR_ID
        && row.details?.handoffId === handoff.handoffId)
      && transactionalClaim !== undefined
      && transactionalClaim !== versionedClaim
      && transactionalClaim.details?.claimVersion === undefined
      && versionedClaim !== undefined
      && versionedClaim.details?.operatorId === OPERATOR_ID
      && versionedClaim.details?.claimVersion === 2
      && versionedClaim.details?.expectedClaimVersion === 1,
    `added=${claimEvents.length} same_actor=${claimEvents.filter((row) => row.actorId === OPERATOR_ID).length}`,
  );
  const claimRecords = await readProviderRecords();
  phase(
    'the claim entered no provider and realised no new entry or effect',
    providerHoldsOneOfEach(claimRecords, providerScope)
      && digest(JSON.stringify(claimRecords)) === digest(JSON.stringify(records)),
    `records=${claimRecords.length}`,
  );

  // ---- the accepted read: the same journal, a fresh process, closed stdin again.
  const acceptedResume = await runQuickstart(lane, 'resume', null, APP_ORIGIN);
  const acceptedLines = lines(acceptedResume.stdout);
  phase(
    'the accepted read resume ended at exit 0 on the same conversation and `handoff accepted`',
    acceptedResume.code === 0
      && acceptedResume.signal === null
      && acceptedLines.length === 2
      && acceptedLines[0] === `conversation ${journal.c}`
      && acceptedLines[1] === 'handoff accepted'
      && lines(acceptedResume.stderr).length === 0,
    `code=${acceptedResume.code ?? 'none'} lines=${acceptedLines.length}`,
  );
  await stableAfter('the accepted read resume', accepted);

  // ---- one ordinary case detail, then the release it names the version for.
  const detail = await operatorRequest(`/${requested.scope.caseId}`);
  phase(
    'the ordinary case detail names this case and this operator as its owner, with the transfer accepted at claim version 2',
    detail.status === 200
      && detail.data?.case?.caseId === requested.scope.caseId
      && detail.data?.handoff?.handoffId === handoff.handoffId
      && detail.data?.handoff?.status === 'accepted'
      && detail.data?.ownership?.owner?.kind === 'operator'
      && detail.data?.ownership?.owner?.ownerId === OPERATOR_ID
      && detail.data?.ownership?.isYours === true
      && detail.data?.ownership?.claimVersion === 2,
    `status=${detail.status} sameCase=${detail.data?.case?.caseId === requested.scope.caseId}`
      + ` sameTransfer=${detail.data?.handoff?.handoffId === handoff.handoffId}`
      + ` own=${detail.data?.ownership?.owner?.ownerId === OPERATOR_ID}`
      + ` yours=${detail.data?.ownership?.isYours === true}`
      + ` version=${detail.data?.ownership?.claimVersion ?? 'none'}`,
  );
  const release = await operatorRequest(`/${requested.scope.caseId}/release`, {
    method: 'POST',
    body: { expectedClaimVersion: detail.data.ownership.claimVersion },
  });
  phase(
    'the ordinary release answers 200 with no current transfer and the case back at automation, version 3',
    release.status === 200
      && release.data?.handoff === null
      && release.data?.owner?.kind === 'automation'
      && release.data?.claimVersion === 3,
    `status=${release.status} version=${release.data?.claimVersion ?? 'none'}`,
  );
  const completedState = await publicState(journal.c);
  phase(
    'the protected public State reports the transfer completed',
    completedState.status === 200
      && completedState.conversationId === journal.c
      && completedState.handoffStatus === 'completed',
    `status=${completedState.status}`,
  );
  const completed = await readOperatorFacts(journal.c, journal.m);
  phase(
    'the case is back with automation at version 3 and the same transfer is completed',
    completed.scope.ownerKind === 'automation'
      && completed.scope.ownerId === null
      && completed.scope.claimVersion === 3
      && completed.scope.automationPaused === false
      && completed.scope.handoffs === 1
      && completed.scope.handoff?.handoffId === handoff.handoffId
      && completed.scope.handoff?.status === 'completed'
      && completed.scope.handoff?.createdAt === handoff.createdAt
      && completed.scope.handoff?.acceptedAt === accepted.scope.handoff?.acceptedAt
      && Number(completed.scope.handoff?.completedAt) >= Number(completed.scope.handoff?.acceptedAt),
    `owner=${completed.scope.ownerKind} version=${completed.scope.claimVersion}`
      + ` status=${completed.scope.handoff?.status ?? 'none'}`,
  );
  const releaseEvents = appendedAudits(accepted.scope.audits, completed.scope.audits);
  const linkedRelease = releaseEvents.find((row) => row.details?.releasedBy === OPERATOR_ID);
  const supplementalRelease = releaseEvents.find((row) => row.details?.handoffId === null);
  phase(
    'the release appended one linked transactional event and one same-actor version supplement',
    releaseEvents.length === 2
      && auditsUnchanged(accepted.scope.audits, completed.scope.audits)
      && releaseEvents.every((row) => row.kind === 'handoff_completed' && row.actorId === OPERATOR_ID)
      && linkedRelease !== undefined
      && linkedRelease.details?.handoffId === handoff.handoffId
      && linkedRelease.details?.claimVersion === undefined
      && supplementalRelease !== undefined
      && supplementalRelease !== linkedRelease
      && supplementalRelease.details?.operatorId === OPERATOR_ID
      && supplementalRelease.details?.claimVersion === 3,
    `added=${releaseEvents.length}`,
  );
  const releaseRecords = await readProviderRecords();
  phase(
    'the release entered no provider and realised no new entry or effect',
    providerHoldsOneOfEach(releaseRecords, providerScope)
      && digest(JSON.stringify(releaseRecords)) === digest(JSON.stringify(records)),
    `records=${releaseRecords.length}`,
  );

  // ---- the closed read: the same journal again, closed stdin, and its own assisted-recovery answer.
  const closedResume = await runQuickstart(lane, 'resume', null, APP_ORIGIN);
  const closedLines = lines(closedResume.stdout);
  phase(
    'the closed read resume reports the assisted recovery it needs and exits 2',
    closedResume.code === 2
      && closedResume.signal === null
      && closedLines.length === 2
      && closedLines[0] === `conversation ${journal.c}`
      && closedLines[1] === 'status assisted-recovery-required'
      && closedResume.stderr.trim() === CLOSED_DIAGNOSTIC,
    `code=${closedResume.code ?? 'none'} lines=${closedLines.length}`,
  );
  const afterClosed = await stableAfter('the closed read resume', completed);

  // ---- the whole trail, counted once: what the request, the claim and the release each appended.
  const finalAudits = afterClosed.scope.audits;
  const linkedStarts = finalAudits.filter(
    (row) => row.kind === 'handoff_started' && row.details?.handoffId === handoff.handoffId,
  ).length;
  const linkedCompletes = finalAudits.filter(
    (row) => row.kind === 'handoff_completed' && row.details?.handoffId === handoff.handoffId,
  ).length;
  const supplementalCompletes = finalAudits.filter(
    (row) => row.kind === 'handoff_completed'
      && row.details?.handoffId === null
      && row.details?.operatorId === OPERATOR_ID
      && row.details?.claimVersion === 3,
  ).length;
  phase(
    'the case carries three linked starts, one linked completion and one same-actor version supplement',
    finalAudits.length === 5
      && linkedStarts === 3
      && linkedCompletes === 1
      && supplementalCompletes === 1,
    `audits=${finalAudits.length} starts=${linkedStarts}`
      + ` completes=${linkedCompletes} supplements=${supplementalCompletes}`,
  );

  const finalJournal = readJournal(lane, APP_ORIGIN);
  check(
    'all three resumes left the one read-phase journal this journey wrote, byte for byte',
    JSON.stringify(finalJournal) === JSON.stringify(journal),
    'state_moved',
  );
  const provider = providerDelta(providerBefore, await readProviderCounts());
  check(
    'the whole lane entered the provider once for its one issue and once for its one proof',
    provider.issuanceInvocations === 1
      && provider.issuanceAcceptances === 1
      && provider.proofInvocations === 1
      && provider.proofResults === 1,
    `entered=${provider.issuanceInvocations},${provider.proofInvocations}`
      + ` effect=${provider.issuanceAcceptances},${provider.proofResults}`,
  );

  const observation = {
    mode: 'operator',
    journal: {
      phase: journal.phase,
      keys: Object.keys(journal).sort().join(','),
      bytes: bytes.length,
    },
    conversation: digest(journal.c),
    case: digest(requested.scope.caseId),
    handoff: digest(handoff.handoffId),
    receipt: digest(requested.application.receipt.messageId),
    challenge: digest(requested.application.challenge),
    submission: digest(requested.application.submissions[0]),
    versions: [requested.scope.claimVersion, accepted.scope.claimVersion, completed.scope.claimVersion],
    owners: [requested.scope.ownerKind, accepted.scope.ownerKind, completed.scope.ownerKind],
    exits: [requestedResume.code, acceptedResume.code, closedResume.code],
    /** Whether the optional assignee of the transfer is populated: read, and never required. */
    assigned: completed.scope.handoff?.assigned === true,
    transcript: {
      members: requested.settled.members,
      replies: requested.settled.replyMembers,
      boundReplies: requested.settled.boundReplies,
    },
    audits: {
      request: requestAudits.length,
      claim: claimEvents.length,
      release: releaseEvents.length,
      linkedStarts,
      linkedCompletes,
      supplementalCompletes,
    },
    provider,
    stable: { journal: true, rows: true, provider: true },
  };
  // Carried out unclaimed for the same reason the terminal repeat's is: it describes a finished run,
  // and this lane is not the end of one — the listener and the assistant are still running and their
  // captured streams have not been scanned yet.
  return { observation };
}

// ------------------------------------------------------------------------------------------ main

async function main() {
  for (const [label, path] of [
    ['the compiled listener', join(API_DIR, 'dist/main.js')],
    ['the compiled provisioner', join(API_DIR, 'dist/conversations/provision.js')],
  ]) {
    if (!existsSync(path)) fatal(`${label} is not built: run pnpm build first.`);
  }
  check('the compiled listener and provisioner exist', true);

  check(
    'the packaged quickstart of the external installation is executable',
    existsSync(INSTALLATION.entry)
      && (INSTALLATION.command === INSTALLATION.entry || (statSync(INSTALLATION.command).mode & 0o100) !== 0),
  );

  const probe = captureProcess({
    label: 'python-probe',
    command: PYTHON,
    args: ['-c', 'import uvicorn, fastapi, yaml'],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmpdir() },
    cwd: ROOT,
  });
  const probeExit = await probe.exited;
  if (probeExit.code !== 0) fatal('CONVERSATIONS_HTTP_PYTHON cannot import uvicorn, fastapi and yaml.');
  check('the configured interpreter can run the assistant', true);

  await requireFreePorts();
  await requireFreshApplicationDatabase();
  await requireProviderLedgerTables();

  // ---- the deterministic assistant with its held-reply fixture, on its own literal loopback port.
  const assistant = startAssistant();
  await waitForHealth(assistant, AI_ORIGIN, 'the deterministic assistant');
  check('the deterministic assistant answers health', true);

  // ---- the flag-off process: health, then the ordinary Guardrails publication it alone can make.
  const flagOff = await startApplication({ label: 'compiled-flag-off', flag: 'false' });
  phase('the flag-off process answers health', (await health(APP_ORIGIN)).status === 200);
  await publishDefaultRevision();
  // Its own shutdown is confirmed here, before anything of the enabled surface is booted: the success
  // path never stands on a process it asked to stop without knowing that it did.
  const flagOffShutdown = await stopCapturedChild(flagOff);
  phase(
    'the flag-off process closed with a complete capture',
    flagOffShutdown.complete,
    `stage=${INCOMPLETE_CAPTURE}`,
  );
  started.applications.splice(started.applications.indexOf(flagOff), 1);

  // ---- the trusted offline provisioning of this fixture's principal and kid.
  await runOfflineProvisioning();

  // ---- the enabled surface, its own fresh fixture directory and its bounded readiness line.
  const flagOn = await startApplication({ label: 'compiled-flag-on', flag: 'true' });
  const startup = await waitForStartupLine(flagOn, READINESS_LINE);
  phase(
    'the enabled surface reported its readiness line',
    startup.ready === true,
    `stage=${startup.stage ?? 'none'}`
      + ` stdout_bytes=${flagOn.capture.bytes('stdout')}`
      + ` stderr_bytes=${flagOn.capture.bytes('stderr')}`,
  );

  // The operator progression places nothing between the binary and the listener, so it composes no
  // observer at all: there is no request of its own to read, hold or forward.
  const observer = OPERATOR ? null : await createObserver();
  // The two modes that finish with one bounded observation hold it here until every check has held.
  let terminal = null;
  let operator = null;
  try {
    if (TERMINAL) {
      // The terminal repeat is one journey and the two read resumes behind it: nothing of this mode
      // seeds a budget row, writes a second journal or reads another lane's evidence. Its observation is
      // carried out of the lane unclaimed, because what it describes is only true of a finished run.
      const terminalBaseline = failed;
      terminal = await runTerminalLane(observer);
      laneBoundary('terminal repeat', terminalBaseline);
    } else if (OPERATOR) {
      // The operator progression is one journal and the three resumes behind it: no fault, no held
      // request. Its ordinary traffic accrues usage, but the lane reads no budget rows and reads no
      // other lane's evidence. Its observation is carried out for the same reason, and claimed only
      // once the listener and the assistant have closed and both their streams were scanned.
      const operatorBaseline = failed;
      operator = await runOperatorLane();
      laneBoundary('operator progression', operatorBaseline);
    } else {
      // Each lane stands on its own evidence: when anything of the first did not hold, the run stops
      // there, so a failed journey is never followed by the next lane's budget row.
      const lossBaseline = failed;
      const loss = await runResponseLossLane(observer, await readProviderCounts());
      laneBoundary('response loss', lossBaseline);
      const limitBaseline = failed;
      const limit = await runRateLimitLane(observer, await readProviderCounts());
      laneBoundary('rate limit', limitBaseline);
      // The held-transfer lane goes last: its one hold is bounded by the quickstart's own budget, and it
      // reads and writes nothing of the earlier lanes' evidence.
      const heldBaseline = failed;
      const held = await runHeldTransferLane(observer, await readProviderCounts());
      laneBoundary('held transfer', heldBaseline);
      const facts = await readApplicationFacts(loss.journal.c, loss.journal.m);
      check(
        'this run wrote exactly the three conversations its three lanes started',
        facts.conversations === 3,
        `conversations=${facts.conversations}`,
      );
      console.log(
        `observation  requests=${loss.requests + limit.requests + held.requests}`
          + ` conversations=${facts.conversations}`
          + ` provider.loss=${loss.provider.issuanceInvocations}/${loss.provider.issuanceAcceptances}`
          + `,${loss.provider.proofInvocations}/${loss.provider.proofResults}`
          + ` provider.limit=${limit.provider.issuanceInvocations}/${limit.provider.issuanceAcceptances}`
          + `,${limit.provider.proofInvocations}/${limit.provider.proofResults}`
          + ` provider.held=${held.provider.issuanceInvocations}/${held.provider.issuanceAcceptances}`
          + `,${held.provider.proofInvocations}/${held.provider.proofResults}`
          + ` ceiling=${limit.ceiling}`,
      );
    }

    // The log claim is made about a finished run: the listener and the assistant are stopped first and
    // both streams of each drained, so what either writes while shutting down is scanned by the same
    // per-stream capture. Only then is the absence of every fixture value asserted, and only on the
    // journey whose every lane held. A failure reports the two stream counts, nothing that was in them.
    const flagOnShutdown = await stopCapturedChild(flagOn);
    const assistantShutdown = await stopCapturedChild(assistant);
    // The claim below is about the streams of the processes this stage stopped, so their own shutdowns
    // are confirmed before it is made: a listener or assistant whose final close went unconfirmed could
    // still be writing, and a capture still arriving is no evidence of what was never printed.
    phase(
      'the listener and the assistant closed with a complete capture',
      flagOnShutdown.complete && assistantShutdown.complete,
      `stage=${INCOMPLETE_CAPTURE}`,
    );
    check(
      'no captured application log carried the text, the code, the token or the subject',
      started.logs.every(
        (state) => captureIsComplete(state)
          && !state.capture.matched('stdout')
          && !state.capture.matched('stderr'),
      ),
      `stage=${started.logs.every((state) => captureIsComplete(state)) ? 'none' : INCOMPLETE_CAPTURE}`
        + ` stdout=${started.logs.filter((state) => state.capture.matched('stdout')).length}`
        + ` stderr=${started.logs.filter((state) => state.capture.matched('stderr')).length}`,
    );

    // The terminal repeat's observation and its count console are claims about this finished run, so
    // neither is made before it is one: the listener and the assistant have closed completely, both
    // streams of each were drained and scanned, and every check of the run held. A run that did not hold
    // says exactly that and retains no sample, so an earlier run's file can never pass for this one's.
    if (TERMINAL) {
      if (failed === 0) {
        const { observation } = terminal;
        const created = writeTerminalObservation(observation);
        // A create refused here is the write race the preflight cannot close: this run held, every check
        // of it held, and the path it would write had become occupied anyway. Nothing was overwritten, so
        // the run stops as the fixed prior-artifact stage it is and the count line below is never made —
        // the withheld report that already follows a stopped run is what says no sample was retained.
        phase(
          'the observation path was still its own, so nothing a run left there was replaced',
          RETAINED_ROOT === null || created,
          `stage=${PRIOR_ARTIFACT_LABEL}`,
        );
        console.log(
          `observation  requests=${observation.requests.total}`
            + ` conversation=${observation.conversation} transcript=${observation.transcript.members}`
            + ` pages=${observation.pages.journey},${observation.pages.resumes.join(',')}`
            + ` members=${observation.pages.members.journeyPrefix}/${observation.pages.members.resumes}`
            + ` provider=${observation.provider.issuanceInvocations}/${observation.provider.issuanceAcceptances}`
            + `,${observation.provider.proofInvocations}/${observation.provider.proofResults}`
            + ` retained=${created ? 'yes' : 'none'}`,
        );
      } else {
        console.log('observation  withheld stage=failed');
      }
    } else if (OPERATOR) {
      // The operator progression's count line is a claim about a finished run for the same reason, and
      // carries only fixed labels, counts, booleans and the digests it already names — never a journal
      // value, a case id, a transfer id or anything a child printed.
      if (failed === 0) {
        const { observation } = operator;
        console.log(
          `observation  mode=operator conversation=${observation.conversation}`
            + ` case=${observation.case} handoff=${observation.handoff}`
            + ` receipt=${observation.receipt} challenge=${observation.challenge}`
            + ` submission=${observation.submission}`
            + ` journal=${observation.journal.keys} bytes=${observation.journal.bytes}`
            + ` owners=${observation.owners.join(',')} versions=${observation.versions.join(',')}`
            + ` exits=${observation.exits.join(',')}`
            + ` audits=${observation.audits.request},${observation.audits.claim},${observation.audits.release}`
            + ` trail=${observation.audits.linkedStarts}/${observation.audits.linkedCompletes}`
            + `/${observation.audits.supplementalCompletes}`
            + ` transcript=${observation.transcript.members}`
            + ` provider=${observation.provider.issuanceInvocations}/${observation.provider.issuanceAcceptances}`
            + `,${observation.provider.proofInvocations}/${observation.provider.proofResults}`
            + ` assigned=${observation.assigned ? 'yes' : 'no'} stable=yes`,
        );
      } else {
        console.log('observation  withheld stage=failed');
      }
    }
  } finally {
    await observer?.close();
  }
}

try {
  await main();
} catch (error) {
  if (error instanceof Precondition) {
    preconditionMissing = true;
    console.error(`mounted cli acceptance: ${error.message}`);
  } else if (error instanceof PhaseFailure) {
    // The failure itself was already reported as the assertion that did not hold. Nothing after it is
    // run and nothing is claimed about it, so the run says exactly where it stopped and why: the name
    // is a literal of this file, never a value read from a child. A terminal repeat that stopped here
    // never reaches its one observation, so it says that in the same fixed words a failed last check
    // does, and retains no sample.
    console.log(`mounted cli acceptance: stopped at ${error.message}`);
    if (TERMINAL || OPERATOR) console.log('observation  withheld stage=failed');
  } else {
    failed += 1;
    // Whatever went wrong, its own text is not this file's evidence and is never printed: the run
    // reports one static stage and leaves the rest where it was raised.
    console.log('FAIL  the journey stopped on an unexpected state (stage=unexpected)');
    if (TERMINAL || OPERATOR) console.log('observation  withheld stage=failed');
  }
} finally {
  // Outer cleanup is defensive and claims nothing: each remaining child is stopped inside its own two
  // bounds, and an outcome that does not confirm is simply left where it is — no stage of the run stands
  // on a process stopped here.
  for (const application of started.applications) await stopCapturedChild(application);
  for (const assistant of started.assistants) await stopCapturedChild(assistant);
  // A private manifest is a credential-bearing file: it does not outlive the run that made it.
  rmSync(MANIFEST_PATH, { force: true });
  rmSync(RUN_ROOT, { recursive: true, force: true });
}

console.log(
  `mounted cli acceptance: ${results.filter(Boolean).length}/${results.length} checks passed, ${failed} failed`,
);
process.exitCode = preconditionMissing ? 2 : failed === 0 ? 0 : 1;
