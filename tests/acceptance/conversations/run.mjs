#!/usr/bin/env node
/**
 * Conversations acceptance entry point: the plan's thirteen named groups, mapped to the checked-in
 * local runners that actually exist, with no invented evidence.
 *
 *   node tests/acceptance/conversations/run.mjs                    # the full gate: every group
 *   node tests/acceptance/conversations/run.mjs --group retention   # one group
 *   node tests/acceptance/conversations/run.mjs --subset bootstrap  # one documented local subset
 *   node tests/acceptance/conversations/run.mjs --list              # groups, subsets, exact variables
 *   pnpm test:conversations --group retention                       # the same, through the root script
 *
 * This file owns no fixture, opens no connection, creates no database, installs no package and
 * starts no service of its own. It selects checked-in commands, checks the environment those
 * commands document, runs them one at a time, in the order they are listed, with an explicit
 * environment, and reports one of five distinct standings for each unit:
 *
 *   FULL     every observation the approved plan asks of the group is mapped here and passed;
 *   PARTIAL  the wired commands cover the unit's declared subset only; the group is unfinished;
 *   PAUSED   the group's own matrix needs checks that are stopped in this environment. Nothing is
 *            mapped for it and nothing is ever invoked, not even when its inputs are exported;
 *   MISSING  no approved mapping exists here for the group's matrix, so nothing is invoked;
 *   SUBSET   an ordinary local lane of its own; it is never a group and never a group pass.
 *
 * A subset is an ordinary local lane and never a group: `--subset` reports SUBSET PASSED and says
 * nothing about any mandatory group. A partial group that passes reports PARTIAL GROUP, which is
 * also not a group pass. Only FULL is a pass, and the full gate is green only when all thirteen
 * groups are FULL; this tree maps none of them completely, so the release gate stays nonzero on
 * every run by construction. That is the intended report, not a defect.
 *
 * The prepared and terminal lanes. Two drivers that were documented here before they were mapped are
 * now ordinary commands of this file, each on its own explicitly provisioned pair: the never-contacted
 * prepared issuance followed across its 24-hour deadline is one command of `retention`, and the mounted
 * pre-activation predecessor over the compiled listener is one command of `parser-and-contract`, also
 * selectable alone as the `prepared-recovery` subset. Mapping them advances those groups' declared
 * scope and nothing else: neither makes its group FULL, and every other schedule the two groups owe is
 * still listed as unfinished.
 *
 * The single-turn lane. `single-turn` is no longer unmapped: one ordinary command runs the plan's
 * pre-drain concurrent-distinct-message case — one `202`, one audited `409 turn_pending`, no losing
 * `M` rows and an unchanged occupied turn across a restart — on its own pair of slots. A second
 * command, the HTTP driver's `--mounted-single-turn` mode on its own fresh pair, runs the same race
 * during held proof over the compiled listener and then the interrupted proof: a dropped committed
 * proof answer, the provider's own ledger read immediately after that verified `200` and again after both
 * bodyless retries, the exact bodyless proof retry twice across a restart of that listener, exactly one
 * finalized reply and release, and the previously refused `M` admitted for fresh input. It is still
 * not a group pass: a process killed inside the proof transaction (the only seam here is a dropped
 * committed answer), a genuine pre-publication model or connector pause and every adversarial or
 * malformed delivery stay owed, so the group is mapped PARTIAL and nothing of those is invoked.
 *
 * The intake-crashes lane. That group's second command is the HTTP driver's `--mounted-intake` mode
 * on its own fresh pair: a genuine admitted `202` dropped after its body with its committed receipt,
 * checkpoint and turn read back across a fresh compiled process, that start key and that message id
 * each answered as an equal pair of concurrent replays — one call per real compiled listener, on the
 * rows the lane had already committed rather than as a first contention on new rows — during held
 * proof, the exact bodyless receipt retry, one proof with exactly one durable held publication, and
 * the dropped ordinary read of that finalized transcript. A killed intake transaction, two equal or
 * two different keys racing for a row no caller has committed yet, the pretrim, conflict and
 * proof-in-text refusals and a lost final reply stay owed, so the group stays PARTIAL.
 *
 * The proof lanes. `issue-and-proof` gains two ordinary proof commands, each on a fresh pair. The
 * first is `fixture-proof-acceptance.mjs --deadline-order`: one settled mismatch, one later sequential
 * counted slot that stops before the provider, a bodyless `503 verification_pending` just before the
 * challenge's immutable deadline, no terminal move from the ordinary pass there, and at exactly the
 * deadline the caller-free cadence settling that same slot as `unknown` with one `expired` verdict,
 * one withholding, the released turn and the prior mismatch's one provider check intact. It is a
 * deterministic proof service-port reservation and timeout, never mounted socket-timeout evidence.
 * The second is `http-fixture-acceptance.mjs --mounted-proof-bounds`: the ordinary attempt ceiling
 * over one compiled listener, one settled mismatch, the listener closed and replaced, the same exact
 * submission recovered bodylessly, the last allowed wrong answer locking the challenge and a further
 * fresh submission refused by the route's declared `409`. No controlled mounted pending-proof or
 * provider timeout, no clock at a deadline over HTTP, no delayed provider return and no killed proof
 * transaction are claimed, so the group stays PARTIAL and `proof-race` stays unmapped.
 *
 * The sequential lane. Each unit's commands run one child at a time, in the listed order, and the
 * next command starts only after the previous child exited, so no two units and no two commands of
 * one unit share a provider ledger or race the same fixture.
 *
 * Isolation. Every group and every subset names its own database slots, and the slots are separate
 * variables: no two selected units can share an application database or a provider ledger, and a
 * repeated database is refused before anything starts — within one command as well as across
 * units. A literal loopback spelling is canonicalized first, so `localhost`, `127.0.0.1` and `::1`
 * naming one database is one store and cannot slip in twice. The drivers still verify their own
 * isolation at run time and refuse a stale fixture; this file proves the slot arithmetic only.
 * Databases, the ledger DDL and the interpreter stay the operator's explicitly provisioned inputs —
 * this file never creates, migrates, empties or drops one.
 *
 * Egress. This file creates no network namespace and adds no configuration for one. The external
 * consumer lane — an offline `npm install` and a standalone TypeScript compiler the operator
 * provisions — still depends on host-enforced egress isolation, as the plan requires, and is
 * documented as such in the README. Everything else here is loopback-only by construction. A run
 * may pass `CONVERSATIONS_HTTP_FIXTURE_ROOT` through to the HTTP driver: an existing private
 * directory (never created or emptied by anything here) that holds independently captured mounted
 * evidence, including the named booking ledger: a read there that answers ENOENT is the zero-booking
 * observation, and with no root named that observation is reported unmeasured and skipped.
 *
 * The handoff-queue lane. Two of that group's three commands draft through the trusted deterministic
 * loopback assistant the operator already runs, so exactly those two receive its loopback port and its
 * synthetic bearer and no other unit inherits either one; nothing here starts, probes or defaults the
 * assistant, and neither value is printed, reported or written. The third command is the operator
 * progression: it drafts nothing, so it is given neither value and needs no separate service — it asks
 * for a person through the composition's own handoff port, walks one case through separately restarted
 * authenticated operator sessions of the compiled case service, and reads that case back between the
 * steps on its own connection. It mounts no operator route, injects no fault and claims no same-case
 * overlap, so the group stays PARTIAL and mounted operator HTTP stays owed.
 *
 * Exit codes: `0` every wired command of the selection passed, including a partial group's declared
 * subset; `1` a command failed, or the selected group has no runnable local evidence at all
 * (paused or missing) — the full gate also exits `1` whenever any group is not FULL; `2` a usage
 * error (unknown flag, group or subset) or, in group/subset mode, an absent or invalid required
 * variable, so nothing ran.
 *
 * Nothing here prints, logs or writes a DSN, a credential, a proof, a message text or a key: a
 * refusal names the variable, never its value.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const HERE = resolve(SELF, '..');
const ROOT = resolve(HERE, '..', '..', '..');
const REHEARSAL = join(HERE, 'rehearse-cutover.sh');
const OFFLINE_CONSUMER = join(HERE, 'offline-consumer.sh');
const OPENAPI_LINT = join(HERE, 'openapi-lint.sh');
const LOCAL_REGRESSION = join(ROOT, 'tests', 'acceptance', 'run.mjs');
const PACKAGE_DIR = join(ROOT, 'packages', 'conversations');
const HTTP_DRIVER = join(HERE, 'http-fixture-acceptance.mjs');
const READ_DRIVER = join(HERE, 'fixture-read-acceptance.mjs');
const PROOF_DRIVER = join(HERE, 'fixture-proof-acceptance.mjs');
const ISSUANCE_DRIVER = join(HERE, 'fixture-issuance-acceptance.mjs');
const WORKER_DRIVER = join(HERE, 'durable-worker-acceptance.mjs');
const RETENTION_DRIVER = join(HERE, 'retention-acceptance.mjs');
const RETENTION_PREPARED_DRIVER = join(HERE, 'retention-prepared-issuance-acceptance.mjs');
const PREPARED_RECOVERY_DRIVER = join(HERE, 'http-prepared-recovery-acceptance.mjs');
const SINGLE_TURN_DRIVER = join(HERE, 'single-turn-acceptance.mjs');
const PARITY_TEST = join(HERE, 'packaging-artifact-parity.test.mjs');
const MATCHER_TEST = join(HERE, 'contract-response-matcher.test.mjs');
const REFUSAL_AUDIT_TEST = join(HERE, 'wire-refusal-audit.test.mjs');
const CLI_JOURNEY_TEST = join(HERE, 'offline-cli-journey.test.mjs');
const MOUNTED_CLI_DRIVER = join(HERE, 'http-mounted-cli-acceptance.mjs');
const CHILD_CAPTURE_TEST = join(HERE, 'child-stream-capture.test.mjs');
const TERMINAL_EVIDENCE_TEST = join(HERE, 'terminal-evidence.test.mjs');

/**
 * The HTTP driver's own optional, non-secret controls, passed through unchanged when the operator
 * sets them: two literal loopback ports and the existing private directory that keeps this run's
 * bounded observation file and the named booking ledger — the mounted evidence an independently
 * captured run is reviewed on. None of them is created, emptied or defaulted here.
 */
const HTTP_PASSTHROUGH = [
  'CONVERSATIONS_HTTP_APP_PORT',
  'CONVERSATIONS_HTTP_AI_PORT',
  'CONVERSATIONS_HTTP_FIXTURE_ROOT',
];

/**
 * The mounted pre-activation lane's own two optional, non-secret listener ports, passed through
 * unchanged when the operator sets them. The driver refuses a busy port and a pair that is not
 * distinct, and neither port is defaulted, created or probed here.
 */
const PREPARED_PASSTHROUGH = ['CONVERSATIONS_PREPARED_APP_PORT', 'CONVERSATIONS_PREPARED_AI_PORT'];

/**
 * The booking-fence group's optional shared-fixture measurement, forwarded to that group's one command
 * and to nothing else: the fixture's origin and its own synthetic bearer, a read-only auditor role on an
 * isolated database, the uuid this run's ledger rows are scoped to and the fixture's own snapshot path.
 * The driver refuses a half-named set. Nothing is resolved, created or printed here, and the recorder's
 * DSN and recording key are not on this list.
 */
const BOOKING_MEASUREMENT_PASSTHROUGH = [
  'CONVERSATIONS_HTTP_BOOKING_URL',
  'CONVERSATIONS_HTTP_BOOKING_TOKEN',
  'CONVERSATIONS_HTTP_BOOKING_AUDITOR_DSN',
  'CONVERSATIONS_HTTP_BOOKING_RUN_ID',
  'CONVERSATIONS_HTTP_BOOKING_STATE_FILE',
];

/**
 * The mounted CLI mode's own three optional, non-secret loopback ports: the compiled listener, the
 * deterministic assistant and the response observer this unit places between the installed binary and
 * that listener. The driver refuses a busy port and any pair that is not distinct, and nothing here
 * defaults, creates or probes one.
 */
const MOUNTED_CLI_PASSTHROUGH = [
  'CONVERSATIONS_CLI_APP_PORT',
  'CONVERSATIONS_CLI_AI_PORT',
  'CONVERSATIONS_CLI_OBSERVER_PORT',
];

/**
 * The mounted CLI terminal repeat's own controls: the three ports above, plus the existing private
 * directory that keeps that lane's one bounded observation file. The driver reads that root and never
 * creates, empties or defaults it, creates its one file there exclusively, and refuses the run when
 * anything already occupies that fixed path; only the terminal command of that group receives it — the
 * recovery command beside it takes the ports alone.
 */
const MOUNTED_CLI_RETAINED_PASSTHROUGH = [...MOUNTED_CLI_PASSTHROUGH, 'CONVERSATIONS_HTTP_FIXTURE_ROOT'];

/**
 * The operator progression's own controls: the two literal loopback ports that mode binds — the
 * compiled listener and the deterministic assistant. It places nothing between the installed binary
 * and that listener, so the observer port is not one of its values.
 */
const MOUNTED_CLI_OPERATOR_PASSTHROUGH = ['CONVERSATIONS_CLI_APP_PORT', 'CONVERSATIONS_CLI_AI_PORT'];

/**
 * The mounted intake mode's own optional, non-secret listener ports: the ordinary pair above plus the
 * second compiled listener's port. The two listeners are what each equal replay pair has to reach, so
 * the third value is passed to that command only, and the driver refuses a repeated port.
 */
const MOUNTED_INTAKE_PASSTHROUGH = [...HTTP_PASSTHROUGH, 'CONVERSATIONS_HTTP_SECOND_APP_PORT'];

/**
 * The first-writer mode binds the same three ports as the intake replay lane — two compiled listeners
 * and the assistant — so it is given the same optional, non-secret values and defaults nothing.
 */
const MOUNTED_FIRST_WRITER_PASSTHROUGH = MOUNTED_INTAKE_PASSTHROUGH;

/**
 * The origin-cutover lane's own optional, non-secret controls: the ordinary listener and assistant
 * ports and the private retained root above.
 *
 * The one input that lane cannot run without is not optional: `CONVERSATIONS_HTTP_COMPATIBLE_TREE`
 * names the approved previous fence-aware checkout it hands over from, so it is passed to that command
 * alone and declared in its `requires` list. Nothing here resolves, builds or inspects that path; the
 * driver reads its Git HEAD once, at lane start, and refuses the lane when it is absent.
 */
const ORIGIN_ROLLOUT_PASSTHROUGH = [...HTTP_PASSTHROUGH];
const ORIGIN_ROLLOUT_REQUIRED = ['CONVERSATIONS_HTTP_COMPATIBLE_TREE'];

const USAGE = [
  'usage: node tests/acceptance/conversations/run.mjs [--group <name>] [--subset <name>] [--list] [--quiet]',
  '',
  '  (no selection)      the full gate: every one of the thirteen named groups',
  '  --group <name>      one named group; an unknown name is a usage error',
  '  --subset <name>     one documented ordinary subset; an unknown name is a usage error',
  '  --list              print the groups, the subsets and the exact variables each one needs',
  '  --quiet             omit each printed command line; child output and results still print',
  '',
  'Standings: FULL is the only group pass. PARTIAL covers its declared subset only, PAUSED and',
  'MISSING run nothing at all, and a subset is an ordinary lane that never speaks for a group. The',
  'full gate is green only when all thirteen groups are FULL, so it is nonzero on every run here.',
  '',
  'Environment: every variable is optional at this level and required only by the unit that needs',
  'it. `--list` prints the exact name for each unit, and the optional, non-secret variables a unit',
  'passes through. Nothing is created, migrated or installed here except a scratch directory outside',
  'the repository when the external SDK has to be produced; that offline install depends on',
  'host-enforced egress isolation, which this file neither creates nor weakens.',
].join('\n');

// ------------------------------------------------------------------------------ loopback databases

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * One loopback store is one store whatever its literal spelling: `localhost`, `127.0.0.1` and
 * `::1` are collapsed before two slots are compared, and the port is normalized, so the same
 * database cannot arrive twice under two spellings of the same server.
 */
const LOOPBACK_STORE_HOST = 'loopback';

function storeIdentity(url, database) {
  const host = url.hostname.toLowerCase();
  const storeHost = LOOPBACK_HOSTS.has(host) ? LOOPBACK_STORE_HOST : host;
  return `${storeHost}:${url.port === '' ? '5432' : url.port}/${database}`;
}

/**
 * The database URL rules this file itself needs: a plain, named, literal loopback PostgreSQL
 * database with no query or fragment, mirroring the compiled check the drivers use.
 *
 * The answer carries the database it names so two slots can be proven to be two stores. The value
 * is never printed: a refusal names the variable only.
 */
function checkDsn(variable, raw) {
  const value = raw.trim();
  if (value === '') return { ok: false, issue: `${variable} is required: this run has no default database` };
  let url;
  try {
    url = new URL(value);
  } catch {
    return { ok: false, issue: `${variable} must be a postgresql URL` };
  }
  if (!/^postgres(ql)?:$/u.test(url.protocol)) return { ok: false, issue: `${variable} must be a postgresql URL` };
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    return { ok: false, issue: `${variable} must point at loopback PostgreSQL` };
  }
  if (url.search !== '' || url.hash !== '') {
    return { ok: false, issue: `${variable} must carry no query or fragment` };
  }
  if (url.pathname.length <= 1) return { ok: false, issue: `${variable} must name a database` };
  let database;
  try {
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    return { ok: false, issue: `${variable} must percent-encode its database name` };
  }
  if (database === '') return { ok: false, issue: `${variable} must name a database` };
  return {
    ok: true,
    url: value,
    database,
    store: storeIdentity(url, database),
  };
}

/** `scope-and-bootstrap` → `SCOPE_AND_BOOTSTRAP`; the one spelling rule for variable names. */
const slug = (name) => name.toUpperCase().replace(/[^A-Z0-9]+/gu, '_');

/** The variable an operator exports for one database slot of one unit. */
const slotVariable = (unit, slot) => `CONVERSATIONS_ACCEPTANCE_${slug(unit)}_${slug(slot)}_DSN`;

// ---------------------------------------------------------------------------------- group table

/**
 * The thirteen group names of the approved plan, in the plan's own order.
 *
 * `status` is this tree's honest standing, not a target:
 *   `full`    every observation the plan asks of the group is mapped to the wired commands;
 *   `partial` the wired commands cover the declared scope only, and the group as a whole is unfinished;
 *   `paused`  the group's own matrix needs checks that are stopped here: no command is mapped and
 *             nothing is ever invoked, even when the operator exports inputs for those checks;
 *   `missing` no approved mapping exists for the group's matrix, so nothing is invoked.
 */
const GROUPS = [
  {
    name: 'origin-cutover',
    status: 'partial',
    scope:
      'Populated parent-migration history from the pinned parent commit, positive and ambiguous origin classification, quarantine of queued effects, the writer-generation barrier, the old role drained and made NOLOGIN, and a rollback that resurrects no capability. Runs the disposable-container SQL rehearsal. Separately, on its own fresh pair, the mounted origin-rollout mode of the compiled HTTP driver performs the ordinary application handoff over one literal loopback port reused in order: the approved previous fence-aware tree, named by CONVERSATIONS_HTTP_COMPATIBLE_TREE and read once at lane start (its Git HEAD is the pinned commit and its compiled main exists, with that artifact’s digest and this checkout’s printed as labels), flag off — mounted health, one ordinary legacy web-chat session with its own conversation read back under the exact session header, no v1 route, both flag-off processes handed one private legacy session file of the lane’s own so the rollback opens the same store; its SIGTERM exit, sent while the child was still running and accepted without escalation, and a port that then really answers ECONNREFUSED, as the hard prerequisite of the next writer, with a missing prerequisite stopping the lane on one fixed diagnostic; this checkout’s principal provisioned with no listener of the lane alive, between that termination and the next start; then this checkout’s enabled candidate as the only process at that moment — and, like all four processes of the lane, proved by /proc after its own readiness answer — and, for the handed-over writer, after the predecessor Guardrails policy revision has published — and required to be a distinct process before any scored legacy or SDK traffic goes through it — holding one admitted turn at its stable awaiting-verification state whose committed rows and the provider’s separate counts are read on the driver’s own connections; then the same previous tree flag off as a rollback — mounted health, no v1 route, the same legacy session resumed, fresh legacy traffic answered, and the held Conversations identity and provider counts exactly as the candidate committed them, so nothing of that held work was drained; and finally the enabled candidate returning as a distinct process, replaying the exact start key and the exact bodyless receipt retry without entering the provider, and finishing the held turn with one ordinary proof of the exact challenge the earlier candidate issued — read back as one verified verdict, one completion, one published reply, the released slot, the same single receipt and exactly one matched provider proof.',
    remaining:
      'no process supervision, no live traffic move and no queued-workload replay in the SQL rehearsal, which stays the SQL half of the cutover only and is untouched by the mounted lane. The mounted lane claims no database principal revocation, no drained or NOLOGIN role, no quarantine, no writer-generation barrier, no in-flight mutation drain, no stale-lease takeover, no queued operation reconciled and no pre-fence SQL writer: the binary it hands over from is fence-aware, and its rollback proves a disabled process left the committed rows and provider counts unchanged rather than that it would drain nothing under a live load. The proof that finishes its held turn is pending verification recovery followed by an ordinary new proof of a challenge its own candidate issued, not the reconciliation of a preexisting pending, in-flight or unknown legacy mutation.',
    commands: [
      {
        label: 'cutover rehearsal',
        argv: ['bash', REHEARSAL],
        passthrough: ['CONVERSATIONS_CUTOVER_PARENT_COMMIT', 'KEEP'],
      },
      {
        label: 'mounted origin-rollout mode (ordered process handoff, legacy traffic and the held turn finished)',
        argv: [HTTP_DRIVER, '--mounted-origin-rollout'],
        dsn: {
          CONVERSATIONS_HTTP_ROLLOUT_APPLICATION_DSN: 'origin-rollout-app',
          CONVERSATIONS_HTTP_ROLLOUT_LEDGER_DSN: 'origin-rollout-ledger',
        },
        consumer: 'http',
        python: true,
        requires: ORIGIN_ROLLOUT_REQUIRED,
        passthrough: ORIGIN_ROLLOUT_PASSTHROUGH,
      },
    ],
  },
  {
    name: 'booking-fence',
    status: 'partial',
    scope:
      "The ordinary appointment and booking observations the compiled HTTP fixture driver already makes: the held turn whose guarded reply states the configured booking's own date, start time and zone from the trusted fixture seed, the verified follow-up that asks when the appointment is and is answered from that same seed, the later follow-up asking for a change this channel cannot make and its fixed guarded decline that offers an adviser and requests nothing, the documented explicit adviser request with its idempotent replay as the case's only request, and — when a private retained root is named — the truthful record that this run realized no booking write at all, or a ledger reported unmeasured and skipped instead when no such path was named. "
      + 'That same command also measures an independently provisioned shared fixture when this group alone is given the five optional, all-or-none values CONVERSATIONS_HTTP_BOOKING_URL (a literal http://127.0.0.1:<port> origin), CONVERSATIONS_HTTP_BOOKING_TOKEN (its own synthetic bearer), CONVERSATIONS_HTTP_BOOKING_AUDITOR_DSN (read-only, on an isolated database), CONVERSATIONS_HTTP_BOOKING_RUN_ID (a uuid) and CONVERSATIONS_HTTP_BOOKING_STATE_FILE (its own snapshot, in a private directory, read and never written here). The compiled application is handed only that origin, that bearer and the selecting flag, never the recorder\'s DSN, its recording key or the auditor credential. Once as a baseline before any request and again after each supported step, in the order the two lanes take them — the SDK lane\'s genuine held booking reply and its own adviser request with its idempotent replay, then the curl lane\'s ordinary verified booking read, the booking change it declined in text and its explicit authorized handoff with its replay — the driver samples the run\'s projected prestate (authenticated readiness with its recorder ready for this run\'s uuid, the ordinary booking read of the seeded booking, the fixture\'s own operations, charges and counters or an honestly observed absence) and, distinctly, the per-case claim: the application\'s own proposal and operation counts in one statement scoped to the company, that step\'s own conversation and the case it is bound to, so the SDK lane\'s case is counted at its two steps and the curl lane\'s at its three, each required to be zero on its own conversation with no count carried between checkpoints, with this run\'s invocation-ledger rows compared run-wide and never attributed to a case. Every one of those reads has to answer: a snapshot that appears or disappears during these read-only paths fails the state check, and a fixture that stops answering fails the run.',
    remaining:
      'the group’s broader invocation, operator, recovery and legacy matrix stays owed: the manual-outcome route with an eligible operator for the API and legacy controls, the engine paths that would propose and execute a change, the reconciliation of an operation this fixture never realized, the model/text/direct/held/legacy-cross-entry invocation counts, the lookup-only synthetic found and late projection lanes, and the one legacy confirmed change with its matching provider reference and single charge after restart are unrun here. The shared fixture measurement claims only what it observed of the paths above: it realizes no booking write, so it proves a zero delta and claims nothing about a change that was applied, about a charge that was taken or about an operation that was reconciled. Legacy Pilot, Team and Coach commands remain separate lanes, and no external or production provider is provisioned.',
    commands: [
      {
        label: 'HTTP fixture driver (ordinary appointment, decline, handoff and zero booking)',
        argv: [HTTP_DRIVER],
        dsn: { DATABASE_URL: 'app', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'ledger' },
        consumer: 'http',
        python: true,
        passthrough: [...HTTP_PASSTHROUGH, ...BOOKING_MEASUREMENT_PASSTHROUGH],
      },
    ],
  },
  {
    name: 'scope-and-bootstrap',
    status: 'paused',
    note:
      'the group matrix needs the interrupted session-namespace and cross-owner adversarial verification steps — guessed private session ids in both directions, duplicate K/M/S across subjects, two tenants and two endpoints, a second principal of one company, rotated, revoked and expired kids, partial scopes, and the foreign SQL and audit effects each of those would leave. Those checks are stopped in this environment, so they stay paused and unmapped and this run never invokes them, not even when their inputs are exported. The ordinary startup and disabled-fixture journeys that do exist are an ordinary local subset (`bootstrap`), never this group.',
    commands: [],
  },
  {
    name: 'intake-crashes',
    status: 'partial',
    scope:
      "The admitted turn's decision, sanitized checkpoint, receipt witness, replay fingerprints and occupied turn across a fresh worker process and a second one after it, with no rewrite, no case-linked grant, no outbound message, no operation and no local booking effect — rewritten from the driver's own connections. Separately, the mounted intake mode on its own fresh pair: one conversation over the compiled listeners, whose genuine admitted `202` is read and dropped in the observing Fetch after its body while the committed receipt, its immutable witness, its checkpoint and its occupied turn are read back from the driver's own connection; that same start key answered as an equal pair of concurrent calls, one per real compiled listener, and that same message id answered as a second equal pair, one per listener, both pairs during held proof and both replays of rows already committed rather than first contentions on new rows, answering the same conversation, the same instant and the same receipt as four requests with four distinct ids and no added admission, receipt, member or fingerprint; both old listeners proved closed and a fresh compiled process started against the same fixture authority after which those rows are the same; the identical start key replaying the same conversation and instant and the exact bodyless receipt retry answering the same message; one ordinary proof with exactly one persisted verified verdict, one completed continuation, one identity audit and one durable held publication with the turn released; and the ordinary read of that finalized transcript dropped and retried, answering the same message identities. Its provider ledger is counted on its own connection — exactly one issue entry and one proof entry, one realized acceptance under one issue key and one matched result — and its booking ledger is claimed absent only at a private run path that was named and really held none; otherwise that observation is reported unmeasured and skipped. Separately, the mounted first-writer mode on a fresh pair of its own, over two real compiled listeners and a bounded in-process arrival barrier that releases each predetermined pair only once both requests have reached their own Fetch: a tenant that holds no conversation at all; one start key presented twice at once — two `201` answers naming one conversation and one created instant, each its own request with its own id, and exactly one committed start; that conversation’s first message id presented twice at once — two `202` answers with one receipt and acceptance instant, and in the committed rows one admission, one receipt with its witness and decision, its one bound checkpoint and the one occupied turn, with nothing published; a second first conversation of the same tenant whose first turn is contended by two distinct valid first messages released together from that checkpoint — exactly one ordinary `202` receipt and exactly one contract-typed `409 turn_pending` carrying its own request id, exactly one owned intake block of this company, one receipt, turn and checkpoint for the winner alone and no receipt, turn or fingerprint for the refused message, with the tenant’s own two conversations and two replay fingerprints unchanged; then both listeners proved closed and replaced by one ordinary compiled process, after which both start keys replay their own conversation and created instant and both admitted messages are recovered by the exact bodyless receipt retry, with the committed receipt identities, witnesses, decision and checkpoint bindings and reservation instants identical to the ones read before the restart. Every lane ends at a held first turn awaiting verification: one occupied turn, one issued prompt and no reply per conversation, one realized issuance per conversation and no proof entry at all.",
    remaining:
      'two different start keys racing for one new conversation, two unequal first messages racing where a committed predecessor already holds the turn, pretrim length, the equal-redaction conflict, a proof-in-text refusal and a checkpoint rollback stay owed, and no process is killed inside the intake transaction: every response loss this group observes is a committed answer dropped in the caller lane, which proves the recovery of committed work and not the rollback of an unfinished one. No final reply is lost, and the first-writer mode ends at each held first turn without sending a proof or publishing a reply.',
    commands: [
      {
        label: 'durable worker driver',
        argv: [WORKER_DRIVER],
        dsn: { DATABASE_URL: 'app' },
        consumer: 'offline',
      },
      {
        label: 'mounted intake mode (dropped 202, two listeners, restart and the exact receipt retry)',
        argv: [HTTP_DRIVER, '--mounted-intake'],
        dsn: {
          CONVERSATIONS_HTTP_INTAKE_APPLICATION_DSN: 'mounted-intake-app',
          CONVERSATIONS_HTTP_INTAKE_LEDGER_DSN: 'mounted-intake-ledger',
        },
        consumer: 'http',
        python: true,
        passthrough: MOUNTED_INTAKE_PASSTHROUGH,
      },
      {
        label: 'mounted first-writer mode (equal K, equal M and two distinct first messages on two listeners)',
        argv: [HTTP_DRIVER, '--mounted-first-writer'],
        dsn: {
          CONVERSATIONS_HTTP_FIRST_WRITER_APPLICATION_DSN: 'mounted-first-writer-app',
          CONVERSATIONS_HTTP_FIRST_WRITER_LEDGER_DSN: 'mounted-first-writer-ledger',
        },
        consumer: 'http',
        python: true,
        passthrough: MOUNTED_FIRST_WRITER_PASSTHROUGH,
      },
    ],
  },
  {
    name: 'single-turn',
    status: 'partial',
    scope:
      'One ordinary pre-drain concurrency lane on its own migrated application database and its own provider ledger; separately, the mounted single-turn mode on its own fresh pair. A trustworthy fixture principal starts one conversation; then two genuine separate short-lived compiled application processes, each composing the preparation-only foundation (no issuance lifecycle, proof repair or attached read) and writing through the real intake and the conversation’s own session lock, present, each after announcing readiness and being released together by the driver in one pass, two independently valid predetermined distinct `M` of the same owner while no drain runs. Exactly one answers `202` with the ordinary receipt and exactly one answers the contract’s `409 turn_pending`, which is recorded as one intake block audit of this company; the independent readback finds only the winning `M`’s receipt, its exact occupied `ConversationTurn` and its one pending checkpoint, no receipt, turn or fingerprint for the loser, one advanced admission counter and nothing else, and the fixture provider’s own ledger holds no invocation or acceptance. A further fresh process replays the exact winner through the same send path and receives the identical receipt, and the independent readback after it is identical to the one before: no added admission, the same occupied turn and the same pending checkpoint. The mounted mode holds one ordinary turn at its own naturally stable awaiting-verification state through the compiled listener — the challenge active and no proof sent — and then delivers a distinct authorized valid `M` of the same principal together with the exact winner replay: exactly one ordinary accepted receipt, the contract’s typed `409 turn_pending`, exactly one owned `turn_pending` intake audit, no receipt, turn or replay fingerprint for the refused `M` and the winner still the sole occupied turn. One valid proof is then submitted and its committed `200` is dropped in the observing Fetch; the persisted verdict, completion, decision and slot are read back before the actual compiled listener is restarted, the exact bodyless proof retry is issued twice, and the independent readback shows the same verdict, one completed grant and continuation, exactly one finalized reply and the slot released. Finally the previously refused `M` is presented with explicit ordinary text and is admitted exactly once with its own receipt, the admission counter advancing by one, its own ordinary publication under that receipt’s own message id following, with the first turn’s members staying the ordered prefix, and its slot still its own or already released only with that publication committed in the same read — and the provider’s separate ledger, read on its own connection immediately after the verified `200` (exactly one proof entry and one matched result, from a zero baseline) and again immediately after both bodyless retries (still exactly one entry, with the same result, correlation and issuance facts), so a deduplicated extra entry fails, and still holding one realized acceptance and one matched result unchanged by that message. Separately, the read driver’s publication-interruption mode on a fresh pair of its own: the ordinary admission, preparation, issuance, matching proof and completion settle one verified case whose continuation is queued, whose slot is held and whose transcript is the two committed turns; one compiled maintenance child, composed with the same in-process held reply the read journey drafts through, stops inside that local model port after exactly one dispatch and before any draft — one fixed marker, its own clean process exit, no signal and no publication transaction entered; the independent readback before and after that stop finds the same queued continuation, the same held slot, no reply, the same receipt, the same one verdict, completion, identity audit and provider entry and match; a fresh normal child then publishes the one guarded reply and releases exactly that slot, and one repeated pass afterwards changes no member, reply, continuation, counter, invocation or effect.',
    remaining:
      'a process killed inside the proof transaction stays owed and is deliberately not claimed: the mounted lane’s only controlled seam is a dropped committed answer, which proves a committed verdict is recoverable and says nothing about an unfinished settlement. The publication-interruption mode stops a child at its own local model port, before any draft and outside the publication transaction, so it claims no stop inside a transaction, no lost final reply and no rollback; it is separate from the mounted HTTP lanes. A negative retry raced against a delayed original, cross-owner and malformed deliveries, and anything adversarial are owed too, and nothing here touches another owner’s records.',
    commands: [
      {
        label: 'ordinary pre-drain concurrent intake lane',
        argv: [SINGLE_TURN_DRIVER],
        dsn: { DATABASE_URL: 'app', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'ledger' },
      },
      {
        label: 'mounted single-turn mode (held proof refusal, dropped proof answer, restart and the exact retries)',
        argv: [HTTP_DRIVER, '--mounted-single-turn'],
        dsn: {
          CONVERSATIONS_HTTP_TURN_APPLICATION_DSN: 'mounted-turn-app',
          CONVERSATIONS_HTTP_TURN_LEDGER_DSN: 'mounted-turn-ledger',
        },
        consumer: 'http',
        python: true,
        passthrough: HTTP_PASSTHROUGH,
      },
      {
        label: 'publication interruption at the held turn’s own local model port',
        argv: [READ_DRIVER, '--publication-interruption'],
        dsn: {
          DATABASE_URL: 'publication-app',
          CONVERSATIONS_FIXTURE_LEDGER_DSN: 'publication-ledger',
        },
        consumer: 'offline',
      },
    ],
  },
  {
    name: 'issue-and-proof',
    status: 'partial',
    scope:
      'Three ordinary issuance journeys and one provider-only control, each on its own migrated application database and its own ledger. The accepted-restart journey: the trusted acceptance seam after the provider committed and before the app activated, an initialized ledger that holds no row answering unknown to the real read-only lookup, ordinary recovery that issues, activates and publishes exactly once, a further process adding nothing, and the immutable tuple compared. The deadline journey: the same admission and preparation, the same interrupted acceptance, and one ordinary process at exactly the intent’s immutable deadline that settles the contacting challenge once — terminal `expired`, one bounded audit, the exact turn released, nothing issued through recovery — followed by a pass after the deadline that finds no candidate at all and changes nothing. The tighter-window journey, on a third fresh pair: the same admission, preparation and interrupted acceptance, then two publications through the compiled settings service on the normal compiled port — a challenge lifetime of six hundred seconds and a later revision restoring the default nine hundred — one ordinary pass at five hundred and ninety-nine seconds that recovers the one accepted key with a generation-two application recovery claim after generation-one contact, and a provider lookup scoped to company, verification and original issue key, and writes exactly one pending verification under that earlier cutoff while the intent’s own immutable deadline stays exactly as prepared, and the readback after the restoring revision comparing the same stage and generation, the same immutable and persisted deadlines, the same one pending record, the same one prompt and the same occupied turn and held delivery under their exact keys, with the provider’s own scoped counts still one invocation and one acceptance, so a relaxed policy cannot lengthen a window already written shorter; at exactly six hundred seconds one further pass settles that challenge `unavailable` rather than `expired` — one bounded `verification_withheld` audit, the exact turn released, the held link cleared, the terminal record abandoned, the original prompt and receipt kept and the provider’s one call and one effect untouched — and a pass after that cutoff finds no candidate, writes no second audit, and the restored wider window revives nothing. Separately, one provider-only control on its own fresh pair, whose separate scratch application database has its relevant tables counted with no tenant filter — every counted table zero before and after and every count unchanged — and whose adapter is handed only the separate provider ledger: the compiled local fixture adapter’s own typed `out_of_date` for one well-formed issue called at exactly its own deadline, exactly one scoped invocation and no realized acceptance, and its own read-only lookup of that same key answering absent with both counts unchanged — the connector’s own definitive refusal, one call and zero effect, and explicitly not the application’s audited withholding of a definitive issue response, whose good-clock definitive rejection branch has no approved stimulus in this composition and stays unmeasured. Separately, two ordinary proof commands, each on a fresh pair of its own. The first is the proof service port’s sequential deadline order, and it is a deterministic service-port reservation and timeout rather than a mounted socket timeout: one predetermined well-formed mismatch is settled first, with its numbered slot, its own verdict and its one provider check and realized effect read back on the driver’s own connections; a later, sequential valid submission then stops through the existing counted-slot seam before the provider, leaving one pending slot with no check and no grant on the same immutable issue key, verification and correlation; a fresh worker reads the bodyless answer just before the challenge’s exact immutable deadline (`503 verification_pending`) and one ordinary caller-free pass there makes no terminal move; at exactly the deadline that cadence settles the same counted slot as `unknown` with its one `expired` verdict, one withholding and the exact occupied turn released; and a repeated pass and a bodyless retry afterwards answer the supported terminal behaviour with the prior mismatch and its one provider check intact. The second is the mounted attempt ceiling over one compiled listener: one ordinary mismatched submission, its counted slot, verdict and one realized check, the listener closed, proved closed and replaced, the same authorized challenge and exact submission recovering that verdict bodylessly with no new slot or check, then the two later ordered legitimate mismatches whose last locks the challenge — three sequential counted slots, three realized checks one per reservation, the locked State, the released turn and no grant, second issue, held slot or publication beyond the one prompt — and one further fresh submission refused by the route’s declared `409` with nothing added; and then one ordinary valid fresh message of the same principal, which that locked challenge can issue no proof for, refused by the same declared `409` on a lane of its own: one attributed send answer whose request id the envelope and the header both state, no receipt for it, no admission, receipt identity, replay fingerprint, turn or transcript moved, exactly one further `challenge_not_pending` guard decision over the one the proof refusal already left, and the proof bounds exactly as the lock settled them — no implicit renewal at that lock, with renewal after an expiry left to the prepared-recovery lane’s own observation.',
    remaining:
      'the rest of the group’s matrix stays owed: the application-side half of a definitive provider rejection — the audited withholding of a definitive issue response — has no approved stimulus in this composition and stays unmeasured, and the connector-only `out_of_date` control is reported as the adapter’s own refusal rather than as that case; a no-slot settlement (the narrower no-slot offer is all the existing ports would support), an earlier claim commit crash window, a late accept, a stale `H` and a wrong tuple stay open; renewal is unproven beyond the mounted lock’s own fresh-send refusal, which shows only that this lock renewed nothing; no clock reaches a challenge deadline over HTTP here, and no renewal after an expiry is observed by this group — that is the prepared-recovery lane’s own observation. No controlled mounted pending-proof or provider timeout is exercised, so the deterministic service-port order above is not mounted socket-timeout evidence; no provider return is delayed past its slot, no process is killed inside a proof transaction and no publication or transaction is controlled; and the plan’s concurrent-arrival proof matrix stays unmapped under `proof-race`.',
    commands: [
      {
        label: 'fixture issuance driver (accepted restart and read-only lookup)',
        argv: [ISSUANCE_DRIVER],
        dsn: {
          DATABASE_URL: 'app',
          CONVERSATIONS_FIXTURE_LEDGER_DSN: 'ledger',
          CONVERSATIONS_FIXTURE_LEDGER_EMPTY_DSN: 'empty-ledger',
        },
        consumer: 'offline',
      },
      {
        label: 'fixture issuance driver (contacting intent at its deadline)',
        argv: [ISSUANCE_DRIVER, '--expiry'],
        dsn: {
          CONVERSATIONS_ACCEPTANCE_EXPIRY_DATABASE_URL: 'expiry-app',
          CONVERSATIONS_FIXTURE_LEDGER_DSN: 'expiry-ledger',
        },
        consumer: 'offline',
      },
      {
        label: 'fixture issuance driver (tighter window, restored policy)',
        argv: [ISSUANCE_DRIVER, '--tightening'],
        dsn: {
          DATABASE_URL: 'tightening-app',
          CONVERSATIONS_FIXTURE_LEDGER_DSN: 'tightening-ledger',
        },
        consumer: 'offline',
      },
      {
        label: 'fixture issuance driver (provider-only definitive refusal)',
        argv: [ISSUANCE_DRIVER, '--provider-refusal'],
        dsn: {
          DATABASE_URL: 'provider-refusal-app',
          CONVERSATIONS_FIXTURE_LEDGER_DSN: 'provider-refusal-ledger',
        },
      },
      {
        label: 'fixture proof driver (sequential deadline order, service port)',
        argv: [PROOF_DRIVER, '--deadline-order'],
        dsn: {
          CONVERSATIONS_PROOF_DEADLINE_ORDER_DATABASE_URL: 'order-app',
          CONVERSATIONS_FIXTURE_LEDGER_DSN: 'order-ledger',
        },
        consumer: 'offline',
      },
      {
        label: 'mounted proof mode (attempt ceiling, restart and bodyless recovery)',
        argv: [HTTP_DRIVER, '--mounted-proof-bounds'],
        dsn: {
          CONVERSATIONS_HTTP_PROOF_BOUNDS_APPLICATION_DSN: 'mounted-proof-bounds-app',
          CONVERSATIONS_HTTP_PROOF_BOUNDS_LEDGER_DSN: 'mounted-proof-bounds-ledger',
        },
        consumer: 'http',
        python: true,
        passthrough: HTTP_PASSTHROUGH,
      },
    ],
  },
  {
    name: 'proof-race',
    status: 'missing',
    note:
      'no command is mapped. The plan’s proof-race row asks for the delayed S1/S2 matrix in both orders with concurrent arrival, a kill before and after the check entry, inverted A/B identities and the held and released late results — the full matrix, which is deliberately not run from here, and no approved scope records which part of it the existing standalone proof fixture would stand for in this group. Its ordinary matched-settlement half is mapped separately under `success-audit-and-authority`, on its own database slots.',
    commands: [],
  },
  {
    name: 'success-audit-and-authority',
    status: 'partial',
    scope:
      'Mapped independently of `proof-race`, and not as that group’s matrix: four trusted proof journeys, each on its own migrated application database and its own provider ledger. The ordinary matched settlement — one counted matching slot settled through the trusted after-settlement seam with its completion still outstanding, the fresh bodyless retry that answers verified from the persisted verdict and repairs that completion in the same call, one repeated acknowledgement of the same completion, and the grant, link, success event and continuation read back on the driver’s own connection. A pending slot whose provider result never existed: the bodyless retry before the deadline answers 503 verification_pending and settles nothing, a code-bearing request is refused without a second slot and without any provider call, a fresh different valid submission is refused by the one-pending guard, and at the immutable deadline the exact retry settles the slot terminally with one `expired` verdict and one withholding. A challenge retired at its own deadline, where a fresh proof and its bodyless retry are both refused 409 verification_unavailable — not any refusal — with the one withholding and the absent held slot. And a settled-but-unrun history: one matching submission settled through the after-settlement seam, then one ordinary maintenance pass at the challenge’s own deadline that writes the link, the deterministic success event, the completion move and the continuation and retires that closed window, after which the bodyless retry answers 409 and never verified, and a second pass scans nothing. A fifth command, on a pair of its own and on the same compiled service ports — no mounted route, no interpreter, no external assistant — is the continuation queue itself: 33 ordinary valid admissions of the one owned synthetic subject with one message each, all 33 turns issued with a prompt, then one matching proof that completes 32 of them at one instant and the last one an instant later under its own predetermined start key, so 32 continuations are queued at the earlier instant and one later, every one written by the ordinary completer; two model-free passes at one later instant take two distinct compiled pages of up to 16 persisted deferrals each and pause them; the one still due turn is then published once — the guarded reply, its transcript stamp and the released hold — through two independently composed tick calls that may overlap, with exactly one draft between them; a fresh clean process at that same instant finds nothing due and changes nothing; and one more model-free pass at the next bounded instant pauses one older page again. The application’s own queue, completion, proof, scope, slot, verdict and audit rows are read on the driver’s own connection and the provider’s own ledger on its own, each issue and match attributed per verification and correlated with the reservation it was counted for, and the record identifiers the application and the provider generated are compared as digests and none of them is printed, while the fixed public fixture labels the lane names in its own banner may appear.',
    remaining:
      'the group’s own authority schedule is unrun: no revocation of the admitting kid, no verify-only settlement without model, final reply or transfer, no read+send receipt retry and no revocation before handoff or route publication, and the plan’s kill-after-settlement, kill-during-link/audit and kill-after-commit-before-HTTP repeats stay unrun. The proof driver’s mismatching slot and its before-completion-commit seam are part of what it runs; they are not claimed as proof-race evidence here, and the plan’s concurrent-arrival matrix is not run at all. The queue command adds no mounted concurrency either: its two publishing calls are independent composed contexts released together, and nothing there imposes or proves an overlap of their transactions or scans — only the rows left behind are compared — so no contention, serialization, lock order or compare-and-set collision is claimed. The paused session-namespace and cross-owner checks stay untouched, and no release or authority schedule above is advanced by any of these commands.',
    commands: [
      {
        label: 'fixture proof driver (matched settlement and completion)',
        argv: [PROOF_DRIVER],
        dsn: { DATABASE_URL: 'app', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'ledger' },
        consumer: 'offline',
      },
      {
        label: 'fixture proof driver (pending slot)',
        argv: [PROOF_DRIVER, '--pending'],
        dsn: {
          CONVERSATIONS_PROOF_PENDING_DATABASE_URL: 'pending-app',
          CONVERSATIONS_FIXTURE_LEDGER_DSN: 'pending-ledger',
        },
        consumer: 'offline',
      },
      {
        label: 'fixture proof driver (challenge at its deadline)',
        argv: [PROOF_DRIVER, '--expiry'],
        dsn: {
          CONVERSATIONS_PROOF_EXPIRY_DATABASE_URL: 'expiry-app',
          CONVERSATIONS_FIXTURE_LEDGER_DSN: 'expiry-ledger',
        },
        consumer: 'offline',
      },
      {
        label: 'fixture proof driver (durable history, retired window)',
        argv: [PROOF_DRIVER, '--historical'],
        dsn: {
          CONVERSATIONS_PROOF_HISTORICAL_DATABASE_URL: 'historical-app',
          CONVERSATIONS_FIXTURE_LEDGER_DSN: 'historical-ledger',
        },
        consumer: 'offline',
      },
      {
        label: 'fixture read driver (continuation queue: 33 completions, two paused pages, one publication)',
        argv: [READ_DRIVER, '--continuation-queue'],
        dsn: {
          DATABASE_URL: 'continuation-queue-app',
          CONVERSATIONS_FIXTURE_LEDGER_DSN: 'continuation-queue-ledger',
        },
        consumer: 'offline',
      },
    ],
  },
  {
    name: 'projection-and-pages',
    status: 'partial',
    scope:
      'The State and Page of one attached case: the pre-case and locked refusals that write nothing, the verified page, a size-one walk whose cursor captures the committed high water, a reply published above that watermark excluded from the continued walk, a repeated cursor answering the same position, the continuation inheriting its bound size and the cursor expiry refusal. Its second command, on a pair of its own, is the membership lane: one already authorized case whose 236 predetermined, repository-stamped members all carry one tied instant, walked in 37-member pages against an independent PostgreSQL readback of the same committed rows, with one further valid member published above the captured high water and excluded from that walk, a fresh first-page walk afterwards reaching it, then one ordinary held continuation of that same conversation publishing the guard\'s model reply through the product\'s own writer, the last page cursor that walk issued used once more against the 239 bound it captured, and a fresh 240-member walk held page by page against an independent readback of the same rows.',
    remaining:
      'no foreign or unknown provenance rows, no missing member, no controlled concurrent insert or late attach, no tampered or crossed cursor matrix and no compiled or mounted projection-outage lane. The one dependency outage this group attributes is a port unit of the attached-read test, attributable on its own and run by that package\'s own test command: an issued page cursor answered as the typed `503 temporarily_unavailable` with reason `transcript_unavailable` while the composition\'s injected projection port is down, and resuming to the identical terminal page once it is restored. Nothing here claims that outage over the compiled read or a mounted listener.',
    commands: [
      {
        label: 'fixture read driver',
        argv: [READ_DRIVER],
        dsn: { DATABASE_URL: 'app', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'ledger' },
        consumer: 'offline',
      },
      {
        label: 'fixture read driver (membership walk)',
        argv: [READ_DRIVER, '--membership'],
        dsn: { DATABASE_URL: 'membership-app', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'membership-ledger' },
        consumer: 'offline',
      },
    ],
  },
  {
    name: 'handoff-queue',
    status: 'partial',
    scope:
      'Three opt-in trusted handoff journeys, each on its own fresh pair. The customer who asks for a person, whose continuation is genuinely unavailable once and whose retry queues the request and publishes the fixed sentence, then a fresh replay and an ordinary operator session; and the direct request whose audit write is unavailable once, its retry, a restart and the operator session. Each journey reads its request-only audit, the claim event that follows it and the persisted transfer back on its own connection. The third is the operator progression: one authorized verified case, the customer\'s request through the composition\'s own handoff port, then separately restarted authenticated operator sessions of the compiled `OperatorCaseService` — discovery, the claim at the version that discovery named, a fresh discovery-and-claim replay at the accepted current owner version, the release from a second restart, and a later observation — followed by the customer\'s typed terminal refusal, every step at its own instant and the same case read back between the steps on this driver\'s own connection.',
    remaining:
      'no shared-case race of a text and an explicit request, no transactional fault injection, and no empty, locked or foreign case matrix. The progression command adds no same-case overlap, no empty or locked case and no foreign case: it drives one case one step at a time and uses no control of that kind. It needs no new dependency for the operator path — the same compiled artifacts, one fresh pair and the installed SDK\'s admission — and it mounts no operator route, so mounted operator HTTP and a transactional outage stay owed.',
    commands: [
      {
        label: 'fixture read driver (text-triggered handoff)',
        argv: [READ_DRIVER, '--text-first'],
        dsn: { DATABASE_URL: 'app', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'ledger' },
        consumer: 'offline',
        assistant: true,
      },
      {
        label: 'fixture read driver (explicit handoff)',
        argv: [READ_DRIVER, '--explicit-first'],
        dsn: { DATABASE_URL: 'app-2', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'ledger-2' },
        consumer: 'offline',
        assistant: true,
      },
      {
        label: 'fixture read driver (operator progression: discovery, claim, release and the terminal refusal)',
        argv: [READ_DRIVER, '--operator-progression'],
        dsn: { DATABASE_URL: 'app-3', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'ledger-3' },
        consumer: 'offline',
      },
    ],
  },
  {
    name: 'retention',
    status: 'partial',
    scope:
      'Four ordinary retention journeys — one app-only pre-case command and three commands on a migrated application database with a provider ledger of their own, seven stores in all. One pre-case admission across its two deadlines: at 24 hours the ordinary maintenance pass spends the witnessed replay material, clears the checkpoint pointer and releases the turn while the spent identity, decision, disposition and scoped reference survive and the retry answers 409 replay_unavailable; a second pass writes nothing; at 30 days the conversation is retired once, its State, page and retry answer 404, the spent start key cannot recreate it and every row stays. And one never-contacted prepared issuance — generation 0, no contacting, activation, prompt or terminal instant — across its own deadline: the same ordinary cadence terminates exactly that intent with one opaque withdrawal, releases the occupied turn and then spends the admission (witness material and checkpoint pointer cleared, the checkpoint row and that decision’s intake fingerprints deleted), the compiled attached read answers the terminal state the database implies — `expired` from the conversation’s own terminal issuance, never still `issuing` — one genuinely fresh valid `M` on the same credential answers 409 verification_unavailable with exactly one owned refusal audit and nothing admitted, issued, held or spent beside it, a further fresh process at the same instant finds no candidate and writes nothing, and the provider’s own ledger holds no invocation and no acceptance for that tenant. The read driver adds two lanes on fresh pairs of their own. On `bound-app`/`bound-ledger`, 130 pre-case admissions share one 24-hour deadline and one bound: one ordinary retention tick spends exactly the compiled 128, a fresh child spends the two the bound did not reach, a third finds no candidate and writes nothing, every admission keeps its caller and server identity, decision, order and two instants with its turn gone and its start row unmoved, and the provider’s ledger holds no row in any of its four tenant-scoped record sets, read whole before and after and equal. On `held-app`/`held-ledger`, one conversation whose first send is admitted five minutes before its 30-day deadline is issued, verified and completed and holds one occupied turn and one queued continuation; a size-one page’s cursor walks its second member, the unchanged cursor answers 404 at the cutoff while the retirement column is still null, one maintenance pass then stamps the retirement, spends the receipt, releases the turn and retires that continuation on its own owner and queue instant, and a fresh child’s retry is refused 404 with nothing moved, while the provider’s four tenant-scoped record sets hold the same one row each before and after, bound to that conversation’s own verification, issue key and reservation.',
    remaining:
      'no cleanup raced with a retry or a send, no `contacting`, no stale cursor or alias after retirement, and no mounted retention command: the group runs no compiled listener and no route of its own. An issued, still unverified challenge carried into its conversation’s own cutoff — the active hold this group does not list — is measured by one opt-in lane of the read driver that stands alone as the `retention-active-hold` subset: it begins from the held lane’s ordinary setup, states the hold at a cutoff the challenge’s own prepared deadline coincides with, runs one compiled tick directly there — no challenge-expiry pass before it — and one repeat at the same clock, and claims nothing here, so no command, slot or standing of this group changes. No overlapping pass either — each lane runs one child at a time and holds the rows against it, and the held lane’s later pass at the same clock is a repeat in a fresh process, so no lane here measures concurrency.',
    commands: [
      {
        label: 'retention driver (pre-case admission)',
        argv: [RETENTION_DRIVER],
        dsn: { DATABASE_URL: 'app' },
      },
      {
        label: 'retention driver (prepared issuance at its deadline)',
        argv: [RETENTION_PREPARED_DRIVER],
        dsn: { DATABASE_URL: 'prepared-app', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'prepared-ledger' },
      },
      {
        label: 'fixture read driver (bounded disposal: 130 due admissions and the 128-candidate bound)',
        argv: [READ_DRIVER, '--retention-bound'],
        dsn: { DATABASE_URL: 'bound-app', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'bound-ledger' },
        consumer: 'offline',
      },
      {
        label: 'fixture read driver (held continuation and cursor across the retirement cutoff)',
        argv: [READ_DRIVER, '--retention-held'],
        dsn: { DATABASE_URL: 'held-app', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'held-ledger' },
        consumer: 'offline',
      },
    ],
  },
  {
    name: 'parser-and-contract',
    status: 'partial',
    scope:
      'The compiled listener over ordinary curl and the installed SDK on its own fresh pair, every answer compared with the installed package\'s own OpenAPI artifact — proved byte for byte the checked-in candidate before it is read — for statuses, request ids, no-store, the start Location, bodyless refusals, media, shape, credential, scope, cursor-mismatch and absent-conversation refusals, plus a read-only database observation. The same listener also holds the transport bound that contract declares, on the ordinary transport: the exact `{}` start DTO, padded with legal JSON whitespace, streamed as ordinary HTTP chunks under the already established start key at exactly 65,536 wire bytes is the normal identical replay, and the same well-formed body at 65,537 is the declared `413 payload_too_large` refusal held against the installed artifact — neither moving an admission counter nor adding a conversation. The declared bound is one rule over two routes, so the opt-in slice holds the same boundary a second time on the concrete Send operation, which is a separate and fully authorized request rather than the start: the journey\'s own accepted message — its exact caller message id and text as the route\'s `SendMessageRequest` — padded with legal JSON whitespace and streamed in ordinary chunks at exactly 65,536 wire bytes is the identical `202` receipt it already holds, on that message\'s own conversation, message id and accepted instant, and the same well-formed body at 65,537 is the same declared `413`; the two answers carry their own canonical request ids, no `Retry-After` and no challenge, neither request records an intake block of any rule on that case nor moves the tenant\'s decision groups, the admission and visibility counters, the tenant\'s conversations, the receipt, the turn or a transcript member, and the receipt is read back on the driver\'s own connection rather than taken from the answer. That one declared bound is then held a second time on the same accepted receipt through the client\'s other ordinary framing: the same two entity widths, each a single request whose entity is those same bytes and whose `Content-Length` is the length those bytes actually have, measured by the trusted local helper from the entity it was handed with no framing header supplied by any case, so 65,536 entity bytes answer the identical `202` receipt with its own conversation, message id and accepted instant and 65,537 answer the same declared `413 payload_too_large`, both with `no-store`, a canonical request id and no two answers of either framing sharing one, and neither recording an intake block of any rule on that case nor moving the tenant\'s decision groups, the admission and visibility counters, the tenant\'s conversations, the receipt, the turn or a transcript member. The two cases are two framings of that one declared bound and neither asserts anything the other does not, so neither is a full group or a wider gate. The mounted pre-activation lane on its own fresh application and provider pair: the trusted seed’s own start, accept and prepare children at one recent anchor, the runtime’s own expiry of that never-claimed intent through the compiled listener’s cadence with no provider contact, the exact old `M`’s `202` recovery precedence, the terminal compiled State (`expired`, no `H` and no `S`) and two fresh distinct valid `M`s — one over the installed SDK and one over `curl` — each answering the route-validated `409 verification_unavailable` with its declared headers and one owned audit of its own, all held against the same installed artifact. Separately, the deterministic packaging resolution of that artifact — a matching install, a missing artifact, a mismatched artifact, an escaped entry or artifact and a missing candidate, each with its own fixed refusal — as one target-specific unit command that needs no database, service, network or `npm`. Separately again, the one response matcher both mounted drivers hold their bodies against: benign in-memory unit cases for declared JSON type membership (nullable unions, integers, numbers, booleans, arrays distinct from objects), `enum`/`const` on `null` included, required names and closure, `pattern`/`minLength`/`maxLength`, `$ref`/`allOf` intersections, `anyOf` alternatives and one composed operation-local error envelope, plus the same matcher against this installation\'s own `v1.yaml` for `Page.nextCursor` and `State.challenge`, `retrySubmissionId` and `handoff` at their legitimate null and non-null answers and at a wrong scalar or array, an empty cursor, a malformed object, an invalid enum and a missing required property. That unit needs the same installation and interpreter as the lanes above, and no database, service or network. Separately, the same driver\'s ordered refusals on the conversation it already owns: no credential and a live credential without the route\'s scope, each carrying the same malformed entity, are held against the installed artifact\'s own `401` — the bare `Bearer` challenge and no `Retry-After` — and `403` — no challenge and no `Retry-After` — declarations, the tenant\'s refusal audit is counted before and after to show none of that traffic reached it, and each of the two owned shape refusals that follow — a malformed entity on the write route and `{}` on the bodyless read with no media type — answers its declared `400`, is counted as exactly one intake block of the shape rule over the scoped count taken immediately before it, and leaves the admission, visibility and tenant-wide conversation counters as they were, read again after each of the two requests. Opt-in with `--parser-contract`, which `run.mjs` passes and no environment variable selects, that same driver then runs one compact parser-and-contract-only block after the proved SDK journey, on the conversation, issued `H`, original `S`, `M` and `K` the journey already owns: nine answers over the eight operations, each a small harmless body the parser refuses before any service — the eight plain authorized shape refusals (`[]` on the start under the established `K`, `null` on the handoff, a send naming no text, a proof on the legitimate `H`/`S` whose `code` is not a string, `{}` on the exact receipt and proof retries, `{}` on the bodyless read and `limit=101` on the owned page), each its declared `400 invalid_request`, plus one media discriminator ahead of its JSON twin: the same missing-field send entity declared `text/plain` is that route\'s own `415 unsupported_media_type`, and that same entity as `application/json` is the `400` — every answer with a canonical request id no other answer of the block carried, `no-store`, no `Retry-After` and no challenge, each counted as exactly one intake block over the scoped audit read immediately before it on the scope it owns: the case-less start over the blocks recorded before any case existed, the other eight over this conversation\'s exact owned case, the `415` on the encoding rule the media stage declares and the eight `400`s on the shape rule with the other rule\'s count unmoved; its admission and visibility counters and the tenant\'s conversation count unchanged, and the receipt, turn, transcript, proof and case audit rows of the conversation compared whole before and after the block with its handoff rows, turns and transcript compared by the run\'s own observation; no dispatch is traced — a service call that never happened leaves nothing this driver can read — and the journey\'s own identical-key and exact bodyless retries stay the positive answers this block never repeats. And, separately again, an independent OpenAPI 3.1 lint of the contract by an operator-provisioned offline validator with operation parity against the operations the compiled client actually issues.',
    remaining:
      'no duplicate-credential lane, and the mounted lane is one terminal predecessor rather than positive and negative fixtures for all eight routes. The parser block is opt-in and claims the parser alone: nine answers over eight operations, with one media discriminator on that rule\'s own encoding, no combined or adversarial scenario, no fresh durable content, namespace or cursor case, no ordinary booking traffic, and no dispatch trace — a call that never happened leaves nothing this driver can read. The scoped refusal audit\'s own outage has no approved mounted control — nothing supported makes this fixture\'s real store deny a refusal append without DDL, a permission change, a bypass or a corrupted fixture, all excluded — so it is staged only on the compiled policy\'s injected ports, as a separate port fake in one non-mounted unit over one stable scoped fake writer and its own transaction: a trusted, harmless missing-field DTO needs no proof, the ordinary `400` records exactly one decision attributed to that request\'s own reference, the bounded `503 temporarily_unavailable` with `Retry-After` and a closed envelope answers both when the writer cannot record and when its transaction throws while recording nothing and dispatching no admission, and on the same policy and inputs with one fresh request id the restored request records exactly that request\'s one decision. What this fixture\'s real store does under a denied append therefore stays unproven here, and the independent SQL reading of the refusal audit and of admission is made only on ordinary mounted responses. The independent lint stays the operator’s: when its offline interpreter and tooling directory are absent the unit names the exact missing variable and claims no lint result. The flag-off process and the two ordinary startup refusals that the same driver also makes are claimed by the ordinary `bootstrap` subset, not here.',
    commands: [
      {
        label: 'HTTP fixture driver (wire, contract and the opt-in parser block)',
        argv: [HTTP_DRIVER, '--parser-contract'],
        dsn: { DATABASE_URL: 'app', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'ledger' },
        consumer: 'http',
        python: true,
        passthrough: HTTP_PASSTHROUGH,
      },
      {
        label: 'mounted pre-activation terminal recovery over the compiled listener',
        argv: [PREPARED_RECOVERY_DRIVER],
        dsn: { DATABASE_URL: 'prepared-app', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'prepared-ledger' },
        consumer: 'http',
        python: true,
        passthrough: PREPARED_PASSTHROUGH,
      },
      {
        label: 'installed-artifact parity and missing or mismatched cases',
        argv: ['--test', PARITY_TEST],
      },
      {
        label: 'shared response matcher and installed-artifact schema units',
        argv: ['--test', MATCHER_TEST],
        consumer: 'http',
        python: true,
      },
      {
        label: 'scoped refusal audit outage on the compiled policy\'s injected ports (not mounted)',
        argv: ['--test', REFUSAL_AUDIT_TEST],
      },
      {
        label: 'independent OpenAPI 3.1 lint and operation parity',
        argv: ['bash', OPENAPI_LINT],
        lint: true,
        passthrough: ['CONVERSATIONS_OPENAPI_LINT_NODE'],
      },
    ],
  },
  {
    name: 'offline-consumer',
    status: 'partial',
    scope:
      'The packed tarball installed offline into a fresh project outside the repository, its strict TypeScript consumer compiled against the installed declarations, all eight methods imported and actually invoked, the archive contents and manifest asserted, the same executable quickstart driven from that installation against one trusted deterministic loopback responder of its own — a normally accepted send whose usual answer is lost, one legitimate typed 429 with Retry-After on the bodyless retry, and a fresh resume that repeats only that bodyless retry and finishes the ordinary read; and a lost trusted proof answer resumed with the bodyless proof retry and no code presented again — each with its counted requests, exact pauses and exits, the same C and M, a private 0600 journal and no text, code, token or subject in any output; and, when a protected input file is named, the packaged quickstart state/resume exits against an operator-provisioned loopback fixture. Separately, the same installation mounted: the compiled listener and its own fresh application and provider pair, a fixed trusted loopback response observer between that binary and that listener, the listener\'s own committed start, send and proof answers genuinely discarded, the identical start key and both bodyless retries used as the only recovery, one backend-generated typed 429 with Retry-After on an ordinary retry at a real budget ceiling, a bounded wait for the next window and a fresh resume that finishes, and a third journey whose one normal send is held at the relay without being forwarded until the quickstart\'s own 60-second budget aborts it, then the saved M\'s ordinary bodyless resume answered the definitive 409 intake_not_committed with its committed negative tombstone under the same K and C, the contract\'s own fresh-input requirement and one further fresh message under a new client message id, with the exact same identifiers, the application\'s own rows and the provider\'s pre-dedup entry counts beside its realised effects as independent evidence. A second command of that same installation is the ordinary terminal repeat on a fresh pair of its own: one journey with nothing dropped, held or throttled — exit 0 on the conversation, its accepted receipt, the verified verdict and the page — the transcript ordered as the receipt-linked inbound, the one issued prompt and the one model reply that a CaseMessage join proves answers that receipt\'s own message, and then two fresh closed-stdin resumes that read only State and the page for that C, both bodyless and answered 200, the page each of those three reads returned compared member by member \u2014 the exact id and role, in order \u2014 with the ordered scoped visibility rows read separately, so the journey\'s page is exactly its own two or three row prefix of them at the length the binary printed and each resume\'s page is all of them, leaving the journal\'s own bytes, the rows and the provider\'s totals exactly as they stood, and that lane\'s one retained observation file created exclusively at mode 0600 with anything already at its fixed path \u2014 a file, a directory or a broken symlink, checked without following the entry \u2014 refused as a precondition before anything starts. Every child of those journeys — each quickstart process from its first chunk until both of its streams have closed, the compiled provisioner, the compiled listener and the assistant — is captured as it streams: decoded with a streaming UTF-8 decoder, scanned chunk by chunk on its own stream with a bounded overlap for a value split across chunks and one boolean per stream per value, with only a bounded tail retained for the fixed output lines a legitimate assertion reads, and with a failure reported as a static stage, an exit status and a bounded count rather than as anything a child printed. Separately, the capture itself as one in-memory unit of harmless synthetic markers: one split across a chunk boundary, one older than the retained tail, one divided between the two distinct streams and found in neither, a multi-byte character split across chunks and two clean drains. Separately again, the two helpers that comparison and that artifact rest on, as one in-memory unit: a two-member answer accepted as the prefix it is and the full membership accepted whole, a different order, a repeated member, a missing one, a right id under the wrong role and two look-alike objects that are not members each rejected, a malformed member, a foreign body and an entity past the relay\'s byte bound refused whole, an id the contract spells in uppercase kept exactly as it arrived, no field of the page but the id and the role retained, and an occupied artifact path refused for every kind of entry while the exclusive create leaves an existing one byte for byte as it was and no second create ever overwrites.',
    remaining:
      'the first two commands read this file\'s own scripted peer rather than a committing service, the mounted mode covers three ordinary journeys over one disposable pair and not the operator-provisioned `--cli` stage, which stays opt-in so an unrun CLI is never evidence that it passed, the terminal repeat allows the page its one journey read to be its own two or three row prefix and corroborates both that length and the ids and roles it returned against the durable order, so it claims only those returned members and no particular instant at which the reply committed, and no dropped final reply, and the broader group stays owed.',
    commands: [
      { label: 'offline consumer helper', external: 'offline-consumer' },
      { label: 'installed quickstart over a synthetic loopback responder', argv: ['--test', CLI_JOURNEY_TEST], consumer: 'offline' },
      {
        label: 'mounted CLI mode over the compiled listener and a response observer',
        argv: [MOUNTED_CLI_DRIVER, '--mounted-cli'],
        dsn: { DATABASE_URL: 'mounted-cli-app', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'mounted-cli-ledger' },
        consumer: 'offline',
        python: true,
        passthrough: MOUNTED_CLI_PASSTHROUGH,
      },
      {
        label: 'mounted CLI terminal repeat and its two closed-stdin read resumes',
        argv: [MOUNTED_CLI_DRIVER, '--mounted-cli-terminal'],
        dsn: { DATABASE_URL: 'terminal-cli-app', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'terminal-cli-ledger' },
        consumer: 'offline',
        python: true,
        passthrough: MOUNTED_CLI_RETAINED_PASSTHROUGH,
      },
      {
        // In memory only: harmless synthetic markers, no database, service, installation or network.
        label: 'bounded per-stream child capture units',
        argv: ['--test', CHILD_CAPTURE_TEST],
      },
      {
        // In memory and one temporary directory: synthetic page members and one artifact path, no
        // database, service, installation or network.
        label: 'terminal page membership and exclusive artifact units',
        argv: ['--test', TERMINAL_EVIDENCE_TEST],
      },
    ],
  },
];

/**
 * The ordinary local subsets this tree can run deliberately, each with the scope it does and does
 * not cover. A subset is never a group: its own pass says nothing about a mandatory group.
 */
const SUBSETS = [
  {
    name: 'bootstrap',
    status: 'subset',
    scope:
      "The supported startup and disabled-fixture journeys that the standard HTTP fixture driver already runs, and nothing of the paused group: the compiled process with the fixture flag off, where `GET /health` answers, `POST /v1/conversations` is not a route at all and the ordinary guard-settings publication succeeds; the offline provisioning entry that writes its private manifest and prints no secret; the two ordinary startup refusals that exit nonzero with one fixed sentence naming their stage; and the flag-on readiness line reporting the revision in force. This subset contains no stopped check: the interrupted session-namespace and cross-owner adversarial verification steps are not in this driver, are not selected here and are never invoked, so the paused `scope-and-bootstrap` group keeps its own standing whatever this lane reports.",
    commands: [
      {
        label: 'HTTP fixture driver (startup and disabled fixture journeys)',
        argv: [HTTP_DRIVER],
        dsn: { DATABASE_URL: 'app', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'ledger' },
        consumer: 'http',
        python: true,
        passthrough: HTTP_PASSTHROUGH,
      },
    ],
  },
  {
    name: 'extra-lanes',
    status: 'subset',
    scope:
      "The HTTP driver's opt-in ordinary negative lane over both curl and the installed SDK: three wrong answers and then a locked challenge, a fresh send refused with no receipt, and retries of a message that was never sent. It needs four explicitly provisioned databases of its own — a fresh migrated application database and an initialized provider ledger for the base journey, plus a second initialized pair for the lane — and none may be a group's.",
    commands: [
      {
        label: 'HTTP fixture driver (opt-in negative lane)',
        argv: [HTTP_DRIVER],
        dsn: {
          DATABASE_URL: 'app',
          CONVERSATIONS_FIXTURE_LEDGER_DSN: 'ledger',
          CONVERSATIONS_HTTP_EXTRA_APPLICATION_DSN: 'extra-app',
          CONVERSATIONS_HTTP_EXTRA_LEDGER_DSN: 'extra-ledger',
        },
        consumer: 'http',
        python: true,
        passthrough: HTTP_PASSTHROUGH,
      },
    ],
  },
  {
    name: 'fresh-sdk',
    status: 'subset',
    scope:
      'Produce and validate the external consumer itself: `npm pack` of `@teekirol/conversations` and the checked-in offline helper, in a scratch directory outside the repository. It prints the tarball digest and the consumer directory the other units reuse. With CONVERSATIONS_ACCEPTANCE_CLI_INPUT it also runs the packaged quickstart against the loopback fixture named by TEEKIROL_URL, TEEKIROL_TOKEN and TEEKIROL_SUBJECT.',
    commands: [{ label: 'offline consumer helper', external: 'offline-consumer' }],
  },
  {
    name: 'pages',
    status: 'subset',
    scope:
      "The read driver's guarded pagination fixtures alone, on their own pair: the size-one walk, the continuation bound to its captured high-water mark, the inherited limit and the cursor expiry refusal. It claims the pagination half only and nothing about the projection group.",
    commands: [
      {
        label: 'fixture read driver (pages)',
        argv: [READ_DRIVER],
        dsn: { DATABASE_URL: 'app', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'ledger' },
        consumer: 'offline',
      },
    ],
  },
  {
    name: 'prepared-recovery',
    status: 'subset',
    scope:
      "The mounted pre-activation terminal lane on its own freshly provisioned application and provider pair: the same single command `parser-and-contract` lists — the trusted seed’s start, accept and prepare children at one recent anchor, the runtime’s own expiry of the never-claimed intent through the compiled listener’s cadence with no provider contact, the exact old `M`’s `202` recovery precedence, the terminal compiled State (`expired`, no `H` and no `S`) and two fresh distinct valid `M`s over the installed SDK and over `curl`, each refused with the artifact’s own `409 verification_unavailable`, its declared headers and one owned audit. It is an opt-in select path for that one command: it changes no group’s standing and claims nothing of `parser-and-contract`’s chunked boundary, duplicate-credential lane or scoped-audit outage.",
    commands: [
      {
        label: 'mounted pre-activation terminal recovery over the compiled listener',
        argv: [PREPARED_RECOVERY_DRIVER],
        dsn: { DATABASE_URL: 'app', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'ledger' },
        consumer: 'http',
        python: true,
        passthrough: PREPARED_PASSTHROUGH,
      },
    ],
  },
  {
    name: 'mounted-cli-operator',
    status: 'subset',
    scope:
      "The mounted operator progression of one installed CLI journal, on its own freshly provisioned application and provider pair: `http-mounted-cli-acceptance.mjs --mounted-cli-operator` composes the ordinary fixture (flag-off health and the Guardrails publication, offline provisioning from a private manifest, the deterministic assistant, the flag-on readiness line) and then gives the installed binary the literal listener origin — no observer, no injected fault, no held or dropped answer and no injected budget row — so one `--state` journey sends this composition's own proved adviser request with its code and leaves a read-phase journal `0600` of exactly `origin`, `phase`, `k`, `c` and `m` whose case carries one `requested` transfer and the one request-only `handoff_started` audit, whose actor is the verified subject of that case's verdict record. A fresh closed-stdin `--resume` exits 0 on `handoff requested`; the ordinary authenticated operator queue names that case as that same transfer at claim version 1 and one ordinary `POST …/claim` answers 200; the protected public State reports the transfer `accepted`; a further closed-stdin `--resume` exits 0 on `handoff accepted`; one ordinary case detail names version 2 and one ordinary `POST …/release` answers 200; the public State reports the transfer `completed`; and the same journal resumed with stdin closed exits 2 on `status assisted-recovery-required` with the closed-adviser diagnostic. Each phase is read on the driver's own connections, scoped to this tenant, this conversation and this message: one accepted receipt for that `M`, one challenge scope, one `verified` verdict on one counted `matched` slot, one completed completion and continuation, the receipt-linked inbound beside its issued prompt and its model reply with the reply link a `CaseMessage` join proves, no occupied turn, proposal, operation or second transfer, the ownership move automation 1 → operator 2 → automation 3 over that one transfer with its acceptance and completion in order, the claim's two linked same-actor `handoff_started` appends (transactional beside its version supplement) and the release's one linked transactional `handoff_completed` beside its legitimate same-actor version supplement with a null transfer id, and the provider's four record sets as one entry and one realised effect each, bound to that issue and that reservation. The queue entry, the claim and the detail are compared with those rows — the same case, the same transfer id, the authenticated operator as the returned owner, `isYours` and an `accepted` transfer — and each resume is compared with the snapshot before it: the journal's bytes, private mode and fields, the durable rows and the provider totals, with the ordinary budgets those requests accrue outside that comparison. It selects one command of its own and changes no group's standing: `offline-consumer` keeps the terminal repeat it already runs, and no group requires this lane by default.",
    commands: [
      {
        label: 'mounted CLI operator progression (one journal from requested through claim, release and the closed read)',
        argv: [MOUNTED_CLI_DRIVER, '--mounted-cli-operator'],
        dsn: { DATABASE_URL: 'app', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'ledger' },
        consumer: 'offline',
        python: true,
        passthrough: MOUNTED_CLI_OPERATOR_PASSTHROUGH,
      },
    ],
  },
  {
    name: 'mounted-page-append',
    status: 'subset',
    scope:
      "The ordinary append boundary of one verified mounted transcript, on its own freshly provisioned application and provider pair: `http-fixture-acceptance.mjs --mounted-page-append` runs one authorized start, one predetermined factual message and one ordinary proof of its hosted State challenge, and reads the three members one admission, one issuance and one completion committed independently — the receipt-linked inbound, the issued prompt and the guarded reply — with the slot released, one scope, one verified verdict and one completion, and the provider's separate ledger holding one issue and one matched proof. Then the size-one first page of that order and the continuation it really issues, walked once as a baseline and kept as the exact token; one distinct follow-up message on the same verified conversation, whose committed inbound and guarded reply are the two rows appended after the original three, its receipt compared with the answer's own client message id, server message id and accepted instant, the durable admission and visibility counters at exactly 2/5, every original member, verdict and completion fact compared with the settled read together with the one scoped proof binding held as the same tuple from the settled read through the append and both walks, and both turns' stored `CaseMessage` reply targets read on the driver's own connection; the token issued before that commit resumed after it to its null end, answering exactly its original suffix and nothing appended; and a new first page with a genuine fresh walk delivering the whole appended order, after which the same counters read 2/5, the provider's counts are unchanged and the case holds zero handoff records at that final read, zero booking proposals and operations, and measured audits of exactly one `identity_verified` at its settled count with no `handoff_started` or `handoff_completed`. It claims one clean sequential append boundary and changes no group's standing: no overlapping commit, outage, fault control, malformed, foreign or stale cursor, late attachment or retry raced against a delayed original is measured.",
    commands: [
      {
        label: 'HTTP fixture driver (mounted page append)',
        argv: [HTTP_DRIVER, '--mounted-page-append'],
        // The mounted driver is handed the pair under the names its own mode reads, so the slot
        // variables below are this subset's and the two ordinary journey names are never claimed.
        dsn: {
          CONVERSATIONS_HTTP_PAGE_APPEND_APPLICATION_DSN: 'app',
          CONVERSATIONS_HTTP_PAGE_APPEND_LEDGER_DSN: 'ledger',
        },
        consumer: 'http',
        python: true,
        passthrough: HTTP_PASSTHROUGH,
      },
    ],
  },
  {
    name: 'proof-retry-deadline',
    status: 'subset',
    scope:
      "The compiled proof service port's one missing ordinary order, on its own fresh application and provider pair: `fixture-proof-acceptance.mjs --retry-deadline` admits one eligible customer message, drains it into one prepared intent and issues, activates and publishes the one legitimate challenge, then requires the tuple it settles to be the one live challenge of that admitted conversation and counts exactly one reservation through the driver's existing after-reservation seam — the numbered slot, its own opaque reservation and the derived submission it was counted for, read back on the driver's own connection against the intent that exact verification identity persisted and against the application's own proof scope read beside it, both compared with the challenge on its conversation, alias, verification identity and deadline and with each other on the issue key, the case and the admitted message, with this case holding no withholding yet, the occupied turn and the held link still standing, the provider's separate ledger at zero checks and zero results and the provider's separate issuance store at one entry and one acceptance of that same tuple. A fresh child then repeats that same exact tuple bodylessly at the challenge's immutable deadline with no maintenance pass in between — the ordering the pending and deadline-order lanes do not measure, because both let an ordinary pass expire the slot first: the answer is the approved public `409 verification_unavailable`, and that same retry commits the terminal settlement, the one reservation at ordinal one for the same derived submission, terminal `unknown`, with exactly one `expired` verdict at that cutoff under the same scope, exactly one case-scoped withholding and it the deterministic event of that verification identity and that derived submission at that cutoff with the closed terminal-`expired` details, the exact occupied turn and held link released, the intent terminal at the cutoff on the same issue key, verification and alias, no verified audit, completion, continuation or grant, no provider check entry or realized result, and the provider's one issuance entry and acceptance unchanged. One ordinary fresh maintenance process afterwards at that same instant finds nothing to expire and changes nothing, and one fresh valid exact bodyless repeat answers the same `409` and preserves every compared application fact, the same single case withholding and the provider's counts. It is the compiled service port and an ordering of ordinary processes, never mounted socket-timeout evidence, and it is wired only here: no group lists it and no group's standing moves.",
    commands: [
      {
        label: 'fixture proof driver (retry settles its counted slot at the deadline, before maintenance)',
        argv: [PROOF_DRIVER, '--retry-deadline'],
        dsn: {
          CONVERSATIONS_PROOF_RETRY_DEADLINE_DATABASE_URL: 'app',
          CONVERSATIONS_FIXTURE_LEDGER_DSN: 'ledger',
        },
        consumer: 'offline',
      },
    ],
  },
  {
    name: 'retention-active-hold',
    status: 'subset',
    scope:
      "The one retention case no lane of that group states: an issued, still unverified challenge at its conversation's own cutoff, on a fresh application and provider pair of its own. `fixture-read-acceptance.mjs --retention-active-hold` shares the held lane's ordinary setup — the trusted admission, one further owned conversation started at the anchor, its first guarded send admitted five minutes before the thirty-day deadline and its one challenge issued, activated and prompted four minutes before the cutoff, never proved — and then holds the point that lane proves past: the intent `active` with no terminal instant, the verification record still `pending` with no attempt used, no numbered slot, verdict or completion, the held link and the protected provider payload present, the exact accepted receipt still occupying the turn, no continuation, no withholding and no retirement yet, its one intended issuance naming that case, receipt, alias, verification and issue key with no proof scope of any kind — the legitimate pre-proof path this lane states writes none, so the count of this conversation's proof scopes is required to be zero before the pass, after it and after the repeat — and the conversation's deadline exactly the challenge's own prepared deadline — issuance is prepared as the earlier of that retirement and the receipt's recovery window, and the receipt is still strictly inside its own later window — so the shared terminal rule judges the tie and answers `expired` rather than `unavailable`. One ordinary compiled retention tick at that cutoff is then the whole observation, run directly there with no challenge-expiry pass before it: the intent terminal `expired` at the same instant, generation, alias, verification and issue key, exactly one case-scoped `verification_withheld` under the event id the compiled service derives for this challenge with its closed one-key `expired` detail and no actor or operation, the verification record `expired` at that instant with no attempt used and the `expired` failure reason, the hold and the protected payload gone, the receipt spent inside its own recovery deadline with witness, checkpoint pointer, checkpoint row and intake fingerprints gone and its decision, order and both identities kept, the exact turn released, the conversation retired at its own deadline with its members, origin and start row untouched, no continuation queued or published, and the provider's four tenant-scoped record sets unchanged at one issue entry and one acceptance. A fresh child at the same clock then changes no row and no provider record. It is the compiled service port, never a mounted route, and it is wired only here: no group lists it, so no group's standing moves and `retention` stays partial.",
    commands: [
      {
        label: 'fixture read driver (issued and unverified challenge at the conversation cutoff)',
        argv: [READ_DRIVER, '--retention-active-hold'],
        dsn: { DATABASE_URL: 'app', CONVERSATIONS_FIXTURE_LEDGER_DSN: 'ledger' },
        consumer: 'offline',
      },
    ],
  },
  {
    name: 'regression',
    status: 'subset',
    scope:
      "The repository's standard local regression, `node tests/acceptance/run.mjs --quiet`: the measurement and counting rules on synthetic data, with no database, no credentials and no network. It is opt-in here and says nothing about Conversations. A wider `pnpm verify` regression stays a separate operator command and is deliberately not started from this file.",
    commands: [{ label: 'local acceptance regression', argv: [LOCAL_REGRESSION, '--quiet'] }],
  },
];

// ------------------------------------------------------------------------------------ execution

/** Only the paths and locale a child needs; nothing of this process's own settings is inherited. */
const BASE_VARIABLES = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'SHELL', 'USER', 'LOGNAME'];

function baseEnv() {
  const env = {};
  for (const name of BASE_VARIABLES) {
    const value = process.env[name];
    if (typeof value === 'string' && value !== '') env[name] = value;
  }
  return env;
}

/** The absolute path of one executable on PATH, or `null` when it is not installed. */
function onPath(name) {
  const path = process.env.PATH ?? '';
  for (const entry of path.split(delimiter)) {
    if (entry === '') continue;
    const candidate = join(entry, name);
    try {
      if (!statSync(candidate).isFile()) continue;
    } catch {
      continue;
    }
    return candidate;
  }
  return null;
}

/** The milliseconds one command may take; a reviewer may raise or lower it explicitly. */
function commandTimeout() {
  const raw = process.env.CONVERSATIONS_ACCEPTANCE_TIMEOUT_MS?.trim() ?? '';
  if (raw === '') return 1_800_000;
  if (!/^\d{4,9}$/u.test(raw)) return null;
  return Number(raw);
}

/** A command line fit for a report: repository paths relative, the Node binary spelled `node`. */
function display(argv) {
  return argv
    .map((argument) => {
      if (argument === process.execPath) return 'node';
      if (!isAbsolute(argument)) return argument;
      const inside = relative(ROOT, argument);
      return inside.startsWith('..') || inside === '' ? argument : inside;
    })
    .join(' ');
}

/**
 * A unit's command line as the report spells it. A head that is neither `bash` nor an absolute script
 * is a Node child with its own flags — the target-specific `node --test <one file>` unit and nothing
 * else so far — so the line names `node` instead of starting with a bare flag.
 */
function displayCommand(command) {
  const head = command.argv[0];
  if (head === 'bash' || isAbsolute(head)) return display(command.argv);
  return `node ${display(command.argv)}`;
}

/**
 * The external consumer directory: the operator's, or one this run produces with the checked-in
 * helper. The directory has to be a real directory outside the repository, exactly as the drivers
 * require, because a workspace copy is not the package a partner installs.
 */
let consumer = null;

function outsideRepository(absolute) {
  return !`${absolute}${sep}`.startsWith(`${realpathSync(ROOT)}${sep}`);
}

/**
 * The standalone TypeScript compiler handed to the offline helper as `TSC`.
 *
 * `pnpm` — and so the root `test:conversations` script — prepends this workspace's
 * `node_modules/.bin` to `PATH`, where a bare `tsc` is the checkout's own compiler, which the
 * helper refuses by design. The runner therefore passes the compiler explicitly instead of leaving
 * the helper to that poisoned lookup: the operator's `TSC` when it is set, otherwise the first
 * `tsc` on `PATH` that resolves outside this checkout. Nothing is invented — when no compiler
 * outside the checkout exists, none is passed and the helper reports the missing precondition
 * itself, exactly as it documents. The helper keeps its own exclusion of workspace tooling.
 */
function standaloneTsc() {
  const named = process.env.TSC?.trim() ?? '';
  if (named !== '') return named;
  for (const entry of (process.env.PATH ?? '').split(delimiter)) {
    if (entry === '') continue;
    const candidate = join(entry, 'tsc');
    try {
      if (!statSync(candidate).isFile()) continue;
      const real = realpathSync(candidate);
      if (outsideRepository(real)) return real;
    } catch {
      continue;
    }
  }
  return null;
}

function packTarball() {
  const npm = onPath('npm');
  if (npm === null) return { ok: false, issue: 'npm was not found on PATH: packing the SDK needs `npm pack`.' };
  if (!existsSync(join(PACKAGE_DIR, 'package.json'))) {
    return { ok: false, issue: 'packages/conversations is missing from this checkout.' };
  }
  const destination = mkdtempSync(join(tmpdir(), 'teekirol-conversations-pack-'));
  const packed = spawnSync(npm, ['pack', '--pack-destination', destination], {
    cwd: PACKAGE_DIR,
    env: baseEnv(),
    encoding: 'utf8',
    timeout: commandTimeout() ?? 1_800_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  if (packed.status !== 0) {
    return { ok: false, issue: `\`npm pack\` failed (exit ${packed.status ?? 'timeout'}); run \`pnpm build\` first.` };
  }
  const archives = readdirSync(destination).filter((entry) => entry.endsWith('.tgz'));
  if (archives.length !== 1) {
    return { ok: false, issue: '`npm pack` did not leave exactly one tarball in its scratch directory.' };
  }
  return { ok: true, path: join(destination, archives[0]) };
}

/**
 * One run of the checked-in offline helper, on a freshly packed tarball.
 *
 * The helper owns everything the external install needs: the archive inspection, the offline
 * install outside the repository, the strict TypeScript consumer, all eight methods and, when a
 * protected input file is named, the packaged quickstart.
 */
function runOfflineHelper(cliInput) {
  const bash = onPath('bash');
  if (bash === null) return { state: 'precondition-missing', issue: 'bash was not found on PATH.' };
  if (!existsSync(OFFLINE_CONSUMER)) {
    return { state: 'precondition-missing', issue: 'the checked-in offline consumer helper is missing.' };
  }
  const pack = packTarball();
  if (!pack.ok) return { state: 'precondition-missing', issue: pack.issue };
  const argv = [OFFLINE_CONSUMER, '--keep-consumer-dir', pack.path];
  if (cliInput !== null) argv.push('--cli', cliInput);
  const env = baseEnv();
  const tsc = standaloneTsc();
  if (tsc !== null) env.TSC = tsc;
  for (const name of ['TEEKIROL_URL', 'TEEKIROL_TOKEN', 'TEEKIROL_SUBJECT']) {
    const value = process.env[name];
    if (typeof value === 'string' && value !== '') env[name] = value;
  }
  const run = spawnSync(bash, argv, {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: commandTimeout() ?? 1_800_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  const dir = /^CONVERSATIONS_OFFLINE_CONSUMER_DIR=(.+)$/mu.exec(output)?.[1]?.trim() ?? null;
  const state = run.status === 0 ? 'passed' : run.status === 2 ? 'precondition-missing' : 'failed';
  const issue =
    state === 'passed'
      ? undefined
      : run.status === null
        ? `the offline helper did not finish inside ${commandTimeout() ?? 1_800_000} ms`
        : state === 'precondition-missing'
          ? 'the offline helper reported a missing precondition (exit 2); its own line above names it'
          : `the offline helper exited ${run.status}`;
  return { state, issue, output, dir };
}

/** The one consumer directory this invocation reuses, produced on demand or named by the operator. */
function consumerDir() {
  if (consumer !== null) return consumer;
  const named = process.env.CONVERSATIONS_ACCEPTANCE_CONSUMER_DIR?.trim() ?? '';
  if (named !== '') {
    if (!isAbsolute(named) || !existsSync(named) || !statSync(named).isDirectory()) {
      consumer = { state: 'precondition-missing', issue: 'CONVERSATIONS_ACCEPTANCE_CONSUMER_DIR must be an existing absolute directory.' };
      return consumer;
    }
    const real = realpathSync(named);
    if (!outsideRepository(real)) {
      consumer = { state: 'precondition-missing', issue: 'CONVERSATIONS_ACCEPTANCE_CONSUMER_DIR must be outside the repository: the installed package is the evidence.' };
      return consumer;
    }
    consumer = { state: 'passed', dir: real };
    return consumer;
  }
  const produced = runOfflineHelper(null);
  if (produced.state !== 'passed' || produced.dir === null) {
    consumer = {
      state: produced.state,
      issue: produced.issue ?? 'the offline helper did not report the consumer directory it installed.',
      output: produced.output,
    };
    return consumer;
  }
  if (!outsideRepository(realpathSync(produced.dir))) {
    consumer = { state: 'precondition-missing', issue: 'the helper installed the package inside the repository.' };
    return consumer;
  }
  consumer = { state: 'passed', dir: realpathSync(produced.dir) };
  return consumer;
}

/** Every database this invocation has already used, so no two units can share one store. */
const usedStores = new Map();

/**
 * One command, with the environment it documents and nothing else.
 *
 * The slot arithmetic is checked before a child is ever spawned, twice over: the slots of this one
 * command must name distinct databases, and none of them may be a database another selected unit has
 * already claimed. Both comparisons use the canonical store identity, so one database spelled
 * `localhost` here and `127.0.0.1` there is one collision rather than two free slots. A refusal
 * names the variables at fault, never a value.
 *
 * Returns the bounded result the report needs: a state, a line and, when a check refused, the
 * variable it names. A DSN value never leaves this function.
 */
function runCommand(unitName, command, quiet) {
  const env = baseEnv();
  const checked = [];

  for (const [variable, slot] of Object.entries(command.dsn ?? {})) {
    const name = slotVariable(unitName, slot);
    const declared = checked.find((earlier) => earlier.name === name);
    if (declared !== undefined) {
      return {
        state: 'precondition-missing',
        issue: `${variable} and ${declared.variable} declare the same slot: one slot variable names one database.`,
        variable: name,
      };
    }
    const result = checkDsn(name, process.env[name] ?? '');
    if (!result.ok) return { state: 'precondition-missing', issue: result.issue, variable: name };
    env[variable] = result.url;
    checked.push({ variable, name, store: result.store });
  }

  for (let position = 0; position < checked.length; position += 1) {
    const entry = checked[position];
    const twin = checked.slice(0, position).find((earlier) => earlier.store === entry.store);
    if (twin !== undefined) {
      return {
        state: 'precondition-missing',
        issue: `${entry.name} and ${twin.name} name the same database in this one command: an application store and a provider ledger are separate databases.`,
        variable: entry.name,
      };
    }
    const owner = usedStores.get(entry.store);
    if (owner !== undefined) {
      return {
        state: 'precondition-missing',
        issue: `${entry.name} names a database ${owner} already used: each unit needs its own fresh pair in one invocation.`,
        variable: entry.name,
      };
    }
  }
  for (const entry of checked) usedStores.set(entry.store, unitName);

  if (command.consumer !== undefined) {
    const shipped = consumerDir();
    if (shipped.state !== 'passed') {
      return { state: shipped.state, issue: shipped.issue, output: shipped.output };
    }
    env[command.consumer === 'http' ? 'CONVERSATIONS_HTTP_CONSUMER_DIR' : 'CONVERSATIONS_OFFLINE_CONSUMER_DIR'] =
      shipped.dir;
  }

  if (command.python === true) {
    const python = process.env.CONVERSATIONS_HTTP_PYTHON?.trim() ?? '';
    if (python === '') {
      return {
        state: 'precondition-missing',
        issue: 'CONVERSATIONS_HTTP_PYTHON is required: the assistant and the contract reader are one interpreter.',
        variable: 'CONVERSATIONS_HTTP_PYTHON',
      };
    }
    if (!isAbsolute(python) || !existsSync(python)) {
      return {
        state: 'precondition-missing',
        issue: 'CONVERSATIONS_HTTP_PYTHON must be an existing absolute interpreter path.',
        variable: 'CONVERSATIONS_HTTP_PYTHON',
      };
    }
    env.CONVERSATIONS_HTTP_PYTHON = python;
  }

  if (command.lint === true) {
    const python = process.env.CONVERSATIONS_OPENAPI_LINT_PYTHON?.trim() ?? '';
    if (python === '') {
      return {
        state: 'precondition-missing',
        issue: 'CONVERSATIONS_OPENAPI_LINT_PYTHON is not available: the independent lint needs an offline interpreter of the operator\'s, not this repository\'s own reader.',
        variable: 'CONVERSATIONS_OPENAPI_LINT_PYTHON',
      };
    }
    if (!isAbsolute(python) || !existsSync(python)) {
      return {
        state: 'precondition-missing',
        issue: 'CONVERSATIONS_OPENAPI_LINT_PYTHON must be an existing absolute interpreter path.',
        variable: 'CONVERSATIONS_OPENAPI_LINT_PYTHON',
      };
    }
    const tooling = process.env.CONVERSATIONS_OPENAPI_LINT_PYTHONPATH?.trim() ?? '';
    if (tooling === '') {
      return {
        state: 'precondition-missing',
        issue: 'CONVERSATIONS_OPENAPI_LINT_PYTHONPATH is not available: the independent lint needs the offline directory that provides openapi_spec_validator and yaml.',
        variable: 'CONVERSATIONS_OPENAPI_LINT_PYTHONPATH',
      };
    }
    if (!isAbsolute(tooling)) {
      return {
        state: 'precondition-missing',
        issue: 'CONVERSATIONS_OPENAPI_LINT_PYTHONPATH must be an absolute directory path.',
        variable: 'CONVERSATIONS_OPENAPI_LINT_PYTHONPATH',
      };
    }
    env.CONVERSATIONS_OPENAPI_LINT_PYTHON = python;
    env.CONVERSATIONS_OPENAPI_LINT_PYTHONPATH = tooling;
  }

  if (command.assistant === true) {
    // The two handoff-queue journeys draft through the trusted deterministic loopback assistant the
    // operator is already running. Nothing is started, waited for, probed or defaulted here: the
    // pair is forwarded to exactly these commands, and the bearer is never printed, echoed in a
    // report line or written anywhere — a refusal names the variable, never its value.
    const port = process.env.CONVERSATIONS_LOCAL_ASSISTANT_PORT?.trim() ?? '';
    if (!/^\d{2,5}$/u.test(port) || Number(port) < 1 || Number(port) > 65535) {
      return {
        state: 'precondition-missing',
        issue:
          'CONVERSATIONS_LOCAL_ASSISTANT_PORT is required: the handoff journeys draft through the trusted deterministic loopback assistant the operator already runs.',
        variable: 'CONVERSATIONS_LOCAL_ASSISTANT_PORT',
      };
    }
    const token = process.env.CONVERSATIONS_LOCAL_ASSISTANT_TOKEN?.trim() ?? '';
    if (!/^[A-Za-z0-9._~+-]{16,200}$/u.test(token)) {
      return {
        state: 'precondition-missing',
        issue:
          'CONVERSATIONS_LOCAL_ASSISTANT_TOKEN is required: it is the synthetic bearer that assistant was started with.',
        variable: 'CONVERSATIONS_LOCAL_ASSISTANT_TOKEN',
      };
    }
    env.CONVERSATIONS_LOCAL_ASSISTANT_PORT = `${Number(port)}`;
    env.CONVERSATIONS_LOCAL_ASSISTANT_TOKEN = token;
  }

  for (const name of command.requires ?? []) {
    // A required input is not optional and not defaulted: the path is passed explicitly, the driver
    // refuses the lane without it, and this refusal names the variable rather than any value.
    const value = process.env[name]?.trim() ?? '';
    if (value === '') {
      return {
        state: 'precondition-missing',
        issue: `${name} is required by this command and was not set.`,
        variable: name,
      };
    }
    if (!isAbsolute(value) || !existsSync(value)) {
      return {
        state: 'precondition-missing',
        issue: `${name} must be an absolute path that exists.`,
        variable: name,
      };
    }
    env[name] = value;
  }

  for (const name of command.passthrough ?? []) {
    const value = process.env[name];
    if (typeof value === 'string' && value.trim() !== '') env[name] = value.trim();
  }

  const [head, ...rest] = command.argv;
  const tool = head === 'bash' ? onPath('bash') : process.execPath;
  if (tool === null) return { state: 'precondition-missing', issue: 'bash was not found on PATH.' };
  const args = head === 'bash' ? rest : command.argv;

  if (!quiet) process.stdout.write(`\n$ ${display([head === 'bash' ? tool : 'node', ...args])}\n`);
  const run = spawnSync(tool, args, {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: commandTimeout() ?? 1_800_000,
    maxBuffer: 32 * 1024 * 1024,
  });
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`;
  if (output !== '') process.stdout.write(output.endsWith('\n') ? output : `${output}\n`);
  if (run.status === 0) return { state: 'passed' };
  if (run.status === 2) {
    return { state: 'precondition-missing', issue: 'the command reported a missing precondition (exit 2)', output };
  }
  if (run.status === null) {
    return { state: 'failed', issue: `the command did not finish inside ${commandTimeout() ?? 1_800_000} ms`, output };
  }
  return { state: 'failed', issue: `the command exited ${run.status}`, output };
}

/**
 * The offline-consumer external lane, run as one unit instead of as a prerequisite.
 *
 * The command line is printed before anything is packed: the tarball does not exist yet, and its
 * scratch path is this run's own business rather than a report line.
 */
function runExternalUnit(quiet) {
  const cliInput = process.env.CONVERSATIONS_ACCEPTANCE_CLI_INPUT?.trim() ?? '';
  if (!quiet) {
    const helper = relative(ROOT, OFFLINE_CONSUMER);
    const cli = cliInput === '' ? '' : ' --cli <protected input file>';
    process.stdout.write(`\n$ bash ${helper} --keep-consumer-dir <freshly packed tarball>${cli}\n`);
  }
  const result = runOfflineHelper(cliInput === '' ? null : cliInput);
  if (result.output !== undefined && result.output !== '') {
    process.stdout.write(result.output.endsWith('\n') ? result.output : `${result.output}\n`);
  }
  // One helper run per invocation: the installation this unit just proved — or the verdict it
  // refused with — is what the group's other command reuses, so nothing packs or installs twice.
  // A directory the operator named is theirs and is never replaced by this unit's own verdict.
  const named = process.env.CONVERSATIONS_ACCEPTANCE_CONSUMER_DIR?.trim() ?? '';
  if (consumer === null && named === '') {
    if (result.state === 'passed' && result.dir !== null) {
      const real = realpathSync(result.dir);
      consumer = outsideRepository(real)
        ? { state: 'passed', dir: real }
        : { state: 'precondition-missing', issue: 'the helper installed the package inside the repository.' };
    } else {
      consumer = {
        state: result.state,
        issue:
          result.state === 'precondition-missing'
            ? 'the installation this command reuses is not available: the offline consumer helper of this selection reported a missing precondition.'
            : 'the installation this command reuses is not available: the offline consumer helper of this selection did not pass.',
        output: result.output,
      };
    }
  }
  return result;
}

// -------------------------------------------------------------------------------------- reporting

const STATE_LABEL = {
  passed: 'PASSED',
  failed: 'FAILED',
  'precondition-missing': 'NOT RUN (missing precondition)',
};

/**
 * The five standings a unit can report, kept distinct on purpose: only `FULL` is a group pass, a
 * `SUBSET` is an ordinary local lane, and `PARTIAL`, `PAUSED` and `MISSING` are never a pass.
 */
const STANDING_LABEL = {
  full: 'FULL',
  partial: 'PARTIAL',
  paused: 'PAUSED',
  missing: 'MISSING',
  subset: 'SUBSET',
};

/** The environment a unit needs, spelled for `--list` and for a refusal's own line. */
function requiredVariables(unit) {
  const names = new Set();
  for (const command of unit.commands) {
    for (const slot of Object.values(command.dsn ?? {})) names.add(slotVariable(unit.name, slot));
    if (command.python === true) names.add('CONVERSATIONS_HTTP_PYTHON');
    if (command.lint === true) {
      names.add('CONVERSATIONS_OPENAPI_LINT_PYTHON');
      names.add('CONVERSATIONS_OPENAPI_LINT_PYTHONPATH');
    }
    if (command.assistant === true) {
      names.add('CONVERSATIONS_LOCAL_ASSISTANT_PORT');
      names.add('CONVERSATIONS_LOCAL_ASSISTANT_TOKEN');
    }
    for (const name of command.requires ?? []) names.add(name);
  }
  return [...names].sort();
}

/** The optional variables a unit forwards unchanged; none of them is created or defaulted here. */
function optionalVariables(unit) {
  const names = new Set();
  for (const command of unit.commands) {
    for (const name of command.passthrough ?? []) names.add(name);
  }
  return [...names].sort();
}

function printUnit(unit, kind) {
  process.stdout.write(`\n== ${kind} ${unit.name} — ${STANDING_LABEL[unit.status] ?? unit.status}\n`);
  if (unit.scope !== undefined) process.stdout.write(`   scope: ${unit.scope}\n`);
  if (unit.note !== undefined) {
    const heading = unit.status === 'paused' ? 'stopped' : unit.status === 'missing' ? 'unmapped' : 'note';
    process.stdout.write(`   ${heading}: ${unit.note}\n`);
  }
  if (unit.remaining !== undefined) process.stdout.write(`   unfinished: ${unit.remaining}\n`);
  if (unit.commands.length === 0) return;
  const needs = requiredVariables(unit);
  if (needs.length !== 0) process.stdout.write(`   needs: ${needs.join(', ')}\n`);
  const optional = optionalVariables(unit);
  if (optional.length !== 0) process.stdout.write(`   optional: ${optional.join(', ')}\n`);
  for (const command of unit.commands) {
    if (command.argv !== undefined) {
      process.stdout.write(`   command: ${displayCommand(command)}\n`);
    } else if (command.external === 'offline-consumer') {
      process.stdout.write(
        `   command: bash ${relative(ROOT, OFFLINE_CONSUMER)} --keep-consumer-dir <a freshly packed tarball>\n`,
      );
    }
  }
}

function listUnits() {
  process.stdout.write('conversations acceptance — groups\n');
  for (const group of GROUPS) printUnit(group, 'group');
  process.stdout.write('\nconversations acceptance — ordinary subsets\n');
  for (const subset of SUBSETS) printUnit(subset, 'subset');
  process.stdout.write(
    '\nEach variable is one explicitly provisioned scratch loopback database. Provider ledgers need\n' +
      '`tests/acceptance/conversations/fixture-issuance-ledger.sql` applied with psql; every application\n' +
      'database needs `pnpm db:migrate:deploy`. This file never creates, migrates, empties or drops one.\n' +
      'A unit\'s database slots must be distinct after loopback canonicalization, and no database may be\n' +
      'named by two units of one invocation. CONVERSATIONS_ACCEPTANCE_CONSUMER_DIR,\n' +
      'CONVERSATIONS_ACCEPTANCE_CLI_INPUT and the optional lines above are the operator\'s to set;\n' +
      'without the first, the external SDK is packed and installed by the checked-in offline helper\n' +
      'once per run, and that offline install depends on host-enforced egress isolation.\n' +
      'CONVERSATIONS_OPENAPI_LINT_PYTHON and CONVERSATIONS_OPENAPI_LINT_PYTHONPATH name the offline\n' +
      'interpreter and tooling directory of the independent contract lint: both are the operator\'s,\n' +
      'both are required by that unit, and neither is defaulted to anything in this checkout.\n' +
      'TSC names the standalone TypeScript compiler the offline helper compiles the consumer with:\n' +
      'set it to an absolute compiler outside this checkout, or the runner passes the first tsc on\n' +
      'PATH that resolves outside. The pass is explicit because pnpm prepends this workspace\'s\n' +
      'node_modules/.bin, whose tsc the helper refuses by design.\n' +
      'CONVERSATIONS_LOCAL_ASSISTANT_PORT and CONVERSATIONS_LOCAL_ASSISTANT_TOKEN name the trusted\n' +
      'deterministic loopback assistant the operator already runs: two of that group\'s three\n' +
      'commands draft through it, so those two require the pair, while its operator progression\n' +
      'drafts nothing and is given neither value. It is never started, probed or defaulted here,\n' +
      'and the synthetic bearer is never printed, reported or written.\n' +
      'Only FULL is a group pass: PARTIAL, PAUSED and MISSING keep the full gate nonzero.\n',
  );
}

// ------------------------------------------------------------------------------------------- main

const argv = process.argv.slice(2);
const selection = { group: null, subset: null, quiet: false };

function usageError(message) {
  process.stderr.write(`${message}\n${USAGE}\n`);
  process.exit(2);
}

for (let index = 0; index < argv.length; index += 1) {
  const argument = argv[index];
  if (argument === '--help' || argument === '-h') {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  } else if (argument === '--list') {
    listUnits();
    process.exit(0);
  } else if (argument === '--quiet') {
    selection.quiet = true;
  } else if (argument === '--group' || argument === '--subset') {
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--')) usageError(`${argument} needs a name.`);
    selection[argument.slice(2)] = value;
    index += 1;
  } else if (argument.startsWith('--group=') || argument.startsWith('--subset=')) {
    const [flag, value] = [argument.slice(2, argument.indexOf('=')), argument.slice(argument.indexOf('=') + 1)];
    if (value === '') usageError(`--${flag} needs a name.`);
    selection[flag] = value;
  } else {
    usageError(`unknown argument "${argument}"`);
  }
}

if (commandTimeout() === null) {
  usageError('CONVERSATIONS_ACCEPTANCE_TIMEOUT_MS must be a number of milliseconds.');
}

if (selection.group !== null && selection.subset !== null) {
  usageError('--group and --subset are taken one at a time: they select different promises.');
}

const knownGroups = GROUPS.map((group) => group.name);
const knownSubsets = SUBSETS.map((subset) => subset.name);

let selected;
let kind;
let single = false;
if (selection.group !== null) {
  selected = GROUPS.find((group) => group.name === selection.group);
  if (selected === undefined) usageError(`unknown group "${selection.group}"; known groups: ${knownGroups.join(', ')}`);
  kind = 'group';
  single = true;
} else if (selection.subset !== null) {
  selected = SUBSETS.find((subset) => subset.name === selection.subset);
  if (selected === undefined) usageError(`unknown subset "${selection.subset}"; known subsets: ${knownSubsets.join(', ')}`);
  kind = 'subset';
  single = true;
} else {
  selected = null;
  kind = 'group';
}

const units = selected === null ? GROUPS : [selected];

process.stdout.write(
  [
    'conversations acceptance',
    `selection: ${selected === null ? `the full gate (${GROUPS.length} groups)` : `${kind} ${selected.name}`}`,
    'checkout: this worktree; nothing is created, migrated, dropped or published here',
  ].join('\n') + '\n',
);

const outcome = [];
let usageExit = false;

for (const unit of units) {
  printUnit(unit, kind);
  const record = { unit, kind, status: unit.status, commands: [] };
  if (unit.commands.length === 0) {
    process.stdout.write(
      unit.status === 'paused'
        ? '   result: PAUSED — the checks this group needs are stopped and were not invoked\n'
        : '   result: MISSING — no approved local evidence is mapped for this group\n',
    );
    outcome.push(record);
    continue;
  }
  for (const command of unit.commands) {
    const result =
      command.external === 'offline-consumer'
        ? runExternalUnit(selection.quiet)
        : runCommand(unit.name, command, selection.quiet);
    if (result.issue !== undefined) {
      const line = `${STATE_LABEL[result.state] ?? result.state} — ${result.issue}`;
      process.stdout.write(`   ${line}\n`);
    } else {
      process.stdout.write(`   ${STATE_LABEL[result.state] ?? result.state}\n`);
    }
    record.commands.push(result);
    if (result.state === 'precondition-missing' && single) usageExit = true;
  }
  const failed = record.commands.some((command) => command.state !== 'passed');
  record.passed = !failed;
  if (failed) {
    const blocked = record.commands.some((command) => command.state === 'precondition-missing');
    process.stdout.write(
      blocked
        ? '   result: NOT RUN — a wired command stopped on a missing precondition; nothing of this unit is evidence\n'
        : '   result: FAILED — a wired command did not pass\n',
    );
  } else if (unit.status === 'full') {
    process.stdout.write('   result: FULL GROUP PASS — every observation this group needs was mapped and passed\n');
  } else if (unit.status === 'subset') {
    process.stdout.write('   result: SUBSET PASSED — an ordinary local lane; it is not any mandatory group pass\n');
  } else {
    process.stdout.write(
      '   result: PARTIAL GROUP — its declared subset passed; the group itself is unfinished and this is not a group pass\n',
    );
  }
  outcome.push(record);
}

// ------------------------------------------------------------------------------------- the verdict

const counts = { full: 0, partial: 0, subset: 0, paused: 0, missing: 0, failed: 0, blocked: 0 };
const lines = [];
for (const record of outcome) {
  const blocked = record.commands.some((command) => command.state === 'precondition-missing');
  let ran;
  if (record.commands.length === 0) {
    ran = record.unit.status === 'paused' ? 'not run (stopped)' : 'not run (unmapped)';
  } else if (record.passed) {
    ran = record.unit.status === 'full' ? 'group pass' : 'subset passed';
  } else {
    ran = blocked ? 'not run (precondition)' : 'failed';
  }
  if (record.commands.length === 0) {
    if (record.unit.status === 'paused') counts.paused += 1;
    else counts.missing += 1;
  } else if (record.passed) {
    if (record.unit.status === 'full') counts.full += 1;
    else if (record.unit.status === 'subset') counts.subset += 1;
    else counts.partial += 1;
  } else if (blocked) {
    counts.blocked += 1;
  } else {
    counts.failed += 1;
  }
  lines.push(
    `${record.unit.name.padEnd(28)} ${(STANDING_LABEL[record.unit.status] ?? record.unit.status).padEnd(8)} ${ran}`,
  );
}

process.stdout.write(`\n${lines.join('\n')}\n`);

const incomplete = outcome.filter((record) => record.unit.status !== 'full' || record.passed !== true).length;
const passed = selected !== null && outcome[0].passed === true;
const verdict =
  selected === null
    ? incomplete === 0
      ? `PASSING — every one of the ${GROUPS.length} groups is FULL`
      : `NOT PASSING — ${incomplete} of ${outcome.length} groups are not FULL; the release gate is intentionally nonzero`
    : passed === false
      ? 'NOT PASSING — this selection has no passing local evidence'
      : selected.status === 'subset'
        ? 'SUBSET PASSED — an ordinary local lane, not a mandatory group pass; the full gate stays nonzero'
        : selected.status === 'partial'
          ? 'PARTIAL GROUP — its declared subset passed, so this named selection exits 0; the named group is incomplete and the full gate exits nonzero'
          : 'NOT PASSING';

process.stdout.write(
  [
    '',
    `Units: ${outcome.length} — full group pass ${counts.full}, partial group subset passed ${counts.partial}, subset passed ${counts.subset}, paused ${counts.paused}, missing ${counts.missing}, not run for want of a precondition ${counts.blocked}, failed ${counts.failed}.`,
    `Verdict: ${verdict}.`,
    `The full gate is green only when all ${GROUPS.length} groups are FULL; this tree maps ${GROUPS.filter((group) => group.status === 'full').length} of them completely, so the intentionally partial release gate stays nonzero and a passing subset never changes that.`,
  ].join('\n') + '\n',
);

if (usageExit) process.exit(2);
if (selected === null) process.exit(incomplete === 0 ? 0 : 1);
if (outcome[0].commands.length === 0) process.exit(1);
process.exit(outcome[0].passed === true ? 0 : 1);
