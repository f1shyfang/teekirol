#!/usr/bin/env node
/**
 * Conversations HTTP fixture acceptance: the compiled application, a separately running signed
 * loopback assistant, and the installed partner SDK over real Fetch.
 *
 * This driver is the local acceptance of the enabled Conversations HTTP surface as an operator runs
 * it: the built `apps/api/dist/main.js`, the deterministic assistant started as its own process, the
 * real PostgreSQL application database and the provider's own ledger, and `@teekirol/conversations`
 * imported from a separate project that installed the packed package. Nothing is composed in this
 * process, no listener is mocked and no route is called in-process: every request travels real
 * native Fetch over the checked literal loopback address to a listening compiled process.
 *
 * What one run proves, in order:
 *
 *   1. Preconditions. The compiled artifacts exist; the external consumer resolves the installed
 *      package entry *inside its own* `node_modules/@teekirol/conversations`, and that package's own
 *      `openapi/v1.yaml` — canonicalized, contained by the same install — is byte for byte the
 *      checked-in candidate artifact, so a missing, escaped or mismatched installed contract ends the
 *      run here and the checkout's copy is never loaded in its place; the configured Python
 *      interpreter can import its assistant service and its own PyYAML (the `yaml` the repository's
 *      `uvicorn[standard]` requirement supplies, which loads that installed contract), and both DSNs
 *      name a literal numeric loopback address and two different databases. The operator applies the
 *      provider ledger's own existing DDL (`fixture-issuance-ledger.sql`) with `psql` — see Setup —
 *      and this driver then only *reads* that ledger to prove its four tables are there, so it never
 *      grows a second schema path. The application database is the operator's already migrated one.
 *   2. Flag off. The compiled baseline/pilot starts with `CONCIERGE_CONVERSATIONS_API_ENABLED=false`:
 *      `GET /health` answers, `POST /v1/conversations` is not a route at all (404), and the ordinary
 *      `PUT /guard-settings/versions` publishes the real Guardrails default revision under the local
 *      `policy_admin` operator session. The process is then stopped.
 *   3. Offline provisioning. The existing compiled `conversations/provision.js` entry provisions the
 *      principal and its kid from a private `0600` manifest, and the run asserts the manifest and its
 *      secret never appear in that entry's output.
 *   4. Two ordinary startup refusals. A missing required fixture setting refuses configuration
 *      before a listener exists, and a *connected* deterministic assistant started without its
 *      held-reply fixture refuses the mount readiness. Both exit nonzero, print one fixed sentence
 *      naming the stage, and print no configured value.
 *   5. Flag on. The compiled fixture starts with this composition's current posture settings, its
 *      health answers, and its readiness line reports the Guardrails revision in force.
 *   6. The journey over the installed SDK's own eight methods, on real Fetch:
 *      - start (its first normal answer is *dropped* in an ordinary caller lane and recovered with
 *        the identical `Idempotency-Key`),
 *      - the durable initial send, whose own 202 is *dropped* on a lane of its own: no caller there
 *        ever re-sends its text,
 *      - a restart of the compiled process while the admitted turn's pending work is still running,
 *        the exact bodyless receipt retry across that restart (the only recovery, which answers the
 *        same receipt) and the challenge polled afterwards on the restarted process,
 *      - one deliberate page read before the proof, which the surface refuses with `403
 *        verification_required` while the case is unproved: that refusal, not a pre-proof transcript,
 *        is what the driver asserts before it submits anything,
 *      - an ordinary valid synthetic proof (its normal answer dropped, recovered with the exact
 *        bodyless submission retry on the proof's own lane), and the locked/verified projection it
 *        produces,
 *      - the protected page and its cursor, with the continuation's omitted `limit` inheriting the
 *        bound size of the walk it continues, one owned cursor of that walk presented with a size it
 *        does not carry (the ordinary mismatch the surface refuses as `400 invalid_cursor`, after
 *        which the walk itself continues from the very same token to its null end),
 *      - the first held turn's guarded final assistant message, awaited in addition to the stored
 *        verification prompt before a second message is admitted, so its turn release is evidenced —
 *        and, because that turn asked when the appointment is, the reply states the configured booking's
 *        own date, start time and zone, read from the trusted pilot seed rather than from the app's copy,
 *      - a second admitted message whose guarded reply is the adviser request it decided (the app's
 *        own queue copy, not the model's words), with the request status read from the State and the
 *        documented explicit handoff replayed afterwards — no proof is reissued,
 *      - a second subject of the same credential, for which the conversation is absent.
 *   7. Wire behaviour, authorized: request ids, `no-store`, the start `Location`, and the routine
 *      shape/media/credential/route failures with the contract's statuses and envelope. Then the
 *      contract's own transport bound, under the established start key and with no declared length:
 *      the exact `{}` request DTO padded with legal JSON whitespace to 65,536 wire bytes, streamed as
 *      ordinary HTTP chunks, is the normal identical replay — same 201, same conversation, same
 *      instant, same `Location` — and the same well-formed body one byte over the bound is the
 *      declared `413 payload_too_large` refusal, judged by the installed artifact. Neither request
 *      moves an admission counter or adds a conversation.
 *   8. The same surface over ordinary `curl`, on the restarted listener: a second conversation of this
 *      same tenant, credential and subject — with its own caller-chosen start key, message and
 *      submission identities, so nothing of the SDK lane is overwritten — walks start and its
 *      identical replay, send, the exact zero-byte retry, State, the state-dependent page refusal
 *      before the proof, an ordinary correct proof and its exact zero-byte retry, the verified State
 *      and page, one ordinary verified follow-up about the appointment and one asking for a change this
 *      channel cannot make — the first answered with the configured appointment's own date, start time
 *      and zone, the second with the fixed guarded decline that offers an adviser and requests nothing —
 *      and the explicit adviser request with its idempotent replay, which is the case's only request.
 *      Each child `curl` reads its authorization header from a private `0600` config file and its body
 *      bytes from stdin, so no secret, proof or sent text is ever an argument or an output line. Every
 *      answer's status,
 *      declared headers, DTO names, allowed values, `$ref` targets and `allOf` intersections are
 *      compared with the `openapi/v1.yaml` the installed package itself ships — already proved equal
 *      to `packages/conversations/openapi/v1.yaml`, which is only ever the candidate this run
 *      compares against — loaded by that same interpreter through PyYAML's safe loader in
 *      `lib/contract-artifact.mjs`; the routine refusals that lane also makes are the
 *      missing credential with its Bearer challenge, an insufficient scope, an absent subject, a
 *      wrong media type, malformed JSON, an undeclared field, a body on a bodyless request and an
 *      absent conversation. That same lane also reads the transcript of the conversation it has just
 *      started, before anything was said (an empty page named with no cursor), and then the first
 *      page of the proved transcript, again named with no cursor at all.
 *   9. A read-only observation of the database this run wrote, so a coordinator has independent
 *      counts (transcript roles and provenance, the case's adviser request, the released turn). When a
 *      private retained root is named, the fixture provider's own booking ledger is pointed at a file
 *      in that root, and a read that answers `ENOENT` there is reported as the truthful record that
 *      this run realized no booking write. With no root named, or an inspection that failed for any
 *      other reason, the ledger is reported unmeasured and the absence claim is skipped rather than
 *      passed. When a shared booking fixture is named instead, that local file is not this run's
 *      evidence at all — the composed provider is another process — so the absence claim is reported
 *      unmeasured there, and what that fixture realized is measured during this run's own primary
 *      SDK/curl journey — one baseline, one sample after each of its five supported steps and a final
 *      per-lane read — from its own snapshot and its authenticated booking read, never a row of its
 *      recorder, which is only a pre-dedup invocation and not an effect. The bounded observation
 *      file, and the summary line that reports it, are the mounted evidence of this run only when
 *      every contributing check passed; a run with one failure writes nothing and prints the count
 *      instead. Name a fresh, empty retained root for every run.
 *  10. The opt-in ordinary negative lane, when the operator names its own two fresh databases. An
 *      ordinary customer is locked out: one fresh message is admitted, the challenge it issued is
 *      answered with the three documented wrong answers the default profile allows (200 `mismatched`
 *      twice, then 200 `locked`), and a fresh send afterwards is refused with 409
 *      `verification_unavailable` over both `curl` and the installed SDK, creating no receipt and
 *      spending no key. A second, ordinary negative message is then retried bodylessly before it was
 *      ever sent (409 `intake_not_committed`), and a late text under that same M is refused with 409
 *      `intake_not_committed` and no committed receipt. The lane counts its own three conversations,
 *      their receipts by state and their turn rows, so the two journeys above keep their own
 *      independent counts unchanged.
 *  11. Optional, with `--parser-contract`, and run between the journey and the wire checks: one
 *      parser-only block on the conversation C, issued `H`, original `S`, `M` and `K` that journey
 *      already owns, and only once it is attached to that journey's case. It stops before any
 *      request when either `H` or `C` is absent or non-canonical, or when that case is not attached.
 *      Nine responses over the eight operations, each a small harmless body the parser refuses
 *      before any service: eight plain authorized shape refusals — `[]` on the start and `null` on
 *      the handoff, `{}` on the exact receipt and proof retries, `{}` on the bodyless read, an
 *      out-of-bound `limit` on the page, a verification whose code is not a string on the legitimate
 *      `H`/`S` — each the `400 invalid_request` its operation declares, and one media discriminator
 *      sent ahead of its JSON twin: the same missing-field send entity as `text/plain` is that
 *      route's own `415 unsupported_media_type`, while as `application/json` it is that same `400`.
 *      Each carries a canonical request id no other response of the block carried, `no-store`, no
 *      `Retry-After` and no challenge. Each is counted as exactly one intake block over the scoped
 *      count read immediately before it — the case-less start under the refusals recorded before any
 *      case existed, the other eight under this conversation's exact attached case, the discriminator
 *      under the encoding rule the media stage declares and the rest under the shape rule, each
 *      leaving the other rule's count unmoved, and each is also read by identity: the tenant's named
 *      intake blocks before and after that one request, so exactly one new row, none of the earlier
 *      ones gone, naming that request's own identity derived from its response request id, its case
 *      (none for the start) and the rule it won. No admission or visibility counter and no tenant
 *      conversation moves, and no dispatch is traced — a call that never happened leaves nothing
 *      this driver can read. The conversation's receipt, turn, transcript, proof and case audit
 *      facts are compared whole before and after, its handoff rows, turns and transcript by the
 *      run's own observation. `run.mjs` passes that flag; no environment variable selects it, it is
 *      never combined with a mounted mode, and it is never repeated.
 *
 * Setup, with the repository's own commands. The operator provisions one dedicated, migrated
 * application database and one empty provider ledger database, applies the provider's own ledger DDL
 * to the second with `psql`, installs the packed SDK into an external project, and points the driver
 * at a Python environment that can run the assistant:
 *
 *   pnpm build
 *   DATABASE_URL=postgresql://...@127.0.0.1:5432/teekirol_conversations_http \
 *     pnpm db:migrate:deploy
 *   psql "postgresql://...@127.0.0.1:5432/teekirol_provider" -v ON_ERROR_STOP=1 \
 *     -f tests/acceptance/conversations/fixture-issuance-ledger.sql
 *   # Opt in the ordinary negative lane by repeating both steps for two further fresh databases and
 *   # naming them with CONVERSATIONS_HTTP_EXTRA_APPLICATION_DSN and
 *   # CONVERSATIONS_HTTP_EXTRA_LEDGER_DSN. Nothing of that lane is counted on the two above.
 *   PACK_DIR="$(mktemp -d)"; export CONVERSATIONS_HTTP_CONSUMER_DIR="$(mktemp -d)"
 *   (cd packages/conversations && npm pack --pack-destination "$PACK_DIR")
 *   (cd "$CONVERSATIONS_HTTP_CONSUMER_DIR" && npm init -y && npm install --offline --no-audit \
 *      --no-fund "$PACK_DIR"/teekirol-conversations-0.1.0.tgz)
 *
 * Run it:
 *
 *   DATABASE_URL=... \
 *   CONVERSATIONS_FIXTURE_LEDGER_DSN=postgresql://...@127.0.0.1:5432/teekirol_provider \
 *   CONVERSATIONS_HTTP_CONSUMER_DIR="$CONVERSATIONS_HTTP_CONSUMER_DIR" \
 *   CONVERSATIONS_HTTP_PYTHON=/abs/path/to/python \
 *     node tests/acceptance/conversations/http-fixture-acceptance.mjs
 *
 * That interpreter is the one `apps/ai-service/requirements.txt` describes — `uvicorn[standard]`,
 * `fastapi` and the PyYAML (`yaml`) it supplies — so one environment both runs the assistant and
 * loads the contract.
 *
 * Documented knobs, all optional except the four above:
 *
 *   CONVERSATIONS_HTTP_APP_PORT        the compiled application's literal loopback port (16472)
 *   CONVERSATIONS_HTTP_AI_PORT         the assistant's literal loopback port (16471)
 *   CONVERSATIONS_HTTP_FIXTURE_ROOT    an existing private directory to keep this run's bounded
 *                                      observation file in, and the named booking ledger the fixture
 *                                      provider is pointed at; it is never created or emptied here
 *   CONVERSATIONS_HTTP_EXTRA_APPLICATION_DSN, CONVERSATIONS_HTTP_EXTRA_LEDGER_DSN
 *                                      the opt-in ordinary negative lane's own two fresh databases:
 *                                      one migrated application database and one empty provider
 *                                      ledger with its DDL applied. They are named together or not
 *                                      at all, and they are never either database above, so the two
 *                                      journeys keep their own counts untouched.
 *   CONVERSATIONS_HTTP_INTAKE_APPLICATION_DSN, CONVERSATIONS_HTTP_INTAKE_LEDGER_DSN
 *   CONVERSATIONS_HTTP_TURN_APPLICATION_DSN, CONVERSATIONS_HTTP_TURN_LEDGER_DSN
 *                                      the two mounted modes' own fresh pairs, each one migrated
 *                                      application database and one empty provider ledger, named
 *                                      together and never a database of the journeys or of the
 *                                      negative lane. The selected mode's pair is required and the
 *                                      other one is simply unused
 *   CONVERSATIONS_HTTP_ROLLOUT_APPLICATION_DSN, CONVERSATIONS_HTTP_ROLLOUT_LEDGER_DSN
 *                                      the origin-rollout lane's own fresh pair, on the same terms
 *   CONVERSATIONS_HTTP_COMPATIBLE_TREE  the approved previous fence-aware checkout the origin-rollout
 *                                      lane hands over from: an absolute directory whose Git HEAD has
 *                                      to be the pinned commit and whose compiled main has to exist.
 *                                      Required by that one mode and by nothing else here
 *   CONVERSATIONS_HTTP_SECOND_APP_PORT  the second compiled listener's own literal loopback port
 *                                      (16473), bound by `--mounted-intake`'s replay lane and by
 *                                      `--mounted-first-writer`'s races, and refused if it repeats
 *                                      another port of this run
 *   CONVERSATIONS_HTTP_PYTHON_JOURNEY, CONVERSATIONS_HTTP_CLI_LANE
 *                                      the two opt-in installed lanes, each naming exactly one fixed
 *                                      adapter of the item 21 directory — the installed Python SDK's
 *                                      lifecycle, or its console script's one scenario — and each
 *                                      running *instead of* the journeys above, on this run's own pair,
 *                                      assistant, flag-off publication and offline provisioning, and
 *                                      needing `CONVERSATIONS_HTTP_FIXTURE_ROOT` for the named booking
 *                                      ledger. One lane at a time: naming both, or either beside a
 *                                      mounted mode, the parser block, the negative lane's pair, a
 *                                      shared booking fixture, the second listener or the rollout tree,
 *                                      is refused before anything starts
 *   CONVERSATIONS_HTTP_SDK_PYTHON      the absolute interpreter of a venv the Python distribution was
 *                                      installed into, and that also carries the oracle's own YAML
 *                                      reader: required with, and only with, an installed lane
 *   CONVERSATIONS_HTTP_CLI_SCENARIO    the one scenario of the console-script lane —
 *                                      `lost-start`, `lost-send`, `lost-proof`, `example` or
 *                                      `node-quickstart` — with no default and no matrix
 *   CONVERSATIONS_HTTP_CLI_RELAY_PORT  that lane's caller relay, one decimal literal loopback port
 *                                      that differs from this run's application and assistant ports
 *                                      and answers nothing before the lane binds it
 *   CONVERSATIONS_HTTP_CLI_NODE_TARBALL, CONVERSATIONS_HTTP_CLI_TSC
 *                                      the absolute `.tgz` and the standalone compiler the
 *                                      `node-quickstart` scenario's offline helper installs and
 *                                      compiles with; named by that scenario alone
 *
 * The one optional measurement outside this run's own processes is a *shared* booking fixture: a
 * separate compiled provider process on its own literal loopback port, with its own insert-only
 * invocation ledger in a database of its own. It is named all or none, and when it is named the
 * compiled application is composed against it (`CONCIERGE_SHARED_BOOKING_FIXTURE=1`) and this driver
 * measures it on its own connections:
 *
 *   CONVERSATIONS_HTTP_BOOKING_URL         the shared fixture's literal http://127.0.0.1:<port>
 *   CONVERSATIONS_HTTP_BOOKING_TOKEN       that process's own synthetic bearer, at least 32 characters,
 *                                          never a credential of this run
 *   CONVERSATIONS_HTTP_BOOKING_AUDITOR_DSN a read-only role on an isolated database that is neither
 *                                          this unit's application database nor its provider ledger
 *   CONVERSATIONS_HTTP_BOOKING_RUN_ID      the uuid every ledger row of this run is scoped to
 *   CONVERSATIONS_HTTP_BOOKING_STATE_FILE  the fixture's own snapshot, an absolute path inside an
 *                                          existing private (0700) directory. It is read, never
 *                                          written, created or emptied here
 *
 * Once as a baseline, and again after each supported step in the order the two lanes take them — the
 * SDK lane's genuine held booking reply and its own adviser request with its replay, then the `curl`
 * lane's ordinary verified booking read, the booking change it declined in text and its explicit
 * authorized handoff with its replay — this driver samples two distinct facts. The projected prestate,
 * which is the run's: authenticated readiness with its recorder ready for this run's uuid, the ordinary
 * booking read of the seeded booking, the fixture's own realized operations, charges and counters or an
 * honestly observed absence, and the rows this run's own scope of the invocation ledger holds on the
 * auditor connection. The per-case claim, which belongs to one lane: the application's own proposal and
 * operation counts, in one statement scoped to this company, the sampling step's own conversation and
 * the case that conversation is bound to — the SDK lane's two samples read its case and the `curl`
 * lane's three read its own, independently, and every one of them is required to be zero. The
 * invocation ledger is the run's and is never attributed to either case. Both are supplied-or-nothing:
 * with all five variables named every read has to answer, and a snapshot that appears or disappears is
 * a failed state check. Nothing of the recorder reaches a child environment.
 *
 * Explicit modes replace the journey below, each selected by naming exactly one of them on the
 * command line, each on its own pair, each with its own fixed identities and its own deterministic
 * assistant. `--mounted-intake` exercises the admitted send's dropped `202` and its committed
 * receipt, checkpoint and turn across a fresh compiled process, that start key and that message id
 * each answered as an equal pair of concurrent replays — one call per real compiled listener, on
 * rows this lane had already committed — during held proof, the exact bodyless receipt retry, one
 * proof with exactly one durable held publication, and the dropped ordinary read of that finalized
 * transcript. `--mounted-single-turn` exercises the held first turn with a distinct valid
 * `M` and the exact winner replay arriving together — one ordinary receipt, one audited `409
 * turn_pending` and nothing written for the refused `M` — then a valid proof whose committed `200` is
 * dropped, the exact bodyless proof retry twice across a restart of the compiled listener, exactly
 * one finalized reply and release, and the previously refused `M` admitted for fresh input.
 * `--mounted-first-writer` exercises the first contention of new rows instead: one start key presented
 * twice at once, that conversation's first message id presented twice at once, and two distinct valid
 * first messages racing for a second first conversation's own turn, each pair released only once both
 * requests had reached their own Fetch — then both listeners closed, an ordinary process restarted and
 * both admitted receipts recovered bodylessly, with no answer dropped anywhere in that mode. None of
 * them runs the flag-off, startup-refusal, wire, size, `curl` or negative lanes, and each reports
 * the cases it deliberately leaves unproven. `--mounted-origin-rollout` is the one mode that starts a
 * process of *another* tree: it hands over from the pinned previous fence-aware binary, puts its own
 * ordinary legacy traffic through that process and through the same tree as a rollback, holds one
 * Conversations turn across the whole ordered handoff, and finishes it with one ordinary proof of its
 * own challenge once the candidate returns. It moves no SQL: the cutover rehearsal is a
 * separate command and its evidence is never restated here. `--mounted-page-append` walks the
 * ordinary append boundary of one verified transcript: the size-one first page of its settled order
 * and the continuation that page really issues, kept as the exact token; one distinct verified
 * follow-up whose own inbound and guarded reply are the two rows appended after the original three;
 * and that token resumed after the commit to its null end beside a fresh first page and walk of the
 * whole appended order.
 *
 * A third loopback port is chosen by this file for the refusal's assistant origin, and it is never
 * either of the two above: the refused boot must reach an assistant of its own, not a listener this
 * run already answers on.
 *
 * Everything else is fixed by this file: one synthetic tenant, one principal and its two kids (one
 * carrying the whole scope ceiling, one read-only so an insufficient scope is a real refusal of this
 * surface), one operator session, one company GoKeyring set and one provider ledger, identical
 * across the restart. The bearer secrets, the operator and service tokens and the verification code
 * are generated per run, travel only in child environments, request headers, a private `0600` curl
 * config file and a child's stdin, and are never a command-line argument, a URL or an output line.
 * Requests are addressed only to the literal loopback port this file checked; the SDK is given an
 * observing Fetch that refuses any other origin and hands every request to the real native Fetch,
 * and every `curl` child is a separate process bounded in time.
 *
 * Outcomes: exit `0` when every assertion passed, `1` when one failed, `2` when a precondition is
 * missing. This is one fixture journey, not the release suite: no root script runs it, and it starts
 * no external service, helper or network peer.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { contractShapeIssues, declaredAnswer } from './lib/contract-answers.mjs';
import { readContractArtifact } from './lib/contract-artifact.mjs';
import { createExclusiveFile } from './lib/exclusive-artifact.mjs';
import {
  InstalledArtifactRefusal,
  readCandidateArtifact,
  resolveInstalledArtifact,
  resolveInstalledContractArtifact,
} from './lib/installed-artifact.mjs';
import { pythonJourneySelection, runMountedPythonLane } from '../conversations-python/mounted-lifecycle.mjs';
import { cliLaneSelection, runMountedCliLane } from '../conversations-python/mounted-cli.mjs';

const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const API_DIR = join(ROOT, 'apps/api');
const AI_DIR = join(ROOT, 'apps/ai-service');
const LEDGER_DDL = join(ROOT, 'tests/acceptance/conversations/fixture-issuance-ledger.sql');
/**
 * The approved candidate contract: the only bytes an installation may ship.
 *
 * It is read here as a comparison input, never as a fallback: the contract this run holds its own
 * answers against is the one beside the installed client (see the precondition below).
 */
const CANDIDATE_ARTIFACT = join(ROOT, 'packages/conversations/openapi/v1.yaml');
const apiRequire = createRequire(join(API_DIR, 'package.json'));

// ------------------------------------------------------------------ reporting and bounded failure

const results = [];
let failed = 0;

/**
 * The only characters a failure detail may carry.
 *
 * A detail is a status, a bounded code, a count or a digest this file computed. Anything else is
 * dropped rather than printed, so a value a service echoed can never reach an operator's log.
 */
function safeDetail(detail) {
  return String(detail).replace(/[^A-Za-z0-9 .:_=/@-]/gu, '').slice(0, 160);
}

function check(name, ok, detail = '') {
  results.push(Boolean(ok));
  if (!ok) failed += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${ok || detail === '' ? '' : ` (${safeDetail(detail)})`}`);
}

function fatal(message) {
  console.error(`http fixture acceptance: ${safeDetail(message)}`);
  process.exit(2);
}

/** A bounded, non-reversible label for one value: the only form of it this file ever prints. */
function digest(value) {
  return createHash('sha256').update(String(value)).digest('hex').slice(0, 12);
}

// ------------------------------------------------------------------------------- fixed fixtures

/** The one synthetic tenant every process of this run shares. */
const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const ENDPOINT = 'local.fixture.v1';
const PRINCIPAL_ID = '6d2a4c3e-1f10-4b22-8333-944455566677';
const KID_ID = '7e3b5d4f-2a21-4c33-8444-a55566677788';
/**
 * A second kid of the same principal, granted this surface's read scope only.
 *
 * A scope refusal has to be the surface's own `403 insufficient_scope`, so it is made with a real
 * credential of this fixture that genuinely lacks the scope: this kid is provisioned from the same
 * offline manifest and can never pass a start, send, proof or handoff route scope.
 */
const READ_ONLY_KID_ID = '8f4c6e5a-3b32-4d44-9555-b66677788899';
const READ_ONLY_SCOPES = ['conversations:read'];
const OPERATOR_ID = 'eeeeeeee-0000-4000-8000-000000000001';

const SCOPES = ['conversations:start', 'conversations:send', 'conversations:read', 'conversations:verify'];

/** The caller-chosen identities of this journey, all canonical lowercase UUIDv4. */
const START_KEY = '11111111-1111-4111-8111-111111111111';
const M1 = '22222222-2222-4222-8222-222222222222';
const M2 = '33333333-3333-4333-8333-333333333333';
const SUBMISSION = '44444444-4444-4444-8444-444444444444';

/**
 * The predetermined synthetic messages.
 *
 * Both are safe fixture text and both select one documented deterministic outcome of the local
 * assistant: the first a booking question, the second a request for a person. Their content is
 * asserted by digest only and is never printed.
 */
const M1_TEXT = 'What time is my appointment? I would like to check the details.';
const M2_TEXT = 'Could I speak to a human about my booking, please?';

/** One subject for this journey, and one second subject that must not see its records. */
const SUBJECT = 'synthetic-http-subject-0001';
const OTHER_SUBJECT = 'synthetic-http-subject-0002';

/**
 * The caller-chosen identities of the separate `curl` lane.
 *
 * The lane is a second conversation of this same tenant, credential and subject — one the operator's
 * own shell would start — so it carries identities of its own and can never replay, retry or prove
 * anything of the SDK lane above.
 */
const CURL_START_KEY = '55555555-5555-4555-8555-555555555555';
const CURL_MESSAGE = '66666666-6666-4666-8666-666666666666';
const CURL_SUBMISSION = '77777777-7777-4777-8777-777777777777';
const CURL_STATUS_MESSAGE = '88888888-8888-4888-8888-888888888888';
const CURL_DECLINE_MESSAGE = '99999999-9999-4999-8999-999999999999';

/**
 * The two ordinary verified follow-ups that lane sends before it asks for a person.
 *
 * The case is proved by then, so each send is an admitted message of its own with its own
 * caller-chosen id: one asks about the appointment, and one asks for a change this channel cannot
 * make. Each text selects exactly one documented outcome of the local assistant, and both are
 * asserted by digest or by their fixed fragments and never printed.
 */
const CURL_STATUS_TEXT = 'What time is my appointment? I would like to check the details.';
const CURL_DECLINE_TEXT = 'Could I change my appointment to a later time on Friday?';

/**
 * The pilot booking this run's compiled fixture is configured with, read from the trusted fixture
 * source rather than from the implementation that answers with it.
 *
 * `PILOT_BOOKING` is the seed the pilot booking is provisioned from, and this run overrides none of
 * its identifiers and not its zone: the compiled configuration names exactly this company, booking
 * and time zone. The appointment below is therefore the date, start time and zone a customer's
 * guarded reply has to state, and it is compared as substrings of that reply, so no assertion depends
 * on how the app phrases its own sentence.
 */
const { BOOKING_HTTP_ADAPTER_CONTRACT, PILOT_BOOKING } = apiRequire('@teekirol/integrations');
const BOOKING_APPOINTMENT = Object.freeze({
  date: PILOT_BOOKING.fromSlot.date,
  startTime: PILOT_BOOKING.fromSlot.startTime,
  timeZone: PILOT_BOOKING.timezone,
});

/**
 * Which of the three appointment facts one guarded reply omits, if any.
 *
 * A reply that states the appointment states all three of them; the fixed sentences for a withheld or
 * unavailable fact state none of them, and this answers with what is missing rather than with a
 * digest, so a failure names the fact instead of the sentence.
 */
function missingAppointmentFacts(text) {
  const sentence = String(text ?? '');
  return ['date', 'startTime', 'timeZone'].filter(
    (fact) => !sentence.includes(BOOKING_APPOINTMENT[fact]),
  );
}

/**
 * The caller-chosen identities of the opt-in ordinary negative lane.
 *
 * That lane starts conversations of its own on its own fresh databases, so every key, message and
 * submission below is a third set: nothing it sends can replay, retry or prove anything of the two
 * journeys above, whose counts it therefore never moves.
 */
const EXTRA_LOCK_KEY = '0a0a0a0a-1111-4111-8111-111111111101';
const EXTRA_LOCK_M = '0a0a0a0a-1111-4111-8111-111111111102';
const EXTRA_LOCK_FRESH_M = '0a0a0a0a-1111-4111-8111-111111111103';
const EXTRA_LOCK_S1 = '0a0a0a0a-1111-4111-8111-111111111104';
const EXTRA_LOCK_S2 = '0a0a0a0a-1111-4111-8111-111111111105';
const EXTRA_LOCK_S3 = '0a0a0a0a-1111-4111-8111-111111111106';
const EXTRA_CURL_KEY = '0b0b0b0b-2222-4222-8222-222222222201';
const EXTRA_CURL_M = '0b0b0b0b-2222-4222-8222-222222222202';
const EXTRA_CURL_FRESH_M = '0b0b0b0b-2222-4222-8222-222222222203';
const EXTRA_CURL_S1 = '0b0b0b0b-2222-4222-8222-222222222204';
const EXTRA_CURL_S2 = '0b0b0b0b-2222-4222-8222-222222222205';
const EXTRA_CURL_S3 = '0b0b0b0b-2222-4222-8222-222222222206';
const EXTRA_NEG_KEY = '0c0c0c0c-3333-4333-8333-333333333301';
const EXTRA_NEG_M = '0c0c0c0c-3333-4333-8333-333333333302';

/**
 * The three ordinary wrong answers each locked lane submits, under distinct submission ids.
 *
 * The default Guardrails profile allows three attempts for one challenge, so all three are really
 * submitted — two mismatches, then the lock — and neither lane stops before the last one.
 */
const EXTRA_LOCK_SUBMISSIONS = Object.freeze([EXTRA_LOCK_S1, EXTRA_LOCK_S2, EXTRA_LOCK_S3]);
const EXTRA_CURL_SUBMISSIONS = Object.freeze([EXTRA_CURL_S1, EXTRA_CURL_S2, EXTRA_CURL_S3]);

/** The predetermined synthetic text of that lane, asserted by digest only and never printed. */
const EXTRA_LOCK_TEXT = 'Hello, I would like to check the details of my booking.';
const EXTRA_CURL_LOCK_TEXT = 'Hello, could you confirm the time of my appointment?';
const EXTRA_NEG_TEXT = 'Hello, I would like to ask about my appointment.';

const HOST = '127.0.0.1';
const HTTP_TIMEOUT_MS = 20_000;
const READY_TIMEOUT_MS = 120_000;
const POLL_TIMEOUT_MS = 120_000;
const POLL_INTERVAL_MS = 500;
const CAPTURE_LIMIT = 8 * 1024;

/**
 * How long one request of a racing pair waits at the arrival barrier for its partner.
 *
 * The two requests are prepared in one process and released by the same barrier, so a partner that
 * has not arrived inside this bound is a fact about this lane rather than a slow server: the wait ends
 * with `timeout` and the lane's own assertion fails, instead of the run waiting on a request that will
 * never be made.
 */
const ARRIVAL_BOUND_MS = 30_000;

/** One `curl` child's bound on the wire, and the bound on the child itself, which is longer. */
const CURL_TIMEOUT_SECONDS = 20;
const CURL_CHILD_BOUND_MS = (CURL_TIMEOUT_SECONDS + 10) * 1_000;

const APP_PORT = literalPort('CONVERSATIONS_HTTP_APP_PORT', 16472);
const AI_PORT = literalPort('CONVERSATIONS_HTTP_AI_PORT', 16471);
if (APP_PORT === AI_PORT) fatal('CONVERSATIONS_HTTP_APP_PORT and CONVERSATIONS_HTTP_AI_PORT must differ.');

/**
 * A third port for the second assistant, which must be a listener of its own.
 *
 * That assistant is only the *origin* a refused boot is pointed at, so its port may be neither port
 * this run really binds: a candidate equal to the application port would answer on the API listener
 * instead of proving the refused boot reached a connected assistant, and a candidate equal to the
 * assistant port would collide with the assistant already running. The default pair is adjacent, so
 * the neighbour of the assistant port is exactly the API port and is skipped here rather than
 * inherited.
 */
function sparePort(base) {
  for (const candidate of [base + 1, base + 2, base + 3, base - 1, base - 2]) {
    if (candidate < 1024 || candidate > 65_535) continue;
    if (candidate === APP_PORT || candidate === AI_PORT) continue;
    return candidate;
  }
  return fatal('no spare loopback port is available for the refused boot.');
}
const AI_MISMATCH_PORT = sparePort(AI_PORT);

/**
 * The selectable modes of this file, and the one this run selected.
 *
 * With no argument this driver is the ordinary journey documented above: flag off, provisioning, the
 * two startup refusals, the SDK journey, the wire, size and `curl` lanes and the observation. A mode
 * is named explicitly on the command line and replaces all of that with one narrow mounted lane of its
 * own, so nothing of the parser, wire, size or `curl` lanes is ever invoked in a mode run:
 *
 *   --mounted-intake       one conversation over two real compiled listeners: a genuine admitted
 *                          `202` dropped after its body, its committed receipt/checkpoint/turn read
 *                          back before and after a fresh compiled process, that start key answered as
 *                          an equal pair of concurrent replays and that message id answered as a
 *                          second equal pair, one call per listener — replays of rows already
 *                          committed, not a first contention — the exact bodyless receipt retry, one
 *                          ordinary proof, exactly one durable held publication and one recoverable
 *                          ordinary read of it;
 *   --mounted-single-turn  the held first turn of one conversation: a distinct valid `M` and the
 *                          exact winner replay arriving together (one ordinary receipt and one audited
 *                          `409 turn_pending`, nothing written for the refused `M`), then a valid proof
 *                          whose committed `200` is dropped, the exact bodyless proof retry twice across
 *                          a restart of the compiled listener, exactly one finalized reply and release,
 *                          and finally the previously refused `M` admitted for fresh input;
 *   --mounted-first-writer the first contention of new rows, on two real compiled listeners and three
 *                          predetermined request pairs released together by an in-process arrival
 *                          barrier: one start key presented twice at once (two `201`, one conversation
 *                          and instant, one committed start), the first message id of that conversation
 *                          presented twice at once (two `202`, one receipt and acceptance instant, one
 *                          admission, one witness/checkpoint and one owned slot), and — on a second
 *                          first conversation of the same tenant — two distinct valid first sends racing
 *                          while the winner's own work holds awaiting proof (one `202` and one owned
 *                          `409 turn_pending`, nothing written for the refused `M`); both listeners
 *                          then closed, an ordinary process restarted and each committed identity
 *                          recovered bodylessly and compared. No answer is dropped in this mode.
 *   --mounted-proof-bounds the ordinary attempt ceiling of one challenge over the compiled listener: one
 *                          mismatching submission settled first, its counted slot, verdict and one
 *                          realized provider check read back on this driver's own connections; the
 *                          listener closed and restarted, after which the same authorized challenge and
 *                          the exact same submission recover that verdict bodylessly with no new slot
 *                          and no new check; then the two later ordered legitimate mismatches, the third
 *                          of which locks the challenge — three sequential counted slots and three
 *                          realized checks, one per reservation, the locked state, the released turn and
 *                          no grant, second issue, held slot or publication beyond the one prompt; a
 *                          further fresh submission afterwards, refused by the route's declared `409`
 *                          with nothing added; and then one ordinary valid fresh message of the same
 *                          principal, which the locked challenge can issue no proof for, refused by
 *                          that same declared `409` through a lane of its own — one attributed send
 *                          answer, no receipt for it, no admission, receipt identity, fingerprint,
 *                          turn or transcript moved, one further `challenge_not_pending` guard
 *                          decision, and the proof bounds exactly as the lock settled them. What that
 *                          last refusal states is that this lock renewed nothing; renewal after an
 *                          expiry is the compiled prepared-recovery lane's own observation.
 *   --mounted-page-append  the ordinary append boundary of one verified transcript over one compiled
 *                          listener, on its own pair named together by
 *                          `CONVERSATIONS_HTTP_PAGE_APPEND_APPLICATION_DSN` and `…_LEDGER_DSN`: one
 *                          authorized start, one predetermined factual message and one ordinary proof
 *                          that settles the case, then the three members one admission, one issuance
 *                          and one completion committed independently — the receipt's inbound, the
 *                          issued prompt and the guarded reply — with the slot released; the size-one
 *                          first page of that order and the continuation it really issues, walked once
 *                          as a baseline and kept as the exact token resumed later; then one distinct
 *                          follow-up message on the same verified conversation, whose committed inbound
 *                          and guarded reply follow the original three with its receipt compared
 *                          against the answer's own identity and instant; the token issued before the
 *                          append read again to its null end, answering exactly its original suffix
 *                          and nothing appended; and a new first page with a fresh cursor walk
 *                          delivering the whole appended order.
 *   --mounted-origin-rollout
 *                          one ordinary process handoff of an origin cutover, on one loopback port
 *                          reused in order. The approved previous fence-aware tree is named by
 *                          `CONVERSATIONS_HTTP_COMPATIBLE_TREE`, read once at lane start: its Git HEAD
 *                          is the pinned commit, its compiled `apps/api/dist/main.js` exists, and the
 *                          digest of that artifact and of this checkout's candidate are printed as
 *                          labels. Both flag-off processes of the lane are handed one private
 *                          `CONCIERGE_CHAT_SESSION_FILE` of the lane's own — the legacy session store
 *                          is a file in both revisions — so the session one of them starts is the
 *                          session the other finds again; the enabled candidate is not handed it,
 *                          because no request of this lane reads a legacy session from that surface.
 *                          A flag-off process of that tree answers mounted health, starts one ordinary
 *                          legacy web-chat session and reads that session's own conversation back
 *                          under its exact header, and answers no v1 route; it is then stopped with its
 *                          own SIGTERM and must leave without escalation, having still been running
 *                          when the signal was sent, after which the port it bound really refuses
 *                          connections. Every writer of the lane is admitted the same way: a real
 *                          `SIGTERM` exit without escalation and a port that refuses connections are
 *                          the prerequisite of starting the next one, and a missing prerequisite stops
 *                          the lane with one fixed diagnostic instead of putting traffic beside a
 *                          process that may still be alive. Each of the four processes is read from
 *                          `/proc` — the interpreter it runs and the entry its own argument vector
 *                          names — and has to be a distinct process before its traffic is scored. This
 *                          checkout's principal is provisioned after the old process is gone and
 *                          before the enabled candidate exists, never beside a writer. The enabled
 *                          candidate then starts on the same port and holds one ordinary start and one
 *                          ordinary send at its stable awaiting-verification state, whose committed
 *                          rows and the provider's own separate counts are read on the driver's
 *                          connections. It stops normally, the flag-off compatible process takes the
 *                          port as a rollback, answers mounted health, no v1 route, the same legacy
 *                          session resumed and fresh legacy traffic, and leaves the held Conversations
 *                          identity and the provider counts exactly as the candidate committed them —
 *                          so the disabled process is shown not to have drained that work. Finally the
 *                          enabled candidate returns as a distinct process, replays the exact start key
 *                          and the exact bodyless receipt retry without entering the provider, and then
 *                          finishes the held turn: the exact challenge the earlier candidate issued,
 *                          answered with this fixture's code as one ordinary new proof, is read back as
 *                          one verified verdict, one completed continuation, one published reply and
 *                          the released slot, with exactly one matched provider proof and no second
 *                          receipt. That completion is pending verification recovery — a turn this
 *                          lane knowingly left awaiting verification — followed by an ordinary new
 *                          proof, not the reconciliation of a preexisting pending, in-flight or unknown
 *                          legacy mutation; nothing of this lane ever was ambiguous. What it does not
 *                          claim is stated in its own line: no exclusive database-principal
 *                          revocation, no in-flight mutation drain, no stale-lease takeover, no
 *                          pre-fence SQL writer and no queued legacy operation reconciled.
 *
 * Each mode writes into a fresh pair of its own, named together, and no one of them is a database of
 * the journeys or of the negative lane.
 */
const MOUNTED_MODE_FLAGS = [
  '--mounted-intake',
  '--mounted-single-turn',
  '--mounted-first-writer',
  '--mounted-proof-bounds',
  '--mounted-page-append',
  '--mounted-origin-rollout',
];
/** The one opt-in this file reads from its own argv: the parser-only block, never an environment. */
const PARSER_CONTRACT_FLAG = '--parser-contract';
const ARGV = process.argv.slice(2);
const PARSER_FLAGS = ARGV.filter((entry) => entry === PARSER_CONTRACT_FLAG).length;
if (PARSER_FLAGS > 1) fatal(`${PARSER_CONTRACT_FLAG} is passed at most once.`);
const PARSER_CONTRACT = PARSER_FLAGS === 1;
const MODE = (() => {
  const argv = ARGV.filter((entry) => entry !== PARSER_CONTRACT_FLAG);
  if (argv.length === 0) return null;
  if (argv.length !== 1 || !MOUNTED_MODE_FLAGS.includes(argv[0])) {
    fatal(`pass no argument for the full journey, or exactly one of ${MOUNTED_MODE_FLAGS.join(', ')}.`);
  }
  return argv[0];
})();
if (PARSER_CONTRACT && MODE !== null) {
  fatal(`${PARSER_CONTRACT_FLAG} selects the ordinary journey and cannot be combined with a mounted mode.`);
}

const APP_ORIGIN = `http://${HOST}:${APP_PORT}`;
const AI_ORIGIN = `http://${HOST}:${AI_PORT}`;
const AI_MISMATCH_ORIGIN = `http://${HOST}:${AI_MISMATCH_PORT}`;
const BASE_PATH = '/v1/conversations';

/** One number in the port range, read from an optional variable and otherwise its documented default. */
function literalPort(variable, fallback) {
  const raw = process.env[variable]?.trim() ?? '';
  if (raw === '') return fallback;
  if (!/^[0-9]{1,5}$/u.test(raw)) fatal(`${variable} must be a decimal port number.`);
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1024 || port > 65_535) fatal(`${variable} must be a port a process may bind.`);
  return port;
}

/** One required variable, refused by name and never by value. */
function requiredVariable(variable) {
  const value = process.env[variable]?.trim() ?? '';
  if (value === '') fatal(`${variable} is required.`);
  return value;
}

// ------------------------------------------------------------------------------- run material

/**
 * The material one run generates and every process of it shares.
 *
 * The secret, the tokens and the verification code are generated here and travel only in child
 * environments or request headers. Nothing here is written to the repository, an output line or a
 * command line.
 */
const keyMaterial = (label) => createHash('sha256').update(`teekirol/http-acceptance/${label}`).digest('base64url');
const KID_SECRET = randomBytes(32).toString('base64url');
const READ_ONLY_KID_SECRET = randomBytes(32).toString('base64url');
const OPERATOR_TOKEN = `synthetic-http-operator-${randomBytes(16).toString('hex')}`;
const AI_SERVICE_TOKEN = `synthetic-http-assistant-${randomBytes(16).toString('hex')}`;
const VERIFICATION_CODE = String(100_000 + (randomBytes(4).readUInt32BE(0) % 900_000));

/**
 * The documented wrong answer this lane gives, derived from the fixture's own code.
 *
 * It is a well-formed synthetic answer of the same six-digit shape that is never the fixture's code,
 * so what the surface records is an ordinary mismatch and not a malformed submission.
 */
const WRONG_CODE = String(((Number(VERIFICATION_CODE) - 100_000 + 1) % 900_000) + 100_000);

const BEARER = `tkc_${KID_ID}.${KID_SECRET}`;
const READ_ONLY_BEARER = `tkc_${READ_ONLY_KID_ID}.${READ_ONLY_KID_SECRET}`;

/** The private scratch root of this run: every manifest, fixture directory and log lives under it. */
const RUN_ROOT = mkdtempSync(join(tmpdir(), 'teekirol-http-fixture-'));
/**
 * The optional root this run leaves its bounded observations in, or `null` when none was named.
 *
 * A named root is fresh and empty for each run: a file already in it is some earlier run's and is not
 * evidence of this one. Because a run whose contributing checks failed writes no file at all, the
 * summary says out loud whether this run wrote one.
 */
const RETAINED_ROOT = (() => {
  const configured = process.env.CONVERSATIONS_HTTP_FIXTURE_ROOT?.trim() ?? '';
  if (configured === '') return null;
  let root;
  try {
    root = realpathSync(configured);
  } catch {
    return fatal('CONVERSATIONS_HTTP_FIXTURE_ROOT must be an existing directory.');
  }
  if (!statSync(root).isDirectory()) fatal('CONVERSATIONS_HTTP_FIXTURE_ROOT must be an existing directory.');
  if ((statSync(root).mode & 0o077) !== 0) fatal('CONVERSATIONS_HTTP_FIXTURE_ROOT must be private (0700 or stricter).');
  return root;
})();

/**
 * The name of the fixture provider's own booking ledger inside a retained root.
 *
 * The composed application already reads `CONCIERGE_BOOKING_FIXTURE_FILE`, and its default lives in
 * the per-process `CONCIERGE_FIXTURE_DIR` this run deletes. When an operator names a private retained
 * root, that root is where the ledger belongs: it is outside the transient credential scratch, so a
 * coordinator can read the realized booking effects after both journeys.
 */
const BOOKING_FIXTURE_NAME = 'booking-fixture.json';

/** A fresh private directory under this run's scratch root. */
function privateDir(prefix) {
  const dir = mkdtempSync(join(RUN_ROOT, prefix));
  chmodSync(dir, 0o700);
  return dir;
}

// ------------------------------------------------------------------------------- preconditions

for (const [label, path] of [
  ['main', join(API_DIR, 'dist/main.js')],
  ['provision', join(API_DIR, 'dist/conversations/provision.js')],
  ['database-url', join(API_DIR, 'dist/conversations/database-url.js')],
  ['handoff-copy', join(API_DIR, 'dist/conversations/handoff-copy.js')],
]) {
  if (!existsSync(path)) fatal(`the compiled artifact ${label} is missing. Run \`pnpm build\` first.`);
}
if (!existsSync(LEDGER_DDL)) fatal('the provider ledger DDL is missing from this checkout.');
if (!existsSync(CANDIDATE_ARTIFACT)) fatal('the checked-in Conversations OpenAPI artifact is missing from this checkout.');

/**
 * The interpreter this run's assistant is started with, and the one that loads the artifact below.
 *
 * It is required here, before the contract and before the installation is resolved, because the same
 * interpreter does both: its own PyYAML (supplied by the repository's `uvicorn[standard]` requirement)
 * loads the installed artifact, so no YAML grammar is carried in this driver.
 */
const PYTHON = requiredVariable('CONVERSATIONS_HTTP_PYTHON');
if (!existsSync(PYTHON)) fatal('CONVERSATIONS_HTTP_PYTHON must name an existing interpreter.');

/**
 * The external project's installation, and the contract that installation really ships.
 *
 * The order is the finding: the external package is resolved first — inside its own
 * `node_modules/@teekirol/conversations`, with the entry the consumer's own resolution names — and
 * only then is its own `openapi/v1.yaml` read, canonicalized and contained by that same install.
 * Those installed bytes are compared with the checked-in candidate before a single fact is taken
 * from them, and a missing, escaped, unreadable or mismatched artifact ends this run here. There is
 * no fallback: the checkout's copy is never loaded in place of the installed one, so what this run
 * holds the surface against is the artifact a partner's install carries.
 *
 * `digest` and `candidateDigest` are the same value by construction; the digest is printed below, so
 * the evidence names the exact bytes this run compared rather than asserting equality in prose.
 */
const CONSUMER_DIR = requiredVariable('CONVERSATIONS_HTTP_CONSUMER_DIR');
const INSTALLATION = (() => {
  try {
    return resolveInstalledContractArtifact({
      consumerDir: CONSUMER_DIR,
      repositoryRoot: ROOT,
      candidatePath: CANDIDATE_ARTIFACT,
    });
  } catch (error) {
    if (error instanceof InstalledArtifactRefusal) {
      return fatal(`the external installation is refused (${error.code}): ${error.message}.`);
    }
    return fatal(`the external installation could not be resolved (${error?.code ?? error?.name ?? 'error'}).`);
  }
})();

/** The real published entry a partner imports, resolved inside the installation above. */
const CONSUMER_ENTRY = INSTALLATION.entry;

/**
 * The contract this run holds its own answers against, read once before anything starts.
 *
 * The facts come from the *installed* artifact, loaded by the configured interpreter's own safe YAML
 * loader, so the expected statuses, response header names, DTO names, allowed values, `$ref` targets
 * and `allOf` intersections are the published ones rather than a second table kept beside them. A
 * loader that cannot place the artifact refuses here: a parity check against a half-read contract
 * would only prove itself.
 */
const CONTRACT = (() => {
  try {
    return readContractArtifact({ path: INSTALLATION.artifactPath, interpreter: PYTHON });
  } catch {
    return fatal('the installed Conversations OpenAPI artifact could not be read by CONVERSATIONS_HTTP_PYTHON.');
  }
})();

/**
 * The contract's own request bound, in wire bytes: `x-teekirol-max-request-bytes`.
 *
 * It is read from the artifact this run holds every answer against, never kept as a second table,
 * and a document that declares none is refused by the lane below rather than defaulted here.
 */
const WIRE_BOUND = CONTRACT.maxRequestBytes;

/** The shared loopback rule the compiled process itself applies, used before opening anything. */
const { checkLoopbackDatabaseUrlFor } = apiRequire('./dist/conversations/database-url.js');
const { DEFAULT_GUARD_SETTINGS, challengeSubmissionRequestId } = apiRequire('@teekirol/guardrails');
const { HANDOFF_REQUESTED_REPLY } = apiRequire('./dist/conversations/handoff-copy.js');
const { PrismaClient } = apiRequire('@teekirol/db');

/** One configured DSN, checked by the rule the compiled process will apply to it. */
function checkedDsn(variable) {
  const checked = checkLoopbackDatabaseUrlFor(variable, process.env[variable] ?? '');
  if (!checked.ok) fatal(checked.issue);
  let host;
  try {
    host = new URL(checked.url).hostname;
  } catch {
    return fatal(`${variable} must be a PostgreSQL URL.`);
  }
  if (host !== '127.0.0.1' && host !== '::1' && host !== '[::1]') {
    fatal(`${variable} must name a literal numeric loopback address.`);
  }
  return checked;
}

/** One configured DSN, checked by the rule the compiled process applies, or null when it is unset. */
function optionalDsn(variable) {
  const raw = process.env[variable]?.trim() ?? '';
  return raw === '' ? null : checkedDsn(variable);
}

/**
 * One lane's application database and its provider ledger: two stores, named together or not at all.
 *
 * The variable each half was named by travels with it, because a precondition refusal has to name the
 * variable an operator exported and never one this file happens to use internally.
 */
function namedPair(applicationVariable, ledgerVariable) {
  const application = optionalDsn(applicationVariable);
  const ledger = optionalDsn(ledgerVariable);
  if ((application === null) !== (ledger === null)) {
    fatal(`${applicationVariable} and ${ledgerVariable} must be named together.`);
  }
  if (application === null) return null;
  if (application.database === ledger.database) {
    fatal(`${applicationVariable} and ${ledgerVariable} must name two different databases.`);
  }
  return {
    application: { ...application, variable: applicationVariable },
    ledger: { ...ledger, variable: ledgerVariable },
  };
}

/**
 * The journeys' own pair, and the pair the running unit writes into.
 *
 * The full journey and the opt-in negative lane are always `DATABASE_URL` and its provider ledger. A
 * mounted mode writes conversations of its own into *its* pair instead, so it replaces `activePair`
 * before any fixture environment is built: everything below reads the pair of the unit that is
 * really running, and no count of one unit is ever read from another's store.
 */
const JOURNEY_PAIR = namedPair('DATABASE_URL', 'CONVERSATIONS_FIXTURE_LEDGER_DSN');
let activePair = JOURNEY_PAIR;

/** The pair of the unit that is running, or a refusal naming what is missing. */
function pair() {
  if (activePair === null) fatal('this lane needs an application database and a provider ledger.');
  return activePair;
}

// ------------------------------------------------------- the shared booking fixture measurement

/**
 * The optional, all-or-none measurement of an independently provisioned shared booking fixture.
 *
 * A synthetic shared fixture is a separate compiled provider process on its own loopback port with its
 * own insert-only invocation ledger, so the application is handed its origin, its bearer and the flag
 * that selects it and nothing else: never the recorder's DSN, its recording key or the auditor
 * credential. With none of the five variables named this resolves to `null`, every function below
 * returns at its first line, and the journeys run exactly as they did.
 */
const SHARED_BOOKING_VARIABLES = [
  'CONVERSATIONS_HTTP_BOOKING_URL',
  'CONVERSATIONS_HTTP_BOOKING_TOKEN',
  'CONVERSATIONS_HTTP_BOOKING_AUDITOR_DSN',
  'CONVERSATIONS_HTTP_BOOKING_RUN_ID',
  'CONVERSATIONS_HTTP_BOOKING_STATE_FILE',
];

/** The one origin spelling the compiled process itself accepts for a shared fixture. */
const SHARED_BOOKING_ORIGIN = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/u;
const SHARED_BOOKING_TOKEN_MINIMUM = 32;
const SHARED_BOOKING_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SHARED_BOOKING_LEDGER = 'acceptance_booking_invocation';

const SHARED_BOOKING = (() => {
  const named = SHARED_BOOKING_VARIABLES.filter((variable) => (process.env[variable]?.trim() ?? '') !== '');
  if (named.length === 0) return null;
  if (named.length !== SHARED_BOOKING_VARIABLES.length) {
    const missing = SHARED_BOOKING_VARIABLES.filter((variable) => !named.includes(variable));
    return fatal(`the shared booking fixture is measured all or none: ${missing.join(', ')} must be named too.`);
  }
  const origin = process.env.CONVERSATIONS_HTTP_BOOKING_URL.trim();
  if (!SHARED_BOOKING_ORIGIN.test(origin)) {
    fatal('CONVERSATIONS_HTTP_BOOKING_URL must be a literal http://127.0.0.1:<port> origin, with no credentials, path, query or fragment.');
  }
  const token = process.env.CONVERSATIONS_HTTP_BOOKING_TOKEN.trim();
  if (token.length < SHARED_BOOKING_TOKEN_MINIMUM) {
    fatal(`CONVERSATIONS_HTTP_BOOKING_TOKEN must be at least ${SHARED_BOOKING_TOKEN_MINIMUM} characters: the shared fixture has no default bearer.`);
  }
  const borrowed = [OPERATOR_TOKEN, AI_SERVICE_TOKEN, VERIFICATION_CODE, KID_SECRET, READ_ONLY_KID_SECRET, BEARER, READ_ONLY_BEARER];
  if (borrowed.includes(token)) {
    fatal('CONVERSATIONS_HTTP_BOOKING_TOKEN must be the shared fixture\'s own synthetic bearer, not a credential of this run.');
  }
  const auditor = checkedDsn('CONVERSATIONS_HTTP_BOOKING_AUDITOR_DSN');
  if (JOURNEY_PAIR !== null && [JOURNEY_PAIR.application.database, JOURNEY_PAIR.ledger.database].includes(auditor.database)) {
    fatal('CONVERSATIONS_HTTP_BOOKING_AUDITOR_DSN must name a database of its own: the invocation ledger is read through neither this unit\'s application store nor its provider ledger.');
  }
  const runId = process.env.CONVERSATIONS_HTTP_BOOKING_RUN_ID.trim();
  if (!SHARED_BOOKING_UUID.test(runId)) fatal('CONVERSATIONS_HTTP_BOOKING_RUN_ID must be a uuid: every ledger row is scoped to one run.');
  const stateFile = process.env.CONVERSATIONS_HTTP_BOOKING_STATE_FILE.trim();
  if (!isAbsolute(stateFile)) fatal('CONVERSATIONS_HTTP_BOOKING_STATE_FILE must be an absolute path.');
  const stateRoot = dirname(stateFile);
  let stateRootPrivate = false;
  try {
    stateRootPrivate = statSync(stateRoot).isDirectory() && (statSync(stateRoot).mode & 0o077) === 0;
  } catch {
    stateRootPrivate = false;
  }
  if (!stateRootPrivate) {
    fatal('CONVERSATIONS_HTTP_BOOKING_STATE_FILE must be named inside an existing private (0700 or stricter) fixture directory.');
  }
  return { origin, token, auditor, runId, stateFile, stateRoot };
})();

/**
 * The opt-in ordinary negative lane's own pair of fresh databases, or null when it is not opted in.
 *
 * The lane writes conversations of its own, so it is given two databases of its own rather than the
 * pair above: the two journeys keep their exact counts, and this lane counts what it wrote where it
 * wrote it. The pair is named together or not at all, and neither may be one of the two databases
 * above — the lane is meant to be counted on its own, not to move the evidence of the journeys.
 */
const EXTRA = (() => {
  const application = process.env.CONVERSATIONS_HTTP_EXTRA_APPLICATION_DSN?.trim() ?? '';
  const ledger = process.env.CONVERSATIONS_HTTP_EXTRA_LEDGER_DSN?.trim() ?? '';
  if (application === '' && ledger === '') return null;
  if (application === '' || ledger === '') {
    fatal('CONVERSATIONS_HTTP_EXTRA_APPLICATION_DSN and CONVERSATIONS_HTTP_EXTRA_LEDGER_DSN must be named together.');
  }
  const extraApplication = checkedDsn('CONVERSATIONS_HTTP_EXTRA_APPLICATION_DSN');
  const extraLedger = checkedDsn('CONVERSATIONS_HTTP_EXTRA_LEDGER_DSN');
  const named = [extraApplication.database, extraLedger.database];
  if (new Set(named).size !== 2) {
    fatal('CONVERSATIONS_HTTP_EXTRA_APPLICATION_DSN and CONVERSATIONS_HTTP_EXTRA_LEDGER_DSN must name two different databases.');
  }
  if (JOURNEY_PAIR !== null
    && (named.includes(JOURNEY_PAIR.application.database) || named.includes(JOURNEY_PAIR.ledger.database))) {
    fatal('the extra lane must name two fresh databases of its own, not DATABASE_URL or the provider ledger.');
  }
  return { application: extraApplication, ledger: extraLedger };
})();

// -------------------------------------------------- the opt-in mounted intake, single-turn and first-writer lanes

/**
 * The mounted intake lane's own fresh pair, the single-turn lane's and the first-writer lane's.
 *
 * All three are resolved here, after the preconditions that own the compiled artifacts and the
 * installed contract, and each is refused if it names a database of the journeys or of the negative
 * lane. The selection itself is read before any precondition, so a misspelled argument is a usage
 * refusal and not a report about a missing artifact.
 */
const INTAKE_PAIR = namedPair('CONVERSATIONS_HTTP_INTAKE_APPLICATION_DSN', 'CONVERSATIONS_HTTP_INTAKE_LEDGER_DSN');
const TURN_PAIR = namedPair('CONVERSATIONS_HTTP_TURN_APPLICATION_DSN', 'CONVERSATIONS_HTTP_TURN_LEDGER_DSN');
const FIRST_WRITER_PAIR = namedPair(
  'CONVERSATIONS_HTTP_FIRST_WRITER_APPLICATION_DSN',
  'CONVERSATIONS_HTTP_FIRST_WRITER_LEDGER_DSN',
);
const PROOF_BOUNDS_PAIR = namedPair(
  'CONVERSATIONS_HTTP_PROOF_BOUNDS_APPLICATION_DSN',
  'CONVERSATIONS_HTTP_PROOF_BOUNDS_LEDGER_DSN',
);
const PAGE_APPEND_PAIR = namedPair(
  'CONVERSATIONS_HTTP_PAGE_APPEND_APPLICATION_DSN',
  'CONVERSATIONS_HTTP_PAGE_APPEND_LEDGER_DSN',
);
const ROLLOUT_PAIR = namedPair(
  'CONVERSATIONS_HTTP_ROLLOUT_APPLICATION_DSN',
  'CONVERSATIONS_HTTP_ROLLOUT_LEDGER_DSN',
);

/** The pair each mounted mode writes into, and the two variables that name it. */
const MODE_PAIRS = {
  '--mounted-intake': {
    pair: INTAKE_PAIR,
    variables: ['CONVERSATIONS_HTTP_INTAKE_APPLICATION_DSN', 'CONVERSATIONS_HTTP_INTAKE_LEDGER_DSN'],
  },
  '--mounted-single-turn': {
    pair: TURN_PAIR,
    variables: ['CONVERSATIONS_HTTP_TURN_APPLICATION_DSN', 'CONVERSATIONS_HTTP_TURN_LEDGER_DSN'],
  },
  '--mounted-first-writer': {
    pair: FIRST_WRITER_PAIR,
    variables: [
      'CONVERSATIONS_HTTP_FIRST_WRITER_APPLICATION_DSN',
      'CONVERSATIONS_HTTP_FIRST_WRITER_LEDGER_DSN',
    ],
  },
  '--mounted-proof-bounds': {
    pair: PROOF_BOUNDS_PAIR,
    variables: [
      'CONVERSATIONS_HTTP_PROOF_BOUNDS_APPLICATION_DSN',
      'CONVERSATIONS_HTTP_PROOF_BOUNDS_LEDGER_DSN',
    ],
  },
  '--mounted-page-append': {
    pair: PAGE_APPEND_PAIR,
    variables: [
      'CONVERSATIONS_HTTP_PAGE_APPEND_APPLICATION_DSN',
      'CONVERSATIONS_HTTP_PAGE_APPEND_LEDGER_DSN',
    ],
  },
  '--mounted-origin-rollout': {
    pair: ROLLOUT_PAIR,
    variables: ['CONVERSATIONS_HTTP_ROLLOUT_APPLICATION_DSN', 'CONVERSATIONS_HTTP_ROLLOUT_LEDGER_DSN'],
  },
};

/** The selected mode's pair, or null when no mode was named. */
const SELECTED_PAIR = MODE === null ? null : MODE_PAIRS[MODE].pair;

if (MODE !== null && SELECTED_PAIR === null) {
  fatal(`${MODE} needs its own fresh pair: name ${MODE_PAIRS[MODE].variables.join(' and ')}.`);
}

// A mode pair is a fresh store of its own: it may be neither database of the journeys nor either of
// the negative lane's, so its counts are its own and never move another unit's evidence.
for (const [flag, candidate] of [
  ['CONVERSATIONS_HTTP_INTAKE_APPLICATION_DSN', INTAKE_PAIR],
  ['CONVERSATIONS_HTTP_TURN_APPLICATION_DSN', TURN_PAIR],
  ['CONVERSATIONS_HTTP_FIRST_WRITER_APPLICATION_DSN', FIRST_WRITER_PAIR],
  ['CONVERSATIONS_HTTP_PROOF_BOUNDS_APPLICATION_DSN', PROOF_BOUNDS_PAIR],
  ['CONVERSATIONS_HTTP_PAGE_APPEND_APPLICATION_DSN', PAGE_APPEND_PAIR],
  ['CONVERSATIONS_HTTP_ROLLOUT_APPLICATION_DSN', ROLLOUT_PAIR],
]) {
  if (candidate === null) continue;
  const claimed = [
    JOURNEY_PAIR?.application.database,
    JOURNEY_PAIR?.ledger.database,
    EXTRA?.application.database,
    EXTRA?.ledger.database,
  ];
  if (claimed.includes(candidate.application.database) || claimed.includes(candidate.ledger.database)) {
    fatal(`${flag} must name two fresh databases of its own, not the journeys' pair or the negative lane's.`);
  }
}

/**
 * The second compiled listener's own port, bound only by `--mounted-intake`'s replay lane and by
 * `--mounted-first-writer`'s two-listener races.
 *
 * Two real processes are what each equal replay pair and each racing pair has to reach — one call per
 * listener — so this is a listener of its own and never one of the ports above. It is taken from the
 * environment when the operator names it and otherwise from the first free neighbour of the documented
 * defaults, and a named value that is one of the other ports is refused rather than silently replaced.
 */
const SECOND_APP_PORT = (() => {
  const taken = new Set([APP_PORT, AI_PORT, AI_MISMATCH_PORT]);
  const raw = process.env.CONVERSATIONS_HTTP_SECOND_APP_PORT?.trim() ?? '';
  if (raw !== '') {
    const named = literalPort('CONVERSATIONS_HTTP_SECOND_APP_PORT', APP_PORT);
    if (taken.has(named)) {
      fatal('CONVERSATIONS_HTTP_SECOND_APP_PORT must differ from every other port this run binds.');
    }
    return named;
  }
  for (const candidate of [16_473, 16_474, 16_475, 16_470]) {
    if (!taken.has(candidate)) return candidate;
  }
  return fatal('no spare loopback port is available for the second compiled listener.');
})();
const SECOND_APP_ORIGIN = `http://${HOST}:${SECOND_APP_PORT}`;

/**
 * The literal loopback ports this run binds are checked to be free before anything starts.
 *
 * A port that already answers belongs to another process — an earlier run's listener, for one — and
 * this driver would otherwise be observing that process's state instead of its own, so it refuses
 * rather than guesses. `extra` is how a lane adds a listener of its own, and `includeRefusal` is how
 * a mounted mode drops the port only the journey's refused boot binds; the journey itself names
 * neither, so its own three ports are exactly what it checks.
 */
async function requireFreePorts({ extra = [], includeRefusal = true } = {}) {
  const ports = [
    ['application', APP_PORT],
    ['assistant', AI_PORT],
    ...(includeRefusal ? [['refusal assistant', AI_MISMATCH_PORT]] : []),
    ...extra,
  ];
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

/**
 * The application database has to be this fixture's own, empty one.
 *
 * Provisioning is immutable by design, so a database that already holds a provisioned kid for this
 * company can only answer a *new* run's manifest with a refusal. That is a precondition, not a
 * finding: the operator's dedicated, migrated database is expected to be fresh.
 */
async function requireFreshApplicationDatabase({ variable = 'DATABASE_URL', url = pair().application.url } = {}) {
  const client = new PrismaClient({ datasourceUrl: url });
  try {
    const rows = await client.$queryRawUnsafe(
      'SELECT count(*)::int AS count FROM "ConversationKid" WHERE "companyId" = $1::uuid',
      COMPANY_ID,
    );
    if (Number(rows[0]?.count ?? 0) !== 0) {
      fatal(`${variable} already holds a provisioned kid: run this journey against a fresh migrated database.`);
    }
  } catch {
    fatal(`${variable} could not be read: it must be the migrated application database.`);
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * The provider ledger's four tables, proved present on a read-only connection.
 *
 * The DDL itself is the operator's own setup step — `psql ... -f fixture-issuance-ledger.sql`, which
 * that file documents — so this driver applies no schema of its own, splits no SQL and writes
 * nothing to the ledger. What it does is what an operator can check afterwards: the four tables the
 * fixture provider writes into are there in *this* database, before anything of this run is asked of
 * it. A missing table is a precondition, not a finding.
 */
async function requireProviderLedgerTables({
  variable = 'CONVERSATIONS_FIXTURE_LEDGER_DSN',
  url = pair().ledger.url,
  label = 'the provider ledger',
} = {}) {
  const client = new PrismaClient({ datasourceUrl: url });
  try {
    const rows = await client.$queryRawUnsafe(`
      SELECT to_regclass('conversations_fixture.issuance_invocation') IS NOT NULL AS "issuanceInvocation",
             to_regclass('conversations_fixture.issuance_acceptance') IS NOT NULL AS "issuanceAcceptance",
             to_regclass('conversations_fixture.proof_check_invocation') IS NOT NULL AS "proofInvocation",
             to_regclass('conversations_fixture.proof_check_result') IS NOT NULL AS "proofResult"
    `);
    const row = rows[0] ?? {};
    const present = row.issuanceInvocation === true && row.issuanceAcceptance === true
      && row.proofInvocation === true && row.proofResult === true;
    if (!present) {
      fatal(`${variable} has no four fixture tables: apply fixture-issuance-ledger.sql with psql first.`);
    }
    check(`${label} carries its own four tables, read only`, present);
  } catch {
    fatal(`${variable} could not be read: it must be the dedicated, empty ledger database.`);
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

// ------------------------------------------------------------------------------ child processes

/**
 * One bounded capture of a child's output: the tail is kept, nothing is ever printed raw.
 *
 * `input` is how a child that reads a request body receives it: the bytes travel over the child's
 * own stdin and are never an argument of the command that runs it.
 */
function captureProcess({ label, command, args, env, cwd, input = null }) {
  const child = spawn(command, args, { env, cwd, stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
  const state = { label, child, stdout: '', stderr: '', code: undefined, signal: undefined };
  const append = (text, into) => (into + text).slice(-CAPTURE_LIMIT);
  child.stdout?.on('data', (chunk) => {
    state.stdout = append(chunk.toString('utf8'), state.stdout);
  });
  child.stderr?.on('data', (chunk) => {
    state.stderr = append(chunk.toString('utf8'), state.stderr);
  });
  if (input !== null) child.stdin?.end(input);
  state.exited = new Promise((settle) => {
    child.once('exit', (code, signal) => {
      state.code = code;
      state.signal = signal;
      settle({ code, signal });
    });
  });
  return state;
}

/**
 * One bounded delay this driver can cancel.
 *
 * A `setTimeout` still pending is a live handle: raced by itself it settles the race, but left
 * uncleared it keeps Node's event loop open after the child it guarded has already exited, so a run
 * that printed its summary would hang instead of ending. Every bounded race below clears its own.
 */
function boundedDelay(milliseconds) {
  let timer;
  const promise = new Promise((settle) => {
    timer = setTimeout(() => settle(null), milliseconds);
  });
  return { promise, clear: () => clearTimeout(timer) };
}

/** Stop one child: a signal first, then the only escalation this driver makes. */
async function stopProcess(state) {
  if (state === null || state === undefined || state.code !== undefined) return;
  state.child.kill('SIGTERM');
  const grace = boundedDelay(10_000);
  const settled = await Promise.race([state.exited, grace.promise]);
  grace.clear();
  if (settled === null && state.code === undefined) {
    state.child.kill('SIGKILL');
    await state.exited;
  }
}

/** One native request, bounded in time, with the parsed body when it was JSON. */
async function httpJson(url, init = {}) {
  const response = await fetch(url, { redirect: 'error', ...init, signal: AbortSignal.timeout(HTTP_TIMEOUT_MS) });
  const text = await response.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  return { status: response.status, headers: response.headers, text, body };
}

/**
 * One request whose entity travels as ordinary HTTP chunks, with no declared length.
 *
 * The contract's bound is the *streamed* entity as well as a declared one, and this is the only way
 * to exercise that half: native Fetch and `curl --data-binary` both state a length, so an oversized
 * entity would be refused before a byte of it was read. Each write here is one piece of the entity,
 * so the transport frames them and the surface's pre-parser adapter is what measures the stream.
 *
 * The answer is read like every other answer of this driver. A transport error is reported as no
 * answer at all rather than as a failure of the surface, and a refusal that arrives while the tail
 * of the entity is still queued still settles on the answer that really arrived.
 */
function streamedRequest({ path, headers, body, chunkBytes = 4_096 }) {
  const entity = Buffer.from(body, 'utf8');
  return new Promise((settle) => {
    let finished = false;
    const finish = (answer) => {
      if (finished) return;
      finished = true;
      settle(answer);
    };
    const unanswered = { ok: false, status: 0, headers: {}, text: '', body: undefined };
    const request = httpRequest(
      {
        host: HOST,
        port: APP_PORT,
        method: 'POST',
        path,
        headers: { ...headers, 'transfer-encoding': 'chunked' },
      },
      (response) => {
        const chunks = [];
        let size = 0;
        response.on('data', (chunk) => {
          size += chunk.length;
          if (size <= CAPTURE_LIMIT) chunks.push(chunk);
        });
        response.on('error', () => finish(unanswered));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed;
          try {
            parsed = text === '' ? undefined : JSON.parse(text);
          } catch {
            parsed = undefined;
          }
          finish({ ok: true, status: response.statusCode ?? 0, headers: response.headers, text, body: parsed });
        });
      },
    );
    request.setTimeout(HTTP_TIMEOUT_MS, () => request.destroy(new Error('bound')));
    request.on('error', () => finish(unanswered));
    for (let offset = 0; offset < entity.length; offset += chunkBytes) {
      request.write(entity.subarray(offset, Math.min(entity.length, offset + chunkBytes)));
    }
    request.end();
  });
}

/**
 * One request native Fetch will not state: a `GET` that carries an entity.
 *
 * The contract's shape stage refuses a non-empty body on the bodyless operations before it reads any
 * media type — `{}` on a `GET` is a `400` even without `Content-Type` — and Fetch refuses to send
 * such a request at all, because a `GET` body is a client-side error there. So this is the ordinary
 * node client: one declared length, the caller's own headers, and an answer read exactly like every
 * other answer of this driver, so the same declared-answer comparison applies to it.
 */
function requestWithBody({ method, path, headers, body }) {
  const entity = Buffer.from(body, 'utf8');
  return new Promise((settle) => {
    let finished = false;
    const finish = (answer) => {
      if (finished) return;
      finished = true;
      settle(answer);
    };
    const unanswered = { status: 0, headers: new Headers(), text: '', body: undefined };
    const request = httpRequest(
      {
        host: HOST,
        port: APP_PORT,
        method,
        path,
        headers: { ...headers, 'content-length': String(entity.length) },
      },
      (response) => {
        const chunks = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('error', () => finish(unanswered));
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed;
          try {
            parsed = text === '' ? undefined : JSON.parse(text);
          } catch {
            parsed = undefined;
          }
          const answered = new Headers();
          for (const [name, value] of Object.entries(response.headers)) {
            if (typeof value === 'string') answered.set(name, value);
            else if (Array.isArray(value)) for (const one of value) answered.append(name, one);
          }
          finish({ status: response.statusCode ?? 0, headers: answered, text, body: parsed });
        });
      },
    );
    request.setTimeout(HTTP_TIMEOUT_MS, () => request.destroy(new Error('bound')));
    request.on('error', () => finish(unanswered));
    request.end(entity);
  });
}

/**
 * One `POST` whose entity is stated as its own truthful `Content-Length`, in the shape every answer of
 * this driver is judged in: the helper above measures the entity it was handed and declares exactly
 * those bytes, so no lane states a framing header of its own. An answer that never arrived keeps
 * status `0` and fails every declared answer rather than passing as an empty success.
 */
async function declaredLengthRequest({ path, headers, body }) {
  const answer = await requestWithBody({ method: 'POST', path, headers, body });
  return {
    ok: answer.status !== 0,
    status: answer.status,
    headers: Object.fromEntries(answer.headers),
    text: answer.text,
    body: answer.body,
  };
}

/** Poll one bounded predicate until it settles or the documented timeout passes. */
async function waitFor(description, predicate, { timeoutMs = POLL_TIMEOUT_MS, intervalMs = POLL_INTERVAL_MS } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const answer = await predicate().catch(() => null);
    if (answer !== null && answer !== undefined && answer !== false) return answer;
    if (Date.now() >= deadline) fatal(`${description} did not settle within its bound.`);
    await new Promise((settle) => setTimeout(settle, intervalMs));
  }
}

/** Wait for one loopback health answer, or refuse the boot with its bounded exit state. */
async function waitForHealth(state, origin) {
  const deadline = Date.now() + READY_TIMEOUT_MS;
  for (;;) {
    if (state.code !== undefined) {
      fatal(`${state.label} exited before it was ready (code=${state.code ?? 'signal'}).`);
    }
    try {
      const answer = await httpJson(`${origin}/health`);
      if (answer.status === 200 && answer.body?.status === 'ok') return;
    } catch {
      // Not listening yet: the next attempt after the interval.
    }
    if (Date.now() >= deadline) fatal(`${state.label} did not answer its health route within its bound.`);
    await new Promise((settle) => setTimeout(settle, 250));
  }
}

// --------------------------------------------------------------------------- assistant processes

/** The explicit environment of one deterministic assistant: no live setting is inherited. */
function assistantEnv({ heldReply }) {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    TMPDIR: tmpdir(),
    PYTHONDONTWRITEBYTECODE: '1',
    TEEKIROL_AI_PROVIDER: 'deterministic',
    TEEKIROL_AI_HELD_REPLY_FIXTURE: heldReply ? 'true' : 'false',
    TEEKIROL_AI_SERVICE_TOKEN: AI_SERVICE_TOKEN,
    TEEKIROL_AI_COMPANY_ID: COMPANY_ID,
  };
}

function startAssistant({ label, port, heldReply }) {
  return captureProcess({
    label,
    command: PYTHON,
    args: ['-m', 'uvicorn', 'app.main:app', '--host', HOST, '--port', String(port)],
    env: assistantEnv({ heldReply }),
    cwd: AI_DIR,
  });
}

// ----------------------------------------------------------------------------------- the driver

/** The keyring variable values of this run: one version each, derived from fixed synthetic labels. */
const CREDENTIAL_KEYS = `v1=${keyMaterial('credential-keyring/v1')}`;
const SUBJECT_KEYS = `v1=${keyMaterial('subject-keyring/v1')}`;
const HANDLE_KEY = keyMaterial('handle/v1');
const CURSOR_KEY = keyMaterial('cursor/v1');

/** The manifest the offline provisioner reads: private, `0600`, inside this run's scratch root. */
const MANIFEST_PATH = join(privateDir('manifest-'), 'provisioning.json');

/**
 * The fixture configuration every compiled process of this run shares.
 *
 * The tenant, the keyrings, the ledger, the manifest and the assistant's signing token are the same
 * on both sides of the restart, so what a later process proves is the earlier process's durable
 * state. Only the flag, the fixture directory and (for one refusal) the assistant origin differ.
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
    DATABASE_URL: pair().application.url,
    CONVERSATIONS_FIXTURE_LEDGER_DSN: pair().ledger.url,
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
    // The provider's own booking ledger is named only when a private root is retained, and this file
    // never creates it: an absent ledger is the truthful record that this run realized no booking
    // write, and a present one is the fixture's own evidence a coordinator reads afterwards.
    ...(RETAINED_ROOT === null ? {} : { CONCIERGE_BOOKING_FIXTURE_FILE: join(RETAINED_ROOT, BOOKING_FIXTURE_NAME) }),
    // With a shared fixture measured, the compiled process is handed that process's origin and bearer
    // and the flag that selects it — and nothing else of the measurement. The recorder's DSN, its
    // recording key and the auditor's credential stay out of every child environment, and the compiled
    // configuration refuses the first two rather than defaulting them.
    ...(SHARED_BOOKING === null
      ? {}
      : {
        CONCIERGE_SHARED_BOOKING_FIXTURE: '1',
        CONCIERGE_SHARED_BOOKING_FIXTURE_URL: SHARED_BOOKING.origin,
        CONCIERGE_SHARED_BOOKING_FIXTURE_TOKEN: SHARED_BOOKING.token,
      }),
  };
}

/**
 * One compiled process's explicit environment.
 *
 * Each process gets its own trusted private fixture directory, and nothing of this process's
 * environment beyond the interpreter search path and a temporary directory is carried into it.
 * `port` is how a lane starts the same fixture composition as a second, independent listener; every
 * identity of the fixture — the tenant, the keyrings, the manifest and the assistant — stays the one
 * this run generated, so a second listener is another process of one authority and not another
 * fixture.
 */
function appEnv({ flag, port = APP_PORT, overrides = {} }) {
  const fixtureDir = privateDir('fixture-');
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    TMPDIR: tmpdir(),
    PORT: String(port),
    CONCIERGE_FIXTURE_DIR: fixtureDir,
    CONCIERGE_CONVERSATIONS_API_ENABLED: flag,
    ...conversationFixtureEnv(),
    ...overrides,
  };
}

/**
 * Start the compiled application, register it for the lifecycle close, then wait for its health.
 *
 * The registration is made the moment the process exists, not after it answers, so an application
 * this run started — the restarted one included — is always something the close has to stop. A
 * boot that never becomes ready keeps its documented refusal exit; what is registered here is what a
 * later failure, or the ordinary end of the run, still closes.
 *
 * `entry` and `cwd` are how one lane starts a *different* compiled tree: the origin-cutover lane
 * hands over from the approved previous fence-aware checkout, whose own `apps/api/dist/main.js` runs
 * inside its own root. Every other caller leaves both at this checkout's values, so the journeys and
 * the other mounted lanes are unchanged.
 */
async function startApplication({ label, env, origin = APP_ORIGIN, entry = join(API_DIR, 'dist/main.js'), cwd = ROOT }) {
  const state = captureProcess({
    label,
    command: process.execPath,
    args: [entry],
    env,
    cwd,
  });
  started.applications.push(state);
  await waitForHealth(state, origin);
  return state;
}

/** Forget one application the lifecycle no longer has to close: it was stopped where it was used. */
function untrackApplication(state) {
  const index = started.applications.indexOf(state);
  if (index !== -1) started.applications.splice(index, 1);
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
    kids: [
      { kid: KID_ID, secret: KID_SECRET, scopes: SCOPES, expiresAt: null },
      // The read-only kid exists so an insufficient scope is a refusal of this surface with a real
      // credential of this fixture, not a claim about one.
      { kid: READ_ONLY_KID_ID, secret: READ_ONLY_KID_SECRET, scopes: READ_ONLY_SCOPES, expiresAt: null },
    ],
  };
  writeFileSync(MANIFEST_PATH, `${JSON.stringify(document, null, 2)}\n`, { mode: 0o600 });
  chmodSync(MANIFEST_PATH, 0o600);
  return statSync(MANIFEST_PATH).mode & 0o777;
}

/**
 * Run the compiled offline provisioner against the private manifest and answer its exit code.
 *
 * `overrides` is how the opt-in lane provisions its own application database from the same private
 * manifest: the tenant, principal and both kids are provisioned once per database, so the lane
 * carries the same credential as the journeys above against databases of its own.
 */
async function runOfflineProvisioning({ prefix = '', processLabel = 'provision', overrides = {} } = {}) {
  const mode = writeProvisioningManifest();
  check(`${prefix}the provisioning manifest is private 0600`, mode === 0o600, `mode=${mode.toString(8)}`);
  const state = captureProcess({
    label: processLabel,
    command: process.execPath,
    args: [join(API_DIR, 'dist/conversations/provision.js')],
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      TMPDIR: tmpdir(),
      DATABASE_URL: pair().application.url,
      ...conversationFixtureEnv(),
      ...overrides,
    },
    cwd: ROOT,
  });
  const { code } = await state.exited;
  check(`${prefix}offline provisioning succeeds`, code === 0, `code=${code}`);
  // The offline entry is redacted by construction; this driver proves it for this run's material.
  const leaked = [KID_SECRET, READ_ONLY_KID_SECRET, VERIFICATION_CODE, OPERATOR_TOKEN, AI_SERVICE_TOKEN, 'postgresql://']
    .filter((value) => state.stdout.includes(value) || state.stderr.includes(value));
  check(`${prefix}offline provisioning prints no secret, code or DSN`, leaked.length === 0, `leaks=${leaked.length}`);
  check(
    `${prefix}offline provisioning reports both manifest kids`,
    state.stdout.includes(`kid=${KID_ID}`) && state.stdout.includes(`kid=${READ_ONLY_KID_ID}`),
    `stdout_digest=${digest(state.stdout)}`,
  );
}

// ------------------------------------------------------------------------------- wire assertions

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/**
 * One v1 answer from this driver's own Fetch, judged by the response its own operation declares.
 *
 * `status` names the success a lane expects, `code` the refusal it exercises; the artifact answers
 * which status, which required headers and which body that is. The transport facts every answer of
 * this surface carries are asserted beside them.
 */
function checkWire(label, answer, { operation, status = null, code = null }) {
  const declared = checkDeclaredAnswer(label, answer, {
    operation,
    status,
    code,
    readHeader: (name) => answer.headers.get(name),
  });
  if (declared === null) return;
  const requestId = answer.headers.get('x-request-id');
  check(`${label} carries a canonical request id`, requestId !== null && UUID.test(requestId));
  check(`${label} is never cached`, answer.headers.get('cache-control') === 'no-store');
  check(`${label} is JSON`, (answer.headers.get('content-type') ?? '').startsWith('application/json'));
  if (code !== null) {
    check(`${label} answers the contract code ${code}`, answer.body?.error?.code === code, answer.body?.error?.code ?? 'no_body');
    check(`${label} repeats that request id in its envelope`, answer.body?.error?.requestId === requestId);
  }
}

/**
 * One answer that is not one of the eight operations at all, so no operation contract applies.
 *
 * A path under the base path that the surface does not route on is answered by the framework's own
 * router, past the closed table. What is asserted is the transport half — status, request id, no
 * caching, JSON — and the caller adds that the answer claims no conversation state.
 */
function checkUnrouted(label, answer) {
  check(`${label} answers 404`, answer.status === 404, `status=${answer.status}`);
  const requestId = answer.headers.get('x-request-id');
  check(`${label} carries a canonical request id`, requestId !== null && UUID.test(requestId));
  check(`${label} is never cached`, answer.headers.get('cache-control') === 'no-store');
  check(`${label} is JSON`, (answer.headers.get('content-type') ?? '').startsWith('application/json'));
}

/** The start receipt's own `Location`, built from the published base path and the id. */
function startLocation(conversationId) {
  return `${BASE_PATH}/${conversationId}`;
}

/**
 * The eight real operations: the method each travels with, the exact suffixes after the base path,
 * and the one status its contract names on success.
 *
 * A template suffix is either a literal segment or one of the contract's one-letter identifier slots
 * (C, M, H, S). This is the same method-and-suffix shape the mounted surface itself routes on,
 * spelled once here, so an answer is attributed to the operation the request really was instead of
 * to the nearest operation its status or its path alone could suggest.
 */
const WIRE_OPERATIONS = [
  { operation: 'start', method: 'POST', suffixes: [], status: 201 },
  { operation: 'send', method: 'POST', suffixes: ['C', 'messages'], status: 202 },
  { operation: 'send_retry', method: 'POST', suffixes: ['C', 'messages', 'M', 'retry'], status: 202 },
  { operation: 'read', method: 'GET', suffixes: ['C'], status: 200 },
  { operation: 'read_messages', method: 'GET', suffixes: ['C', 'messages'], status: 200 },
  { operation: 'verify', method: 'POST', suffixes: ['C', 'verification'], status: 200 },
  { operation: 'verify_retry', method: 'POST', suffixes: ['C', 'verification', 'H', 'submissions', 'S', 'retry'], status: 200 },
  { operation: 'handoff', method: 'POST', suffixes: ['C', 'handoff'], status: 200 },
];

/** The identifier slots of those templates, by the contract's own shorthand. */
const TEMPLATE_SLOTS = new Set(['C', 'M', 'H', 'S']);

/** The one success status each operation answers with, read from that same table. */
const CONTRACT_STATUS = Object.fromEntries(WIRE_OPERATIONS.map((entry) => [entry.operation, entry.status]));

// ---------------------------------------------------------------------- cursor query components

/** The bytes one component leaves unescaped: ASCII unreserved only. */
const UNRESERVED_COMPONENT = /^[A-Za-z0-9._~-]$/u;

/** One `%`-escape of the query component grammar. */
const HEX_ESCAPE = /^[0-9A-Fa-f]{2}$/u;

/** The UTF-8 bytes of one Unicode scalar value. */
function utf8ScalarBytes(code) {
  if (code < 0x80) return [code];
  if (code < 0x800) return [0xc0 | (code >> 6), 0x80 | (code & 0x3f)];
  if (code < 0x10000) return [0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f)];
  return [0xf0 | (code >> 18), 0x80 | ((code >> 12) & 0x3f), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f)];
}

/**
 * One escape run's strict UTF-8 decoding, or null when the bytes are not one scalar sequence.
 *
 * Overlong forms, surrogate code points and code points above U+10FFFF are refused, so an escape is
 * never replaced rather than read, and a string a second decode would change can never pass here.
 */
function decodeUtf8Scalars(bytes) {
  let out = '';
  let index = 0;
  while (index < bytes.length) {
    const lead = bytes[index];
    let width;
    let code;
    if (lead < 0x80) {
      width = 1;
      code = lead;
    } else if (lead >= 0xc2 && lead <= 0xdf) {
      width = 2;
      code = lead & 0x1f;
    } else if (lead >= 0xe0 && lead <= 0xef) {
      width = 3;
      code = lead & 0x0f;
    } else if (lead >= 0xf0 && lead <= 0xf4) {
      width = 4;
      code = lead & 0x07;
    } else {
      return null;
    }
    if (index + width > bytes.length) return null;
    for (let offset = 1; offset < width; offset += 1) {
      const next = bytes[index + offset];
      if (next === undefined || next < 0x80 || next > 0xbf) return null;
      code = (code << 6) | (next & 0x3f);
    }
    if (width === 3 && (code < 0x800 || (code >= 0xd800 && code <= 0xdfff))) return null;
    if (width === 4 && (code < 0x10000 || code > 0x10ffff)) return null;
    out += String.fromCodePoint(code);
    index += width;
  }
  return out;
}

/**
 * The query-component grammar this driver reads, spelled here rather than borrowed.
 *
 * It is deliberately independent of both clients and of the surface's own module: exactly one
 * percent-decode, every escape a two-digit hexadecimal UTF-8 byte, and `+` the literal character it
 * is. This surface declares no form encoding, so translating a plus into a space would change a
 * cursor's alphabet; a truncated, non-hexadecimal or non-UTF-8 escape is refused, never replaced.
 */
function parseQueryComponent(raw) {
  if (typeof raw !== 'string') return null;
  let out = '';
  let index = 0;
  while (index < raw.length) {
    const character = raw[index];
    if (character !== '%') {
      out += character;
      index += 1;
      continue;
    }
    const bytes = [];
    while (raw[index] === '%') {
      const escape = raw.slice(index + 1, index + 3);
      if (!HEX_ESCAPE.test(escape)) return null;
      bytes.push(Number.parseInt(escape, 16));
      index += 3;
    }
    const decoded = decodeUtf8Scalars(bytes);
    if (decoded === null) return null;
    out += decoded;
  }
  return out;
}

/**
 * The same grammar written out: every byte outside ASCII unreserved escaped, uppercase `%HH`.
 *
 * A lone surrogate is not a Unicode scalar value, so it is refused instead of being replaced — the
 * formatter only ever writes values this surface would accept.
 */
function formatQueryComponent(value) {
  if (typeof value !== 'string' || value === '') return null;
  let out = '';
  for (const character of value) {
    const code = character.codePointAt(0);
    if (code >= 0xd800 && code <= 0xdfff) return null;
    if (UNRESERVED_COMPONENT.test(character)) {
      out += character;
      continue;
    }
    for (const byte of utf8ScalarBytes(code)) {
      out += `%${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return out;
}

/**
 * The independent component grammar, checked on its own before a request depends on it.
 *
 * These are the ordinary distinctions the wire's one decode makes — a literal plus, a `%2B` plus, a
 * `%20` space and a double-escaped `%252B` that decodes once only — plus the identity of the form this
 * driver compares a prepared Fetch target against. A rich synthetic cursor string is deliberately not
 * used here: the mounted surface only ever issues and receives tokens of its own, and the encoding
 * cases that need such a string stay in the SDK package's transport tests.
 */
function checkQueryComponentGrammar() {
  check('the independent parser keeps a literal plus', parseQueryComponent('ab+cd') === 'ab+cd');
  check('the independent parser decodes %2B once to a plus', parseQueryComponent('ab%2Bcd') === 'ab+cd');
  check('the independent parser decodes %20 once to a space', parseQueryComponent('ab%20cd') === 'ab cd');
  check('the independent parser decodes %252B exactly once', parseQueryComponent('ab%252Bcd') === 'ab%2Bcd');
  check('the independent formatter writes a plus as %2B', formatQueryComponent('ab+cd') === 'ab%2Bcd');
  check('the independent formatter writes a space as %20', formatQueryComponent('ab cd') === 'ab%20cd');
  const token = 'v1.k7Qm2c9Rw1sT4bY8nH0pLzXe5VgA3dF6jU';
  check(
    'the formatter leaves a token alphabet untouched and the parser reads it back',
    formatQueryComponent(token) === token && parseQueryComponent(token) === token,
  );
}

// ------------------------------------------------------------------------- contract parity

/** The published `operationId` of each of the eight operations this driver names. */
const CONTRACT_OPERATION = {
  start: 'startConversation',
  send: 'sendMessage',
  send_retry: 'retryMessage',
  read: 'getConversation',
  read_messages: 'listMessages',
  verify: 'submitVerification',
  verify_retry: 'retryVerification',
  handoff: 'requestHandoff',
};

/**
 * Every failure this run asserts, by the operation that answers it and its own contract code.
 *
 * No status is attached here: a refusal's status is the status of the response whose own inline code
 * enum names that code *for that operation*, read from the artifact when it is needed. A code one
 * operation does not declare — `invalid_cursor` on a start, say — is therefore a finding about this
 * file or the artifact, never a lookup answered by the artifact's global code map.
 */
const WIRE_FAILURES = Object.freeze([
  { operation: 'start', code: 'invalid_request' },
  { operation: 'start', code: 'invalid_credential' },
  { operation: 'start', code: 'insufficient_scope' },
  { operation: 'start', code: 'unsupported_media_type' },
  { operation: 'send', code: 'intake_not_committed' },
  { operation: 'send', code: 'verification_unavailable' },
  // The ordered refusals of an owned write: the credential and its route scope each answer on the
  // same route before the body is read, so the comparison of the two is a comparison of the
  // contract's own declared answers.
  { operation: 'send', code: 'invalid_credential' },
  { operation: 'send', code: 'insufficient_scope' },
  { operation: 'send', code: 'invalid_request' },
  // The same missing-field entity as a media type this route does not accept: the send's own 415.
  { operation: 'send', code: 'unsupported_media_type' },
  { operation: 'send_retry', code: 'invalid_request' },
  { operation: 'send_retry', code: 'intake_not_committed' },
  { operation: 'read', code: 'invalid_request' },
  { operation: 'read', code: 'invalid_credential' },
  { operation: 'read', code: 'not_found' },
  { operation: 'read_messages', code: 'invalid_request' },
  { operation: 'read_messages', code: 'invalid_cursor' },
  { operation: 'read_messages', code: 'verification_required' },
  { operation: 'read_messages', code: 'not_found' },
  { operation: 'verify', code: 'invalid_request' },
  { operation: 'verify', code: 'verification_unavailable' },
  { operation: 'verify_retry', code: 'invalid_request' },
  { operation: 'handoff', code: 'invalid_request' },
  { operation: 'handoff', code: 'not_found' },
]);

/**
 * The declared answer of one operation for one status, or for the status of one contract code.
 *
 * The status of a refusal is the status of the response whose own inline code enum names that code
 * for that operation; nothing here falls back to the artifact's global code map, because a code an
 * operation does not declare is a finding about the route rather than a lookup that can be answered.
 * This file keeps only the published `operationId` of each lane name: the lookup itself is the
 * shared matcher's, so both mounted drivers resolve an answer the same way.
 */
function declaredResponse(operation, { status = null, code = null } = {}) {
  return declaredAnswer(CONTRACT, CONTRACT_OPERATION[operation], { status, code });
}

/** Whether the artifact's own path template is the method-and-suffixes shape this driver routes on. */
function pathMatchesTemplate(path, suffixes) {
  const segments = String(path).split('/').slice(1);
  if (segments.length !== suffixes.length + 2) return false;
  if (segments[0] !== 'v1' || segments[1] !== 'conversations') return false;
  return suffixes.every((suffix, index) => {
    const segment = segments[index + 2];
    return TEMPLATE_SLOTS.has(suffix) ? /^\{[A-Za-z]+\}$/u.test(segment) : segment === suffix;
  });
}

/**
 * Compare this driver's own expectations with the installed artifact before any request is made.
 *
 * The driver spells the eight operations out for its own routing and observation; the artifact the
 * installation ships — already proved the checked-in candidate byte for byte — spells the published
 * contract out for a partner. These checks are where the two have to agree —
 * method, success status, path template, the two headers every declared answer requires, the
 * `Location` of the start receipt, one declared DTO per body, and the response each asserted refusal
 * is declared by. The artifact's global code map is compared too, but only as a consistency check
 * beside the route-local answer each refusal already owes. A divergence is a finding about the
 * artifact or about this file, and it is reported before a listener exists.
 */
function checkContractParity() {
  const declared = WIRE_OPERATIONS.filter(
    (entry) => CONTRACT.operations[CONTRACT_OPERATION[entry.operation]] !== undefined,
  );
  check(
    'the artifact declares all eight operations this run names',
    declared.length === WIRE_OPERATIONS.length,
    `declared=${declared.length}`,
  );
  const mistyped = WIRE_OPERATIONS.filter((entry) => {
    const operation = CONTRACT.operations[CONTRACT_OPERATION[entry.operation]];
    return operation === undefined || operation.method !== entry.method || operation.successStatus !== entry.status;
  });
  check(
    'the artifact declares the method and success status of every operation',
    mistyped.length === 0,
    mistyped.map((entry) => entry.operation).join(','),
  );
  const untemplated = WIRE_OPERATIONS.filter((entry) => {
    const operation = CONTRACT.operations[CONTRACT_OPERATION[entry.operation]];
    return operation === undefined || !pathMatchesTemplate(operation.path, entry.suffixes);
  });
  check(
    'the artifact declares the path template of every operation',
    untemplated.length === 0,
    untemplated.map((entry) => entry.operation).join(','),
  );
  const headerless = WIRE_OPERATIONS.filter((entry) => {
    const operation = CONTRACT.operations[CONTRACT_OPERATION[entry.operation]];
    return operation === undefined
      || !operation.headers.includes('Cache-Control')
      || !operation.headers.includes('X-Request-Id');
  });
  check(
    'the artifact declares the two headers every answer carries',
    headerless.length === 0,
    headerless.map((entry) => entry.operation).join(','),
  );
  check(
    'the artifact declares the Location header of the start receipt',
    CONTRACT.operations.startConversation?.headers.includes('Location') === true,
  );
  const bodiless = WIRE_OPERATIONS.filter((entry) => {
    const operation = CONTRACT.operations[CONTRACT_OPERATION[entry.operation]];
    return operation === undefined
      || operation.bodySchema === null
      || CONTRACT.schema(operation.bodySchema) === null;
  });
  check(
    'the artifact declares the DTO of every operation body',
    bodiless.length === 0,
    bodiless.map((entry) => entry.operation).join(','),
  );
  const unrequiring = WIRE_OPERATIONS.flatMap((entry) => {
    const operation = CONTRACT.operations[CONTRACT_OPERATION[entry.operation]];
    if (operation === undefined) return [`${entry.operation}:absent`];
    return Object.values(operation.responses)
      .filter((response) => !response.requiredHeaders.includes('Cache-Control')
        || !response.requiredHeaders.includes('X-Request-Id'))
      .map((response) => `${entry.operation}:${response.status}`);
  });
  check(
    'every declared answer of the eight operations requires the two headers this driver reads',
    unrequiring.length === 0,
    unrequiring.join(','),
  );
  const unlocalized = WIRE_FAILURES.filter(({ operation, code }) => declaredResponse(operation, { code }) === null);
  check(
    'every failure this run asserts is declared by its own operation, with its own status',
    unlocalized.length === 0,
    unlocalized.map(({ operation, code }) => `${operation}:${code}`).join(','),
  );
  // The global map is only a consistency check now: what each answer owes is its own operation's
  // declared response, and the map has to agree with that rather than stand in for it.
  const inconsistent = WIRE_FAILURES
    .map(({ operation, code }) => ({ operation, code, declared: declaredResponse(operation, { code }) }))
    .filter(({ code, declared }) => declared !== null && CONTRACT.errorCodeStatus[code] !== declared.status);
  check(
    'the artifact maps every asserted refusal to the same status its own operation declares',
    inconsistent.length === 0,
    inconsistent.map(({ operation, code }) => `${operation}:${code}`).join(','),
  );
}

// ------------------------------------------------------------------------------- curl wire lane

/** One quoted `curl` configuration value, escaped as `curl` reads it back. */
function curlConfigValue(value) {
  return `"${String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}

/** The last header block one `curl --dump-header` wrote, as lowercase names and their values. */
function curlAnswerHeaders(headerText) {
  const headers = {};
  for (const block of String(headerText).split(/\r?\n\r?\n/u)) {
    const lines = block.split(/\r?\n/u).filter((line) => line !== '');
    if (lines.length === 0 || !/^HTTP\//u.test(lines[0])) continue;
    for (const line of lines.slice(1)) {
      const colon = line.indexOf(':');
      if (colon === -1) continue;
      headers[line.slice(0, colon).trim().toLowerCase()] = line.slice(colon + 1).trim();
    }
  }
  return headers;
}

/**
 * One ordinary `curl` request to the loopback listener, as a child process of its own.
 *
 * Three things are kept out of the command line: the URL, the method and every header — the
 * authorization included — live in a private `0600` configuration file; the request body travels
 * over the child's stdin, named in that file as `@-`, so a proof code or the text a caller sent is
 * never an argument; and the answer is written by `curl` to a private file this process reads back.
 * The directory is removed once the answer is in memory, and the child is bounded twice: `--max-time`
 * on the wire and a bound on the process itself, so a listener that stopped answering cannot hold
 * the run open. Nothing about the request is printed, by this file or by `curl` (`--silent`), except
 * one `--show-error` line on a transport failure, which is never echoed raw.
 */
async function curlRequest({ label, method, path, headers = [], body = null }) {
  const dir = privateDir('curl-');
  const configPath = join(dir, 'request.conf');
  const headerPath = join(dir, 'answer.headers');
  const bodyPath = join(dir, 'answer.body');
  const config = [
    `url = ${curlConfigValue(`${APP_ORIGIN}${path}`)}`,
    `request = ${curlConfigValue(method)}`,
    ...headers.map(([name, value]) => `header = ${curlConfigValue(`${name}: ${value}`)}`),
    ...(body === null ? [] : ['data-binary = "@-"']),
  ];
  writeFileSync(configPath, `${config.join('\n')}\n`, { mode: 0o600 });
  chmodSync(configPath, 0o600);
  const state = captureProcess({
    label: `curl ${label}`,
    command: 'curl',
    args: [
      '--config', configPath,
      '--silent', '--show-error',
      '--max-time', String(CURL_TIMEOUT_SECONDS),
      '--dump-header', headerPath,
      '--output', bodyPath,
      '--write-out', '%{http_code}',
    ],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmpdir() },
    cwd: dir,
    input: body,
  });
  const bound = boundedDelay(CURL_CHILD_BOUND_MS);
  const exit = await Promise.race([state.exited, bound.promise]);
  bound.clear();
  if (exit === null) {
    await stopProcess(state);
    rmSync(dir, { recursive: true, force: true });
    return { label, ok: false, status: 0, headers: {}, text: '', body: undefined, exitCode: null };
  }
  let headerText = '';
  let text = '';
  try {
    headerText = readFileSync(headerPath, 'utf8');
  } catch {
    headerText = '';
  }
  try {
    text = readFileSync(bodyPath, 'utf8');
  } catch {
    text = '';
  }
  rmSync(dir, { recursive: true, force: true });
  const reported = String(state.stdout).trim();
  let parsed;
  try {
    parsed = text === '' ? undefined : JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  return {
    label,
    ok: exit.code === 0,
    exitCode: exit.code,
    status: /^\d{3}$/u.test(reported) ? Number(reported) : 0,
    headers: curlAnswerHeaders(headerText),
    text,
    body: parsed,
  };
}

/**
 * One answer, held against the response its own operation declares for it.
 *
 * The status, the required header names, the body schema — its `$ref`s and `allOf` intersections
 * included — and every inline code enum come from that operation's declared response. The caller
 * names the operation and either the status a success lane expects or the code a refusal exercises,
 * and reads headers the way its own transport carries them.
 */
function checkDeclaredAnswer(label, answer, { operation, status = null, code = null, readHeader }) {
  const declared = declaredResponse(operation, { status, code });
  if (declared === null) {
    check(`${label} names an answer the artifact declares for ${operation}`, false, String(status ?? code));
    return null;
  }
  check(
    `${label} answers the ${declared.status} ${operation} declares`,
    answer.status === declared.status,
    `status=${answer.status}`,
  );
  const required = declared.headers.filter((header) => header.required);
  const missing = required.filter((header) => (readHeader(header.name) ?? '') === '');
  check(
    `${label} carries every header ${operation} requires of that answer`,
    missing.length === 0,
    missing.map((header) => header.name).join(','),
  );
  const issues = declared.schema === null
    ? [`${operation} declares no body for its ${declared.status}`]
    : contractShapeIssues(CONTRACT, answer.body, declared.schema);
  check(`${label} answers exactly the body ${operation} declares`, issues.length === 0, issues.join(';'));
  return declared;
}

/**
 * One `curl` success, judged against the success answer the artifact declares for it.
 *
 * The status, the required response headers and the body are the operation's own declared success
 * response; the transport facts this driver also asserts stay beside them.
 */
function checkCurlSuccess(label, answer, operation) {
  const declared = CONTRACT.operations[CONTRACT_OPERATION[operation]];
  if (declared === undefined) {
    check(`${label} names an operation the artifact declares`, false, operation);
    return;
  }
  const answerContract = checkDeclaredAnswer(label, answer, {
    operation,
    status: declared.successStatus,
    readHeader: (name) => answer.headers[String(name).toLowerCase()] ?? null,
  });
  if (answerContract === null) return;
  check(`${label} is JSON`, (answer.headers['content-type'] ?? '').startsWith('application/json'));
  check(`${label} is never cached`, answer.headers['cache-control'] === 'no-store');
  const requestId = answer.headers['x-request-id'];
  check(`${label} carries a canonical request id`, typeof requestId === 'string' && UUID.test(requestId));
}

/**
 * One `curl` failure, judged against the answer its own operation declares for that code.
 *
 * The status and the allowed code are the response whose inline enum names the code for this
 * operation; the artifact's global map is not consulted. The envelope is closed at both levels by
 * that response's own schema, and the request id in the body has to be the same server-generated
 * value as the response header.
 */
function checkCurlFailure(label, answer, { operation, code }) {
  const declared = checkDeclaredAnswer(label, answer, {
    operation,
    code,
    readHeader: (name) => answer.headers[String(name).toLowerCase()] ?? null,
  });
  if (declared === null) return;
  check(`${label} answers the contract code ${code}`, answer.body?.error?.code === code, answer.body?.error?.code ?? 'no_body');
  const requestId = answer.headers['x-request-id'];
  check(`${label} carries a canonical request id`, typeof requestId === 'string' && UUID.test(requestId));
  check(`${label} repeats that exact request id in its envelope`, answer.body?.error?.requestId === requestId);
  check(`${label} is never cached`, answer.headers['cache-control'] === 'no-store');
  check(`${label} is JSON`, (answer.headers['content-type'] ?? '').startsWith('application/json'));
}

/**
 * Phase: the whole surface over ordinary `curl`, on a second conversation of this same fixture.
 *
 * The lane shares the tenant, the credential and the subject of the SDK journey, and nothing else:
 * its own start key, message, submission and therefore its own conversation, so no answer of the SDK
 * lane is replayed, retried or overwritten. What it walks is what an operator's shell would: start
 * and its identical replay, one durable send, the exact zero-byte retry of that send, the State, the
 * page refused while the case is unproved, one correct proof and its exact zero-byte retry, the
 * verified State and page, and the explicit adviser request with its own idempotent replay. It also
 * reads the transcript of the conversation it just started, before anything was said, and then the
 * first page of the proved transcript: both are ordinary pages that name no cursor at all. It also
 * presents the continuation the SDK walk really issued for its own case on that same empty
 * transcript — a well-formed token that belongs to another case, which the surface refuses as `400
 * invalid_cursor`. Then the routine refusals this surface has to make: no credential, a credential
 * without the route scope, no subject, the wrong media type, malformed JSON, an undeclared field,
 * bytes on a bodyless request and a conversation this caller never started.
 */
async function runCurlWireLane({ preCaseCursor = null } = {}) {
  const authorization = ['authorization', `Bearer ${BEARER}`];
  const subject = ['x-teekirol-subject', SUBJECT];
  const media = ['content-type', 'application/json'];

  // ---- start, and the identical replay of the same scoped key.
  const startHeaders = [authorization, subject, media, ['idempotency-key', CURL_START_KEY]];
  const started = await curlRequest({ label: 'start', method: 'POST', path: BASE_PATH, headers: startHeaders, body: '{}' });
  check('an ordinary curl request reaches the loopback listener', started.ok, `exit=${started.exitCode ?? 'none'}`);
  checkCurlSuccess('the curl start', started, 'start');
  const conversationId = started.body?.conversationId;
  check('the curl start receipt names a canonical conversation', typeof conversationId === 'string' && UUID.test(conversationId));
  if (typeof conversationId !== 'string' || !UUID.test(conversationId)) {
    // Nothing below can be attributed to a conversation, and this lane does not guess one.
    return { conversationId: null };
  }
  check(
    'the curl start carries its canonical Location',
    started.headers.location === startLocation(conversationId),
    started.headers.location ?? 'no_location',
  );

  const replayed = await curlRequest({ label: 'start-replay', method: 'POST', path: BASE_PATH, headers: startHeaders, body: '{}' });
  checkCurlSuccess('the replayed curl start', replayed, 'start');
  check('the same scoped start key answers the identical receipt', replayed.text === started.text);
  check('the same scoped start key answers the identical Location', replayed.headers.location === started.headers.location);
  check(
    'the replay is a second answer with its own request id',
    replayed.headers['x-request-id'] !== started.headers['x-request-id'],
  );

  // ---- an ordinary start, read before anything was said: the transcript of a conversation no case
  // is attached to yet, named with no cursor and no limit at all. The empty page is the ordinary
  // answer here, and it is what a caller's own first page of this lane looks like.
  const nothingSaid = await curlRequest({
    label: 'page-of-a-new-conversation',
    method: 'GET',
    path: `${BASE_PATH}/${conversationId}/messages`,
    headers: [authorization, subject],
  });
  checkCurlSuccess('the transcript of the conversation just started', nothingSaid, 'read_messages');
  check(
    'a conversation nothing was said in has an empty transcript and no continuation',
    Array.isArray(nothingSaid.body?.messages)
      && nothingSaid.body.messages.length === 0
      && nothingSaid.body?.nextCursor === null,
    `messages=${Array.isArray(nothingSaid.body?.messages) ? nothingSaid.body.messages.length : 'none'}`,
  );

  // ---- one owned cursor of the SDK walk, presented to this case while this case still has nothing
  // to continue: the token is well formed and opaque, and this pre-case transcript has nothing to
  // continue, so the ordinary pagination input is the contract's `400 invalid_cursor` rather than a
  // page. It is the first thing this lane asks after its own empty page, so the empty page above is
  // still the answer a first page owes, and no send of this lane has happened yet.
  const preCaseBytes = typeof preCaseCursor === 'string' ? formatQueryComponent(preCaseCursor) : null;
  check(
    'the SDK walk issued the continuation this lane presents',
    preCaseBytes !== null,
    preCaseBytes === null ? 'no_usable_cursor' : `bytes=${preCaseBytes.length}`,
  );
  if (preCaseBytes !== null) {
    const crossedPage = await curlRequest({
      label: 'page-with-a-cursor-of-another-case',
      method: 'GET',
      path: `${BASE_PATH}/${conversationId}/messages?cursor=${preCaseBytes}`,
      headers: [authorization, subject],
    });
    checkCurlFailure('the empty transcript named with a cursor of another case', crossedPage, {
      operation: 'read_messages',
      code: 'invalid_cursor',
    });
  }

  // ---- one durable send, and its exact zero-byte retry.
  const sent = await curlRequest({
    label: 'send',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/messages`,
    headers: [authorization, subject, media],
    body: JSON.stringify({ clientMessageId: CURL_MESSAGE, text: M1_TEXT }),
  });
  checkCurlSuccess('the curl send', sent, 'send');
  check(
    'the send receipt acknowledges this caller and this message',
    sent.body?.conversationId === conversationId && sent.body?.clientMessageId === CURL_MESSAGE,
  );
  check('the send receipt was admitted', sent.body?.status === 'accepted', sent.body?.status ?? 'no_status');

  const retried = await curlRequest({
    label: 'send-retry',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/messages/${CURL_MESSAGE}/retry`,
    headers: [authorization, subject],
  });
  checkCurlSuccess('the curl zero-byte send retry', retried, 'send_retry');
  check('the zero-byte retry answers the identical receipt', retried.text === sent.text);
  check(
    'the zero-byte retry is a second answer',
    retried.headers['x-request-id'] !== sent.headers['x-request-id'],
  );

  // ---- the State, and the page refused while the case is unproved.
  const stateBeforeProof = await waitFor('the curl conversation to expose its challenge', async () => {
    const answer = await curlRequest({
      label: 'state-before-proof',
      method: 'GET',
      path: `${BASE_PATH}/${conversationId}`,
      headers: [authorization, subject],
    });
    return answer.body?.challenge === null || answer.body?.challenge === undefined ? null : answer;
  });
  checkCurlSuccess('the curl State before the proof', stateBeforeProof, 'read');
  check(
    'the unproved case is locked to this caller',
    stateBeforeProof.body?.access === 'locked',
    stateBeforeProof.body?.access ?? 'no_access',
  );
  check(
    'the unproved case is answerable',
    stateBeforeProof.body?.verificationState === 'answerable',
    stateBeforeProof.body?.verificationState ?? 'no_state',
  );
  const challengeId = stateBeforeProof.body?.challenge?.challengeId;
  check('the State exposes the public challenge handle', typeof challengeId === 'string' && UUID.test(challengeId));

  const refusedPage = await curlRequest({
    label: 'page-before-proof',
    method: 'GET',
    path: `${BASE_PATH}/${conversationId}/messages?limit=10`,
    headers: [authorization, subject],
  });
  checkCurlFailure('the page before the proof', refusedPage, { operation: 'read_messages', code: 'verification_required' });

  // ---- one ordinary correct proof, and its exact zero-byte retry.
  const proof = await curlRequest({
    label: 'proof',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/verification`,
    headers: [authorization, subject, media],
    body: JSON.stringify({ challengeId, submissionId: CURL_SUBMISSION, code: VERIFICATION_CODE }),
  });
  checkCurlSuccess('the curl proof', proof, 'verify');
  check('the correct code settles as a completed proof', proof.body?.outcome === 'verified', proof.body?.outcome ?? 'no_outcome');

  const proofRetry = await curlRequest({
    label: 'proof-retry',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/verification/${challengeId}/submissions/${CURL_SUBMISSION}/retry`,
    headers: [authorization, subject],
  });
  checkCurlSuccess('the curl zero-byte proof retry', proofRetry, 'verify_retry');
  check('the zero-byte proof retry answers the same verdict', proofRetry.text === proof.text);
  check(
    'the zero-byte proof retry is a second answer',
    proofRetry.headers['x-request-id'] !== proof.headers['x-request-id'],
  );

  // ---- the proved State, and the protected page with its guarded reply.
  const proved = await waitFor('the curl case to be proved', async () => {
    const answer = await curlRequest({
      label: 'state-after-proof',
      method: 'GET',
      path: `${BASE_PATH}/${conversationId}`,
      headers: [authorization, subject],
    });
    return answer.body?.access === 'verified' ? answer : null;
  });
  checkCurlSuccess('the curl State after the proof', proved, 'read');
  check('the proved case reports its committed state', proved.body?.verificationState === 'verified');
  check('a proved State no longer exposes a challenge', proved.body?.challenge === null);

  const page = await waitFor('the curl page to hold its guarded reply', async () => {
    const answer = await curlRequest({
      label: 'page',
      method: 'GET',
      path: `${BASE_PATH}/${conversationId}/messages?limit=50`,
      headers: [authorization, subject],
    });
    const messages = Array.isArray(answer.body?.messages) ? answer.body.messages : [];
    return messages.filter((message) => message.role !== 'customer').length >= 2 ? answer : null;
  });
  checkCurlSuccess('the curl page after the proof', page, 'read_messages');
  check(
    'the page holds the one admitted inbound',
    (page.body?.messages ?? []).filter((message) => message.role === 'customer').length === 1,
    `messages=${(page.body?.messages ?? []).length}`,
  );

  // ---- the first page of that proved transcript, named with no cursor either: a first page needs
  // none, and the fixed bound of that page is the contract's default rather than one this caller
  // chose. It is the same page the bounded read above answered.
  const firstPageByDefault = await curlRequest({
    label: 'first-page-with-no-cursor',
    method: 'GET',
    path: `${BASE_PATH}/${conversationId}/messages`,
    headers: [authorization, subject],
  });
  checkCurlSuccess('the first page named with no cursor', firstPageByDefault, 'read_messages');
  check(
    'a first page that names no cursor answers the page the bounded read answered',
    JSON.stringify(firstPageByDefault.body?.messages ?? []) === JSON.stringify(page.body?.messages ?? []),
    `messages=${firstPageByDefault.body?.messages?.length ?? 'none'}`,
  );
  check(
    'a transcript that fits its default page ends it',
    firstPageByDefault.body?.nextCursor === null,
    `nextCursor=${firstPageByDefault.body?.nextCursor === null ? 'null' : 'present'}`,
  );

  // ---- one ordinary verified follow-up about the appointment, on the proved case: an admitted message
  // of this lane with an id of its own, and the guarded reply it is answered with. That reply states the
  // same configured appointment the SDK lane's held turn does, from the fixture's own seed.
  const statusSent = await curlRequest({
    label: 'booking-status-follow-up',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/messages`,
    headers: [authorization, subject, media],
    body: JSON.stringify({ clientMessageId: CURL_STATUS_MESSAGE, text: CURL_STATUS_TEXT }),
  });
  checkCurlSuccess('the curl booking-status follow-up', statusSent, 'send');
  check(
    'the booking-status follow-up is admitted as its own message',
    statusSent.body?.conversationId === conversationId
      && statusSent.body?.clientMessageId === CURL_STATUS_MESSAGE
      && statusSent.body?.status === 'accepted',
    statusSent.body?.status ?? 'no_status',
  );
  const statusPage = await waitFor('the curl booking-status answer', async () => {
    const answer = await curlRequest({
      label: 'page-booking-status',
      method: 'GET',
      path: `${BASE_PATH}/${conversationId}/messages?limit=50`,
      headers: [authorization, subject],
    });
    const messages = Array.isArray(answer.body?.messages) ? answer.body.messages : [];
    const spoken = messages.filter((message) => message.role !== 'customer');
    return spoken.length >= 3 ? answer : null;
  });
  checkCurlSuccess('the curl page holding the booking-status answer', statusPage, 'read_messages');
  const statusReply = (statusPage.body?.messages ?? [])
    .filter((message) => message.role !== 'customer')
    .at(-1);
  const statusReplyMissing = missingAppointmentFacts(statusReply?.text);
  check(
    'the ordinary follow-up states the configured appointment date, start time and zone',
    statusReplyMissing.length === 0,
    statusReplyMissing.length === 0 ? '' : `missing=${statusReplyMissing.join(',')}`,
  );
  check(
    'the ordinary follow-up is not the model placeholder for a booking it never read',
    !String(statusReply?.text ?? '').includes("I can't look up booking details"),
    digest(statusReply?.text ?? ''),
  );

  // ---- the shared fixture, after this lane's ordinary verified booking read: the second case read the
  // same provider, so the prestate is still the baseline's, and this lane's own case is asked for its own
  // counts — never the SDK lane's.
  await checkpointSharedBooking('the ordinary verified booking read', conversationId);

  // ---- one ordinary verified follow-up asking for a change this channel cannot make: the reply is the
  // fixed guarded decline, which refuses the change, says nothing was changed and offers an adviser as an
  // option. It is not a referral, so no request exists afterwards — the explicit one below is the first.
  const declineSent = await curlRequest({
    label: 'declined-change-follow-up',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/messages`,
    headers: [authorization, subject, media],
    body: JSON.stringify({ clientMessageId: CURL_DECLINE_MESSAGE, text: CURL_DECLINE_TEXT }),
  });
  checkCurlSuccess('the curl declined-change follow-up', declineSent, 'send');
  check(
    'the declined-change follow-up is admitted as its own message',
    declineSent.body?.conversationId === conversationId
      && declineSent.body?.clientMessageId === CURL_DECLINE_MESSAGE
      && declineSent.body?.status === 'accepted',
    declineSent.body?.status ?? 'no_status',
  );
  const declinePage = await waitFor('the curl declined-change answer', async () => {
    const answer = await curlRequest({
      label: 'page-declined-change',
      method: 'GET',
      path: `${BASE_PATH}/${conversationId}/messages?limit=50`,
      headers: [authorization, subject],
    });
    const messages = Array.isArray(answer.body?.messages) ? answer.body.messages : [];
    const spoken = messages.filter((message) => message.role !== 'customer');
    return spoken.length >= 4 ? answer : null;
  });
  checkCurlSuccess('the curl page holding the declined-change answer', declinePage, 'read_messages');
  const declineReply = String(
    (declinePage.body?.messages ?? [])
      .filter((message) => message.role !== 'customer')
      .at(-1)?.text ?? '',
  );
  // The fixed decline, in its own three fragments: the change is refused, nothing is claimed to have
  // changed, and an adviser is offered as something the customer may ask for.
  check(
    'the change is declined in the open, with nothing claimed to have changed',
    declineReply.includes("I can't change a booking from this conversation")
      && declineReply.includes('nothing has been changed'),
    digest(declineReply),
  );
  check(
    'the decline offers an adviser as an option rather than a request',
    declineReply.includes('an adviser can help you with it')
      && !declineReply.includes('in the queue')
      && !declineReply.includes('transferred'),
    digest(declineReply),
  );
  // Neither answer requested a person: the request is still the explicit one the route below writes, and
  // an offer of an adviser inside a sentence is not that request.
  //
  // ---- the shared fixture, after the booking change this channel declined in text: a refusal that
  // offers an adviser is the path that must have proposed and realized nothing.
  await checkpointSharedBooking('the booking change text decline', conversationId);
  const stateBeforeHandoff = await curlRequest({
    label: 'state-before-explicit-handoff',
    method: 'GET',
    path: `${BASE_PATH}/${conversationId}`,
    headers: [authorization, subject],
  });
  checkCurlSuccess('the curl State before the explicit handoff', stateBeforeHandoff, 'read');
  check(
    'neither follow-up requested a person',
    stateBeforeHandoff.body?.handoff === null,
    stateBeforeHandoff.body?.handoff?.status ?? 'no_handoff',
  );
  check(
    'both follow-ups left the case authority proved',
    stateBeforeHandoff.body?.access === 'verified',
    stateBeforeHandoff.body?.access ?? 'no_access',
  );

  // ---- the explicit adviser request, and its own idempotent replay.
  const handoffHeaders = [authorization, subject, media];
  const requested = await curlRequest({
    label: 'handoff',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/handoff`,
    headers: handoffHeaders,
    body: '{}',
  });
  checkCurlSuccess('the curl explicit handoff', requested, 'handoff');
  check(
    'the adviser request reports the status this case really has',
    requested.body?.status === 'requested',
    requested.body?.status ?? 'no_status',
  );
  const requestedAgain = await curlRequest({
    label: 'handoff-replay',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/handoff`,
    headers: handoffHeaders,
    body: '{}',
  });
  checkCurlSuccess('the replayed curl explicit handoff', requestedAgain, 'handoff');
  check('the replayed request answers the same open request', requestedAgain.text === requested.text);
  const stateAfterHandoff = await curlRequest({
    label: 'state-after-handoff',
    method: 'GET',
    path: `${BASE_PATH}/${conversationId}`,
    headers: [authorization, subject],
  });
  checkCurlSuccess('the curl State after the handoff', stateAfterHandoff, 'read');
  check(
    'the State reports the queued request, not a transfer',
    stateAfterHandoff.body?.handoff?.status === 'requested',
    stateAfterHandoff.body?.handoff?.status ?? 'no_handoff',
  );
  check('the State keeps the proved case authority', stateAfterHandoff.body?.access === 'verified');

  // ---- the shared fixture, after the explicit authorized handoff and its replay: the one request this
  // case makes and its idempotent answer, neither of which reaches the provider.
  await checkpointSharedBooking('the explicit authorized handoff and its replay', conversationId);

  // ---- the refusals this surface has to make, all of them ordinary requests.
  const unauthenticated = await curlRequest({
    label: 'no-credential',
    method: 'GET',
    path: `${BASE_PATH}/${conversationId}`,
    headers: [subject],
  });
  checkCurlFailure('a request with no credential', unauthenticated, { operation: 'read', code: 'invalid_credential' });
  check(
    'a refused credential carries the bare Bearer challenge',
    unauthenticated.headers['www-authenticate'] === 'Bearer',
    unauthenticated.headers['www-authenticate'] ?? 'no_challenge',
  );

  const unscoped = await curlRequest({
    label: 'insufficient-scope',
    method: 'POST',
    path: BASE_PATH,
    headers: [['authorization', `Bearer ${READ_ONLY_BEARER}`], subject, media, ['idempotency-key', randomUUID()]],
    body: '{}',
  });
  checkCurlFailure('a read-only credential asking to start', unscoped, { operation: 'start', code: 'insufficient_scope' });

  const noSubject = await curlRequest({
    label: 'no-subject',
    method: 'GET',
    path: `${BASE_PATH}/${conversationId}`,
    headers: [authorization],
  });
  checkCurlFailure('a request with no subject', noSubject, { operation: 'read', code: 'invalid_request' });

  const wrongMedia = await curlRequest({
    label: 'wrong-media',
    method: 'POST',
    path: BASE_PATH,
    headers: [authorization, subject, ['content-type', 'text/plain'], ['idempotency-key', randomUUID()]],
    body: '{}',
  });
  checkCurlFailure('a start with a wrong media type', wrongMedia, { operation: 'start', code: 'unsupported_media_type' });

  const malformed = await curlRequest({
    label: 'malformed-json',
    method: 'POST',
    path: BASE_PATH,
    headers: [authorization, subject, media, ['idempotency-key', randomUUID()]],
    body: '{"text":',
  });
  checkCurlFailure('a start with malformed JSON', malformed, { operation: 'start', code: 'invalid_request' });

  const undeclared = await curlRequest({
    label: 'undeclared-field',
    method: 'POST',
    path: BASE_PATH,
    headers: [authorization, subject, media, ['idempotency-key', randomUUID()]],
    body: '{"limit":1}',
  });
  checkCurlFailure('a start with an undeclared field', undeclared, { operation: 'start', code: 'invalid_request' });

  const bytesOnRead = await curlRequest({
    label: 'bytes-on-read',
    method: 'GET',
    path: `${BASE_PATH}/${conversationId}/messages`,
    headers: [authorization, subject],
    body: '{}',
  });
  checkCurlFailure('a page request that carries bytes', bytesOnRead, { operation: 'read_messages', code: 'invalid_request' });

  const bytesOnRetry = await curlRequest({
    label: 'bytes-on-retry',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/messages/${CURL_MESSAGE}/retry`,
    headers: [authorization, subject, media],
    body: '{}',
  });
  checkCurlFailure('a body on a bodyless retry', bytesOnRetry, { operation: 'send_retry', code: 'invalid_request' });

  const absent = await curlRequest({
    label: 'absent-conversation',
    method: 'GET',
    path: `${BASE_PATH}/${randomUUID()}`,
    headers: [authorization, subject],
  });
  checkCurlFailure('a conversation this caller never started', absent, { operation: 'read', code: 'not_found' });

  return { conversationId };
}

// ------------------------------------------------------- the opt-in ordinary negative lane

/**
 * The explicit counts of one conversation of the opt-in lane, on that lane's own database.
 *
 * It is counts and nothing else: the conversation's receipts by state, the receipt rows of one
 * caller identity (so a refusal that created neither a receipt nor a spent key is a count of zero),
 * the transcript rows by role and provenance, its turn rows, and how many conversations this tenant
 * holds. A read that cannot be made is reported as such rather than as a zero, so an unavailable
 * count is never mistaken for a satisfied expectation.
 */
async function readExtraCounts(datasourceUrl, conversationId, clientMessageId) {
  const unavailable = {
    unavailable: true,
    receipts: {},
    receiptTotal: -1,
    receiptForMessage: -1,
    inbound: -1,
    transcript: [],
    turns: -1,
    conversations: -1,
  };
  const client = new PrismaClient({ datasourceUrl });
  try {
    const receipts = await client.$queryRawUnsafe(
      `SELECT state, count(*)::int AS count
         FROM "ConversationReceipt"
        WHERE "conversationId" = $1::uuid
        GROUP BY state ORDER BY state`,
      conversationId,
    );
    const forMessage = await client.$queryRawUnsafe(
      'SELECT count(*)::int AS count FROM "ConversationReceipt" WHERE "conversationId" = $1::uuid AND "clientMessageId" = $2::uuid',
      conversationId,
      clientMessageId,
    );
    const transcript = await client.$queryRawUnsafe(
      `SELECT role, provenance, count(*)::int AS count
         FROM "ConversationMessageVisibility"
        WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
        GROUP BY role, provenance ORDER BY role, provenance`,
      COMPANY_ID,
      conversationId,
    );
    const turns = await client.$queryRawUnsafe(
      'SELECT count(*)::int AS count FROM "ConversationTurn" WHERE "conversationId" = $1::uuid',
      conversationId,
    );
    const conversations = await client.$queryRawUnsafe(
      'SELECT count(*)::int AS count FROM "Conversation" WHERE "companyId" = $1::uuid',
      COMPANY_ID,
    );
    const rows = transcript.map((row) => ({ role: row.role, provenance: row.provenance, count: Number(row.count) }));
    return {
      unavailable: false,
      receipts: Object.fromEntries(receipts.map((row) => [row.state, Number(row.count)])),
      receiptTotal: receipts.reduce((total, row) => total + Number(row.count), 0),
      receiptForMessage: Number(forMessage[0]?.count ?? 0),
      inbound: rows.filter((row) => row.provenance === 'receipt_linked_inbound').reduce((total, row) => total + row.count, 0),
      transcript: rows,
      turns: Number(turns[0]?.count ?? 0),
      conversations: Number(conversations[0]?.count ?? 0),
    };
  } catch {
    return unavailable;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/** Write the opt-in lane's own bounded counts when a private root was named, and never create it here. */
function writeExtraObservationFile(observation) {
  if (RETAINED_ROOT === null) return null;
  const path = join(RETAINED_ROOT, 'http-fixture-extra-lane-observation.json');
  writeFileSync(path, `${JSON.stringify(observation, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

/**
 * One conversation whose challenge this lane locks: one admitted message, the three documented wrong
 * answers the default profile allows, and one fresh send that the locked challenge can no longer let
 * in.
 *
 * The three wrong answers are ordinary submissions, under distinct submission ids, of a synthetic
 * answer that is not the fixture's code: the first two are the mismatches with attempts left and the
 * third is the final allowed one that locks the challenge. Nothing here tampers with a submission, a
 * cursor or a slot.
 */
async function runExtraLockedCaseSdk({ sdk }) {
  const lane = createObservingFetch();
  const client = new sdk.ConversationsClient({
    baseUrl: APP_ORIGIN,
    token: BEARER,
    subject: SUBJECT,
    fetch: lane.fetch,
  });

  const started = await client.startConversation({ idempotencyKey: EXTRA_LOCK_KEY });
  const conversationId = started.conversationId;
  check(
    'extra lane: the SDK start names a canonical conversation',
    typeof conversationId === 'string' && UUID.test(conversationId),
  );
  if (typeof conversationId !== 'string' || !UUID.test(conversationId)) return null;

  const admitted = await client.sendMessage({ conversationId, clientMessageId: EXTRA_LOCK_M, text: EXTRA_LOCK_TEXT });
  check(
    'extra lane: the first message of the case is admitted',
    admitted.status === 'accepted' && admitted.clientMessageId === EXTRA_LOCK_M,
  );

  const issued = await waitFor('the extra lane challenge to be issued', async () => {
    const state = await client.getConversation({ conversationId });
    return state.challenge === null ? null : state;
  });
  check('extra lane: the fresh case exposes its own challenge', UUID.test(issued.challenge.challengeId));
  check('extra lane: the unproved case grants no access', issued.access !== 'verified', `access=${issued.access}`);

  const submission = (submissionId) => client.submitVerification({
    conversationId,
    challengeId: issued.challenge.challengeId,
    submissionId,
    code: WRONG_CODE,
  });
  const verdicts = [];
  for (const submissionId of EXTRA_LOCK_SUBMISSIONS) {
    const answer = await submission(submissionId);
    verdicts.push(answer.outcome);
  }
  check(
    'extra lane: the wrong answers are mismatches until the final allowed one locks the challenge',
    verdicts.length === EXTRA_LOCK_SUBMISSIONS.length
      && verdicts.at(-1) === 'locked'
      && verdicts.slice(0, -1).every((outcome) => outcome === 'mismatched'),
    verdicts.join(','),
  );
  check(
    'extra lane: the documented limit of three attempts locks the challenge on the third wrong answer',
    verdicts.length === 3 && verdicts[2] === 'locked',
    verdicts.join(','),
  );

  const locked = await client.getConversation({ conversationId });
  check(
    'extra lane: the locked case exposes no challenge and grants nothing',
    locked.challenge === null && locked.access !== 'verified',
    `access=${locked.access}`,
  );
  check(
    'extra lane: the locked case reports a terminal verification state',
    ['locked', 'expired', 'unavailable'].includes(locked.verificationState),
    `state=${locked.verificationState}`,
  );
  // Every ordinary answer of that case — the start, the one send, the reads and the two submissions —
  // is held against the response its own operation declares.
  checkSdkLaneContract('the extra lane SDK walk', lane.records);

  // ---- a fresh message now needs fresh proof, which a locked challenge cannot issue: the answer is
  // the declared 409, and it is one answer of its own lane, declared before it arrived.
  const beforeRefusal = await readExtraCounts(EXTRA.application.url, conversationId, EXTRA_LOCK_FRESH_M);
  const refusalLane = createObservingFetch({
    expectedResponses: { ...DEFAULT_EXPECTED, send: { status: 409, code: 'verification_unavailable' } },
  });
  const refusalClient = new sdk.ConversationsClient({
    baseUrl: APP_ORIGIN,
    token: BEARER,
    subject: SUBJECT,
    fetch: refusalLane.fetch,
  });
  let refusal = null;
  try {
    await refusalClient.sendMessage({ conversationId, clientMessageId: EXTRA_LOCK_FRESH_M, text: EXTRA_LOCK_TEXT });
  } catch (error) {
    refusal = error;
  }
  check(
    'extra lane: a fresh send on a locked challenge is refused as verification_unavailable',
    refusal !== null && refusal.status === 409 && refusal.code === 'verification_unavailable',
    `${refusal?.status ?? 0}:${refusal?.code ?? 'no_failure'}`,
  );
  check(
    'extra lane: that refusal is one attributed send answer bearing a request id',
    refusalLane.records.length === 1
      && refusalLane.records[0].operation === 'send'
      && typeof refusal?.requestId === 'string'
      && UUID.test(refusal.requestId),
    refusalLane.records.map((record) => `${record.method}:${record.operation}:${record.status}`).join(','),
  );
  checkSdkLaneContract('the extra lane refusal', refusalLane.records);

  const afterRefusal = await readExtraCounts(EXTRA.application.url, conversationId, EXTRA_LOCK_FRESH_M);
  check(
    'extra lane: the refused fresh send created no receipt',
    afterRefusal.receiptTotal === beforeRefusal.receiptTotal && afterRefusal.receiptTotal === 1,
    `before=${beforeRefusal.receiptTotal} after=${afterRefusal.receiptTotal}`,
  );
  check(
    'extra lane: the refused fresh send spent no key and left no receipt of its own',
    afterRefusal.receiptForMessage === 0,
    `receipts_for_message=${afterRefusal.receiptForMessage}`,
  );
  check(
    'extra lane: the refused fresh send added no inbound, no customer row and no turn',
    afterRefusal.inbound === beforeRefusal.inbound && afterRefusal.turns === beforeRefusal.turns,
    `inbound=${afterRefusal.inbound} turns=${afterRefusal.turns}`,
  );
  return { conversationId, beforeRefusal, afterRefusal };
}

/** The same locked challenge and the same refusal, walked by an ordinary `curl` shell. */
async function runExtraLockedCaseCurl() {
  const authorization = ['authorization', `Bearer ${BEARER}`];
  const subject = ['x-teekirol-subject', SUBJECT];
  const media = ['content-type', 'application/json'];

  const started = await curlRequest({
    label: 'extra-locked-start',
    method: 'POST',
    path: BASE_PATH,
    headers: [authorization, subject, media, ['idempotency-key', EXTRA_CURL_KEY]],
    body: '{}',
  });
  checkCurlSuccess('the extra lane curl start', started, 'start');
  const conversationId = started.body?.conversationId;
  check(
    'extra lane: the curl start names a canonical conversation',
    typeof conversationId === 'string' && UUID.test(conversationId),
  );
  if (typeof conversationId !== 'string' || !UUID.test(conversationId)) return null;

  const sent = await curlRequest({
    label: 'extra-locked-send',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/messages`,
    headers: [authorization, subject, media],
    body: JSON.stringify({ clientMessageId: EXTRA_CURL_M, text: EXTRA_CURL_LOCK_TEXT }),
  });
  checkCurlSuccess('the extra lane curl send', sent, 'send');
  check(
    'extra lane: the curl case admitted its first message',
    sent.body?.status === 'accepted' && sent.body?.clientMessageId === EXTRA_CURL_M,
  );

  const issued = await waitFor('the extra lane curl challenge to be issued', async () => {
    const answer = await curlRequest({
      label: 'extra-locked-state',
      method: 'GET',
      path: `${BASE_PATH}/${conversationId}`,
      headers: [authorization, subject],
    });
    return answer.body?.challenge === null || answer.body?.challenge === undefined ? null : answer;
  });
  checkCurlSuccess('the extra lane curl State before the answers', issued, 'read');
  const challengeId = issued.body?.challenge?.challengeId;
  check('extra lane: the curl case exposes its own challenge', typeof challengeId === 'string' && UUID.test(challengeId));
  if (typeof challengeId !== 'string' || !UUID.test(challengeId)) return null;

  const answer = (label, submissionId) => curlRequest({
    label,
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/verification`,
    headers: [authorization, subject, media],
    body: JSON.stringify({ challengeId, submissionId, code: WRONG_CODE }),
  });
  const verdicts = [];
  for (const [step, submissionId] of EXTRA_CURL_SUBMISSIONS.entries()) {
    const wrong = await answer(`extra-locked-wrong-answer-${step + 1}`, submissionId);
    checkCurlSuccess(`the extra lane curl wrong answer ${step + 1}`, wrong, 'verify');
    verdicts.push(wrong.body?.outcome ?? 'no_outcome');
  }
  check(
    'extra lane: the curl wrong answers are mismatches until the final allowed one locks the challenge',
    verdicts.length === EXTRA_CURL_SUBMISSIONS.length
      && verdicts.at(-1) === 'locked'
      && verdicts.slice(0, -1).every((outcome) => outcome === 'mismatched'),
    verdicts.join(','),
  );
  check(
    'extra lane: the documented limit of three attempts locks the curl challenge on the third wrong answer',
    verdicts.length === 3 && verdicts[2] === 'locked',
    verdicts.join(','),
  );

  const locked = await curlRequest({
    label: 'extra-locked-state-after',
    method: 'GET',
    path: `${BASE_PATH}/${conversationId}`,
    headers: [authorization, subject],
  });
  checkCurlSuccess('the extra lane curl State after the wrong answers', locked, 'read');
  check(
    'extra lane: the locked curl case exposes no challenge and grants nothing',
    locked.body?.challenge === null && locked.body?.access !== 'verified',
    `access=${locked.body?.access ?? 'no_access'}`,
  );
  check(
    'extra lane: the locked curl case reports a terminal verification state',
    ['locked', 'expired', 'unavailable'].includes(locked.body?.verificationState),
    `state=${locked.body?.verificationState ?? 'no_state'}`,
  );

  const beforeRefusal = await readExtraCounts(EXTRA.application.url, conversationId, EXTRA_CURL_FRESH_M);
  const refused = await curlRequest({
    label: 'extra-locked-fresh-send',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/messages`,
    headers: [authorization, subject, media],
    body: JSON.stringify({ clientMessageId: EXTRA_CURL_FRESH_M, text: EXTRA_CURL_LOCK_TEXT }),
  });
  checkCurlFailure('the curl fresh send on a locked challenge', refused, {
    operation: 'send',
    code: 'verification_unavailable',
  });

  const afterRefusal = await readExtraCounts(EXTRA.application.url, conversationId, EXTRA_CURL_FRESH_M);
  check(
    'extra lane: the refused curl send created no receipt',
    afterRefusal.receiptTotal === beforeRefusal.receiptTotal && afterRefusal.receiptTotal === 1,
    `before=${beforeRefusal.receiptTotal} after=${afterRefusal.receiptTotal}`,
  );
  check(
    'extra lane: the refused curl send spent no key and left no receipt of its own',
    afterRefusal.receiptForMessage === 0,
    `receipts_for_message=${afterRefusal.receiptForMessage}`,
  );
  check(
    'extra lane: the refused curl send added no inbound, no customer row and no turn',
    afterRefusal.inbound === beforeRefusal.inbound && afterRefusal.turns === beforeRefusal.turns,
    `inbound=${afterRefusal.inbound} turns=${afterRefusal.turns}`,
  );
  return { conversationId, beforeRefusal, afterRefusal };
}

/**
 * One ordinary negative message: retried bodylessly before any request ever carried it, and then
 * sent with fresh text under that same M.
 *
 * The bodyless retry records the content-free negative identity — there is nothing to recover — and
 * the late text is refused against it, so no receipt, message or turn of that M is ever committed.
 */
async function runExtraNegativeCaseCurl() {
  const authorization = ['authorization', `Bearer ${BEARER}`];
  const subject = ['x-teekirol-subject', SUBJECT];
  const media = ['content-type', 'application/json'];

  const started = await curlRequest({
    label: 'extra-negative-start',
    method: 'POST',
    path: BASE_PATH,
    headers: [authorization, subject, media, ['idempotency-key', EXTRA_NEG_KEY]],
    body: '{}',
  });
  checkCurlSuccess('the extra lane negative start', started, 'start');
  const conversationId = started.body?.conversationId;
  check(
    'extra lane: the negative start names a canonical conversation',
    typeof conversationId === 'string' && UUID.test(conversationId),
  );
  if (typeof conversationId !== 'string' || !UUID.test(conversationId)) return null;

  const retried = await curlRequest({
    label: 'extra-negative-retry',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/messages/${EXTRA_NEG_M}/retry`,
    headers: [authorization, subject],
  });
  checkCurlFailure('a bodyless retry for a message no request carried', retried, {
    operation: 'send_retry',
    code: 'intake_not_committed',
  });

  const late = await curlRequest({
    label: 'extra-negative-late-send',
    method: 'POST',
    path: `${BASE_PATH}/${conversationId}/messages`,
    headers: [authorization, subject, media],
    body: JSON.stringify({ clientMessageId: EXTRA_NEG_M, text: EXTRA_NEG_TEXT }),
  });
  checkCurlFailure('a late text under the refused identity', late, {
    operation: 'send',
    code: 'intake_not_committed',
  });

  const counts = await readExtraCounts(EXTRA.application.url, conversationId, EXTRA_NEG_M);
  check(
    'extra lane: the negative identity holds one negative receipt and no committed receipt',
    counts.unavailable === false && counts.receipts.negative === 1 && counts.receipts.accepted === undefined,
    counts.unavailable ? 'counts_unavailable' : `receipts=${JSON.stringify(counts.receipts)}`,
  );
  check(
    'extra lane: neither the retry nor the late text committed a message or a turn',
    counts.unavailable === false && counts.transcript.length === 0 && counts.turns === 0,
    counts.unavailable ? 'counts_unavailable' : `transcript=${counts.transcript.length} turns=${counts.turns}`,
  );
  return { conversationId, counts };
}

/**
 * Phase: the opt-in ordinary negative lane, on its own two fresh databases.
 *
 * The lane is the same compiled surface, the same tenant and the same credential as the two journeys
 * above, but nothing it writes can move their counts: its application database and its provider
 * ledger are two further databases the operator names, provisioned from the same private manifest
 * and observed here. Without those two variables the lane is skipped, and says so.
 */
async function runExtraOrdinaryLane({ sdk }) {
  if (EXTRA === null) {
    console.log(
      'skip        the opt-in ordinary negative lane (name CONVERSATIONS_HTTP_EXTRA_APPLICATION_DSN and '
      + 'CONVERSATIONS_HTTP_EXTRA_LEDGER_DSN, two fresh databases, to run it)',
    );
    return null;
  }

  // ---- the lane's own two databases have to be what the journeys' pair is: one this run may
  // provision into, and one that already carries the provider ledger's four tables.
  await requireFreshApplicationDatabase({
    variable: 'CONVERSATIONS_HTTP_EXTRA_APPLICATION_DSN',
    url: EXTRA.application.url,
  });
  await requireProviderLedgerTables({
    variable: 'CONVERSATIONS_HTTP_EXTRA_LEDGER_DSN',
    url: EXTRA.ledger.url,
    label: 'the extra lane provider ledger',
  });

  const laneEnv = (flag) => appEnv({
    flag,
    overrides: {
      DATABASE_URL: EXTRA.application.url,
      CONVERSATIONS_FIXTURE_LEDGER_DSN: EXTRA.ledger.url,
    },
  });

  // ---- the ordinary publication of the real default revision, in this lane's own database: the
  // first revision is published on the flag-off process, exactly as this run's own database is
  // prepared before its enabled surface starts.
  const flagOff = await startApplication({ label: 'extra-compiled-flag-off', env: laneEnv('false') });
  const health = await httpJson(`${APP_ORIGIN}/health`);
  check('extra lane: health answers ok', health.status === 200 && health.body?.status === 'ok', `status=${health.status}`);
  const published = await httpJson(`${APP_ORIGIN}/guard-settings/versions`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(defaultRevisionBody()),
  });
  check('extra lane: the Guardrails default revision publishes', published.status === 200, `status=${published.status}`);
  check(
    'extra lane: the published revision is the first one in this database',
    published.body?.revision?.revision === 1,
  );
  await stopProcess(flagOff);
  untrackApplication(flagOff);

  // ---- offline provisioning from the private manifest, after the flag-off process has established
  // this lane's fixture company, as this run's own database is prepared before its enabled surface.
  await runOfflineProvisioning({
    prefix: 'extra lane: ',
    processLabel: 'extra-provision',
    overrides: {
      DATABASE_URL: EXTRA.application.url,
      CONVERSATIONS_FIXTURE_LEDGER_DSN: EXTRA.ledger.url,
    },
  });

  const application = await startApplication({ label: 'extra-compiled-flag-on', env: laneEnv('true') });
  check(
    'extra lane: the enabled surface reported its readiness line',
    application.stdout.includes('conversations api: listening'),
    `stdout_digest=${digest(application.stdout)}`,
  );

  try {
    const sdkCase = await runExtraLockedCaseSdk({ sdk });
    const curlCase = await runExtraLockedCaseCurl();
    const negativeCase = await runExtraNegativeCaseCurl();

    const counted = [sdkCase?.afterRefusal, curlCase?.afterRefusal, negativeCase?.counts]
      .filter((counts) => counts !== undefined && counts !== null);
    check(
      'extra lane: the lane database could be counted',
      counted.length === 3 && counted.every((counts) => counts.unavailable === false),
      `counted=${counted.length}`,
    );
    // Each snapshot is cumulative: taken in order after the SDK, curl and negative cases, the lane has
    // started exactly one, two and three conversations, so the ordered counts are 1, 2 and 3.
    check(
      'extra lane: the lane wrote exactly the three conversations it started',
      counted.length === 3 && counted.every((counts, index) => counts.conversations === index + 1),
      counted.map((counts) => `conversations=${counts.conversations}`).join(','),
    );

    const summary = {
      label: 'conversations-http-fixture-extra-lane',
      databases: { application: digest(EXTRA.application.database), ledger: digest(EXTRA.ledger.database) },
      conversations: counted[0]?.conversations ?? -1,
      locked: sdkCase === null ? null : {
        conversation: digest(sdkCase.conversationId),
        receipts: sdkCase.afterRefusal.receipts,
        transcript: sdkCase.afterRefusal.transcript,
        turns: sdkCase.afterRefusal.turns,
        refusedMessageReceipts: sdkCase.afterRefusal.receiptForMessage,
      },
      lockedCurl: curlCase === null ? null : {
        conversation: digest(curlCase.conversationId),
        receipts: curlCase.afterRefusal.receipts,
        transcript: curlCase.afterRefusal.transcript,
        turns: curlCase.afterRefusal.turns,
        refusedMessageReceipts: curlCase.afterRefusal.receiptForMessage,
      },
      negative: negativeCase === null ? null : {
        conversation: digest(negativeCase.conversationId),
        receipts: negativeCase.counts.receipts,
        transcript: negativeCase.counts.transcript,
        turns: negativeCase.counts.turns,
      },
    };
    const path = writeExtraObservationFile(summary);
    if (path === null) {
      console.log(
        `observation extra-lane conversations=${summary.conversations} `
        + `locked_receipts=${JSON.stringify(summary.locked?.receipts ?? null)} `
        + `negative_receipts=${JSON.stringify(summary.negative?.receipts ?? null)}`,
      );
    } else {
      console.log(`observation extra-lane written=true digest=${digest(readFileSync(path, 'utf8'))}`);
    }
    return summary;
  } finally {
    await stopProcess(application);
    untrackApplication(application);
  }
}

// ------------------------------------------------------------------------------ SDK observation

/**
 * What each operation owes on an ordinary lane: its declared success status, and no failure code.
 *
 * A lane that deliberately observes a refusal declares that answer for the operation instead, before
 * any answer exists, so an expectation is never read back off the response it judges.
 */
const DEFAULT_EXPECTED = Object.freeze(
  Object.fromEntries(Object.entries(CONTRACT_STATUS).map(([operation, status]) => [operation, { status, code: null }])),
);

/**
 * One bounded, in-process arrival barrier for a predetermined pair of requests.
 *
 * The two requests of one race are prepared separately and must both reach this local checkpoint
 * before either is forwarded, so this is a rendezvous in the caller lane rather than a delay: each
 * request records its own arrival and then waits for the other, and only the last arrival releases
 * every waiter. The wait is bounded, so a request that never arrives fails the lane's own assertion
 * instead of hanging the run, and the outcome is carried on each record so a timeout can never be
 * read back as a release.
 *
 * What this measures is exactly that checkpoint, which sits in this driver ahead of native Fetch:
 * both prepared SDK calls reached it and were released there, and each then received its own real
 * answer from its own listener. It measures no simultaneous socket arrival and no interleaving of
 * the two transactions inside the database, which is the server's own ordering and is observed
 * afterwards through the committed rows.
 */
function createArrivalBarrier({ parties, timeoutMs = ARRIVAL_BOUND_MS }) {
  const arrivals = [];
  let release;
  const allArrived = new Promise((settle) => {
    release = settle;
  });
  return {
    /** Record one arrival, then wait until every party has arrived, inside one bound. */
    async arrive(label) {
      arrivals.push(label);
      if (arrivals.length >= parties) release();
      const bound = boundedDelay(timeoutMs);
      const settled = await Promise.race([allArrived.then(() => 'released'), bound.promise.then(() => 'timeout')]);
      bound.clear();
      return { outcome: settled, arrivals: arrivals.length };
    },
    /** Every arrival this barrier recorded, in arrival order. */
    arrivals,
    /** How many requests reached this barrier at all. */
    get count() {
      return arrivals.length;
    },
  };
}

/**
 * The observing Fetch this driver gives the real installed SDK.
 *
 * Four jobs, all in the caller's lane and none of them a server behaviour:
 *
 *  * every request is addressed to the one literal loopback origin this lane checked — the
 *    application's own port, or the second listener's when a lane binds one — and is then handed to
 *    the runtime's real native Fetch, so the wire is genuinely travelled;
 *  * one chosen normal answer may be *dropped*: the response the server already committed is read
 *    into this process's memory and the caller sees a transport failure, exactly as a lost answer
 *    looks. What the drop kept is returned only for an equality assertion against the recovery;
 *  * when the lane gives it an arrival barrier, the request records that arrival and waits there for
 *    the other request of its pair before it is forwarded at all, so a racing pair is released
 *    together at that one checkpoint rather than one after the other;
 *  * the exact request target is kept, so the bytes the installed SDK prepared are compared with
 *    fixed bytes this driver computes itself rather than with the SDK's own encoding.
 *
 * Each record also carries the operation the request's own method and suffixes name, the answer that
 * operation owes on *this* lane (declared here, before any answer exists), whether the request
 * travelled bodyless, the barrier's own answer for this request and the response headers themselves,
 * so attribution, the expected answer, the release and the required headers are all facts rather
 * than readings of the body.
 */
function createObservingFetch({
  dropOperation = null,
  expectedResponses = DEFAULT_EXPECTED,
  port = APP_PORT,
  arrival = null,
} = {}) {
  const records = [];
  let dropped = null;
  const observing = async (input, init) => {
    const url = new URL(input);
    if (url.protocol !== 'http:' || url.hostname !== HOST || Number(url.port) !== port) {
      throw new TypeError('the SDK addressed an origin outside the checked loopback surface');
    }
    const method = String(init?.method ?? 'GET').toUpperCase();
    const operation = classifyOperation(method, url);
    const reached = arrival === null ? null : await arrival.arrive(`${operation}:${port}`);
    const response = await fetch(input, init);
    const text = await response.clone().text();
    let body;
    try {
      body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    const record = {
      operation,
      method,
      status: response.status,
      expected: expectedResponses[operation],
      bodyless: init?.body === undefined || init?.body === null,
      requestId: response.headers.get('x-request-id'),
      location: response.headers.get('location'),
      cacheControl: response.headers.get('cache-control'),
      headers: response.headers,
      target: String(input),
      body,
      arrival: reached,
    };
    records.push(record);
    if (dropOperation !== null && dropped === null && operation === dropOperation) {
      dropped = record;
      throw new TypeError('the answer to this request was dropped in the caller lane');
    }
    return response;
  };
  return { fetch: observing, records, takeDropped: () => dropped };
}

/**
 * Every way one observed SDK answer departs from the response its own operation declares for it.
 *
 * The status, the required header names and the body — `$ref`s, `allOf` intersections and inline
 * code enums included — are the artifact's answer for that operation; the lane's own declaration
 * says only which answer this request was expected to receive.
 */
function sdkContractIssues(record) {
  const declared = declaredResponse(record.operation, record.expected ?? {});
  if (declared === null) return [`${record.operation}: no declared answer`];
  const issues = [];
  if (record.status !== declared.status) issues.push(`status=${record.status}`);
  for (const header of declared.headers) {
    if (!header.required) continue;
    if ((record.headers.get(header.name) ?? '') === '') issues.push(`header=${header.name}`);
  }
  issues.push(...contractShapeIssues(CONTRACT, record.body, declared.schema));
  return issues.map((issue) => `${record.method}:${record.operation}: ${issue}`);
}

/** One lane's observed answers, each held against its own operation's declared response. */
function checkSdkLaneContract(label, records) {
  const failing = records
    .map((record) => ({ record, issues: sdkContractIssues(record) }))
    .filter((entry) => entry.issues.length > 0);
  check(
    `${label} satisfies the response its own operation declares`,
    failing.length === 0,
    failing.map((entry) => entry.issues[0]).join(','),
  );
}

/**
 * The one operation a request of this surface names, from the method that was actually sent and the
 * exact suffixes the contract names.
 *
 * Both halves are needed: `POST /C/messages` is the send and `GET /C/messages` is the page, and the
 * retry suffixes are not the submissions they retry. A method or a suffix outside the eight is
 * `unknown`, which is a fact this driver asserts rather than a case it maps onto the nearest
 * operation.
 */
function classifyOperation(method, url) {
  const path = url.pathname.replace(/\/+$/u, '');
  const segments = path === '' ? [] : path.slice(1).split('/');
  // An empty segment anywhere is refused, exactly as the surface refuses it, rather than collapsed.
  if (segments.some((segment) => segment === '')) return 'unknown';
  if (segments[0] !== 'v1' || segments[1] !== 'conversations') return 'unknown';
  const rest = segments.slice(2);
  for (const candidate of WIRE_OPERATIONS) {
    if (candidate.method !== method || candidate.suffixes.length !== rest.length) continue;
    const named = candidate.suffixes.every((suffix, index) =>
      TEMPLATE_SLOTS.has(suffix) ? rest[index] !== '' : rest[index] === suffix,
    );
    if (named) return candidate.operation;
  }
  return 'unknown';
}

// ------------------------------------------------------------------------------ database oracle

/**
 * The bounded, read-only observation of what this run's own requests wrote.
 *
 * It is counts and one digest: the transcript's roles and provenance, the case's adviser requests,
 * the pending turn row, and the stored Guardrails revision. No text, address, handle, key or
 * identifier leaves this function.
 */
async function readObservation(conversationId) {
  const client = new PrismaClient({ datasourceUrl: pair().application.url });
  try {
    const transcript = await client.$queryRawUnsafe(
      `SELECT role, provenance, count(*)::int AS count
         FROM "ConversationMessageVisibility"
        WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
        GROUP BY role, provenance ORDER BY role, provenance`,
      COMPANY_ID,
      conversationId,
    );
    const handoffs = await client.$queryRawUnsafe(
      `SELECT count(*)::int AS count FROM "HandoffRecord" h
         JOIN "Conversation" c ON c."companyId" = h."companyId" AND c."caseId" = h."caseId"
        WHERE c."conversationId" = $1::uuid`,
      conversationId,
    );
    const turns = await client.$queryRawUnsafe(
      'SELECT count(*)::int AS count FROM "ConversationTurn" WHERE "conversationId" = $1::uuid',
      conversationId,
    );
    const revisions = await client.$queryRawUnsafe(
      'SELECT coalesce(max(revision), 0)::int AS revision FROM "GuardSettingsRevisionRecord" WHERE "companyId" = $1::uuid',
      COMPANY_ID,
    );
    const pairs = await client.$queryRawUnsafe(
      'SELECT count(*)::int AS count FROM "Conversation" WHERE "companyId" = $1::uuid',
      COMPANY_ID,
    );
    return {
      transcript: transcript.map((row) => ({ role: row.role, provenance: row.provenance, count: Number(row.count) })),
      handoffs: Number(handoffs[0]?.count ?? 0),
      pendingTurns: Number(turns[0]?.count ?? 0),
      guardrailsRevision: Number(revisions[0]?.revision ?? 0),
      conversations: Number(pairs[0]?.count ?? 0),
    };
  } catch {
    return null;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * The admission facts one conversation and its tenant hold, read and never written.
 *
 * `Conversation.admissionCounter` is the committed admission order and `visibilityCounter` the
 * committed visibility order; the tenant-wide count is how many conversations exist at all. A
 * request the surface refused wrote nothing, so all three are exactly what they were, and no
 * identifier leaves this function.
 */
async function readAdmissionState(conversationId) {
  const client = new PrismaClient({ datasourceUrl: pair().application.url });
  try {
    const rows = await client.$queryRawUnsafe(
      `SELECT "admissionCounter"::int AS admissions, "visibilityCounter"::int AS visibility
         FROM "Conversation"
        WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid`,
      COMPANY_ID,
      conversationId,
    );
    if (rows.length !== 1) return null;
    const tenant = await client.$queryRawUnsafe(
      'SELECT count(*)::int AS count FROM "Conversation" WHERE "companyId" = $1::uuid',
      COMPANY_ID,
    );
    return {
      admissions: Number(rows[0]?.admissions ?? 0),
      visibility: Number(rows[0]?.visibility ?? 0),
      conversations: Number(tenant[0]?.count ?? 0),
    };
  } catch {
    return null;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

// ----------------------------------------------------------------------------------- the phases

/**
 * The tenant's own scoped refusal audit, read and never written.
 *
 * The relation is the one the compiled wire layer writes: `ConversationWirePolicy.auditedRefusal`
 * records its decision through the content gate's `refuseInboundWithin`, whose append is a
 * `GuardDecisionRecord` of stage `intake` and outcome `block` under a reason code of the existing
 * registry. Nothing else in this surface writes one for a refusal, so a count of them before and
 * after a request says exactly what that request recorded.
 *
 * `total` is every intake block of the scope asked for — the whole tenant when no case is named, one
 * case's own when one is, and the blocks recorded before any case existed when `caseId` is `null` —
 * `shape` the ones the body-shape stage refused, and `encoding` the ones the media and coding stage
 * refused. `groups` is those same rows grouped by stage, outcome and rule, so a scope a request left
 * alone is the same groups in the same order and a row it moved cannot hide behind two of the three
 * counts. Counts only: no row value, identifier or instant leaves this function.
 */
async function readRefusalAudit(caseId = undefined) {
  const client = new PrismaClient({ datasourceUrl: pair().application.url });
  const scope = {
    companyId: COMPANY_ID,
    stage: 'intake',
    outcome: 'block',
    ...(caseId === undefined ? {} : { caseId }),
  };
  try {
    const total = await client.guardDecisionRecord.count({ where: scope });
    const shape = await client.guardDecisionRecord.count({
      where: { ...scope, winningRule: 'invalid_request_shape' },
    });
    const encoding = await client.guardDecisionRecord.count({
      where: { ...scope, winningRule: 'unsupported_encoding' },
    });
    const rows = await client.guardDecisionRecord.findMany({
      where: scope,
      select: { stage: true, outcome: true, winningRule: true },
    });
    const counted = new Map();
    for (const row of rows) {
      const group = { stage: row.stage, outcome: row.outcome, rule: row.winningRule ?? '' };
      const key = JSON.stringify(group);
      counted.set(key, (counted.get(key) ?? 0) + 1);
    }
    return {
      total,
      shape,
      encoding,
      groups: [...counted.entries()]
        .map(([key, count]) => ({ ...JSON.parse(key), count }))
        .sort((left, right) => left.stage.localeCompare(right.stage)
          || left.outcome.localeCompare(right.outcome)
          || left.rule.localeCompare(right.rule)),
    };
  } catch {
    return null;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * The identity of every intake block the tenant holds, read and never written.
 *
 * The same rows `readRefusalAudit` counts, but named rather than counted: each decision's own id, the
 * logical request it was recorded for, the case it names and the rule that won. A caller reads this
 * immediately before and after one request and compares the two sets, so the row a request added is
 * identified by difference rather than by a count that two requests could each explain. The ids are
 * used only inside that comparison and are never printed or written.
 */
async function readRefusalDecisionRows() {
  const client = new PrismaClient({ datasourceUrl: pair().application.url });
  try {
    const rows = await client.guardDecisionRecord.findMany({
      where: { companyId: COMPANY_ID, stage: 'intake', outcome: 'block' },
      select: { decisionId: true, logicalRequestId: true, caseId: true, winningRule: true },
    });
    return rows.map((row) => ({
      decisionId: row.decisionId,
      logicalRequestId: row.logicalRequestId,
      caseId: row.caseId ?? null,
      winningRule: row.winningRule ?? null,
    }));
  } catch {
    return null;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * The audited scope one refusal of this conversation is recorded under.
 *
 * A refusal names the tenant, the audited session and the case the conversation row carries, so those
 * are read here — scoped to this fixture's own tenant and principal, so a row of another owner can
 * never stand in — and only the session and the case leave this function. A conversation whose row is
 * absent, owned by another principal or unreadable is `null`, and a caller that needs the session must
 * then stop rather than guess what the audit would have named.
 */
async function readParserAuditScope(conversationId) {
  const client = new PrismaClient({ datasourceUrl: pair().application.url });
  try {
    const rows = await client.$queryRawUnsafe(
      `SELECT "sessionId"::text AS session_id, "caseId"::text AS case_id
         FROM "Conversation"
        WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid AND "principalId" = $3::uuid`,
      COMPANY_ID,
      conversationId,
      PRINCIPAL_ID,
    );
    if (rows.length !== 1) return null;
    const sessionId = rows[0]?.session_id;
    if (typeof sessionId !== 'string' || sessionId.length === 0) return null;
    return { sessionId, caseId: rows[0]?.case_id ?? null };
  } catch {
    return null;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * The real Guardrails default revision, as the ordinary operator route publishes it.
 *
 * It is the same body in every database of this run: the first revision is published once per
 * application database, under the local `policy_admin` operator session.
 */
function defaultRevisionBody() {
  return {
    expectedRevision: null,
    limits: DEFAULT_GUARD_SETTINGS.limits,
    pii: Object.entries(DEFAULT_GUARD_SETTINGS.pii).flatMap(([direction, rules]) =>
      Object.entries(rules).map(([piiClass, handling]) => ({ direction, piiClass, handling })),
    ),
  };
}

/** Phase: the flag-off process. Health, the absent route, and the real Guardrails publication. */
async function runFlagOff(application) {
  const health = await httpJson(`${APP_ORIGIN}/health`);
  check('flag off: health answers ok', health.status === 200 && health.body?.status === 'ok', `status=${health.status}`);

  const unrouted = await httpJson(`${APP_ORIGIN}${BASE_PATH}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${BEARER}`,
      'x-teekirol-subject': SUBJECT,
      'idempotency-key': START_KEY,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  check('flag off: the Conversations route does not exist', unrouted.status === 404, `status=${unrouted.status}`);

  // The real default revision, published by the ordinary operator route under `policy_admin`.
  const revisionBody = defaultRevisionBody();
  const published = await httpJson(`${APP_ORIGIN}/guard-settings/versions`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(revisionBody),
  });
  check('flag off: the Guardrails default revision publishes', published.status === 200, `status=${published.status}`);
  check('flag off: the published revision is the first one', published.body?.revision?.revision === 1);
  check(
    'flag off: publication is a first write, not a duplicate',
    published.body?.outcome === 'published',
    published.body?.outcome ?? 'no_outcome',
  );
}

/** Phase: the two ordinary startup refusals. */
async function runRefusals() {
  // One known required fixture setting is absent: the pure configuration stage refuses, and no
  // listener is opened at all.
  const missingKeyEnv = appEnv({ flag: 'true' });
  delete missingKeyEnv.CONVERSATIONS_CURSOR_KEY;
  const missingKey = captureProcess({
    label: 'refusal-missing-setting',
    command: process.execPath,
    args: [join(API_DIR, 'dist/main.js')],
    env: missingKeyEnv,
    cwd: ROOT,
  });
  const missingKeyExit = await missingKey.exited;
  check(
    'a missing required fixture setting refuses the boot',
    missingKeyExit.code !== 0,
    `code=${missingKeyExit.code ?? 'signal'}`,
  );
  check(
    'that refusal is the fixed configuration sentence',
    missingKey.stderr.includes('the enabled fixture configuration was refused'),
    `stderr_digest=${digest(missingKey.stderr)}`,
  );
  check('that refusal printed no configured value', !missingKey.stderr.includes(CURSOR_KEY));

  // The connected deterministic assistant without its held-reply fixture: the mount readiness stage
  // is what refuses, so this is a refusal of a real signed handshake rather than of configuration.
  const assistant = startAssistant({ label: 'assistant-mismatch', port: AI_MISMATCH_PORT, heldReply: false });
  try {
    await waitForHealth(assistant, AI_MISMATCH_ORIGIN);
    const readinessEnv = appEnv({ flag: 'true', overrides: { CONCIERGE_AI_URL: AI_MISMATCH_ORIGIN } });
    const mismatched = captureProcess({
      label: 'refusal-readiness',
      command: process.execPath,
      args: [join(API_DIR, 'dist/main.js')],
      env: readinessEnv,
      cwd: ROOT,
    });
    const bootBound = boundedDelay(READY_TIMEOUT_MS);
    const exit = await Promise.race([mismatched.exited, bootBound.promise]);
    bootBound.clear();
    if (exit === null) {
      await stopProcess(mismatched);
      check('an assistant without its held-reply fixture refuses the mount', false, 'boot_did_not_settle');
    } else {
      check(
        'an assistant without its held-reply fixture refuses the mount',
        exit.code !== 0,
        `code=${exit.code ?? 'signal'}`,
      );
      check(
        'that refusal is the fixed readiness sentence',
        mismatched.stderr.includes('the mount readiness checks did not pass'),
        `stderr_digest=${digest(mismatched.stderr)}`,
      );
      check('that refusal printed no configured value', !mismatched.stderr.includes(KID_SECRET));
      await stopProcess(mismatched);
    }
  } finally {
    await stopProcess(assistant);
  }
}

/** The installed SDK, imported from the consumer's own resolution. */
async function loadConsumerSdk() {
  const sdk = await import(pathToFileURL(CONSUMER_ENTRY).href);
  if (typeof sdk.ConversationsClient !== 'function') {
    return fatal('the consumer install does not export ConversationsClient.');
  }
  return sdk;
}

/**
 * Phase: the whole journey over the installed SDK, across one restart of the compiled process.
 *
 * Every request here is one of the SDK's own eight methods; the only thing this file adds is the
 * observing Fetch, and the drop of one normal answer of start and of the proof.
 */
async function runSdkJourney({ sdk, firstApplication }) {
  const startLane = createObservingFetch({ dropOperation: 'start' });
  const client = new sdk.ConversationsClient({
    baseUrl: APP_ORIGIN,
    token: BEARER,
    subject: SUBJECT,
    fetch: startLane.fetch,
  });

  // ---- start: the normal 201 is dropped in the caller lane and recovered with the identical key.
  let startFailure = null;
  try {
    await client.startConversation({ idempotencyKey: START_KEY });
  } catch (error) {
    startFailure = error;
  }
  const droppedStart = startLane.takeDropped();
  check(
    'a dropped start answer is a network failure with a possibly committed write',
    startFailure !== null && startFailure.name === 'ConversationsNetworkError' && startFailure.commitUnknown === true,
    startFailure?.name ?? 'no_failure',
  );
  check('the dropped start answer had already served 201', droppedStart?.status === 201, `status=${droppedStart?.status ?? 'none'}`);

  const startReceipt = await client.startConversation({ idempotencyKey: START_KEY });
  check('the identical start key recovers the same conversation', startReceipt.conversationId === droppedStart?.body?.conversationId);
  check('the recovered start is the same instant', startReceipt.createdAt === droppedStart?.body?.createdAt);
  check('the start receipt carries its canonical Location', droppedStart?.location === startLocation(startReceipt.conversationId));
  check('the start answer is never cached', droppedStart?.cacheControl === 'no-store');
  check('the start and its replay are two requests', startLane.records.length === 2, `requests=${startLane.records.length}`);

  const conversationId = startReceipt.conversationId;

  // ---- the durable initial send: its 202 is dropped in a lane of its own, and the exact bodyless
  // retry across the restart below is the only recovery. Nothing is re-sent with its text.
  const sendLane = createObservingFetch({ dropOperation: 'send' });
  const sendClient = new sdk.ConversationsClient({
    baseUrl: APP_ORIGIN,
    token: BEARER,
    subject: SUBJECT,
    fetch: sendLane.fetch,
  });
  let sendFailure = null;
  try {
    await sendClient.sendMessage({ conversationId, clientMessageId: M1, text: M1_TEXT });
  } catch (error) {
    sendFailure = error;
  }
  const droppedSend = sendLane.takeDropped();
  check(
    'a dropped send answer is a network failure with a possibly committed write',
    sendFailure !== null && sendFailure.name === 'ConversationsNetworkError' && sendFailure.commitUnknown === true,
    sendFailure?.name ?? 'no_failure',
  );
  check(
    'the dropped send answer had already served 202',
    droppedSend?.status === 202,
    `status=${droppedSend?.status ?? 'none'}`,
  );
  check(
    'the send lane is that one body-carrying request',
    sendLane.records.length === 1
      && sendLane.records[0].operation === 'send'
      && sendLane.records[0].bodyless === false,
    sendLane.records.map((record) => `${record.method}:${record.operation}:${record.bodyless}`).join(','),
  );
  const send = droppedSend?.body ?? {};
  check('the initial message is admitted with a receipt', send.status === 'accepted' && send.conversationId === conversationId);
  check('the receipt names the message this caller sent', send.clientMessageId === M1);
  check('the receipt carries a server message id', UUID.test(send.messageId ?? ''));
  check('the receipt carries an RFC 3339 instant', Number.isFinite(Date.parse(send.acceptedAt ?? '')));
  const beforeRestart = await client.getConversation({ conversationId });
  check(
    'before the restart the turn is not yet proved',
    beforeRestart.verificationState !== 'verified',
    `state=${beforeRestart.verificationState}`,
  );

  // ---- restart the compiled process while the admitted turn's pending work is still running.
  await stopProcess(firstApplication);
  untrackApplication(firstApplication);
  // Started and registered by the one helper, so this child is this run's to close whatever happens
  // to the rest of the journey — including a failure the assertions below never reach.
  const restarted = await startApplication({ label: 'compiled-restarted', env: appEnv({ flag: 'true' }) });
  check(
    'the restarted compiled process answers health',
    restarted.code === undefined && (await httpJson(`${APP_ORIGIN}/health`)).status === 200,
  );

  // The exact bodyless retry across the restart: the same receipt, from the durable admission.
  const retried = await client.retryMessage({ conversationId, clientMessageId: M1 });
  check('the bodyless receipt retry across the restart answers the same message', retried.messageId === send.messageId);
  check('the retried receipt keeps its admission instant', retried.acceptedAt === send.acceptedAt);
  check('the retried receipt still reports the admitted status', retried.status === 'accepted');

  // ---- the challenge this conversation issued, polled on the restarted process.
  const answerable = await waitFor('the challenge to become answerable', async () => {
    const state = await client.getConversation({ conversationId });
    return state.challenge === null ? null : state;
  });
  check('the challenge is exposed while it is answerable', UUID.test(answerable.challenge.challengeId));
  check('the challenge carries its own deadline', Number.isFinite(Date.parse(answerable.challenge.expiresAt)));
  check('the pre-proof projection is not yet verified', answerable.access === 'locked' || answerable.access === 'empty');

  // ---- the deliberate locked read: a page is *refused* until the case is proved, and that refusal —
  // not a pre-proof transcript — is what this driver asserts before submitting anything. A lane of its
  // own declares the 403 in advance, so the record is compared against an expectation and never
  // against itself.
  const lockedLane = createObservingFetch({
    expectedResponses: { ...DEFAULT_EXPECTED, read_messages: { status: 403, code: 'verification_required' } },
  });
  const lockedClient = new sdk.ConversationsClient({
    baseUrl: APP_ORIGIN,
    token: BEARER,
    subject: SUBJECT,
    fetch: lockedLane.fetch,
  });
  let lockedRefusal = null;
  try {
    await lockedClient.listMessages({ conversationId, limit: 10 });
  } catch (error) {
    lockedRefusal = error;
  }
  check(
    'a page is refused while the case is unproved, with the lock code',
    lockedRefusal !== null && lockedRefusal.status === 403 && lockedRefusal.code === 'verification_required',
    `${lockedRefusal?.status ?? 0}:${lockedRefusal?.code ?? 'no_failure'}`,
  );
  check(
    'that refusal is one attributed read answer bearing a request id',
    lockedLane.records.length === 1
      && lockedLane.records[0].operation === 'read_messages'
      && typeof lockedRefusal?.requestId === 'string'
      && UUID.test(lockedRefusal.requestId),
    lockedLane.records.map((record) => `${record.method}:${record.operation}:${record.status}`).join(','),
  );

  // ---- one ordinary valid synthetic proof: its normal answer is dropped, the exact retry recovers.
  const proofLane = createObservingFetch({ dropOperation: 'verify' });
  const proofClient = new sdk.ConversationsClient({
    baseUrl: APP_ORIGIN,
    token: BEARER,
    subject: SUBJECT,
    fetch: proofLane.fetch,
  });
  let proofFailure = null;
  try {
    await proofClient.submitVerification({
      conversationId,
      challengeId: answerable.challenge.challengeId,
      submissionId: SUBMISSION,
      code: VERIFICATION_CODE,
    });
  } catch (error) {
    proofFailure = error;
  }
  const droppedProof = proofLane.takeDropped();
  check(
    'a dropped proof answer is a network failure with a possibly committed write',
    proofFailure !== null && proofFailure.name === 'ConversationsNetworkError' && proofFailure.commitUnknown === true,
    proofFailure?.name ?? 'no_failure',
  );
  check('the dropped proof answer had already served 200', droppedProof?.status === 200, `status=${droppedProof?.status ?? 'none'}`);

  const recovered = await proofClient.retryVerification({
    conversationId,
    challengeId: answerable.challenge.challengeId,
    submissionId: SUBMISSION,
  });
  check('the exact bodyless submission retry answers the same verdict', recovered.outcome === droppedProof?.body?.outcome);
  check('that verdict is a completed proof', recovered.outcome === 'verified', `outcome=${recovered.outcome}`);
  check(
    'the recovery is a second request, not the dropped answer',
    proofLane.records.length === 2 && proofLane.records[0].requestId !== proofLane.records[1].requestId,
    `requests=${proofLane.records.length}`,
  );
  check(
    'the proof lane is the submit and its own exact bodyless retry',
    proofLane.records.length === 2
      && proofLane.records[0].operation === 'verify'
      && proofLane.records[0].bodyless === false
      && proofLane.records[1].operation === 'verify_retry'
      && proofLane.records[1].bodyless === true,
    proofLane.records.map((record) => `${record.method}:${record.operation}:${record.bodyless}`).join(','),
  );

  // ---- the locked/verified projection the proof produces.
  const verified = await waitFor('the case authority to be proved', async () => {
    const state = await client.getConversation({ conversationId });
    return state.access === 'verified' ? state : null;
  });
  check('the verified conversation reports its committed state', verified.verificationState === 'verified');
  check('a proved projection no longer exposes a challenge', verified.challenge === null);
  check('a proved projection claims no transfer yet', verified.handoff === null);

  // ---- the first held turn's guarded final reply, awaited in addition to the stored prompt.
  const held = await waitFor('the held turn to be answered', async () => {
    const page = await client.listMessages({ conversationId, limit: 100 });
    const spoken = page.messages.filter((message) => message.role !== 'customer');
    return spoken.length >= 2 ? { page, spoken } : null;
  });
  const beforeSecond = held.page.messages;
  check('the first turn holds one admitted inbound', beforeSecond.filter((m) => m.role === 'customer').length === 1);
  check(
    'the stored prompt and the guarded final reply are two different messages',
    held.spoken.length >= 2 && held.spoken[0].messageId !== held.spoken.at(-1).messageId,
  );
  check(
    'the guarded final reply is not the prompt it follows',
    digest(held.spoken[0].text) !== digest(held.spoken.at(-1).text),
  );
  check(
    'every message the page reports is one of the three declared roles',
    beforeSecond.every((message) => ['customer', 'assistant', 'adviser'].includes(message.role)),
  );

  // ---- the answer to the held request, `M1_TEXT` ("What time is my appointment?"): the guarded reply has
  // to state the appointment this fixture is configured with — the trusted pilot seed's own date, start
  // time and zone, read from that source above, never from the app's copy of them. The text is compared
  // as three substrings, so what is asserted is that the customer was told them, not how they were phrased.
  const firstReplyText = held.spoken.at(-1)?.text ?? '';
  const firstReplyMissing = missingAppointmentFacts(firstReplyText);
  const fixtureEnv = conversationFixtureEnv();
  check(
    'this run overrides neither the pilot booking nor its zone',
    fixtureEnv.CONCIERGE_PILOT_BOOKING_ID === undefined
      && fixtureEnv.CONCIERGE_PILOT_TIMEZONE === undefined,
  );
  check(
    'the guarded reply states the configured appointment date, start time and zone',
    firstReplyMissing.length === 0,
    firstReplyMissing.length === 0 ? '' : `missing=${firstReplyMissing.join(',')}`,
  );
  check(
    'the guarded reply is not the model placeholder for a booking it never read',
    !firstReplyText.includes("I can't look up booking details"),
    digest(firstReplyText),
  );

  // ---- the shared fixture, after the first genuine booking observation of this run: the reply just read
  // was drafted from the provider's own answer. This is also the first checkpoint that can resolve the
  // case, so it names the scope the later ones compare against.
  await checkpointSharedBooking('the held booking reply', conversationId);

  // ---- the protected page and its cursor: the continuation inherits the bound size.
  const firstPage = await client.listMessages({ conversationId, limit: 1 });
  check('a bounded first page answers exactly its bound', firstPage.messages.length === 1, `messages=${firstPage.messages.length}`);
  check('a bounded first page offers the continuation', typeof firstPage.nextCursor === 'string');
  const cursorBytes = typeof firstPage.nextCursor === 'string' ? formatQueryComponent(firstPage.nextCursor) : null;
  check(
    'the issued token needs no escaping, and the independent formatter leaves it as it is',
    cursorBytes !== null,
    'unformattable_token',
  );
  const beforeContinuation = startLane.records.length;
  const continuation = await client.listMessages({ conversationId, cursor: firstPage.nextCursor });
  const continuationRecord = startLane.records[beforeContinuation];
  check(
    'the inheritance prepared the exact target bytes, with no limit added',
    continuationRecord?.target === `${APP_ORIGIN}${BASE_PATH}/${conversationId}/messages?cursor=${cursorBytes}`,
    continuationRecord?.target === undefined ? 'no_request' : digest(continuationRecord.target),
  );
  check(
    'the independent parser reads the prepared cursor back as the issued token',
    parseQueryComponent(String(continuationRecord?.target ?? '').split('cursor=')[1] ?? '') === firstPage.nextCursor,
  );
  check(
    'the continuation inherits the bound size it continues',
    continuation.messages.length === 1,
    `messages=${continuation.messages.length}`,
  );
  check(
    'the inherited page continues past the first one',
    continuation.messages[0]?.messageId !== firstPage.messages[0]?.messageId,
  );
  check(
    'the inherited page still reports what remains',
    beforeSecond.length > 2 ? typeof continuation.nextCursor === 'string' : continuation.nextCursor === null,
  );

  // ---- a page that names both: the prepared bytes keep limit before cursor, and the same tuple
  // answers the same page as the continuation that omitted it.
  const beforePaired = startLane.records.length;
  const paired = await client.listMessages({ conversationId, limit: 1, cursor: firstPage.nextCursor });
  const pairedRecord = startLane.records[beforePaired];
  check(
    'a page naming both prepared limit before cursor',
    pairedRecord?.target === `${APP_ORIGIN}${BASE_PATH}/${conversationId}/messages?limit=1&cursor=${cursorBytes}`,
    pairedRecord?.target === undefined ? 'no_request' : digest(pairedRecord.target),
  );
  check(
    'the named continuation answers the page the inherited one did',
    JSON.stringify(paired.messages.map((message) => message.messageId))
      === JSON.stringify(continuation.messages.map((message) => message.messageId)),
  );

  // ---- one owned cursor of this walk, presented with a size that disagrees with the bound it
  // carries: the ordinary mismatch the contract names is refused as `invalid_cursor`, and the token
  // itself is untouched — the walk below continues from that very same token to its null end. A lane
  // of its own declares the 400 in advance, so the answer is compared against an expectation and
  // never against itself.
  const cursorLane = createObservingFetch({
    expectedResponses: { ...DEFAULT_EXPECTED, read_messages: { status: 400, code: 'invalid_cursor' } },
  });
  const cursorClient = new sdk.ConversationsClient({
    baseUrl: APP_ORIGIN,
    token: BEARER,
    subject: SUBJECT,
    fetch: cursorLane.fetch,
  });
  let cursorRefusal = null;
  try {
    await cursorClient.listMessages({ conversationId, limit: 2, cursor: firstPage.nextCursor });
  } catch (error) {
    cursorRefusal = error;
  }
  check(
    'an owned cursor presented with a size it does not carry is refused as invalid_cursor',
    cursorRefusal !== null && cursorRefusal.status === 400 && cursorRefusal.code === 'invalid_cursor',
    `${cursorRefusal?.status ?? 0}:${cursorRefusal?.code ?? 'no_failure'}`,
  );
  check(
    'that refusal is one attributed page request carrying the issued token and no second one',
    cursorLane.records.length === 1
      && cursorLane.records[0].operation === 'read_messages'
      && cursorLane.records[0].target === `${APP_ORIGIN}${BASE_PATH}/${conversationId}/messages?limit=2&cursor=${cursorBytes}`
      && typeof cursorRefusal?.requestId === 'string'
      && UUID.test(cursorRefusal.requestId),
    cursorLane.records.map((record) => `${record.method}:${record.operation}:${record.status}`).join(','),
  );

  // ---- the genuine token walk: the token this surface issued, followed until it answers null.
  // It starts from the very token the refusal above was made with, so the walk also proves that
  // refusal spent nothing.
  const walked = [];
  let walkToken = firstPage.nextCursor;
  let walkSteps = 0;
  let walkTargetMismatches = 0;
  while (typeof walkToken === 'string' && walkSteps < 8) {
    const before = startLane.records.length;
    const page = await client.listMessages({ conversationId, cursor: walkToken });
    const record = startLane.records[before];
    const expected = `${APP_ORIGIN}${BASE_PATH}/${conversationId}/messages?cursor=${formatQueryComponent(walkToken)}`;
    if (record?.target !== expected) walkTargetMismatches += 1;
    walked.push(...page.messages);
    walkToken = page.nextCursor;
    walkSteps += 1;
  }
  check(
    'every continued page prepared its own token bytes',
    walkTargetMismatches === 0,
    `mismatches=${walkTargetMismatches}`,
  );
  check(
    'the genuine token walk reaches its null end',
    walkToken === null,
    `end=${walkToken === undefined ? 'absent' : typeof walkToken}`,
  );
  check(
    'the walk reports exactly the transcript the single page reports',
    JSON.stringify([...firstPage.messages, ...walked].map((message) => message.messageId))
      === JSON.stringify(beforeSecond.map((message) => message.messageId)),
    `walked=${walked.length + firstPage.messages.length} page=${beforeSecond.length}`,
  );

  // ---- the second admitted message: its guarded reply is the request it decided.
  // No proof is reissued: this turn is the ordinary verified continuation of a proved case.
  const second = await client.sendMessage({ conversationId, clientMessageId: M2, text: M2_TEXT });
  check('the second message is admitted with its own receipt', second.status === 'accepted' && second.clientMessageId === M2);
  check('the second admission is a different message', second.messageId !== send.messageId);

  const requested = await waitFor('the second turn to be answered and its request queued', async () => {
    const state = await client.getConversation({ conversationId });
    if (state.handoff?.status !== 'requested') return null;
    const page = await client.listMessages({ conversationId, limit: 100 });
    const last = page.messages.at(-1);
    return last !== undefined && last.role !== 'customer' && digest(last.text) === digest(HANDOFF_REQUESTED_REPLY)
      ? { state, page }
      : null;
  });
  check('the second turn reads its own verified projection', requested.state.verificationState === 'verified');
  check('the second turn keeps the verified case authority', requested.state.access === 'verified');
  check('the advised request is in the queue, not claimed as a transfer', requested.state.handoff?.status === 'requested');
  check(
    'the guarded reply is the queue copy the row decided',
    digest(requested.page.messages.at(-1).text) === digest(HANDOFF_REQUESTED_REPLY),
    `reply_digest=${digest(requested.page.messages.at(-1).text)}`,
  );
  check(
    'the second turn added its inbound and its guarded reply',
    requested.page.messages.length === beforeSecond.length + 2,
    `messages=${requested.page.messages.length}`,
  );
  check(
    'the reply is the last thing said, after the customer turn it answers',
    requested.page.messages.at(-1).role !== 'customer' && requested.page.messages.at(-2).role === 'customer',
  );

  // ---- the explicit adviser request, replayed: the same status and no second queue item.
  const replayed = await client.requestHandoff({ conversationId });
  check('the explicit adviser request reads the request status', replayed.status === 'requested', `status=${replayed.status}`);
  const replayedAgain = await client.requestHandoff({ conversationId });
  check('the explicit adviser request is idempotent', replayedAgain.status === replayed.status);
  const afterReplay = await client.getConversation({ conversationId });
  check('the replayed request is the same one the turn wrote', afterReplay.handoff?.status === 'requested');
  check('the replayed request changed no verification state', afterReplay.verificationState === 'verified');

  // ---- the shared fixture, after this lane's own adviser request and its idempotent replay: sampled on
  // this conversation, so the SDK case's counts are its own and the `curl` lane's case is not counted.
  await checkpointSharedBooking('the explicit SDK adviser request and its replay', conversationId);

  // ---- an ordinary second subject of the same credential: the records are absent.
  // Its own lane, so the absence of a conversation is never confused with the answers of the subject
  // that owns it, and the three refusals are attributed and expected where they are made.
  const absenceLane = createObservingFetch({
    expectedResponses: {
      ...DEFAULT_EXPECTED,
      read: { status: 404, code: 'not_found' },
      read_messages: { status: 404, code: 'not_found' },
      handoff: { status: 404, code: 'not_found' },
    },
  });
  const otherClient = new sdk.ConversationsClient({
    baseUrl: APP_ORIGIN,
    token: BEARER,
    subject: OTHER_SUBJECT,
    fetch: absenceLane.fetch,
  });
  const absentErrors = [];
  for (const call of [
    () => otherClient.getConversation({ conversationId }),
    () => otherClient.listMessages({ conversationId, limit: 10 }),
    () => otherClient.requestHandoff({ conversationId }),
  ]) {
    try {
      await call();
      absentErrors.push(null);
    } catch (error) {
      absentErrors.push(error);
    }
  }
  check(
    'another subject sees no conversation of this one',
    absentErrors.every((error) => error !== null && error.status === 404 && error.code === 'not_found'),
    absentErrors.map((error) => `${error?.status ?? 'ok'}:${error?.code ?? 'none'}`).join(','),
  );
  check(
    'and every absence is a request-id-bearing answer',
    absentErrors.every((error) => typeof error?.requestId === 'string' && UUID.test(error.requestId)),
  );

  // ---- every answer the SDK read on the real wire carried the transport facts the contract fixes.
  // The lanes are kept apart: the ordinary ones (the start and its replay, the one send, the proof and
  // its retry, the rest of the walk) owe the contract's success statuses, the locked read owes the 403
  // it declared, the oversized cursor owes the 400 `invalid_cursor` it declared, and the second
  // subject's three reads owe a 404 each. Every record is attributed by the method and suffixes its own
  // request carried, and compared against the status its lane declared before the answer arrived.
  const successLane = [...startLane.records, ...sendLane.records, ...proofLane.records];
  const refusalLane = [...lockedLane.records, ...cursorLane.records, ...absenceLane.records];
  const observedLane = [...successLane, ...refusalLane];
  const unnamed = observedLane.filter((record) => !Object.hasOwn(CONTRACT_STATUS, record.operation));
  check(
    'every request the SDK made names one of the eight declared operations',
    unnamed.length === 0,
    unnamed.map((record) => `${record.method}:${record.operation}`).join(','),
  );
  const anonymous = observedLane.filter(
    (record) => typeof record.requestId !== 'string' || !UUID.test(record.requestId),
  );
  check(
    'every answer the SDK read carries a canonical request id',
    anonymous.length === 0,
    `answers=${observedLane.length} failing=${anonymous.length}`,
  );
  const cacheable = observedLane.filter((record) => record.cacheControl !== 'no-store');
  check(
    'every answer the SDK read is never cached',
    cacheable.length === 0,
    `answers=${observedLane.length} failing=${cacheable.length}`,
  );
  const mistimed = successLane.filter((record) => record.status !== record.expected?.status);
  check(
    'every answered operation reports the status its own contract declares',
    mistimed.length === 0,
    mistimed.map((record) => `${record.method}:${record.operation}:${record.status}:${record.expected?.status}`).join(','),
  );
  const misrefused = refusalLane.filter((record) => record.status !== record.expected?.status);
  check(
    'every refused read answers the status its own lane declared',
    misrefused.length === 0,
    misrefused.map((record) => `${record.method}:${record.operation}:${record.status}:${record.expected?.status}`).join(','),
  );
  // Every answer is also held against its own operation's declared response — the required headers,
  // the body schema with its intersections, and the codes that response allows — so a refusal is
  // never judged by its status alone.
  checkSdkLaneContract('the ordinary SDK lane', successLane);
  checkSdkLaneContract('the refused SDK lane', refusalLane);

  // The first continuation the authorized walk really issued is handed on, so the `curl` lane can
  // present a token this run really owns to a case that token does not belong to.
  return {
    conversationId,
    start: {
      conversationId: startReceipt.conversationId,
      createdAt: startReceipt.createdAt,
      // The `Location` the surface itself answered the established start with, not a recomputation.
      location: droppedStart?.location ?? null,
    },
    beforeSecond,
    requested,
    verified,
    // The receipt of the send this journey's first message was admitted with, for the send bound lane.
    acceptedSend: {
      conversationId: send.conversationId,
      clientMessageId: send.clientMessageId,
      messageId: send.messageId,
      acceptedAt: send.acceptedAt,
      status: send.status,
    },
    // The exact `H` the surface issued for the challenge this run proved, for the parser block only.
    challengeId: answerable.challenge.challengeId,
    observedLane,
    firstPageCursor: firstPage.nextCursor,
    application: restarted,
  };
}


/** Phase: the routine wire failures, authorized, on the compiled listener. */
async function runWireChecks(client) {
  const authorized = {
    authorization: `Bearer ${BEARER}`,
    'x-teekirol-subject': SUBJECT,
  };
  const conversationId = client.conversationId;

  const valid = await httpJson(`${APP_ORIGIN}${BASE_PATH}/${conversationId}`, { headers: authorized });
  checkWire('an authorized read', valid, { operation: 'read', status: 200 });
  check('the authorized read reports the verified projection', valid.body?.access === 'verified');

  const media = await httpJson(`${APP_ORIGIN}${BASE_PATH}`, {
    method: 'POST',
    headers: { ...authorized, 'idempotency-key': randomUUID(), 'content-type': 'text/plain' },
    body: '{}',
  });
  checkWire('a wrong media type', media, { operation: 'start', code: 'unsupported_media_type' });

  const syntax = await httpJson(`${APP_ORIGIN}${BASE_PATH}`, {
    method: 'POST',
    headers: { ...authorized, 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
    body: '{"text":',
  });
  checkWire('a malformed JSON body', syntax, { operation: 'start', code: 'invalid_request' });

  const unknownField = await httpJson(`${APP_ORIGIN}${BASE_PATH}`, {
    method: 'POST',
    headers: { ...authorized, 'idempotency-key': randomUUID(), 'content-type': 'application/json' },
    body: '{"limit":1}',
  });
  checkWire('an undeclared body field', unknownField, { operation: 'start', code: 'invalid_request' });

  const notBodyless = await httpJson(`${APP_ORIGIN}${BASE_PATH}/${conversationId}/messages/${M1}/retry`, {
    method: 'POST',
    headers: { ...authorized, 'content-type': 'application/json' },
    body: '{}',
  });
  checkWire('a body on a bodyless retry', notBodyless, { operation: 'send_retry', code: 'invalid_request' });

  const unauthenticated = await httpJson(`${APP_ORIGIN}${BASE_PATH}/${conversationId}`, {
    headers: { 'x-teekirol-subject': SUBJECT },
  });
  checkWire('a request with no credential', unauthenticated, { operation: 'read', code: 'invalid_credential' });
  check('a refused credential carries the bare challenge', unauthenticated.headers.get('www-authenticate') === 'Bearer');

  // A path under the base path that is not one of the eight: the pre-parser adapter stamps this
  // request before any route decision, and the framework's router is what answers it, so what is
  // asserted is the transport half and the absence of any state.
  const unrouted = await httpJson(`${APP_ORIGIN}${BASE_PATH}/${conversationId}/transfers`, { headers: authorized });
  checkUnrouted('a path outside the eight operations', unrouted);
  check(
    'a path outside the eight operations claims no conversation state',
    unrouted.body?.conversationId === undefined && unrouted.body?.access === undefined
      && unrouted.body?.verificationState === undefined,
  );

  const absent = await httpJson(`${APP_ORIGIN}${BASE_PATH}/${randomUUID()}`, { headers: authorized });
  checkWire('a conversation this caller never started', absent, { operation: 'read', code: 'not_found' });
  check('an absent conversation answers no state fields', absent.body?.error !== undefined && absent.body?.conversationId === undefined);

  // ---- the ordered refusals, on the conversation this run already owns.
  //
  // Both requests below carry the same malformed entity and differ in exactly one rule, so the two
  // answers show the contract's order rather than two unrelated statuses: on this owned conversation
  // the credential (401) is decided before the route's scope (403), and neither reads the entity at
  // all. The read-only kid is a real second credential of this fixture, so a scope refusal here is
  // the surface's own answer for a live grant that lacks one scope — never a claim about one.
  const readOnly = { authorization: `Bearer ${READ_ONLY_BEARER}`, 'x-teekirol-subject': SUBJECT };
  const malformed = '{"text":';
  const sendPath = `${BASE_PATH}/${conversationId}/messages`;

  // Nothing refused before ownership may write a refusal decision: the audit count is taken here,
  // after the start-route shape refusals above (which are owned by the start's principal scope) and
  // before the two traffic classes that must not be audited at all.
  const auditBeforeRefusals = await readRefusalAudit();
  if (auditBeforeRefusals === null) {
    check('the refusal audit this lane compares is readable', false, 'observation_unavailable');
    return;
  }

  const noCredential = await httpJson(`${APP_ORIGIN}${sendPath}`, {
    method: 'POST',
    headers: { 'x-teekirol-subject': SUBJECT, 'content-type': 'application/json' },
    body: malformed,
  });
  checkWire('an owned send with no credential and a malformed body', noCredential, {
    operation: 'send',
    code: 'invalid_credential',
  });
  check('the refused credential still carries the bare challenge', noCredential.headers.get('www-authenticate') === 'Bearer');
  check('a credential refusal carries no wait', noCredential.headers.get('retry-after') === null);

  const unscoped = await httpJson(`${APP_ORIGIN}${sendPath}`, {
    method: 'POST',
    headers: { ...readOnly, 'content-type': 'application/json' },
    body: malformed,
  });
  checkWire('an owned send under a credential without its scope', unscoped, {
    operation: 'send',
    code: 'insufficient_scope',
  });
  check(
    'a scope refusal carries neither a wait nor a challenge',
    unscoped.headers.get('retry-after') === null && unscoped.headers.get('www-authenticate') === null,
  );

  const auditAfterRefusals = await readRefusalAudit();
  check(
    'no credential or scope refusal reached the refusal audit',
    auditAfterRefusals !== null
      && auditAfterRefusals.total === auditBeforeRefusals.total
      && auditAfterRefusals.shape === auditBeforeRefusals.shape,
    `total=${auditAfterRefusals?.total ?? 'unreadable'} shape=${auditAfterRefusals?.shape ?? 'unreadable'}`,
  );

  // ---- the two owned shape refusals, which the contract audits before it answers.
  //
  // One is a malformed entity on the write route; the other is `{}` on the bodyless read, sent with
  // no media type at all, which is the documented refusal of a non-empty body on that operation.
  //
  // One row per request is a fact about each route's own record, so the scoped audit is read between
  // the two requests as well as after the second: the write route's decision is counted before the
  // read route can contribute anything, and each request must account for exactly one increase over
  // the snapshot taken immediately before it — never for a combined increase of two that one route
  // could have recorded alone. The same read is repeated for the admission, visibility and
  // tenant-wide conversation counters, so no request is credited with another's state either: the read
  // route's own snapshot is compared with the one taken straight after the write route's refusal.
  const admissionBefore = await readAdmissionState(conversationId);
  const ownedSyntax = await httpJson(`${APP_ORIGIN}${sendPath}`, {
    method: 'POST',
    headers: { ...authorized, 'content-type': 'application/json' },
    body: malformed,
  });
  checkWire('an owned send with a malformed JSON body', ownedSyntax, { operation: 'send', code: 'invalid_request' });

  const auditAfterOwnedSend = await readRefusalAudit();
  check(
    'the owned shape refusal on the write route recorded exactly one refusal audit of its own',
    auditAfterOwnedSend !== null
      && auditAfterRefusals !== null
      && auditAfterOwnedSend.total === auditAfterRefusals.total + 1
      && auditAfterOwnedSend.shape === auditAfterRefusals.shape + 1,
    `total=${auditAfterOwnedSend?.total ?? 'unreadable'} shape=${auditAfterOwnedSend?.shape ?? 'unreadable'}`,
  );
  const admissionAfterSend = await readAdmissionState(conversationId);
  check(
    'the owned shape refusal on the write route moved neither this conversation nor its tenant',
    admissionBefore !== null && admissionAfterSend !== null && sameAdmissionState(admissionBefore, admissionAfterSend),
    'state_moved',
  );

  const readBody = await requestWithBody({
    method: 'GET',
    path: `${BASE_PATH}/${conversationId}`,
    headers: authorized,
    body: '{}',
  });
  checkWire('a body on the bodyless read, sent without a media type', readBody, {
    operation: 'read',
    code: 'invalid_request',
  });

  const auditAfterOwnedRead = await readRefusalAudit();
  check(
    'the owned shape refusal on the read route recorded exactly one refusal audit of its own',
    auditAfterOwnedRead !== null
      && auditAfterOwnedSend !== null
      && auditAfterOwnedRead.total === auditAfterOwnedSend.total + 1
      && auditAfterOwnedRead.shape === auditAfterOwnedSend.shape + 1,
    `total=${auditAfterOwnedRead?.total ?? 'unreadable'} shape=${auditAfterOwnedRead?.shape ?? 'unreadable'}`,
  );
  const admissionAfterRead = await readAdmissionState(conversationId);
  check(
    'the owned shape refusal on the read route moved neither this conversation nor its tenant',
    admissionAfterSend !== null && admissionAfterRead !== null
      && sameAdmissionState(admissionAfterSend, admissionAfterRead),
    'state_moved',
  );
}

/** Whether two bounded admission observations are the same facts. */
function sameAdmissionState(left, right) {
  return (
    left.admissions === right.admissions
    && left.visibility === right.visibility
    && left.conversations === right.conversations
  );
}

/**
 * Whether the tenant's named intake block rows are the same set after a request as before it.
 *
 * The identities are compared as a set rather than as a count, so a request that appended one block
 * and replaced another is told apart from one that wrote nothing: an unchanged set, of the same size,
 * with no earlier row gone.
 */
function sameDecisionRows(left, right) {
  if (left === null || left === undefined || right === null || right === undefined) return false;
  const seen = new Set(right.map((row) => row.decisionId));
  return right.length === left.length && left.every((row) => seen.has(row.decisionId));
}

/**
 * Whether two mounted snapshots of one conversation hold the same admission rows.
 *
 * Receipt identities, the occupied turn, the transcript counts and members, and the checkpoints are
 * compared whole, so a request that added or rewrote any of them is reported rather than passed. The
 * receipt's own mutable status and the tenant's decision groups are left out: the first is what a
 * cadence may rewrite, and the second is compared by identity by the caller instead.
 */
function sameMountedRows(left, right) {
  if (left === null || right === null) return false;
  return JSON.stringify(receiptIdentities(left)) === JSON.stringify(receiptIdentities(right))
    && JSON.stringify(left.turns) === JSON.stringify(right.turns)
    && JSON.stringify(left.transcript) === JSON.stringify(right.transcript)
    && JSON.stringify(left.members) === JSON.stringify(right.members)
    && JSON.stringify(checkpointIdentities(left)) === JSON.stringify(checkpointIdentities(right))
    && left.admissions === right.admissions
    && left.visibility === right.visibility
    && left.conversations === right.conversations;
}

/**
 * One parser refusal, judged by its own operation's declared answer and by what it never carries.
 *
 * The status, the required headers and the closed envelope are the artifact's; the shape stage owes
 * no wait and no challenge, and the request id in the header and the envelope are the same value.
 */
function checkParserRefusal(label, answer, operation, code) {
  checkWire(label, answer, { operation, code });
  check(`${label} carries no wait`, answer.headers.get('retry-after') === null);
  check(`${label} carries no challenge`, answer.headers.get('www-authenticate') === null);
}

/**
 * The opaque request identity one parser refusal is recorded under, as the content gate derives it.
 *
 * `refusalRequest` names a refusal with a UUID-shaped identifier derived from the tenant, the audited
 * session, the reason and the refusal's own scope, which for this surface is the request id the
 * answer carries. The
 * product's helper is private and is not exported or changed for this test, so the derivation is
 * restated here and the expected value is computed from the response this driver has just read — never
 * from the row it is compared with.
 */
function refusalLogicalRequestId(sessionId, reason, submissionRef) {
  const hex = createHash('sha256')
    .update(['web-chat-refused', COMPANY_ID, sessionId, reason, submissionRef].join('\u001f'))
    .digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The durable facts a parser refusal cannot move.
 *
 * These are the values `readMountedState` returns: the receipt's own identity, acceptance instant and
 * witness with its checkpoint and decision bindings, the admission and visibility counters, the
 * occupied turn, the transcript's rows by role and provenance and its member identities, the
 * checkpoints those receipts name, the proof scopes, verdicts, completions and continuations, the
 * case's audit rows by kind, and how many conversations and cases the tenant holds. They are compared
 * as facts, so the claim is that those rows and counters are unchanged — not that a dispatch was
 * traced, which no read here can see.
 *
 * The tenant's guard decisions are the one group such a request does write, and they are counted per
 * request by the scoped audit instead — and read by identity around each request — so that group is
 * dropped here and every other group of the snapshot is compared whole.
 */
function parserStableState(state) {
  if (state === null) return null;
  const stable = { ...state };
  delete stable.decisions;
  return stable;
}

/**
 * Phase: the opt-in parser block, after the journey has proved every exact replay.
 *
 * Every case is one operation's own rule, on the conversation C, issued `H`, original `S`, `M` and `K`
 * the journey above already owns, with a small harmless body and nothing else: no credential,
 * identifier, namespace, cursor or durable-content case, and no second case for one operation. The
 * stage is decided before any service, so each answer is the parser's own refusal and the one audit
 * block it owes — never a replay, an admission, a proof verdict or a handoff. No dispatch is traced
 * here: a service call that never happened leaves no log this driver can read, so what the block
 * claims is the durable state such a call would have moved, compared before and after, and the
 * admission counters read unchanged around every request. The one row each request does write is read
 * twice by identity as well: the tenant's named intake blocks before and after, so what the block
 * asserts is exactly one new row, none of the earlier ones gone, naming that request's own derived
 * identity, its case and its rule.
 */
async function runParserContractBlock(journey) {
  const conversationId = journey.conversationId;
  const handle = journey.challengeId;
  const authorized = { authorization: `Bearer ${BEARER}`, 'x-teekirol-subject': SUBJECT };
  const json = { ...authorized, 'content-type': 'application/json' };
  const sendPath = `${BASE_PATH}/${conversationId}/messages`;
  const proofPath = `${BASE_PATH}/${conversationId}/verification/${handle}/submissions/${SUBMISSION}/retry`;
  const missingText = JSON.stringify({ clientMessageId: M1 });

  // The block presents the handle `H` the journey issued on the conversation `C` it owns, so those two
  // identities are its prerequisites: when either is absent or not canonical the block stops here,
  // before any request, rather than dispatching nine cases it could not attribute.
  const handleCanonical = UUID.test(handle ?? '');
  check('the journey issued the canonical handle H this block presents', handleCanonical, 'handle_noncanonical');
  const conversationCanonical = UUID.test(conversationId ?? '');
  check('the journey owns the canonical conversation C this block names', conversationCanonical, 'conversation_noncanonical');
  if (!handleCanonical || !conversationCanonical) return;

  // The eight conversation cases read the scoped audit of the case the journey attached, so that case
  // is the block's further prerequisite; the start is counted under the tenant's pre-case refusals
  // instead, and it is the one case that does not need the case at all.
  const attached = await readMountedState(conversationId);
  const caseId = attached?.caseId ?? null;
  const caseAttached = caseId !== null && UUID.test(caseId);
  check(
    'the conversation this block names is the journey\'s attached case',
    caseAttached,
    'case_unattached',
  );
  if (!caseAttached) return;

  // The audited session a refusal of this conversation names is what the block's expected request
  // identity is derived from, so an unreadable session or a row of another owner stops it here: the
  // nine cases would otherwise be answers this block could not attribute.
  const auditScope = await readParserAuditScope(conversationId);
  check(
    'the conversation this block names carries its own audited session under this fixture principal',
    auditScope !== null,
    'audit_scope_unreadable',
  );
  if (auditScope === null) return;
  // Every non-start case is recorded under the case this conversation row carries, so the attached case
  // and the persisted scope are paired here, before any request: a row naming another case would
  // otherwise be a refusal this block counted without being able to explain where it came from.
  check(
    'the attached case is the one this conversation row persists',
    auditScope.caseId === caseId,
    `persisted_case_matches=${auditScope.caseId === caseId}`,
  );
  if (auditScope.caseId !== caseId) return;
  // A start has no conversation to name, so its audit scope is the principal-derived one the wire grant
  // itself provides; every other case is recorded under the conversation's own session and case.
  const auditSession = (operation) =>
    (operation === 'start' ? `conversations-principal:${PRINCIPAL_ID}` : auditScope.sessionId);

  const cases = [
    {
      label: 'a start under the established key whose entity is a JSON array',
      operation: 'start',
      code: 'invalid_request',
      scope: null,
      request: () => httpJson(`${APP_ORIGIN}${BASE_PATH}`, {
        method: 'POST',
        headers: { ...json, 'idempotency-key': START_KEY },
        body: '[]',
      }),
    },
    {
      label: 'the owned send whose missing-field entity declares text/plain',
      operation: 'send',
      code: 'unsupported_media_type',
      scope: caseId,
      request: () => httpJson(`${APP_ORIGIN}${sendPath}`, {
        method: 'POST',
        headers: { ...authorized, 'content-type': 'text/plain' },
        body: missingText,
      }),
    },
    {
      label: 'the owned send naming no text',
      operation: 'send',
      code: 'invalid_request',
      scope: caseId,
      request: () => httpJson(`${APP_ORIGIN}${sendPath}`, {
        method: 'POST',
        headers: json,
        body: missingText,
      }),
    },
    {
      label: 'the exact bodyless receipt retry carrying an entity',
      operation: 'send_retry',
      code: 'invalid_request',
      scope: caseId,
      request: () => httpJson(`${APP_ORIGIN}${sendPath}/${M1}/retry`, {
        method: 'POST',
        headers: authorized,
        body: '{}',
      }),
    },
    {
      label: 'the owned read carrying an entity and its own media type',
      operation: 'read',
      code: 'invalid_request',
      scope: caseId,
      request: () => requestWithBody({
        method: 'GET',
        path: `${BASE_PATH}/${conversationId}`,
        headers: json,
        body: '{}',
      }),
    },
    {
      label: 'the owned page naming a limit outside its bound',
      operation: 'read_messages',
      code: 'invalid_request',
      scope: caseId,
      request: () => httpJson(`${APP_ORIGIN}${sendPath}?limit=101`, { headers: authorized }),
    },
    {
      label: 'a proof on the issued handle whose code is not a string',
      operation: 'verify',
      code: 'invalid_request',
      scope: caseId,
      request: () => httpJson(`${APP_ORIGIN}${BASE_PATH}/${conversationId}/verification`, {
        method: 'POST',
        headers: json,
        // The one wrong value this file sends: a harmless integer where the DTO declares a string.
        body: JSON.stringify({ challengeId: handle, submissionId: SUBMISSION, code: 1 }),
      }),
    },
    {
      label: 'the exact bodyless proof retry carrying an entity',
      operation: 'verify_retry',
      code: 'invalid_request',
      scope: caseId,
      request: () => httpJson(`${APP_ORIGIN}${proofPath}`, {
        method: 'POST',
        headers: authorized,
        body: '{}',
      }),
    },
    {
      label: 'a handoff whose entity is JSON null',
      operation: 'handoff',
      code: 'invalid_request',
      scope: caseId,
      request: () => httpJson(`${APP_ORIGIN}${BASE_PATH}/${conversationId}/handoff`, {
        method: 'POST',
        headers: json,
        body: 'null',
      }),
    },
  ];

  const before = parserStableState(attached);
  const observedBefore = await readObservation(conversationId);
  // The request ids are kept only to prove that no two cases share one, and the answers only as
  // counts: neither is written anywhere.
  const requestIds = new Set();
  const outcomes = {};
  // One entry per case, appended for the block's bounded sample: the operation, the audited request
  // identity this response's own request id derives and the case it names, both as digests, and the
  // rule it must have won — never a raw identifier. The identity is kept as `logicalRequest`, which is
  // the name of the row field it was compared against.
  const rows = [];
  for (const { label, operation, code, scope, request } of cases) {
    const auditBefore = await readRefusalAudit(scope);
    const admissionBefore = await readAdmissionState(conversationId);
    const decisionsBefore = await readRefusalDecisionRows();
    const answer = await request();
    checkParserRefusal(label, answer, operation, code);
    // One row of the rule this refusal is recorded under, counted over the snapshot read immediately
    // before this request, so no case can be credited with another's decision: the media-type
    // discriminator is the encoding rule and every other case the shape rule.
    const auditAfter = await readRefusalAudit(scope);
    const ruleKey = code === 'unsupported_media_type' ? 'encoding' : 'shape';
    const otherKey = ruleKey === 'encoding' ? 'shape' : 'encoding';
    check(
      `${label} recorded exactly one refusal of its own rule`,
      auditBefore !== null
        && auditAfter !== null
        && auditAfter.total === auditBefore.total + 1
        && auditAfter[ruleKey] === auditBefore[ruleKey] + 1
        && auditAfter[otherKey] === auditBefore[otherKey],
      `total=${auditAfter?.total ?? 'unreadable'} shape=${auditAfter?.shape ?? 'unreadable'} `
        + `encoding=${auditAfter?.encoding ?? 'unreadable'}`,
    );
    const requestId = answer.headers.get('x-request-id');
    check(
      `${label} carries a canonical request id no other case of this block carried`,
      typeof requestId === 'string' && UUID.test(requestId) && !requestIds.has(requestId),
    );
    if (typeof requestId === 'string' && UUID.test(requestId)) requestIds.add(requestId);
    outcomes[answer.status] = (outcomes[answer.status] ?? 0) + 1;
    const admissionAfter = await readAdmissionState(conversationId);
    check(
      `${label} moved neither this conversation nor its tenant`,
      admissionBefore !== null && admissionAfter !== null && sameAdmissionState(admissionBefore, admissionAfter),
      'state_moved',
    );
    // The same claim as facts rather than as counts: the tenant's named intake blocks before and after
    // this one request, so the row it added is identified by difference and by nothing else.
    const decisionsAfter = await readRefusalDecisionRows();
    const seenBefore = new Set((decisionsBefore ?? []).map((row) => row.decisionId));
    const seenAfter = new Set((decisionsAfter ?? []).map((row) => row.decisionId));
    const added = (decisionsAfter ?? []).filter((row) => !seenBefore.has(row.decisionId));
    check(
      `${label} added exactly one tenant intake block row and removed none`,
      decisionsBefore !== null
        && decisionsAfter !== null
        && decisionsAfter.length === decisionsBefore.length + 1
        && decisionsBefore.every((row) => seenAfter.has(row.decisionId))
        && added.length === 1,
      `before=${decisionsBefore?.length ?? 'unreadable'} after=${decisionsAfter?.length ?? 'unreadable'} `
        + `added=${added.length}`,
    );
    // That one row must be this request's own: the case it names — none at all for the case-less start
    // — the rule it won, and the request identity the content gate derives from the tenant, the
    // audited session, that rule and the request id this very response carried.
    const addedRow = added.length === 1 ? added[0] : null;
    const expectedRule =
      code === 'unsupported_media_type' ? 'unsupported_encoding' : 'invalid_request_shape';
    const expectedCase = operation === 'start' ? null : caseId;
    const expectedLogical =
      typeof requestId === 'string' && UUID.test(requestId)
        ? refusalLogicalRequestId(auditSession(operation), expectedRule, requestId)
        : null;
    check(
      `${label} recorded that row as its own block, under its expected rule and case`,
      addedRow !== null
        && expectedLogical !== null
        && addedRow.logicalRequestId === expectedLogical
        && addedRow.winningRule === expectedRule
        && addedRow.caseId === expectedCase,
      addedRow === null
        ? 'no_new_row'
        : `case_matches=${addedRow.caseId === expectedCase} rule=${addedRow.winningRule} `
          + `logical_request_matches=${addedRow.logicalRequestId === expectedLogical}`,
    );
    rows.push({
      operation,
      logicalRequest: expectedLogical === null ? null : digest(expectedLogical),
      rule: expectedRule,
      case: expectedCase === null ? null : digest(expectedCase),
    });
  }
  const after = parserStableState(await readMountedState(conversationId));
  check(
    'the parser block left the receipt, turn, transcript, proof and case audit rows as it found them',
    before !== null && after !== null && JSON.stringify(before) === JSON.stringify(after),
    'state_moved',
  );
  // The handoff rows are not part of that snapshot, so the run's own observation counts them.
  const observedAfter = await readObservation(conversationId);
  check(
    'the parser block left the conversation\'s handoff rows, turns and transcript as it found them',
    observedBefore !== null
      && observedAfter !== null
      && JSON.stringify(observedBefore) === JSON.stringify(observedAfter),
    observedAfter === null ? 'observation_unavailable' : 'state_moved',
  );

  // A failed contributing check above means the block did not hold, so it writes no sample: the count
  // is stated instead and any earlier parser-block file is left where it is.
  if (failed !== 0) {
    console.log(`observation parser-block written=false contributing_checks_failed=${failed}`);
    return;
  }

  // The block's own bounded sample, kept only where the run's retained root was named: the number of
  // cases, their counts by numeric answer, and per case the operation with the digests of the audited
  // request identity and of the case it names — never a raw identifier. The digests are this file's
  // twelve-hex sha256 prefix over the row's own text, so an independent read-only reader can match
  // each entry to the audit row it was checked against.
  const sample = {
    conversation: digest(conversationId),
    case: digest(caseId),
    cases: cases.length,
    outcomes,
    rows,
  };
  const path = writeMountedObservationFile('http-fixture-parser-block-observation.json', sample);
  console.log(
    path === null
      ? `observation parser-block cases=${sample.cases} outcomes=${JSON.stringify(outcomes)}`
      : `observation parser-block written=true digest=${digest(readFileSync(path, 'utf8'))}`,
  );
}

/**
 * Phase: the contract's transport bound, streamed as ordinary HTTP chunks under the established key.
 *
 * The entity is the route's exact `{}` request DTO followed by legal JSON whitespace, so it is a
 * well-formed, authorized start replay at a chosen wire size. At exactly 65,536 bytes the answer is
 * the ordinary replay: the same 201, the same conversation, the same instant and the canonical
 * `Location` the start this run already owns answered with. One byte more is the contract's declared
 * transport refusal — 413 `payload_too_large`, judged by the installed artifact like every other
 * answer of this driver. Neither request may move admission state: the tenant keeps exactly the
 * conversations it had, and that conversation's admission and visibility counters stay put.
 *
 * Nothing here is malformed or adversarial: both entities are the route's own DTO at one size, sent
 * by a trusted synthetic client, and the only difference between them is the one byte the contract
 * names.
 */
async function runSizeBoundaryLane(start) {
  const headers = {
    authorization: `Bearer ${BEARER}`,
    'x-teekirol-subject': SUBJECT,
    'content-type': 'application/json',
    'idempotency-key': START_KEY,
  };
  /** The same well-formed start DTO at one exact wire size: `{}`, then legal JSON whitespace. */
  const sizedBody = (bytes) => `{}${' '.repeat(bytes - 2)}`;

  if (!Number.isSafeInteger(WIRE_BOUND) || WIRE_BOUND < 2) {
    check('the artifact declares the request byte bound this lane holds', false, 'no_declared_bound');
    return;
  }

  const before = await readAdmissionState(start.conversationId);
  if (before === null) {
    check('the database this lane observes is readable', false, 'observation_unavailable');
    return;
  }

  const bounded = await streamedRequest({ path: BASE_PATH, headers, body: sizedBody(WIRE_BOUND) });
  check(
    `the chunked start replay at ${WIRE_BOUND} wire bytes reached the listener`,
    bounded.ok && bounded.status !== 0,
    `status=${bounded.status}`,
  );
  checkCurlSuccess(`the start replay at exactly ${WIRE_BOUND} wire bytes`, bounded, 'start');
  check(
    'the replay at the bound is the established start, not a second conversation',
    bounded.body?.conversationId === start.conversationId && bounded.body?.createdAt === start.createdAt,
  );
  check(
    'the replay at the bound carries the Location the established start answered with',
    typeof start.location === 'string' && bounded.headers.location === start.location,
    bounded.headers.location ?? 'no_location',
  );
  check(
    'that Location is the canonical path of this conversation',
    bounded.headers.location === startLocation(start.conversationId),
    bounded.headers.location ?? 'no_location',
  );
  const afterBounded = await readAdmissionState(start.conversationId);
  check(
    'the replay at the bound moved no admission state',
    afterBounded !== null && sameAdmissionState(before, afterBounded),
    'state_moved',
  );

  const over = await streamedRequest({ path: BASE_PATH, headers, body: sizedBody(WIRE_BOUND + 1) });
  check(
    `the chunked start body at ${WIRE_BOUND + 1} wire bytes reached the listener`,
    over.ok && over.status !== 0,
    `status=${over.status}`,
  );
  checkCurlFailure(`the same start body at ${WIRE_BOUND + 1} wire bytes`, over, {
    operation: 'start',
    code: 'payload_too_large',
  });
  check(
    `the ${WIRE_BOUND + 1}-byte refusal claims no conversation state`,
    over.body?.error !== undefined
      && over.body?.conversationId === undefined
      && over.body?.access === undefined
      && over.body?.verificationState === undefined,
  );
  const afterOver = await readAdmissionState(start.conversationId);
  check(
    `the refused ${WIRE_BOUND + 1}-byte body wrote no admission state`,
    afterOver !== null && sameAdmissionState(before, afterOver),
    'state_moved',
  );
}

/**
 * The two ordinary framings of one entity the Send transport bound is staged through: the same
 * journey, receipt, route and bytes at the same two widths. `chunked` streams those bytes as ordinary
 * HTTP chunks and declares no length; `declaredLength` sends them as one request whose
 * `Content-Length` the trusted local helper measured from the entity itself.
 */
const SEND_BOUND_FRAMINGS = {
  chunked: {
    name: 'chunked',
    observation: 'http-fixture-send-bound-observation.json',
    event: 'send-bound',
    send: ({ path, headers, body }) => streamedRequest({ path, headers, body }),
  },
  declaredLength: {
    name: 'declared-length',
    observation: 'http-fixture-send-declared-length-observation.json',
    event: 'send-declared-length',
    send: ({ path, headers, body }) => declaredLengthRequest({ path, headers, body }),
    // The transport and the two widths this case staged, never a byte of either entity.
    facts: (bound) => ({ transport: 'declared_content_length', entity: { bound, over: bound + 1 } }),
  },
};

/**
 * Phase: the same transport bound on the concrete Send operation, in the opt-in parser-contract slice.
 *
 * The entity is the journey's own first message — the exact `M1` and `M1_TEXT` this run already holds
 * an accepted receipt for — as the route's own `SendMessageRequest`, padded with legal JSON
 * whitespace, so it is a well-formed, authorized replay of that one message at a chosen wire size and
 * nothing else: no second message id, no fresh text and no adversarial value. At exactly the declared
 * bound the surface answers the ordinary `202` receipt again, and one byte more is the contract's
 * declared `413 payload_too_large`, judged by the installed artifact like every other answer here.
 *
 * The refusal is the transport's own, decided before the wire policy is consulted, so neither request
 * may append a scoped intake decision or an audit row and neither may move the admission or visibility
 * counters, the tenant's conversations, the receipt, the turn or a transcript member. The receipt's
 * identity and instant are read back from this driver's own connection at each step rather than taken
 * from the answer just read, and the Start lane's own bound stays exactly what it asserts.
 *
 * One binder holds that bound twice, over the two ordinary framings above: the `chunked` replay as it
 * was already scored, and then the same two widths as one request carrying the entity's own truthful
 * declared length. Both cases assert the same answers and the same durable facts, so the second is
 * that one declared rule on its other transport branch — not a full group and not a wider gate. A case
 * that holds returns its sample, its framing and the two request ids those answers carried, and writes
 * nothing: the caller writes each sample once the two framings' ids compare as measured.
 */
async function runSendSizeBoundaryLane(journey, framing = SEND_BOUND_FRAMINGS.chunked) {
  const conversationId = journey.conversationId;
  const accepted = journey.acceptedSend ?? null;
  const headers = {
    authorization: `Bearer ${BEARER}`,
    'x-teekirol-subject': SUBJECT,
    'content-type': 'application/json',
  };
  const sendPath = `${BASE_PATH}/${conversationId}/messages`;
  /** The journey's own send DTO at one exact wire size: the route's body, then JSON whitespace. */
  const minimal = JSON.stringify({ clientMessageId: M1, text: M1_TEXT });
  /** The bound is bytes, so the padding is measured as the body's own encoded width, never as chars. */
  const minimalBytes = Buffer.byteLength(minimal, 'utf8');
  const sizedBody = (bytes) => `${minimal}${' '.repeat(bytes - minimalBytes)}`;
  /** Every sentence of this binder names the framing it proves; the chunked case keeps its own names. */
  const named = (label) => (framing.name === 'chunked' ? label : `${label} (${framing.name})`);

  const boundUsable = Number.isSafeInteger(WIRE_BOUND) && WIRE_BOUND > minimalBytes;
  const conversationUsable = UUID.test(conversationId ?? '');
  const receiptUsable = accepted !== null
    && accepted.clientMessageId === M1
    && accepted.status === 'accepted'
    && UUID.test(accepted.messageId ?? '')
    && Number.isFinite(Date.parse(accepted.acceptedAt ?? ''));
  check(
    named('the artifact declares the request byte bound this send lane holds'),
    boundUsable,
    'no_declared_bound',
  );
  check(
    named('the journey owns the canonical conversation this send lane replays'),
    conversationUsable,
    'conversation_noncanonical',
  );
  check(
    named('the journey holds the accepted receipt of the exact M1 this send lane replays'),
    receiptUsable,
    'accepted_receipt_unavailable',
  );
  if (!boundUsable || !conversationUsable || !receiptUsable) return null;

  const before = await readMountedState(conversationId);
  const caseId = before?.caseId ?? null;
  const decisionsBefore = await readRefusalDecisionRows();
  const auditBefore = await readRefusalAudit(caseId ?? undefined);
  const admissionBefore = await readAdmissionState(conversationId);
  const readable = before !== null
    && caseId !== null
    && UUID.test(caseId)
    && decisionsBefore !== null
    && auditBefore !== null
    && admissionBefore !== null;
  check(
    named('the conversation this send lane replays, its case audit and its admission are readable'),
    readable,
    before === null ? 'observation_unavailable' : 'case_unattached',
  );
  if (!readable) return null;

  const bounded = await framing.send({ path: sendPath, headers, body: sizedBody(WIRE_BOUND) });
  check(
    `the ${framing.name} send replay at ${WIRE_BOUND} wire bytes reached the listener`,
    bounded.ok && bounded.status !== 0,
    `status=${bounded.status}`,
  );
  checkCurlSuccess(named(`the send replay at exactly ${WIRE_BOUND} wire bytes`), bounded, 'send');
  check(
    named('the replay at the bound is the receipt this journey already holds, on its own conversation'),
    bounded.body?.conversationId === conversationId
      && bounded.body?.clientMessageId === M1
      && bounded.body?.status === 'accepted'
      && bounded.body?.messageId === accepted.messageId
      && bounded.body?.acceptedAt === accepted.acceptedAt,
  );
  check(
    named('that receipt answer names two distinct canonical identities: its own conversation and its own server message'),
    UUID.test(bounded.body?.conversationId ?? '')
      && UUID.test(bounded.body?.messageId ?? '')
      && bounded.body.messageId !== bounded.body.conversationId,
    'response_ids_noncanonical',
  );
  const committed = await readMountedState(conversationId);
  const stored = receiptFor(committed, M1);
  check(
    named('the committed scoped receipt is the identity and instant that answer replayed'),
    stored !== null
      && stored.messageId === bounded.body?.messageId
      && stored.acceptedAt === instantOf(bounded.body?.acceptedAt),
    stored === null ? 'receipt_absent' : 'receipt_mismatch',
  );
  const decisionsAfterBound = await readRefusalDecisionRows();
  const auditAfterBound = await readRefusalAudit(caseId);
  const admissionAfterBound = await readAdmissionState(conversationId);
  check(
    named('the replay at the bound appended no scoped intake decision and removed none'),
    sameDecisionRows(decisionsBefore, decisionsAfterBound),
    `before=${decisionsBefore.length} after=${decisionsAfterBound?.length ?? 'unreadable'}`,
  );
  check(
    named('the replay at the bound recorded no refusal of either audit rule on this case and left its scoped groups unchanged'),
    auditAfterBound !== null
      && auditAfterBound.total === auditBefore.total
      && auditAfterBound.shape === auditBefore.shape
      && auditAfterBound.encoding === auditBefore.encoding
      && JSON.stringify(auditAfterBound.groups) === JSON.stringify(auditBefore.groups),
    `total=${auditAfterBound?.total ?? 'unreadable'}`,
  );
  check(
    named('the replay at the bound moved neither this conversation nor its tenant'),
    admissionAfterBound !== null && sameAdmissionState(admissionBefore, admissionAfterBound),
    'state_moved',
  );
  check(
    named('the replay at the bound added no receipt, turn, checkpoint or transcript member'),
    sameMountedRows(before, committed),
    committed === null ? 'observation_unavailable' : 'state_moved',
  );

  const over = await framing.send({ path: sendPath, headers, body: sizedBody(WIRE_BOUND + 1) });
  check(
    `the ${framing.name} send body at ${WIRE_BOUND + 1} wire bytes reached the listener`,
    over.ok && over.status !== 0,
    `status=${over.status}`,
  );
  checkCurlFailure(named(`the same send body at ${WIRE_BOUND + 1} wire bytes`), over, {
    operation: 'send',
    code: 'payload_too_large',
  });
  check(
    named(`the ${WIRE_BOUND + 1}-byte refusal claims no conversation state`),
    over.body?.error !== undefined
      && over.body?.conversationId === undefined
      && over.body?.access === undefined
      && over.body?.verificationState === undefined,
  );
  check(
    named(`the ${WIRE_BOUND + 1}-byte refusal is the transport's own, carrying no wait and no challenge`),
    (over.headers['retry-after'] ?? null) === null && (over.headers['www-authenticate'] ?? null) === null,
  );
  const decisionsAfterOver = await readRefusalDecisionRows();
  const auditAfterOver = await readRefusalAudit(caseId);
  const admissionAfterOver = await readAdmissionState(conversationId);
  const afterOver = await readMountedState(conversationId);
  check(
    named(`the ${WIRE_BOUND + 1}-byte refusal appended no scoped intake decision and removed none`),
    sameDecisionRows(decisionsBefore, decisionsAfterOver),
    `before=${decisionsBefore.length} after=${decisionsAfterOver?.length ?? 'unreadable'}`,
  );
  check(
    named(`the ${WIRE_BOUND + 1}-byte refusal recorded no refusal of either audit rule on this case and left its scoped groups unchanged`),
    auditAfterOver !== null
      && auditAfterOver.total === auditBefore.total
      && auditAfterOver.shape === auditBefore.shape
      && auditAfterOver.encoding === auditBefore.encoding
      && JSON.stringify(auditAfterOver.groups) === JSON.stringify(auditBefore.groups),
    `total=${auditAfterOver?.total ?? 'unreadable'}`,
  );
  check(
    named(`the ${WIRE_BOUND + 1}-byte refusal moved neither this conversation nor its tenant`),
    admissionAfterOver !== null && sameAdmissionState(admissionBefore, admissionAfterOver),
    'state_moved',
  );
  check(
    named('both requests together left the receipt, turn, checkpoint and transcript rows as they found them'),
    sameMountedRows(before, afterOver),
    afterOver === null ? 'observation_unavailable' : 'state_moved',
  );

  // A failed contributing check means the block did not hold, so it writes no sample: the count is
  // stated instead and any earlier file of that name is left where it is.
  if (failed !== 0) {
    console.log(`observation ${framing.event} written=false contributing_checks_failed=${failed}`);
    return null;
  }
  // The bounded sample an independent SQL reader correlates with: the two conversations' digests, the
  // replayed receipt's own identifiers digested and its acceptance instant, the two staged answers,
  // the case's audit scope and the durable counts — never a raw body, token or proxy line. The
  // declared-length case adds only the transport and the two entity widths it states as bytes.
  const sample = {
    conversation: digest(conversationId),
    card: {
      clientMessageId: digest(M1),
      messageId: digest(accepted.messageId),
      // The exact receipt's own decision: the identity an independent SQL reader resolves, digested.
      decision: stored?.decisionId === null || stored?.decisionId === undefined
        ? null
        : digest(stored.decisionId),
      acceptedAt: accepted.acceptedAt,
    },
    staged: { bound: bounded.status, over: over.status },
    ...(framing.facts === undefined ? {} : { framing: framing.facts(WIRE_BOUND) }),
    audit: {
      case: digest(caseId),
      decisions: afterOver?.decisions ?? null,
      refusals: auditAfterOver,
      // The case's own intake blocks, each digested and the set sorted: identities by difference,
      // never a raw id and never a bare count two requests could each explain.
      blocks: decisionsAfterOver === null
        ? null
        : decisionsAfterOver
          .filter((row) => row.caseId === caseId)
          .map((row) => digest(row.decisionId))
          .sort(),
    },
    counts: afterOver === null
      ? null
      : {
        receipts: afterOver.receipts.length,
        turns: afterOver.turns.length,
        members: afterOver.members.length,
        transcript: afterOver.transcript,
        admissions: afterOver.admissions,
        visibility: afterOver.visibility,
        conversations: afterOver.conversations,
        cases: afterOver.cases,
      },
  };
  // Evidence only: the caller writes this sample once both framings' ids compare as measured.
  return {
    framing,
    sample,
    ids: [bounded.headers['x-request-id'] ?? null, over.headers['x-request-id'] ?? null],
  };
}

/**
 * Whether the two framings' four answers carry canonical request ids no two of which are alike, so one
 * declared bound on two framings cannot be one request counted twice.
 */
function checkSendBoundRequestIds(...evidence) {
  const ids = evidence.flatMap((one) => (one === null ? [null, null] : one.ids));
  const canonical = ids.every((id) => typeof id === 'string' && UUID.test(id));
  const distinct = new Set(ids).size;
  const passed = ids.length === 4 && canonical && distinct === ids.length;
  check(
    'the send-bound answers of both framings carry canonical request ids no other answer of either carried',
    passed,
    `answers=${ids.length} canonical=${canonical} distinct=${distinct}`,
  );
  return passed;
}

/** Write one case's sample under its own file name and state the result without any raw id. */
function writeSendBoundObservation({ framing, sample }) {
  const path = writeMountedObservationFile(framing.observation, sample);
  console.log(
    path === null
      ? `observation ${framing.event} written=false bound=${sample.staged.bound} over=${sample.staged.over}`
      : `observation ${framing.event} written=true digest=${digest(readFileSync(path, 'utf8'))}`,
  );
}

// ------------------------------------------- the opt-in mounted intake and single-turn lanes

/**
 * The caller-chosen identities of the two mounted lanes.
 *
 * Each lane starts conversations of its own on its own pair, so its start key, message ids and
 * submission id are fixed identities of its own rather than the journeys'. No lane can replay, retry
 * or prove anything another lane wrote, and the same held turn is addressed by the same `M` on every
 * request of its own lane — including the exact replay and the exact bodyless retries.
 */
const INTAKE_START_KEY = 'aaaa0001-0001-4001-8001-000000000001';
const INTAKE_MESSAGE = 'aaaa0002-0002-4002-8002-000000000002';
const INTAKE_SUBMISSION = 'aaaa0003-0003-4003-8003-000000000003';
const TURN_START_KEY = 'bbbb0001-0001-4001-8001-000000000001';
const TURN_WINNER = 'bbbb0002-0002-4002-8002-000000000002';
const TURN_LOSER = 'bbbb0003-0003-4003-8003-000000000003';
const TURN_SUBMISSION = 'bbbb0004-0004-4004-8004-000000000004';

/**
 * The first-writer lane's own fixed inputs: one start key presented twice at once, the first message
 * id of that conversation presented twice at once, a second start key of the same tenant, and the two
 * distinct valid first messages that race for that second conversation's own first turn.
 *
 * Every one of them is this fixture's predetermined literal, so the requests are the same on every run
 * and no random value decides which row is contended.
 */
const FIRST_WRITER_START_KEY = 'cccc0001-0001-4001-8001-000000000001';
const FIRST_WRITER_MESSAGE = 'cccc0002-0002-4002-8002-000000000002';
const FIRST_WRITER_SECOND_START_KEY = 'cccc0003-0003-4003-8003-000000000003';
const FIRST_WRITER_RACE_A = 'cccc0004-0004-4004-8004-000000000004';
const FIRST_WRITER_RACE_B = 'cccc0005-0005-4005-8005-000000000005';

/**
 * The mounted proof-bounds lane's own fixed inputs: one start key, one first message, one fresh
 * message and four submissions.
 *
 * The four submissions are the attempt ceiling of one challenge and one past it: the first is the
 * mismatch settled before the restart, the second and third are the later ordered legitimate wrong
 * answers the ceiling allows, and the fourth is presented only after the challenge is locked. The
 * fresh message is a distinct valid `M` of this principal that the locked challenge can issue no proof
 * for, so it is refused before it is admitted. Every value is a literal of this lane, so nothing is
 * retried or proved from another lane's rows.
 */
const BOUNDS_START_KEY = 'dddd0001-0001-4001-8001-000000000001';
const BOUNDS_MESSAGE = 'dddd0002-0002-4002-8002-000000000002';
const BOUNDS_FRESH_MESSAGE = 'dddd0007-0007-4007-8007-000000000007';
const BOUNDS_SUBMISSIONS = Object.freeze([
  'dddd0003-0003-4003-8003-000000000003',
  'dddd0004-0004-4004-8004-000000000004',
  'dddd0005-0005-4005-8005-000000000005',
  'dddd0006-0006-4006-8006-000000000006',
]);
const BOUNDS_TEXT = 'Hello, I would like to confirm the details of my appointment.';

/**
 * The mounted page-append lane's own fixed inputs: one start key, the first message and the one
 * submission that proves it, and one distinct follow-up message.
 *
 * All four are predetermined literals of this lane, so the boundary it walks is the same two ordinary
 * turns on every run: the first admitted before any proof and settled by that submission, the second
 * an ordinary verified follow-up of the same conversation that issues no challenge of its own.
 */
const PAGE_APPEND_START_KEY = 'eeee0001-0001-4001-8001-000000000001';
const PAGE_APPEND_MESSAGE = 'eeee0002-0002-4002-8002-000000000002';
const PAGE_APPEND_SUBMISSION = 'eeee0003-0003-4003-8003-000000000003';
const PAGE_APPEND_FOLLOW_UP = 'eeee0004-0004-4004-8004-000000000004';

/** One stored instant as this driver compares it, and null when the row holds none. */
function instantOf(value) {
  if (value === null || value === undefined) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** The receipt of one exact caller identity in a snapshot, or null when the conversation holds none. */
function receiptFor(state, clientMessageId) {
  return state?.receipts.find((row) => row.clientMessageId === clientMessageId) ?? null;
}

/**
 * The committed identity of every receipt in one read, and nothing a cadence may advance.
 *
 * The receipt's own `state` and replay instant are left out on purpose: what a mounted lane compares
 * across two reads is the identity an answer replays, not the status some later pass may rewrite.
 */
function receiptIdentities(state) {
  return (state?.receipts ?? []).map((row) => [
    row.clientMessageId,
    row.messageId,
    row.acceptedAt,
    row.witness,
    row.checkpointId,
    row.decisionId,
  ]);
}

/** The bound checkpoint identities of one read, again without the sanitized intake status. */
function checkpointIdentities(state) {
  return (state?.checkpoints ?? []).map((row) => [row.checkpointId, row.decisionId]);
}

/** One role and provenance count of a bounded transcript snapshot. */
function transcriptCount(state, role, provenance) {
  return (state?.transcript ?? [])
    .filter((row) => row.role === role && row.provenance === provenance)
    .reduce((total, row) => total + row.count, 0);
}

/** One audit kind's count in a bounded mounted snapshot, and zero when the case holds no such row. */
function auditKindCount(state, kind) {
  return (state?.audits ?? []).find((row) => row.kind === kind)?.count ?? 0;
}

/**
 * The durable facts one conversation of a mounted lane holds, read on this driver's own connection.
 *
 * It is one read-only snapshot of scoped rows and nothing else — every statement below is a SELECT
 * issued inside a single `RepeatableRead` transaction, so the groups it returns are of one instant
 * rather than of as many instants as there are statements: the receipts of this conversation with
 * their server message ids, acceptance instants, immutable witness digests and checkpoint/decision
 * bindings; the committed admission and visibility counters; the one turn slot and the message that
 * holds it; the transcript membership by role and provenance beside the exact member identities; the
 * sanitized checkpoints those receipts name; the proof scopes, verdicts, completions and
 * continuations; the intake replay fingerprints; the guard decisions by stage, outcome and rule; the
 * case's audit events by kind; and how many conversations and cases this tenant holds at all.
 *
 * A read that fails is reported as `null` rather than as a zero, so an unavailable observation is
 * never mistaken for a satisfied expectation. Identifiers leave this function only as values this
 * driver compares against each other and never as an output line.
 */
async function readMountedState(conversationId) {
  const client = new PrismaClient({ datasourceUrl: pair().application.url });
  /**
   * The fifteen grouped or identity reads of one instant.
   *
   * Every statement is a plain SELECT, and the batch is issued inside one read-only
   * `RepeatableRead` transaction below, so the groups cannot disagree with each other. That is a
   * property of one call of this function: two calls are still two instants, so a caller compares
   * only fields a held case cannot change, or asserts its expectation at a stable point it waits for.
   */
  const readAll = (db) =>
    Promise.all([
      db.$queryRawUnsafe(
        `SELECT "admissionCounter"::int AS admissions, "visibilityCounter"::int AS visibility,
                "caseId"::text AS case_id, "createdAt" AS created_at, "startKey"::text AS start_key
           FROM "Conversation"
          WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid`,
        COMPANY_ID,
        conversationId,
      ),
      db.$queryRawUnsafe(
        `SELECT "clientMessageId"::text AS client_message_id, state::text AS state,
                "messageId"::text AS message_id, "acceptedAt" AS accepted_at,
                "admissionOrdinal"::int AS ordinal, "witnessDigest" AS witness,
                "checkpointId"::text AS checkpoint_id, "decisionId"::text AS decision_id,
                "replayExpiresAt" AS replay_expires_at
           FROM "ConversationReceipt"
          WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
          ORDER BY "admissionOrdinal" ASC NULLS LAST, "clientMessageId" ASC`,
        COMPANY_ID,
        conversationId,
      ),
      db.$queryRawUnsafe(
        `SELECT "clientMessageId"::text AS client_message_id, "reservedAt" AS reserved_at
           FROM "ConversationTurn"
          WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid`,
        COMPANY_ID,
        conversationId,
      ),
      db.$queryRawUnsafe(
        `SELECT role::text AS role, provenance::text AS provenance, count(*)::int AS count
           FROM "ConversationMessageVisibility"
          WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
          GROUP BY 1, 2 ORDER BY 1, 2`,
        COMPANY_ID,
        conversationId,
      ),
      db.$queryRawUnsafe(
        `SELECT "messageId"::text AS message_id, role::text AS role, provenance::text AS provenance
           FROM "ConversationMessageVisibility"
          WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
          ORDER BY sequence ASC`,
        COMPANY_ID,
        conversationId,
      ),
      db.$queryRawUnsafe(
        `SELECT cp."checkpointId"::text AS checkpoint_id, cp."intakeStatus"::text AS status,
                cp."decisionId"::text AS decision_id
           FROM "GuardInboxCheckpoint" cp
           JOIN "ConversationReceipt" r
             ON r."companyId" = cp."companyId" AND r."checkpointId" = cp."checkpointId"
          WHERE r."companyId" = $1::uuid AND r."conversationId" = $2::uuid
          ORDER BY cp."checkpointId" ASC`,
        COMPANY_ID,
        conversationId,
      ),
      db.$queryRawUnsafe(
        `SELECT count(*)::int AS count FROM "ConversationProofScope"
          WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid`,
        COMPANY_ID,
        conversationId,
      ),
      db.$queryRawUnsafe(
        `SELECT result::text AS result, "settledAt" AS settled_at,
                "attemptNumber"::int AS attempt_number, "submissionRef"::text AS submission_ref
           FROM "ConversationProofVerdict"
          WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
          ORDER BY "attemptNumber" ASC`,
        COMPANY_ID,
        conversationId,
      ),
      db.$queryRawUnsafe(
        `SELECT state::text AS state, "grantedAt" AS granted_at, "completedAt" AS completed_at
           FROM "ConversationProofCompletion"
          WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid`,
        COMPANY_ID,
        conversationId,
      ),
      db.$queryRawUnsafe(
        `SELECT state::text AS state, "queuedAt" AS queued_at, "completedAt" AS completed_at,
                "attemptCount"::int AS attempt_count
           FROM "ConversationContinuation"
          WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid`,
        COMPANY_ID,
        conversationId,
      ),
      db.$queryRawUnsafe(
        `SELECT count(*)::int AS count FROM "GuardReplayFingerprint"
          WHERE "companyId" = $1::uuid AND stage = 'intake'`,
        COMPANY_ID,
      ),
      db.$queryRawUnsafe(
        `SELECT stage::text AS stage, outcome::text AS outcome,
                COALESCE("winningRule"::text, '') AS rule, count(*)::int AS count
           FROM "GuardDecisionRecord"
          WHERE "companyId" = $1::uuid
          GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
        COMPANY_ID,
      ),
      db.$queryRawUnsafe(
        `SELECT a.kind::text AS kind, count(*)::int AS count
           FROM "AuditEventRecord" a
           JOIN "Conversation" c
             ON c."companyId" = a."companyId" AND c."caseId" = a."caseId"
          WHERE c."companyId" = $1::uuid AND c."conversationId" = $2::uuid
          GROUP BY 1 ORDER BY 1`,
        COMPANY_ID,
        conversationId,
      ),
      db.$queryRawUnsafe(
        'SELECT count(*)::int AS count FROM "ServiceCase" WHERE "companyId" = $1::uuid',
        COMPANY_ID,
      ),
      db.$queryRawUnsafe(
        'SELECT count(*)::int AS count FROM "Conversation" WHERE "companyId" = $1::uuid',
        COMPANY_ID,
      ),
    ]);
  try {
    const [
      conversations,
      receipts,
      turns,
      transcript,
      members,
      checkpoints,
      scopes,
      verdicts,
      completions,
      continuations,
      fingerprints,
      decisions,
      audits,
      cases,
      tenant,
    ] = await client.$transaction(readAll, {
      isolationLevel: 'RepeatableRead',
      maxWait: 10_000,
      timeout: 20_000,
    });
    if (conversations.length !== 1) return null;
    return {
      admissions: Number(conversations[0].admissions ?? 0),
      visibility: Number(conversations[0].visibility ?? 0),
      caseId: conversations[0].case_id ?? null,
      /** The durable created instant a start answer replays, and the start key it was admitted under. */
      createdAt: instantOf(conversations[0].created_at),
      /** `K` as the row holds it. It is compared against the key this run presented and never printed. */
      startKey: conversations[0].start_key ?? null,
      receipts: receipts.map((row) => ({
        clientMessageId: row.client_message_id,
        state: row.state,
        messageId: row.message_id,
        acceptedAt: instantOf(row.accepted_at),
        ordinal: row.ordinal === null ? null : Number(row.ordinal),
        witness: row.witness ?? null,
        checkpointId: row.checkpoint_id ?? null,
        decisionId: row.decision_id ?? null,
        replayExpiresAt: instantOf(row.replay_expires_at),
      })),
      turns: turns.map((row) => ({
        clientMessageId: row.client_message_id,
        reservedAt: instantOf(row.reserved_at),
      })),
      turn:
        turns.length === 1
          ? { clientMessageId: turns[0].client_message_id, reservedAt: instantOf(turns[0].reserved_at) }
          : null,
      transcript: transcript.map((row) => ({
        role: row.role,
        provenance: row.provenance,
        count: Number(row.count),
      })),
      members: members.map((row) => row.message_id),
      /**
       * The same ordered members, each with the role and provenance it was stamped with. This is a
       * second array rather than a wider `members`, so every existing caller keeps the identity-only
       * shape it reads and only a caller that compares roles asks for them.
       */
      memberRows: members.map((row) => ({
        messageId: row.message_id,
        role: row.role,
        provenance: row.provenance,
      })),
      checkpoints: checkpoints.map((row) => ({
        checkpointId: row.checkpoint_id,
        status: row.status,
        decisionId: row.decision_id,
      })),
      proofScopes: Number(scopes[0]?.count ?? 0),
      verdicts: verdicts.map((row) => ({
        result: row.result,
        settledAt: instantOf(row.settled_at),
        attemptNumber: Number(row.attempt_number),
        submissionRef: row.submission_ref,
      })),
      completions: completions.map((row) => ({
        state: row.state,
        grantedAt: instantOf(row.granted_at),
        completedAt: instantOf(row.completed_at),
      })),
      continuations: continuations.map((row) => ({
        state: row.state,
        queuedAt: instantOf(row.queued_at),
        completedAt: instantOf(row.completed_at),
        attempts: Number(row.attempt_count),
      })),
      fingerprints: Number(fingerprints[0]?.count ?? 0),
      decisions: decisions.map((row) => ({
        stage: row.stage,
        outcome: row.outcome,
        rule: row.rule,
        count: Number(row.count),
      })),
      audits: audits.map((row) => ({ kind: row.kind, count: Number(row.count) })),
      cases: Number(cases[0]?.count ?? 0),
      conversations: Number(tenant[0]?.count ?? 0),
    };
  } catch {
    return null;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * One mounted proof lane's numbered slots, its verdicts and their provider attribution.
 *
 * This is the same independent observation every lane here uses — plain SELECTs on this driver's own
 * connections, one read-only snapshot for the application's rows and one count per correlation on the
 * provider's separate ledger — narrowed to what a proof bound has to state: the challenge's immutable
 * issue key and verification identity, every numbered slot with its own opaque reservation identity,
 * the public submission identity `S` it was counted for and the server-derived reference that binds
 * it to its verdict, the one verdict beside it, the occupied turn and the challenge's own prompt and
 * reply counts. The two submission columns are read and reported separately on purpose: the slot's
 * `apiSubmissionId` is the caller's own public `S` — routing metadata the caller already holds, so it
 * is compared against the `S` this run presented — while the slot's `submissionRef` is the opaque
 * tenant- and challenge-scoped binding the server derived, which the verdict repeats and which is
 * therefore compared with the verdict's reference and never with the presented `S`. Beside those
 * observations the snapshot carries one expectation per ordinal: the reference this driver derives
 * itself, from the persisted intent's own verification identity, this tenant and the caller-intended
 * public submission, reduced to the same digest. A slot or a verdict is held against that expectation
 * independently, so no stored submission id or reference supplies the expectation it is checked
 * against — the caller names what it meant to send and this function reads only what stands. The
 * provider's correlation of a check *is* the reservation it was counted for, so a slot that was
 * never checked is a zero rather than an inference, and each realized outcome is tied to the
 * reservation and issue key it belongs to. Every one of those per-slot counts is narrowed to this
 * tenant and to this exact verification as well as to its correlation, so a row another challenge
 * wrote on the same shared ledger can never be read as this slot's.
 *
 * Identities are reduced to digests this driver computes, so a status, a count, an enum member and a
 * digest are all that can be printed.
 *
 * `intendedSubmissions` is required and is the ordered array of public submissions this caller meant
 * to present. It is an input, not a readback: the expectation for ordinal `n` comes from its `n`th
 * member alone.
 */
async function readMountedProofBounds(conversationId, intendedSubmissions) {
  const client = new PrismaClient({ datasourceUrl: pair().application.url });
  try {
    const intents = await client.$queryRawUnsafe(
      `SELECT "verificationId"::text AS verification_id, "issueKey"::text AS issue_key, state::text AS state
         FROM "ConversationIssuanceIntent"
        WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid`,
      COMPANY_ID,
      conversationId,
    );
    if (intents.length !== 1) return null;
    const verificationId = intents[0].verification_id;
    // The reference each ordinal is held against, derived from the intent and the intended `S`.
    const expectedSubmissionRefDigests = intendedSubmissions.map((submissionId) =>
      digest(challengeSubmissionRequestId(COMPANY_ID, verificationId, submissionId)),
    );
    const readAll = (db) =>
      Promise.all([
        db.$queryRawUnsafe(
          `SELECT count(*)::int AS count FROM "ConversationProofScope"
            WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid`,
          COMPANY_ID,
          conversationId,
        ),
        db.$queryRawUnsafe(
          `SELECT "reservationId"::text AS reservation_id, "attemptNumber"::int AS attempt_number,
                  "apiSubmissionId"::text AS api_submission_id, "submissionRef"::text AS submission_ref,
                  outcome::text AS outcome
             FROM "VerificationAttemptReservation"
            WHERE "companyId" = $1::uuid AND "verificationId" = $2::uuid
            ORDER BY "attemptNumber" ASC`,
          COMPANY_ID,
          verificationId,
        ),
        db.$queryRawUnsafe(
          `SELECT "reservationId"::text AS reservation_id, "attemptNumber"::int AS attempt_number,
                  "submissionRef"::text AS submission_ref, result::text AS result
             FROM "ConversationProofVerdict"
            WHERE "companyId" = $1::uuid AND "verificationId" = $2::uuid
            ORDER BY "attemptNumber" ASC`,
          COMPANY_ID,
          verificationId,
        ),
        db.$queryRawUnsafe(
          `SELECT count(*)::int AS count FROM "ConversationTurn"
            WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid`,
          COMPANY_ID,
          conversationId,
        ),
        db.$queryRawUnsafe(
          `SELECT count(*)::int AS count FROM "ConversationProofCompletion"
            WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid`,
          COMPANY_ID,
          conversationId,
        ),
        db.$queryRawUnsafe(
          `SELECT count(*)::int AS count FROM "ConversationContinuation"
            WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid`,
          COMPANY_ID,
          conversationId,
        ),
        db.$queryRawUnsafe(
          `SELECT provenance::text AS provenance, count(*)::int AS count
             FROM "ConversationMessageVisibility"
            WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
            GROUP BY 1 ORDER BY 1`,
          COMPANY_ID,
          conversationId,
        ),
        db.$queryRawUnsafe(
          `SELECT a.kind::text AS kind, count(*)::int AS count
             FROM "AuditEventRecord" a
             JOIN "Conversation" c
               ON c."companyId" = a."companyId" AND c."caseId" = a."caseId"
            WHERE c."companyId" = $1::uuid AND c."conversationId" = $2::uuid
            GROUP BY 1 ORDER BY 1`,
          COMPANY_ID,
          conversationId,
        ),
        db.$queryRawUnsafe(
          `SELECT count(*)::int AS count FROM "InboundDelivery"
            WHERE "companyId" = $1::uuid AND "heldVerificationId" = $2::uuid`,
          COMPANY_ID,
          verificationId,
        ),
      ]);
    const [scopes, slots, verdicts, turns, completions, continuations, transcript, audits, held] =
      await client.$transaction(readAll, { isolationLevel: 'RepeatableRead', maxWait: 10_000, timeout: 20_000 });

    const ledger = new PrismaClient({ datasourceUrl: pair().ledger.url });
    try {
      const totals = await ledger.$queryRawUnsafe(
        `SELECT
           (SELECT count(*)::int FROM conversations_fixture.proof_check_invocation
             WHERE company_id = $1::uuid AND verification_id = $2::uuid) AS invocations,
           (SELECT count(DISTINCT correlation)::int FROM conversations_fixture.proof_check_invocation
             WHERE company_id = $1::uuid AND verification_id = $2::uuid) AS correlations,
           (SELECT count(*)::int FROM conversations_fixture.proof_check_result
             WHERE company_id = $1::uuid AND verification_id = $2::uuid) AS results,
           (SELECT count(*)::int FROM conversations_fixture.issuance_invocation
             WHERE company_id = $1::uuid) AS issuance_invocations,
           (SELECT count(*)::int FROM conversations_fixture.issuance_acceptance
             WHERE company_id = $1::uuid) AS issuance_acceptances,
           (SELECT count(DISTINCT issue_key)::int FROM conversations_fixture.issuance_acceptance
             WHERE company_id = $1::uuid) AS issuance_keys`,
        COMPANY_ID,
        verificationId,
      );
      const realized = await ledger.$queryRawUnsafe(
        `SELECT outcome FROM conversations_fixture.proof_check_result
          WHERE company_id = $1::uuid AND verification_id = $2::uuid`,
        COMPANY_ID,
        verificationId,
      );
      const attribution = [];
      for (const slot of slots) {
        const entries = await ledger.$queryRawUnsafe(
          `SELECT issue_key::text AS issue_key, count(*)::int AS count
             FROM conversations_fixture.proof_check_invocation
            WHERE company_id = $1::uuid AND verification_id = $2::uuid AND correlation = $3::uuid
            GROUP BY 1`,
          COMPANY_ID,
          verificationId,
          slot.reservation_id,
        );
        const results = await ledger.$queryRawUnsafe(
          `SELECT issue_key::text AS issue_key, outcome
             FROM conversations_fixture.proof_check_result
            WHERE company_id = $1::uuid AND verification_id = $2::uuid AND correlation = $3::uuid`,
          COMPANY_ID,
          verificationId,
          slot.reservation_id,
        );
        attribution.push({
          attemptNumber: Number(slot.attempt_number),
          correlationDigest: digest(slot.reservation_id),
          invocations: entries.reduce((total, row) => total + Number(row.count ?? 0), 0),
          results: results.length,
          outcomes: results.map((row) => row.outcome).sort(),
          issueKeyDigests: [...new Set([...entries, ...results].map((row) => digest(row.issue_key)))].sort(),
        });
      }
      const total = totals[0] ?? {};
      const auditCount = (kind) => Number(audits.find((row) => row.kind === kind)?.count ?? 0);
      const provenanceCount = (provenance) =>
        Number(transcript.find((row) => row.provenance === provenance)?.count ?? 0);
      return {
        issueKeyDigest: digest(intents[0].issue_key),
        expectedSubmissionRefDigests,
        intentState: intents[0].state,
        proofScopes: Number(scopes[0]?.count ?? 0),
        slots: slots.map((slot) => ({
          attemptNumber: Number(slot.attempt_number),
          correlationDigest: digest(slot.reservation_id),
          /** The public `S` this slot was counted for, as the caller presented it. */
          apiSubmissionDigest: digest(slot.api_submission_id ?? ''),
          /** The server-derived binding the verdict repeats; never the presented `S`. */
          submissionRefDigest: digest(slot.submission_ref ?? ''),
          outcome: slot.outcome,
        })),
        verdicts: verdicts.map((verdict) => ({
          attemptNumber: Number(verdict.attempt_number),
          correlationDigest: digest(verdict.reservation_id),
          submissionRefDigest: digest(verdict.submission_ref ?? ''),
          result: verdict.result,
        })),
        turns: Number(turns[0]?.count ?? 0),
        completions: Number(completions[0]?.count ?? 0),
        continuations: Number(continuations[0]?.count ?? 0),
        heldLinks: Number(held[0]?.count ?? 0),
        prompts: provenanceCount('issued_prompt'),
        replies: provenanceCount('model_reply'),
        identities: auditCount('identity_verified'),
        withheld: auditCount('verification_withheld'),
        provider: {
          invocations: Number(total.invocations ?? 0),
          correlations: Number(total.correlations ?? 0),
          results: Number(total.results ?? 0),
          outcomes: realized.map((row) => row.outcome).sort(),
          issuanceInvocations: Number(total.issuance_invocations ?? 0),
          issuanceAcceptances: Number(total.issuance_acceptances ?? 0),
          issuanceKeys: Number(total.issuance_keys ?? 0),
          attribution,
        },
      };
    } finally {
      await ledger.$disconnect().catch(() => undefined);
    }
  } catch {
    return null;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/** How many scoped intake refusals this tenant recorded under one reason, or null when unreadable. */
async function readIntakeRefusalCount(rule) {
  const client = new PrismaClient({ datasourceUrl: pair().application.url });
  try {
    return await client.guardDecisionRecord.count({
      where: { companyId: COMPANY_ID, stage: 'intake', outcome: 'block', winningRule: rule },
    });
  } catch {
    return null;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * How many conversations this fixture's tenant holds at all, read on this driver's own connection.
 *
 * A first-writer lane has no conversation id to read before its first delivery, so this is how it
 * states that the row it is about to contend for does not exist yet: one count, no identifier. A read
 * that fails is `null` rather than a zero, so an unavailable store is never mistaken for an empty one.
 */
async function readTenantConversationCount() {
  const client = new PrismaClient({ datasourceUrl: pair().application.url });
  try {
    return await client.conversation.count({ where: { companyId: COMPANY_ID } });
  } catch {
    return null;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * The provider's own counts, read on its separate ledger database.
 *
 * `issuance_acceptance` and `proof_check_result` are the realized effects — one immutable row per
 * scoped key and per correlation — while `issuance_invocation` and `proof_check_invocation` count
 * every actual entry, committed before anything was validated, so an invocation count is independent
 * of the outcome and of a duplicate observation. The two kinds are reported separately for exactly
 * that reason: a retry may enter more than once under one key, and only one realization exists.
 */
async function readProviderLedgerCounts() {
  const client = new PrismaClient({ datasourceUrl: pair().ledger.url });
  try {
    const rows = await client.$queryRawUnsafe(
      `SELECT
         (SELECT count(*)::int FROM conversations_fixture.issuance_invocation
           WHERE company_id = $1::uuid) AS issuance_invocations,
         (SELECT count(*)::int FROM conversations_fixture.issuance_acceptance
           WHERE company_id = $1::uuid) AS issuance_acceptances,
         (SELECT count(DISTINCT issue_key)::int FROM conversations_fixture.issuance_acceptance
           WHERE company_id = $1::uuid) AS issuance_keys,
         (SELECT count(*)::int FROM conversations_fixture.proof_check_invocation
           WHERE company_id = $1::uuid) AS proof_invocations,
         (SELECT count(DISTINCT correlation)::int FROM conversations_fixture.proof_check_invocation
           WHERE company_id = $1::uuid) AS proof_correlations,
         (SELECT count(*)::int FROM conversations_fixture.proof_check_result
           WHERE company_id = $1::uuid) AS results,
         (SELECT count(*)::int FROM conversations_fixture.proof_check_result
           WHERE company_id = $1::uuid AND outcome = 'matched') AS matched_results`,
      COMPANY_ID,
    );
    const row = rows[0] ?? {};
    return {
      issuanceInvocations: Number(row.issuance_invocations ?? 0),
      issuanceAcceptances: Number(row.issuance_acceptances ?? 0),
      issuanceKeys: Number(row.issuance_keys ?? 0),
      proofInvocations: Number(row.proof_invocations ?? 0),
      proofCorrelations: Number(row.proof_correlations ?? 0),
      results: Number(row.results ?? 0),
      matchedResults: Number(row.matched_results ?? 0),
    };
  } catch {
    return null;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * One mounted lane's ordinary compiled fixture, prepared exactly as the journeys' own is.
 *
 * The lane's pair is selected first, so every environment below names the lane's stores rather than
 * the journeys'. Then: the application database has to be this fixture's own fresh migrated one and
 * the ledger has to carry its four tables already; the deterministic assistant starts with its
 * held-reply fixture and answers health; a flag-off compiled process answers health and publishes the
 * real Guardrails default revision under the local operator session; the compiled offline provisioner
 * provisions this run's principal and both kids from the private manifest once that process has
 * stopped — or later still, when the caller keeps that process and provisions itself after its own
 * handoff; and the caller starts the enabled listeners.
 *
 * `flagOff` and `retainFlagOff` exist for the one lane that hands over from another tree: a compiled
 * entry and root of the approved previous fence-aware checkout replace this checkout's flag-off main,
 * and that process is left running so the caller can put its own legacy traffic through it before it
 * stops. `flagOffEnv` adds that caller's own explicit environment — the one legacy session file both
 * of its flag-off processes have to name — to the same process and to nothing else. A retained
 * process is still registered for the lifecycle close, so a failure after this point cannot leave it
 * behind, and the offline provisioning is left to the caller: it writes this run's principal and kids
 * into the lane's database, so the caller runs it once that process is gone and before the first
 * enabled listener of its own exists, rather than beside a writer.
 */
async function prepareMountedLane({ prefix, lanePair, flagOff = null, retainFlagOff = false, flagOffEnv = {} }) {
  activePair = lanePair;
  await requireFreshApplicationDatabase({
    variable: lanePair.application.variable,
    url: lanePair.application.url,
  });
  await requireProviderLedgerTables({
    variable: lanePair.ledger.variable,
    url: lanePair.ledger.url,
    label: `${prefix}: its provider ledger`,
  });

  const assistant = startAssistant({ label: `${prefix}-assistant`, port: AI_PORT, heldReply: true });
  started.assistants.push(assistant);
  await waitForHealth(assistant, AI_ORIGIN);
  check(`${prefix}: the deterministic assistant answers health`, true);

  const previous = await startApplication({
    label: `${prefix}-flag-off`,
    env: appEnv({ flag: 'false', overrides: flagOffEnv }),
    ...(flagOff === null ? {} : { entry: flagOff.main, cwd: flagOff.tree }),
  });
  const health = await httpJson(`${APP_ORIGIN}/health`);
  check(`${prefix}: health answers ok`, health.status === 200 && health.body?.status === 'ok', `status=${health.status}`);
  const published = await httpJson(`${APP_ORIGIN}/guard-settings/versions`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${OPERATOR_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(defaultRevisionBody()),
  });
  check(
    `${prefix}: the Guardrails default revision publishes`,
    published.status === 200 && published.body?.revision?.revision === 1,
    `status=${published.status}`,
  );

  if (retainFlagOff) {
    // The caller hands its own legacy traffic to this process and stops it itself, and provisions the
    // lane's principal itself once it has: this process is left running here and nothing else is
    // written beside it.
    return { flagOff: previous, provisioned: false };
  }

  await stopProcess(previous);
  untrackApplication(previous);

  await runOfflineProvisioning({ prefix: `${prefix}: `, processLabel: `${prefix}-provision` });
  return { flagOff: null };
}

/**
 * One enabled compiled listener of this run's fixture authority, on its own literal loopback port.
 *
 * A second listener is the same composition against the same databases — the tenant, the keyrings,
 * the manifest and the assistant are unchanged — and it is registered for the lifecycle close the
 * moment it exists, so a concurrency lane never leaves a process behind.
 */
async function startMountedListener({ prefix, port = APP_PORT }) {
  const origin = port === APP_PORT ? APP_ORIGIN : SECOND_APP_ORIGIN;
  const state = await startApplication({
    label: port === APP_PORT ? `${prefix}-listener` : `${prefix}-listener-${port}`,
    env: appEnv({ flag: 'true', port }),
    origin,
  });
  check(
    `${prefix}: the enabled surface reported its readiness line on port ${port}`,
    state.stdout.includes('conversations api: listening'),
    `stdout_digest=${digest(state.stdout)}`,
  );
  return { state, origin };
}

/**
 * Stop one compiled listener of a mounted lane and prove it left before anything replaces it.
 *
 * `stopProcess` already waits for the exit and escalates once; what this adds are the two facts a
 * restart depends on: the child the lane started is the one that closed, and nothing answers on the
 * loopback port a fresh listener is about to bind. Without both, "restarted" could describe a second
 * process beside a listener that never left, or the old one still holding the port.
 */
async function closeMountedListener(prefix, listener) {
  await stopProcess(listener.state);
  untrackApplication(listener.state);
  check(
    `${prefix}: the old compiled listener closed before a fresh one starts`,
    listener.state.code !== undefined,
    `code=${listener.state.code ?? 'none'} signal=${listener.state.signal ?? 'none'}`,
  );
  let listening = false;
  try {
    await fetch(`${listener.origin}/health`, { signal: AbortSignal.timeout(1_000) });
    listening = true;
  } catch {
    listening = false;
  }
  check(`${prefix}: nothing answers on the port that listener bound`, listening === false);
}

/**
 * One installed-SDK client of this fixture, over one observing Fetch and one checked origin.
 *
 * A lane names one origin and one recording Fetch, so two listeners are two clients and neither can
 * answer through the other's connection; the application and provider-ledger reads below open their
 * own clients on their own DSNs for the same reason.
 */
function laneClient({ sdk, origin, lane }) {
  return new sdk.ConversationsClient({ baseUrl: origin, token: BEARER, subject: SUBJECT, fetch: lane.fetch });
}

/** Write one mounted lane's bounded observation when a private root was named, never creating it. */
function writeMountedObservationFile(name, observation) {
  if (RETAINED_ROOT === null) return null;
  const path = join(RETAINED_ROOT, name);
  writeFileSync(path, `${JSON.stringify(observation, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

/**
 * Create one lane's observation at its fixed name, privately and only where nothing already holds it.
 *
 * A retained root belongs to the operator and this driver may add its own file to it, but it may not
 * replace what a previous run left there: if a stale observation of the same name is already present,
 * writing over it would turn an earlier run's evidence into this run's and re-score it as fresh. So
 * the create is exclusive — `flag: 'wx'` in the same call that writes the contents, with mode `0600`
 * from the instant the file exists — which reuses the one implementation of that elsewhere in this
 * suite rather than a second copy of it. A refusal is answered as one fixed fact with no path in it:
 * which entry blocked the write, and where it lives, is the operator's private business and never
 * becomes a line of this run's output.
 */
function writeMountedObservationFileExclusive(name, observation) {
  if (RETAINED_ROOT === null) return { observed: 'unnamed', path: null };
  const path = join(RETAINED_ROOT, name);
  const { created } = createExclusiveFile(path, `${JSON.stringify(observation, null, 2)}\n`);
  return created ? { observed: 'created', path } : { observed: 'prior_artifact', path: null };
}

/** Report what a mounted lane proved and what it deliberately leaves unproven, in static words. */
function reportMountedLaneRemaining(prefix, remaining) {
  console.log(`${prefix}: PARTIAL — remaining: ${remaining}`);
}

/**
 * `--mounted-intake`: one admitted turn across two compiled listeners and one restart.
 *
 * What this lane exercises, in order: a genuine admitted `202` whose body the observing Fetch reads
 * and then drops, so the caller sees an ordinary transport failure while the receipt is committed;
 * the committed receipt, checkpoint and occupied turn read back independently before anything is
 * restarted; that same start key answered as an equal pair of concurrent replays — one call per real
 * compiled listener — and that same message id answered as a second equal pair, one call per listener,
 * to two real compiled listeners of one fixture authority while the case is held at its challenge and
 * no proof has been sent, both pairs being replays of rows this lane already committed rather than a
 * first contention on new rows; the receipt identities, checkpoint bindings, turn, admissions,
 * members and fingerprints unchanged by those four requests; both old listeners proved closed and a
 * fresh compiled process started against the same fixture authority, after which the receipt, its
 * immutable witness and the turn are the same rows; the same start key replaying the same
 * conversation and instant and the exact bodyless receipt retry answering the same message; one
 * ordinary proof, its verified authority and exactly one durable held publication with the turn
 * released; and the ordinary read of that finalized transcript dropped and retried, which is the
 * documented read a caller repeats and which has to answer the same message identities.
 */
async function runMountedIntakeLane({ sdk }) {
  const prefix = 'mounted intake';
  await prepareMountedLane({ prefix, lanePair: SELECTED_PAIR });

  const live = [];
  const closeLive = async () => {
    for (const listener of live) {
      await stopProcess(listener.state);
      untrackApplication(listener.state);
    }
  };

  try {
    const first = await startMountedListener({ prefix: `${prefix} first` });
    live.push(first);

    const startLane = createObservingFetch();
    const client = laneClient({ sdk, origin: APP_ORIGIN, lane: startLane });
    const startAnswer = await client.startConversation({ idempotencyKey: INTAKE_START_KEY });
    const conversationId = startAnswer.conversationId;
    check(
      `${prefix}: the SDK start names a canonical conversation`,
      typeof conversationId === 'string' && UUID.test(conversationId),
    );
    if (typeof conversationId !== 'string' || !UUID.test(conversationId)) return null;
    check(`${prefix}: the start answer is never cached`, startLane.records.at(-1)?.cacheControl === 'no-store');
    check(
      `${prefix}: the start receipt carries its canonical Location`,
      startLane.records.at(-1)?.location === startLocation(conversationId),
    );

    // ---- the genuine admitted send: its own 202 is read out of the observing Fetch and dropped.
    const sendLane = createObservingFetch({ dropOperation: 'send' });
    const sendClient = laneClient({ sdk, origin: APP_ORIGIN, lane: sendLane });
    let sendFailure = null;
    try {
      await sendClient.sendMessage({ conversationId, clientMessageId: INTAKE_MESSAGE, text: M1_TEXT });
    } catch (error) {
      sendFailure = error;
    }
    const droppedSend = sendLane.takeDropped();
    check(
      `${prefix}: a dropped admitted answer is a network failure with a possibly committed write`,
      sendFailure?.name === 'ConversationsNetworkError' && sendFailure.commitUnknown === true,
      sendFailure?.name ?? 'no_failure',
    );
    check(
      `${prefix}: the dropped send answer had already served 202`,
      droppedSend?.status === 202,
      `status=${droppedSend?.status ?? 'none'}`,
    );
    check(
      `${prefix}: the send lane is that one body-carrying request`,
      sendLane.records.length === 1
        && sendLane.records[0].operation === 'send'
        && sendLane.records[0].bodyless === false,
      sendLane.records.map((record) => `${record.method}:${record.operation}:${record.bodyless}`).join(','),
    );
    const receipt = droppedSend?.body ?? {};
    check(
      `${prefix}: the receipt names the message this caller sent`,
      receipt.clientMessageId === INTAKE_MESSAGE && receipt.conversationId === conversationId,
    );
    check(
      `${prefix}: the receipt carries a server message id and an RFC 3339 instant`,
      UUID.test(receipt.messageId ?? '') && Number.isFinite(Date.parse(receipt.acceptedAt ?? '')),
    );

    // ---- the committed facts before the restart: one receipt, its checkpoint and its turn.
    const beforeRestart = await readMountedState(conversationId);
    check(`${prefix}: the lane database can be read back`, beforeRestart !== null, 'observation_unavailable');
    if (beforeRestart === null) return null;
    const receiptNow = receiptFor(beforeRestart, INTAKE_MESSAGE);
    check(
      `${prefix}: before the restart the receipt carries the committed identity the 202 named`,
      receiptNow?.messageId === receipt.messageId
        && receiptNow?.acceptedAt === receipt.acceptedAt
        && (receiptNow?.witness ?? '') !== ''
        && (receiptNow?.checkpointId ?? '') !== '',
      receiptNow === null ? 'no_receipt' : `witness=${receiptNow.witness === null ? 'none' : 'named'}`,
    );
    check(
      `${prefix}: before the restart exactly one admission and one receipt were committed`,
      beforeRestart.admissions === 1 && beforeRestart.receipts.length === 1,
      `admissions=${beforeRestart.admissions} receipts=${beforeRestart.receipts.length}`,
    );
    check(
      `${prefix}: before the restart the admitted message holds the one turn`,
      beforeRestart.turns.length === 1
        && beforeRestart.turn?.clientMessageId === INTAKE_MESSAGE
        && Number.isFinite(Date.parse(beforeRestart.turn?.reservedAt ?? '')),
      `turns=${beforeRestart.turns.length}`,
    );
    check(
      `${prefix}: before the restart one checkpoint is bound to that receipt's identity`,
      beforeRestart.checkpoints.length === 1
        && beforeRestart.checkpoints[0].checkpointId === receiptNow?.checkpointId
        && beforeRestart.checkpoints[0].decisionId === receiptNow?.decisionId,
      `checkpoints=${beforeRestart.checkpoints.length}`,
    );
    // What this one instant holds and the answer already committed, and nothing the cadence owns.
    // The checkpoint's sanitized intake status and the presence or absence of a proof scope are
    // exactly what the listener's normal maintenance pass may advance between the answer and this
    // read, so neither is asserted; the committed receipt, checkpoint binding and occupied turn are,
    // beside the two facts nothing but a proof and a publication could have written. The transcript
    // members are not asserted at this instant either: the `202` commits the receipt, and the case
    // bind and the issuance that follow it are what write the message's one inbound member and the
    // bound challenge's one prompt, so the lane waits for that attachment below, at the same bound
    // checkpoint identity, instead of reading it here.
    check(
      `${prefix}: before the restart no proof was settled and no reply was published`,
      beforeRestart.verdicts.length === 0
        && beforeRestart.completions.length === 0
        && transcriptCount(beforeRestart, 'assistant', 'model_reply') === 0,
      `verdicts=${beforeRestart.verdicts.length}`
        + ` replies=${transcriptCount(beforeRestart, 'assistant', 'model_reply')}`,
    );

    // ---- the challenge, so both replay pairs below arrive during held proof.
    const challenge = await waitFor(`${prefix}: the case's challenge`, async () => {
      const state = await client.getConversation({ conversationId });
      return state.challenge ?? null;
    });
    check(
      `${prefix}: the challenge is exposed while the turn is held and unproved`,
      UUID.test(challenge.challengeId) && Number.isFinite(Date.parse(challenge.expiresAt ?? '')),
    );

    // ---- the attachment the commit leaves to the case bind and to the issuance after it.
    //
    // The committed `202` is the receipt, its bound checkpoint and the occupied turn; the message's
    // one `receipt_linked_inbound` member and the one prompt the bound challenge issues are written
    // by the passes that follow that commit, so they are waited for rather than read at the answer's
    // instant. This is the stable point the two replay pairs are then compared across: exactly two
    // transcript members on the very checkpoint identity the `202` bound, and still nothing a proof
    // or a publication could have written.
    const attached = await waitFor(`${prefix}: the bound challenge's attachment`, async () => {
      const state = await readMountedState(conversationId);
      if (state === null) return null;
      return transcriptCount(state, 'customer', 'receipt_linked_inbound') === 1
        && transcriptCount(state, 'assistant', 'issued_prompt') === 1
        ? state
        : null;
    });
    check(
      `${prefix}: the bound challenge attaches one inbound member and issues its one prompt`,
      attached.members.length === 2
        && JSON.stringify(checkpointIdentities(attached))
          === JSON.stringify(checkpointIdentities(beforeRestart))
        && receiptFor(attached, INTAKE_MESSAGE)?.messageId === receipt.messageId
        && attached.verdicts.length === 0
        && attached.completions.length === 0
        && transcriptCount(attached, 'assistant', 'model_reply') === 0,
      `members=${attached.members.length}`
        + ` checkpoints=${attached.checkpoints.length}`
        + ` inbound=${transcriptCount(attached, 'customer', 'receipt_linked_inbound')}`
        + ` prompts=${transcriptCount(attached, 'assistant', 'issued_prompt')}`,
    );

    // ---- a second real compiled listener of the same fixture authority, on its own port.
    const second = await startMountedListener({ prefix: `${prefix} second`, port: SECOND_APP_PORT });
    live.push(second);

    // ---- the two replays: the equal `K` pair, then the equal `M` pair, one request per listener.
    //
    // Neither pair is a first contention on new rows. The conversation of `K` and the receipt of `M`
    // were committed by the answered send above, so these four requests are replays of prior commits:
    // what they can prove is that each listener answers the identical committed identity for its own
    // equal ordinary input, as its own request with its own id, and adds nothing. A pair of equal or
    // different keys racing for a row no caller has committed yet is not what this lane runs.
    const beforeDuplicates = await readMountedState(conversationId);
    const replayLanes = {
      startFirst: createObservingFetch(),
      startSecond: createObservingFetch({ port: SECOND_APP_PORT }),
      sendFirst: createObservingFetch(),
      sendSecond: createObservingFetch({ port: SECOND_APP_PORT }),
    };
    const startReplays = await Promise.all([
      laneClient({ sdk, origin: APP_ORIGIN, lane: replayLanes.startFirst })
        .startConversation({ idempotencyKey: INTAKE_START_KEY }),
      laneClient({ sdk, origin: SECOND_APP_ORIGIN, lane: replayLanes.startSecond })
        .startConversation({ idempotencyKey: INTAKE_START_KEY }),
    ]);
    check(
      `${prefix}: both equal start calls answer the one committed conversation and instant`,
      startReplays.every((answer) =>
        answer.conversationId === conversationId && answer.createdAt === startAnswer.createdAt),
      startReplays
        .map((answer) => `${answer.conversationId === conversationId}:${answer.createdAt === startAnswer.createdAt}`)
        .join(','),
    );
    const sendReplays = await Promise.all([
      laneClient({ sdk, origin: APP_ORIGIN, lane: replayLanes.sendFirst })
        .sendMessage({ conversationId, clientMessageId: INTAKE_MESSAGE, text: M1_TEXT }),
      laneClient({ sdk, origin: SECOND_APP_ORIGIN, lane: replayLanes.sendSecond })
        .sendMessage({ conversationId, clientMessageId: INTAKE_MESSAGE, text: M1_TEXT }),
    ]);
    check(
      `${prefix}: both equal send calls answer the one committed receipt`,
      sendReplays.every((answer) =>
        answer.status === 'accepted'
          && answer.messageId === receipt.messageId
          && answer.acceptedAt === receipt.acceptedAt),
      sendReplays.map((answer) => `${answer.status}:${answer.messageId === receipt.messageId}`).join(','),
    );
    const replayRequests = [
      [APP_ORIGIN, 'start', CONTRACT_STATUS.start, replayLanes.startFirst, 'first'],
      [SECOND_APP_ORIGIN, 'start', CONTRACT_STATUS.start, replayLanes.startSecond, 'second'],
      [APP_ORIGIN, 'send', CONTRACT_STATUS.send, replayLanes.sendFirst, 'first'],
      [SECOND_APP_ORIGIN, 'send', CONTRACT_STATUS.send, replayLanes.sendSecond, 'second'],
    ];
    check(
      `${prefix}: each replay is its own declared request on its own listener`,
      replayRequests.every(([listenerOrigin, operation, status, lane]) =>
        lane.records.length === 1
          && lane.records[0].operation === operation
          && lane.records[0].status === status
          && lane.records[0].target.startsWith(`${listenerOrigin}/`)),
      replayRequests
        .map(([, operation, status, lane, side]) =>
          `${operation}:${side}:${lane.records[0]?.operation ?? 'none'}/${status}`)
        .join(','),
    );
    const replayIds = replayRequests.map(([, , , lane]) => lane.records[0]?.requestId ?? '');
    check(
      `${prefix}: the four replays are four requests, each with its own request id`,
      replayIds.every((id) => id !== '') && new Set(replayIds).size === replayIds.length,
      `distinct=${new Set(replayIds).size}`,
    );
    check(
      `${prefix}: each equal start replay keeps the receipt's canonical Location and no-store answer`,
      [replayLanes.startFirst, replayLanes.startSecond].every((lane) =>
        lane.records[0]?.location === startLocation(conversationId)
          && lane.records[0]?.cacheControl === 'no-store'),
    );
    // Both listeners served those replays and both are still live, so each read below is one
    // read-only snapshot and the comparison is limited to what a held case keeps: the committed
    // receipt identities, their checkpoint bindings, the occupied turn, the admission and replay
    // counters and the transcript members. The checkpoint's sanitized status and the proof scope are
    // the cadence's, so they are not compared; a settled verdict or a published reply would be a
    // failure of the replays rather than of the read.
    const afterDuplicates = await readMountedState(conversationId);
    check(
      `${prefix}: the two replay pairs admitted, rewrote and published nothing`,
      afterDuplicates !== null
        && beforeDuplicates !== null
        && afterDuplicates.admissions === beforeDuplicates.admissions
        && JSON.stringify(receiptIdentities(afterDuplicates))
          === JSON.stringify(receiptIdentities(beforeDuplicates))
        && JSON.stringify(checkpointIdentities(afterDuplicates))
          === JSON.stringify(checkpointIdentities(beforeDuplicates))
        && afterDuplicates.fingerprints === beforeDuplicates.fingerprints
        && afterDuplicates.turns.length === beforeDuplicates.turns.length
        && afterDuplicates.turn?.clientMessageId === beforeDuplicates.turn?.clientMessageId
        && afterDuplicates.turn?.reservedAt === beforeDuplicates.turn?.reservedAt
        && JSON.stringify(afterDuplicates.members) === JSON.stringify(beforeDuplicates.members)
        && transcriptCount(afterDuplicates, 'customer', 'receipt_linked_inbound')
          === transcriptCount(beforeDuplicates, 'customer', 'receipt_linked_inbound')
        && transcriptCount(afterDuplicates, 'assistant', 'model_reply') === 0
        && afterDuplicates.verdicts.length === 0,
      afterDuplicates === null
        ? 'observation_unavailable'
        : `admissions=${afterDuplicates.admissions} receipts=${afterDuplicates.receipts.length}`
          + ` members=${afterDuplicates.members.length} fingerprints=${afterDuplicates.fingerprints}`,
    );

    // ---- the restart: both old processes closed, then a fresh compiled process on that authority.
    await closeMountedListener(`${prefix} second`, second);
    await closeMountedListener(`${prefix} first`, first);
    live.length = 0;
    const restarted = await startMountedListener({ prefix: `${prefix} restarted` });
    live.push(restarted);

    const afterRestart = await readMountedState(conversationId);
    const restartReceipt = afterRestart === null ? null : receiptFor(afterRestart, INTAKE_MESSAGE);
    check(
      `${prefix}: the receipt keeps the identity and instant it was admitted with`,
      restartReceipt?.messageId === receipt.messageId
        && restartReceipt?.acceptedAt === receipt.acceptedAt,
    );
    check(
      `${prefix}: the immutable witness, decision and checkpoint of the receipt are unchanged`,
      restartReceipt?.witness === receiptNow?.witness
        && restartReceipt?.decisionId === receiptNow?.decisionId
        && restartReceipt?.checkpointId === receiptNow?.checkpointId,
    );
    check(
      `${prefix}: the same one occupied turn and the same checkpoint bindings are what it finds`,
      afterRestart?.turns.length === 1
        && afterRestart.turn?.clientMessageId === INTAKE_MESSAGE
        && afterRestart.turn?.reservedAt === beforeRestart.turn?.reservedAt
        && JSON.stringify(checkpointIdentities(afterRestart))
          === JSON.stringify(checkpointIdentities(beforeRestart)),
      afterRestart === null ? 'observation_unavailable' : `turns=${afterRestart.turns.length}`,
    );
    check(
      `${prefix}: the restart admitted nothing of its own and published nothing`,
      afterRestart?.admissions === beforeRestart.admissions
        && afterRestart?.receipts.length === beforeRestart.receipts.length
        && afterRestart?.conversations === 1
        && afterRestart?.verdicts.length === 0
        && afterRestart?.members.length === 2
        && transcriptCount(afterRestart, 'customer', 'receipt_linked_inbound') === 1
        && transcriptCount(afterRestart, 'assistant', 'issued_prompt') === 1
        && transcriptCount(afterRestart, 'assistant', 'model_reply') === 0,
      afterRestart === null
        ? 'observation_unavailable'
        : `admissions=${afterRestart.admissions} replies=${transcriptCount(afterRestart, 'assistant', 'model_reply')}`,
    );

    // ---- the same K and the exact bodyless receipt retry, on the restarted process.
    const restartStart = await client.startConversation({ idempotencyKey: INTAKE_START_KEY });
    check(
      `${prefix}: the same start key replays the same conversation and instant`,
      restartStart.conversationId === conversationId && restartStart.createdAt === startAnswer.createdAt,
    );
    const retried = await client.retryMessage({ conversationId, clientMessageId: INTAKE_MESSAGE });
    check(
      `${prefix}: the bodyless receipt retry answers the same message and instant`,
      retried.status === 'accepted'
        && retried.messageId === receipt.messageId
        && retried.acceptedAt === receipt.acceptedAt,
    );

    // ---- one ordinary proof, its verified authority and its one durable held publication.
    const proofLane = createObservingFetch();
    const proofClient = laneClient({ sdk, origin: APP_ORIGIN, lane: proofLane });
    const verdict = await proofClient.submitVerification({
      conversationId,
      challengeId: challenge.challengeId,
      submissionId: INTAKE_SUBMISSION,
      code: VERIFICATION_CODE,
    });
    check(
      `${prefix}: the ordinary valid proof settles as verified`,
      verdict.outcome === 'verified',
      `outcome=${verdict.outcome}`,
    );
    await waitFor(`${prefix}: the case authority to be proved`, async () => {
      const state = await proofClient.getConversation({ conversationId });
      return state.access === 'verified' ? state : null;
    });
    const finalized = await waitFor(`${prefix}: the held turn's finalized reply`, async () => {
      const page = await proofClient.listMessages({ conversationId, limit: 100 });
      return page.messages.filter((message) => message.role !== 'customer').length >= 2 ? page : null;
    });
    check(
      `${prefix}: the held turn still holds its one admitted inbound`,
      finalized.messages.filter((message) => message.role === 'customer').length === 1,
      `messages=${finalized.messages.length}`,
    );
    const publishedReply = finalized.messages.filter((message) => message.role !== 'customer').at(-1) ?? null;
    check(`${prefix}: the finalized reply is a server message of its own`, UUID.test(publishedReply?.messageId ?? ''));

    // ---- the ordinary read of the finalized transcript, dropped after its body and then repeated.
    const readLane = createObservingFetch({ dropOperation: 'read_messages' });
    const readClient = laneClient({ sdk, origin: APP_ORIGIN, lane: readLane });
    let readFailure = null;
    try {
      await readClient.listMessages({ conversationId, limit: 100 });
    } catch (error) {
      readFailure = error;
    }
    const droppedRead = readLane.takeDropped();
    check(
      `${prefix}: a dropped ordinary read is a transport failure with no committed write`,
      readFailure?.name === 'ConversationsNetworkError' && readFailure.commitUnknown === false,
      readFailure?.name ?? 'no_failure',
    );
    check(
      `${prefix}: the dropped read had already served the finalized transcript`,
      droppedRead?.status === 200
        && (droppedRead?.body?.messages ?? []).some((message) => message.messageId === publishedReply?.messageId),
      `status=${droppedRead?.status ?? 'none'}`,
    );
    const reread = await readClient.listMessages({ conversationId, limit: 100 });
    check(
      `${prefix}: the ordinary read retry answers the same finalized message identities`,
      JSON.stringify(reread.messages.map((message) => message.messageId))
        === JSON.stringify((droppedRead?.body?.messages ?? []).map((message) => message.messageId)),
    );
    check(
      `${prefix}: the retried read is a second request with its own id`,
      readLane.records.length === 2
        && (readLane.records[0].requestId ?? '') !== ''
        && readLane.records[0].requestId !== readLane.records[1].requestId,
      `requests=${readLane.records.length}`,
    );

    // ---- the durable outcome, read independently of every answer above.
    const settled = await readMountedState(conversationId);
    check(`${prefix}: the settled lane can be read back`, settled !== null, 'observation_unavailable');
    if (settled === null) return null;
    check(
      `${prefix}: exactly one durable held publication was realized`,
      transcriptCount(settled, 'assistant', 'model_reply') === 1 && settled.members.length === 3,
      `replies=${transcriptCount(settled, 'assistant', 'model_reply')} members=${settled.members.length}`,
    );
    check(
      `${prefix}: the proof is one persisted verified verdict with one completed grant`,
      settled.verdicts.length === 1
        && settled.verdicts[0].result === 'verified'
        && settled.completions.length === 1
        && settled.completions[0].state === 'completed'
        && settled.continuations.length === 1
        && settled.continuations[0].state === 'completed',
    );
    check(
      `${prefix}: the one turn was released and nothing was admitted by the proof`,
      settled.turns.length === 0 && settled.admissions === beforeRestart.admissions,
      `turns=${settled.turns.length} admissions=${settled.admissions}`,
    );
    check(
      `${prefix}: the case holds its one identity audit`,
      (settled.audits.find((row) => row.kind === 'identity_verified')?.count ?? 0) === 1,
    );

    const ledger = await readProviderLedgerCounts();
    check(
      `${prefix}: the provider realized one acceptance and one matched proof for this tenant`,
      ledger !== null
        && ledger.issuanceAcceptances === 1
        && ledger.issuanceKeys === 1
        && ledger.results === 1
        && ledger.matchedResults === 1,
      ledger === null
        ? 'unavailable'
        : `acceptances=${ledger.issuanceAcceptances} results=${ledger.matchedResults}`,
    );
    check(
      `${prefix}: the provider entered each of its two checks exactly once for this tenant`,
      ledger !== null
        && ledger.issuanceInvocations === 1
        && ledger.proofInvocations === 1
        && ledger.proofCorrelations === 1,
      ledger === null ? 'unavailable' : `issuance=${ledger.issuanceInvocations} proof=${ledger.proofInvocations}`,
    );

    const booking = checkNoBookingWrite(prefix, 'the ordinary lane realized no booking write');

    const summary = {
      label: 'conversations-mounted-intake',
      conversation: digest(conversationId),
      statuses: { start: 201, send: 202, retry: 202, proof: 200, page: 200 },
      counts: {
        admissions: settled.admissions,
        receipts: settled.receipts.length,
        turns: settled.turns.length,
        members: settled.members.length,
        modelReplies: transcriptCount(settled, 'assistant', 'model_reply'),
        checkpoints: settled.checkpoints.length,
        fingerprints: settled.fingerprints,
        conversations: settled.conversations,
      },
      provider: ledger,
      effects: { bookingLedger: booking.observed },
      listeners: { first: APP_PORT, second: SECOND_APP_PORT },
    };
    const path = writeMountedObservationFile('mounted-intake-observation.json', summary);
    console.log(
      path === null
        ? `observation mounted-intake replies=${summary.counts.modelReplies} turns=${summary.counts.turns}`
        : `observation mounted-intake written=true digest=${digest(readFileSync(path, 'utf8'))}`,
    );
    reportMountedLaneRemaining(
      prefix,
      'a crash inside the intake transaction or between the provider call and the activation, a lost final '
        + 'reply, two equal or two different keys racing for a row no caller has committed yet, the pretrim '
        + 'length and equal-redaction conflict, a proof-in-text refusal and a checkpoint rollback stay owed: '
        + 'none of them is implemented or exercised here.',
    );
    return summary;
  } finally {
    await closeLive();
  }
}

/**
 * `--mounted-single-turn`: one held turn, a concurrent refusal, an interrupted proof and the winner's release.
 *
 * What this lane exercises, in order: one conversation whose first message is admitted, waited for at
 * its own stable awaiting-verification state — the challenge active and no proof sent; a distinct valid
 * `M` of the same principal and the exact winner replay delivered together, of which exactly one is an
 * ordinary accepted receipt and the other the contract's typed `409 turn_pending`, recorded as one
 * owned intake refusal, leaving no receipt, turn or replay fingerprint for the refused `M`; one valid
 * proof whose committed `200` is dropped, with the provider's own ledger read immediately after that
 * `200` (one proof entry and one matching result, against the zero baseline read before any proof was
 * sent) and the persisted verdict, completion, refusal record and slot read back before the restart;
 * a fresh compiled listener against the same fixture authority and the exact bodyless proof retry
 * issued twice, followed by a second ledger read that still finds exactly that one entry and that one
 * result, so a deduplicated extra entry fails; exactly one finalized reply, one completed continuation
 * and the one turn released; and finally the previously refused `M` presented with explicit ordinary
 * text, admitted exactly once, with the committed receipt the answer names, its publication, and no
 * further provider effect.
 *
 * The only controlled seam here is a dropped committed response. That proves a committed answer is
 * recoverable; it says nothing about a process killed inside the proof transaction, which this lane
 * reports as unproven rather than as passed.
 */
async function runMountedSingleTurnLane({ sdk }) {
  const prefix = 'mounted single turn';
  await prepareMountedLane({ prefix, lanePair: SELECTED_PAIR });

  const live = [];
  const closeLive = async () => {
    for (const listener of live) {
      await stopProcess(listener.state);
      untrackApplication(listener.state);
    }
  };

  try {
    const first = await startMountedListener({ prefix: `${prefix} first` });
    live.push(first);

    const lane = createObservingFetch();
    const client = laneClient({ sdk, origin: APP_ORIGIN, lane });
    const startAnswer = await client.startConversation({ idempotencyKey: TURN_START_KEY });
    const conversationId = startAnswer.conversationId;
    check(
      `${prefix}: the SDK start names a canonical conversation`,
      typeof conversationId === 'string' && UUID.test(conversationId),
    );
    if (typeof conversationId !== 'string' || !UUID.test(conversationId)) return null;

    const winner = await client.sendMessage({
      conversationId,
      clientMessageId: TURN_WINNER,
      text: M1_TEXT,
    });
    check(
      `${prefix}: the first message of the case is admitted`,
      winner.status === 'accepted' && winner.clientMessageId === TURN_WINNER && UUID.test(winner.messageId ?? ''),
    );

    // ---- the held first turn at its naturally stable awaiting-verification state.
    const challenge = await waitFor(`${prefix}: the held challenge`, async () => {
      const state = await client.getConversation({ conversationId });
      return state.challenge ?? null;
    });
    const held = await readMountedState(conversationId);
    check(`${prefix}: the held lane can be read back`, held !== null, 'observation_unavailable');
    if (held === null) return null;
    // A held, unproved challenge has no proof scope: the product registers the scope inside the
    // submission's own transaction (`proof-service.ts`, `registerScope`), from the binding the
    // challenge already committed and never from a caller, so what exists before the proof is the
    // admitted turn, no scope and no verdict.
    check(
      `${prefix}: the held turn is the admitted winner and no proof scope or verdict was written`,
      held.turns.length === 1
        && held.turn?.clientMessageId === TURN_WINNER
        && held.admissions === 1
        && held.verdicts.length === 0
        && held.proofScopes === 0,
      `turns=${held.turns.length} admissions=${held.admissions}`
        + ` verdicts=${held.verdicts.length} scopes=${held.proofScopes}`,
    );
    const turnPendingAudit = await readIntakeRefusalCount('turn_pending');
    check(`${prefix}: no occupied-turn refusal was recorded before this lane's own`, turnPendingAudit === 0);

    // ---- a distinct valid M and the exact winner replay, delivered together.
    const loserLane = createObservingFetch();
    const replayLane = createObservingFetch();
    const loserClient = laneClient({ sdk, origin: APP_ORIGIN, lane: loserLane });
    const replayClient = laneClient({ sdk, origin: APP_ORIGIN, lane: replayLane });
    const [loserOutcome, replayOutcome] = await Promise.allSettled([
      loserClient.sendMessage({ conversationId, clientMessageId: TURN_LOSER, text: M1_TEXT }),
      replayClient.sendMessage({ conversationId, clientMessageId: TURN_WINNER, text: M1_TEXT }),
    ]);
    const refused = loserOutcome.status === 'rejected' ? loserOutcome.reason : null;
    check(
      `${prefix}: exactly one of the two concurrent deliveries answers an ordinary receipt`,
      replayOutcome.status === 'fulfilled'
        && replayOutcome.value.status === 'accepted'
        && replayOutcome.value.messageId === winner.messageId
        && replayOutcome.value.acceptedAt === winner.acceptedAt,
      replayOutcome.status === 'fulfilled' ? 'receipt_mismatch' : (replayOutcome.reason?.name ?? 'rejected'),
    );
    check(
      `${prefix}: the distinct message is refused with the contract's typed 409 turn_pending`,
      refused?.name === 'ConversationsError' && refused?.status === 409 && refused?.code === 'turn_pending',
      refused === null ? 'no_refusal' : `${refused.name}:${refused.code}:${refused.status}`,
    );
    // The same refusal as this lane's own Fetch observed it: the raw answer of that one request, its
    // contract envelope and the one request id carried both in that envelope and in its header.
    check(
      `${prefix}: the observed refusal answer is the contract's 409 envelope for that request`,
      loserLane.records[0]?.status === 409
        && loserLane.records[0]?.body?.error?.code === 'turn_pending'
        && typeof refused?.requestId === 'string'
        && loserLane.records[0]?.body?.error?.requestId === refused.requestId
        && loserLane.records[0]?.requestId === refused.requestId,
      `status=${loserLane.records[0]?.status ?? 'none'}`
        + ` code=${loserLane.records[0]?.body?.error?.code ?? 'none'}`,
    );
    check(
      `${prefix}: the two deliveries are two requests with distinct request ids`,
      loserLane.records.length === 1
        && replayLane.records.length === 1
        && (replayLane.records[0].requestId ?? '') !== ''
        && replayLane.records[0].requestId !== loserLane.records[0].requestId,
    );

    const afterRefusal = await readMountedState(conversationId);
    const turnPendingAfter = await readIntakeRefusalCount('turn_pending');
    check(
      `${prefix}: the refusal is exactly one owned intake audit of this company`,
      turnPendingAudit !== null && turnPendingAfter === turnPendingAudit + 1,
      turnPendingAudit === null ? 'unavailable' : `before=${turnPendingAudit} after=${turnPendingAfter}`,
    );
    check(
      `${prefix}: the refused message left no receipt, turn or fingerprint of its own`,
      afterRefusal !== null
        && receiptFor(afterRefusal, TURN_LOSER) === null
        && afterRefusal.receipts.length === held.receipts.length
        && afterRefusal.turns.length === 1
        && afterRefusal.turn?.clientMessageId === TURN_WINNER
        && afterRefusal.fingerprints === held.fingerprints
        && afterRefusal.admissions === held.admissions,
      afterRefusal === null
        ? 'observation_unavailable'
        : `receipts=${afterRefusal.receipts.length} fingerprints=${afterRefusal.fingerprints}`
          + ` admissions=${afterRefusal.admissions}`,
    );
    check(
      `${prefix}: the winner is still the sole occupied turn, still unproved and unpublished`,
      afterRefusal !== null
        && afterRefusal.proofScopes === 0
        && afterRefusal.verdicts.length === 0
        && transcriptCount(afterRefusal, 'assistant', 'model_reply') === 0,
      afterRefusal === null ? 'observation_unavailable' : `scopes=${afterRefusal.proofScopes}`,
    );

    const ledgerBeforeProof = await readProviderLedgerCounts();

    // ---- one valid proof, whose committed answer is dropped in the observing Fetch.
    const proofLane = createObservingFetch({ dropOperation: 'verify' });
    const proofClient = laneClient({ sdk, origin: APP_ORIGIN, lane: proofLane });
    let proofFailure = null;
    try {
      await proofClient.submitVerification({
        conversationId,
        challengeId: challenge.challengeId,
        submissionId: TURN_SUBMISSION,
        code: VERIFICATION_CODE,
      });
    } catch (error) {
      proofFailure = error;
    }
    const droppedProof = proofLane.takeDropped();
    check(
      `${prefix}: a dropped proof answer is a network failure with a possibly committed write`,
      proofFailure?.name === 'ConversationsNetworkError' && proofFailure.commitUnknown === true,
      proofFailure?.name ?? 'no_failure',
    );
    check(
      `${prefix}: the dropped proof answer had already served a verified 200`,
      droppedProof?.status === 200 && droppedProof?.body?.outcome === 'verified',
      `status=${droppedProof?.status ?? 'none'}`,
    );

    // ---- the provider's own ledger, read immediately after that real `200` and before anything is
    // closed or restarted. The baseline above was read before a proof was sent at all, so this read
    // attributes exactly one proof entry to the proof itself rather than to any later recovery, and
    // its one realized `matched` result to that same entry.
    const ledgerAfterVerified = await readProviderLedgerCounts();
    check(
      `${prefix}: the verified 200 entered the provider exactly once and realized one matching result`,
      ledgerBeforeProof !== null
        && ledgerAfterVerified !== null
        && ledgerBeforeProof.proofInvocations === 0
        && ledgerBeforeProof.results === 0
        && ledgerAfterVerified.proofInvocations === 1
        && ledgerAfterVerified.proofInvocations === ledgerBeforeProof.proofInvocations + 1
        && ledgerAfterVerified.results === 1
        && ledgerAfterVerified.matchedResults === 1
        && ledgerAfterVerified.proofCorrelations === 1
        && ledgerAfterVerified.issuanceAcceptances === 1
        && ledgerAfterVerified.issuanceKeys === 1,
      ledgerAfterVerified === null
        ? 'unavailable'
        : `before=${ledgerBeforeProof?.proofInvocations ?? 'unavailable'}`
          + ` proof=${ledgerAfterVerified.proofInvocations}`
          + ` matched=${ledgerAfterVerified.matchedResults}`,
    );

    const afterProof = await readMountedState(conversationId);
    check(
      `${prefix}: the committed proof is one registered scope, one verified verdict and one completion`,
      afterProof !== null
        && afterProof.proofScopes === 1
        && afterProof.verdicts.length === 1
        && afterProof.verdicts[0].result === 'verified'
        && afterProof.completions.length === 1
        && afterProof.continuations.length === 1
        && afterProof.admissions === held.admissions,
      afterProof === null
        ? 'observation_unavailable'
        : `scopes=${afterProof.proofScopes} verdicts=${afterProof.verdicts.length}`,
    );

    // ---- the old listener proved closed, then the exact bodyless proof retry twice on the restart.
    await closeMountedListener(`${prefix} first`, first);
    live.length = 0;
    const restarted = await startMountedListener({ prefix: `${prefix} restarted` });
    live.push(restarted);

    const retried = [];
    for (let attempt = 0; attempt < 2; attempt += 1) {
      retried.push(await proofClient.retryVerification({
        conversationId,
        challengeId: challenge.challengeId,
        submissionId: TURN_SUBMISSION,
      }));
    }
    check(
      `${prefix}: the exact bodyless proof retry answers the same verdict twice across the restart`,
      retried.length === 2 && retried.every((answer) => answer.outcome === 'verified'),
      retried.map((answer) => answer.outcome).join(','),
    );
    const retryRecords = proofLane.records.filter((record) => record.operation === 'verify_retry');
    check(
      `${prefix}: each retry is the exact bodyless request, and its own request`,
      retryRecords.length === 2
        && retryRecords.every((record) => record.bodyless === true && (record.requestId ?? '') !== '')
        && retryRecords[0].requestId !== retryRecords[1].requestId,
      `retries=${retryRecords.length}`,
    );

    // ---- the provider's own ledger again, immediately after both retries. A recovery that re-entered
    // the provider would show up here even when deduplication kept one realized effect, which is why
    // the entry count is required to be exactly one rather than merely no larger than the result count.
    const ledgerAfterRetries = await readProviderLedgerCounts();
    check(
      `${prefix}: the two bodyless retries entered the provider not at all and changed no realized fact`,
      ledgerAfterVerified !== null
        && ledgerAfterRetries !== null
        && ledgerAfterRetries.proofInvocations === 1
        && ledgerAfterRetries.proofInvocations === ledgerAfterVerified.proofInvocations
        && ledgerAfterRetries.results === ledgerAfterVerified.results
        && ledgerAfterRetries.matchedResults === ledgerAfterVerified.matchedResults
        && ledgerAfterRetries.proofCorrelations === ledgerAfterVerified.proofCorrelations
        && ledgerAfterRetries.issuanceInvocations === ledgerAfterVerified.issuanceInvocations
        && ledgerAfterRetries.issuanceAcceptances === ledgerAfterVerified.issuanceAcceptances
        && ledgerAfterRetries.issuanceKeys === ledgerAfterVerified.issuanceKeys,
      ledgerAfterRetries === null
        ? 'unavailable'
        : `proof=${ledgerAfterRetries.proofInvocations} results=${ledgerAfterRetries.results}`
          + ` correlations=${ledgerAfterRetries.proofCorrelations}`,
    );

    // ---- exactly one finalized reply, one completed continuation and the one turn released.
    const finalized = await waitFor(`${prefix}: the finalized held reply`, async () => {
      const page = await client.listMessages({ conversationId, limit: 100 });
      return page.messages.filter((message) => message.role !== 'customer').length >= 2 ? page : null;
    });
    const publishedReply = finalized.messages.filter((message) => message.role !== 'customer').at(-1) ?? null;
    check(`${prefix}: the finalized reply is a server message of its own`, UUID.test(publishedReply?.messageId ?? ''));

    const settled = await readMountedState(conversationId);
    check(
      `${prefix}: the restart kept the persisted proof scope and settled it exactly once`,
      settled !== null
        && settled.proofScopes === 1
        && settled.verdicts.length === 1
        && settled.verdicts[0].result === 'verified'
        && settled.verdicts[0].settledAt === afterProof?.verdicts[0]?.settledAt
        && settled.completions.length === 1
        && settled.completions[0].state === 'completed'
        && settled.continuations.length === 1
        && settled.continuations[0].state === 'completed',
      settled === null
        ? 'observation_unavailable'
        : `scopes=${settled.proofScopes} completions=${settled.completions.length}`,
    );
    // Nothing below can be stated without that baseline: its ordered members are the prefix and its
    // verdict, completion and reply counts are the counts every later read is compared against, so an
    // unavailable baseline ends this lane's evidence here instead of being used as if it were a value.
    if (settled === null) return null;
    check(
      `${prefix}: exactly one final reply was published and the one turn released`,
      settled !== null
        && transcriptCount(settled, 'assistant', 'model_reply') === 1
        && settled.turns.length === 0
        && settled.admissions === held.admissions,
      settled === null
        ? 'observation_unavailable'
        : `replies=${transcriptCount(settled, 'assistant', 'model_reply')} turns=${settled.turns.length}`,
    );
    check(
      `${prefix}: the case holds its one identity audit`,
      (settled?.audits.find((row) => row.kind === 'identity_verified')?.count ?? 0) === 1,
    );

    // ---- the previously refused M, presented again with explicit ordinary input.
    //
    // The `202` is the admission and nothing more: the worker is free to publish and release that
    // turn in the commit that follows it, so no check below requires the caller to still observe the
    // slot. `settled` is the baseline every comparison here is made against — the first turn's one
    // inbound member, its one guarded reply and its ordered committed members — so neither the
    // receipt identities nor the publication counts depend on how fast the worker ran.
    const settledReplies = transcriptCount(settled, 'assistant', 'model_reply');
    const settledInbound = transcriptCount(settled, 'customer', 'receipt_linked_inbound');
    const loserAccepted = await loserClient.sendMessage({
      conversationId,
      clientMessageId: TURN_LOSER,
      text: M1_TEXT,
    });
    /**
     * The second publication, as one read holds it.
     *
     * The settled members must still be that read's ordered prefix, the member immediately after them
     * must be the fresh receipt's own inbound message id, and the committed counts must be exactly one
     * inbound and one model reply beyond the settled baseline. Members and counts come from the same
     * `RepeatableRead` snapshot (`readMountedState`), so a read that holds all of this has tied the
     * second publication to this admission inside that read, rather than only in a later one.
     */
    const publishesSecondTurn = (state) =>
      state !== null
        && state.members.length > settled.members.length
        && JSON.stringify(state.members.slice(0, settled.members.length)) === JSON.stringify(settled.members)
        && state.members[settled.members.length] === loserAccepted.messageId
        && transcriptCount(state, 'customer', 'receipt_linked_inbound') === settledInbound + 1
        && transcriptCount(state, 'assistant', 'model_reply') === settledReplies + 1;
    check(
      `${prefix}: the previously refused message is admitted exactly once with its own receipt`,
      loserLane.records.at(-1)?.status === 202
        && loserAccepted.status === 'accepted'
        && loserAccepted.conversationId === conversationId
        && loserAccepted.clientMessageId === TURN_LOSER
        && UUID.test(loserAccepted.messageId ?? '')
        && Number.isFinite(Date.parse(loserAccepted.acceptedAt ?? ''))
        && loserAccepted.messageId !== winner.messageId,
      `status=${loserLane.records.at(-1)?.status ?? 'none'}`,
    );
    const afterFresh = await readMountedState(conversationId);
    const freshReceipt = receiptFor(afterFresh, TURN_LOSER);
    const winnerReceipt = receiptFor(afterFresh, TURN_WINNER);
    check(
      `${prefix}: that 202 committed exactly one receipt, whose identity is the answer's own`,
      afterFresh !== null
        && afterFresh.admissions === held.admissions + 1
        && afterFresh.receipts.length === held.receipts.length + 1
        && freshReceipt?.state === 'accepted'
        && freshReceipt?.messageId === loserAccepted.messageId
        && freshReceipt?.acceptedAt === instantOf(loserAccepted.acceptedAt)
        && (freshReceipt?.witness ?? '') !== ''
        && (freshReceipt?.checkpointId ?? '') !== '',
      afterFresh === null
        ? 'observation_unavailable'
        : `admissions=${afterFresh.admissions} receipts=${afterFresh.receipts.length}`
          + ` fresh=${freshReceipt === null ? 'none' : 'named'}`,
    );
    check(
      `${prefix}: the winner's receipt is still the one its own 202 named`,
      winnerReceipt?.messageId === winner.messageId
        && winnerReceipt?.acceptedAt === instantOf(winner.acceptedAt),
      winnerReceipt === null ? 'no_receipt' : `message=${winnerReceipt.messageId === winner.messageId}`,
    );
    check(
      `${prefix}: the fresh message holds the one slot, or released it with its publication committed`,
      afterFresh !== null
        && (afterFresh.turns.length === 1
          ? afterFresh.turn?.clientMessageId === TURN_LOSER
          : afterFresh.turns.length === 0 && publishesSecondTurn(afterFresh)),
      afterFresh === null
        ? 'observation_unavailable'
        : `turns=${afterFresh.turns.length}`
          + ` replies=${transcriptCount(afterFresh, 'assistant', 'model_reply')}`
          + ` members=${afterFresh.members.length}`,
    );
    check(
      `${prefix}: the fresh admission settled no second proof and rewrote no committed verdict`,
      afterFresh !== null
        && settled !== null
        && afterFresh.proofScopes === 1
        && afterFresh.verdicts.length === settled.verdicts.length
        && afterFresh.verdicts[0]?.settledAt === settled.verdicts[0]?.settledAt
        && afterFresh.completions.length === settled.completions.length
        && afterFresh.continuations.length === settled.continuations.length,
      afterFresh === null ? 'observation_unavailable' : `scopes=${afterFresh.proofScopes}`,
    );
    const secondPublication = await waitFor(`${prefix}: the fresh message's own reply`, async () => {
      const page = await client.listMessages({ conversationId, limit: 100 });
      return page.messages.filter((message) => message.role !== 'customer').length >= 3 ? page : null;
    });
    const publishedCustomers = secondPublication.messages.filter((message) => message.role === 'customer');
    check(
      `${prefix}: the fresh message is published ordinarily under the message id its receipt holds`,
      settled !== null
        && publishedCustomers.length === settledInbound + 1
        && publishedCustomers[0]?.messageId === winner.messageId
        && publishedCustomers.at(-1)?.messageId === loserAccepted.messageId,
      `customers=${publishedCustomers.length}`,
    );
    const final = await readMountedState(conversationId);
    check(
      `${prefix}: the fresh turn published one more reply and released its slot`,
      final !== null
        && settled !== null
        && final.proofScopes === 1
        && transcriptCount(final, 'assistant', 'model_reply') === settledReplies + 1
        && final.turns.length === 0
        && final.verdicts.length === 1
        && final.completions.length === 1,
      final === null
        ? 'observation_unavailable'
        : `replies=${transcriptCount(final, 'assistant', 'model_reply')} turns=${final.turns.length}`,
    );
    check(
      `${prefix}: the first turn's committed members stay the ordered prefix of the whole transcript`,
      final !== null && publishesSecondTurn(final),
      final === null
        ? 'observation_unavailable'
        : `members=${final.members.length}`
          + ` inbound=${transcriptCount(final, 'customer', 'receipt_linked_inbound')}`,
    );

    // ---- the provider's own ledger, counted separately from what the application committed, and
    // compared with the read taken immediately after both retries: the fresh admission is later than
    // that read, so any entry it caused would show up here as a difference.
    const ledgerAfter = await readProviderLedgerCounts();
    check(
      `${prefix}: the case realized one acceptance and one matched proof, and the fresh message added none`,
      ledgerBeforeProof !== null
        && ledgerAfterRetries !== null
        && ledgerAfter !== null
        && ledgerAfter.issuanceAcceptances === 1
        && ledgerAfter.issuanceKeys === 1
        && ledgerAfter.results === 1
        && ledgerAfter.matchedResults === 1
        && ledgerAfter.proofCorrelations === 1
        && ledgerAfter.results === ledgerAfterRetries.results
        && ledgerAfter.matchedResults === ledgerAfterRetries.matchedResults
        && ledgerAfter.proofInvocations === ledgerAfterRetries.proofInvocations
        && ledgerAfter.proofCorrelations === ledgerAfterRetries.proofCorrelations
        && ledgerAfter.issuanceAcceptances === ledgerAfterRetries.issuanceAcceptances
        && ledgerAfter.issuanceInvocations === ledgerAfterRetries.issuanceInvocations,
      ledgerAfter === null
        ? 'unavailable'
        : `results=${ledgerAfter.results} proof=${ledgerAfter.proofInvocations}`,
    );
    const booking = checkNoBookingWrite(prefix, 'the ordinary lane realized no booking write');

    const summary = {
      label: 'conversations-mounted-single-turn',
      conversation: digest(conversationId),
      statuses: { start: 201, winner: 202, replay: 202, refused: 409, proof: 200, retry: 200, page: 200 },
      counts: {
        admissions: final?.admissions ?? null,
        receipts: final?.receipts.length ?? null,
        turns: final?.turns.length ?? null,
        modelReplies: final === null ? null : transcriptCount(final, 'assistant', 'model_reply'),
        verdicts: final?.verdicts.length ?? null,
        completions: final?.completions.length ?? null,
        fingerprints: final?.fingerprints ?? null,
        identities: (final?.audits.find((row) => row.kind === 'identity_verified')?.count ?? 0),
      },
      provider: ledgerAfter,
      effects: { bookingLedger: booking.observed },
      unproven: 'a process killed inside the proof transaction (this lane only drops a committed answer)',
    };
    const path = writeMountedObservationFile('mounted-single-turn-observation.json', summary);
    console.log(
      path === null
        ? `observation mounted-single-turn replies=${summary.counts.modelReplies} turns=${summary.counts.turns}`
        : `observation mounted-single-turn written=true digest=${digest(readFileSync(path, 'utf8'))}`,
    );
    reportMountedLaneRemaining(
      prefix,
      'a process killed inside the proof transaction is not exercised — the only controlled seam here is a '
        + 'dropped committed answer, which proves recovery of a committed verdict and says nothing about an '
        + 'unfinished settlement. The pre-publication model/connector pause, a negative retry raced against a '
        + 'delayed original, cross-owner and malformed deliveries are not run here either.',
    );
    return summary;
  } finally {
    await closeLive();
  }
}

/**
 * `--mounted-proof-bounds`: one challenge's ordinary attempt ceiling over one compiled listener.
 *
 * What this lane exercises, in order: one fixed conversation of this fixture's own principal, its
 * first message admitted and its challenge read from the State the compiled listener answers; one
 * ordinary mismatching submission, whose counted slot, own verdict and one realized provider check are
 * read back on this driver's own connections before anything is restarted; the listener closed, proved
 * closed and replaced by a fresh compiled process, after which the same authorized challenge and the
 * exact same submission recover that settled verdict bodylessly, adding no slot, no check and no
 * verdict; then the two later ordered legitimate wrong answers, the third of which locks the ceiling —
 * three sequential counted slots and three realized checks, one keyed per reservation and submission,
 * the locked State, the released turn, one withholding and no grant, second issue or publication beyond
 * the one prompt; one further fresh submission afterwards, refused by the route's own declared `409`
 * with nothing added; and one ordinary valid fresh message of the same principal, refused by that same
 * declared `409` on a lane of its own because the locked challenge can issue no proof it could need:
 * no receipt for it, no admission, receipt identity, fingerprint, turn or transcript moved, one further
 * `challenge_not_pending` guard decision, and the proof bounds exactly as the lock settled them. The
 * last refusal is what this lane can say about renewal — that this lock renewed nothing; renewal after
 * an expiry is the compiled prepared-recovery lane's own separate observation.
 *
 * Every request is an ordinary authorized one of the installed SDK and every answer is held against
 * the response its own operation declares in the installed artifact. Nothing here drops a response,
 * kills a process, stops a clock, races two requests or controls a provider deadline: the lock this
 * lane reaches is the ordinary third wrong answer, and what it leaves unproven is said in its own
 * report.
 */
async function runMountedProofBoundsLane({ sdk }) {
  const prefix = 'mounted proof bounds';
  await prepareMountedLane({ prefix, lanePair: SELECTED_PAIR });

  const live = [];
  const closeLive = async () => {
    for (const listener of live) {
      await stopProcess(listener.state);
      untrackApplication(listener.state);
    }
  };

  try {
    const first = await startMountedListener({ prefix: `${prefix} first` });
    live.push(first);

    const lane = createObservingFetch();
    const client = laneClient({ sdk, origin: APP_ORIGIN, lane });
    const startAnswer = await client.startConversation({ idempotencyKey: BOUNDS_START_KEY });
    const conversationId = startAnswer.conversationId;
    check(
      `${prefix}: the SDK start names a canonical conversation`,
      typeof conversationId === 'string' && UUID.test(conversationId),
    );
    if (typeof conversationId !== 'string' || !UUID.test(conversationId)) return null;

    const admitted = await client.sendMessage({
      conversationId,
      clientMessageId: BOUNDS_MESSAGE,
      text: BOUNDS_TEXT,
    });
    check(
      `${prefix}: the first message of the case is admitted`,
      admitted.status === 'accepted' && admitted.clientMessageId === BOUNDS_MESSAGE,
    );

    // The one State read that finds the challenge is kept whole, so the pre-slot projection the same
    // answer carries costs no further request: `retrySubmissionId` is the State's own top-level
    // nullable field, and a challenge with no reservation yet must advertise none.
    const held = await waitFor(`${prefix}: the held challenge`, async () => {
      const state = await client.getConversation({ conversationId });
      return state.challenge === null || state.challenge === undefined ? null : state;
    });
    const challenge = held.challenge;
    check(`${prefix}: the case exposes its own challenge`, UUID.test(challenge.challengeId));
    check(
      `${prefix}: the answerable challenge of this owned case advertises no retry submission id before any slot`,
      held.retrySubmissionId === null,
      `retry_submission=${held.retrySubmissionId === null ? 'null' : 'advertised'}`,
    );
    check(
      `${prefix}: the unproved case grants no access`,
      (await client.getConversation({ conversationId })).access !== 'verified',
    );

    const initial = await readMountedProofBounds(conversationId, BOUNDS_SUBMISSIONS);
    check(
      `${prefix}: before a proof there is no scope, verdict or slot, one occupied turn, and the provider holds one acceptance and nothing else`,
      initial !== null
        && initial.proofScopes === 0
        && initial.slots.length === 0
        && initial.verdicts.length === 0
        && initial.turns === 1
        && initial.prompts === 1
        && initial.provider.invocations === 0
        && initial.provider.results === 0
        && initial.provider.issuanceAcceptances === 1
        && initial.provider.issuanceKeys === 1,
      initial === null
        ? 'observation_unavailable'
        : `slots=${initial.slots.length} checks=${initial.provider.invocations}`,
    );
    if (initial === null) return null;

    const submit = (submissionId, target = client) =>
      target.submitVerification({
        conversationId,
        challengeId: challenge.challengeId,
        submissionId,
        code: WRONG_CODE,
      });
    const retry = (submissionId) =>
      client.retryVerification({
        conversationId,
        challengeId: challenge.challengeId,
        submissionId,
      });

    // ---- the one ordinary mismatch, settled before anything is restarted.
    const settledOne = await submit(BOUNDS_SUBMISSIONS[0]);
    check(
      `${prefix}: one ordinary mismatching submission is a typed verdict and grants nothing`,
      settledOne.outcome === 'mismatched',
      `outcome=${settledOne.outcome}`,
    );

    const beforeRestart = await readMountedProofBounds(conversationId, BOUNDS_SUBMISSIONS);
    check(
      `${prefix}: that submission is one numbered slot and its own verdict, and the provider holds exactly one check and one realized mismatch keyed by that reservation`,
      beforeRestart !== null
        && JSON.stringify(beforeRestart.slots.map((slot) => slot.outcome)) === JSON.stringify(['mismatched'])
        && beforeRestart.slots[0].attemptNumber === 1
        && beforeRestart.slots[0].apiSubmissionDigest === digest(BOUNDS_SUBMISSIONS[0])
        && beforeRestart.verdicts.length === 1
        && beforeRestart.verdicts[0].attemptNumber === 1
        && beforeRestart.verdicts[0].result === 'mismatched'
        && beforeRestart.verdicts[0].correlationDigest === beforeRestart.slots[0].correlationDigest
        && beforeRestart.slots[0].submissionRefDigest === beforeRestart.expectedSubmissionRefDigests[0]
        && beforeRestart.verdicts[0].submissionRefDigest === beforeRestart.expectedSubmissionRefDigests[0]
        && beforeRestart.turns === 1
        && beforeRestart.provider.invocations === 1
        && beforeRestart.provider.results === 1
        && beforeRestart.provider.correlations === 1
        && JSON.stringify(beforeRestart.provider.outcomes) === JSON.stringify(['mismatched'])
        && beforeRestart.provider.attribution.length === 1
        && beforeRestart.provider.attribution[0].correlationDigest === beforeRestart.slots[0].correlationDigest
        && beforeRestart.provider.attribution[0].invocations === 1
        && beforeRestart.provider.attribution[0].results === 1
        && JSON.stringify(beforeRestart.provider.attribution[0].outcomes) === JSON.stringify(['mismatched'])
        && beforeRestart.provider.attribution[0].issueKeyDigests.length === 1
        && beforeRestart.provider.attribution[0].issueKeyDigests[0] === beforeRestart.issueKeyDigest,
      JSON.stringify(beforeRestart),
    );
    if (beforeRestart === null || beforeRestart.slots.length !== 1) return null;

    // ---- the compiled listener closed, proved closed and replaced by a fresh process.
    await closeMountedListener(`${prefix} first`, first);
    live.length = 0;
    const restarted = await startMountedListener({ prefix: `${prefix} restarted` });
    live.push(restarted);

    const afterRestart = await readMountedProofBounds(conversationId, BOUNDS_SUBMISSIONS);
    check(
      `${prefix}: the restart left every committed fact of that submission exactly as it was`,
      afterRestart !== null && JSON.stringify(afterRestart) === JSON.stringify(beforeRestart),
      afterRestart === null ? 'observation_unavailable' : 'state_moved',
    );

    const recovered = await retry(BOUNDS_SUBMISSIONS[0]);
    check(
      `${prefix}: the exact bodyless proof retry recovers the same settled verdict from the same challenge and submission`,
      recovered.outcome === settledOne.outcome,
      `outcome=${recovered.outcome}`,
    );
    const retryRecords = lane.records.filter((record) => record.operation === 'verify_retry');
    check(
      `${prefix}: that recovery is one bodyless request with its own request id`,
      retryRecords.length === 1
        && retryRecords[0].bodyless === true
        && (retryRecords[0].requestId ?? '') !== '',
      `retries=${retryRecords.length}`,
    );

    const afterRecovery = await readMountedProofBounds(conversationId, BOUNDS_SUBMISSIONS);
    check(
      `${prefix}: the recovered verdict is the one already persisted, and the retry added no slot, verdict or provider check`,
      afterRecovery !== null && JSON.stringify(afterRecovery) === JSON.stringify(beforeRestart),
      afterRecovery === null ? 'observation_unavailable' : 'state_moved',
    );

    // ---- the rest of the ceiling, sequentially: two more wrong answers, the last of which locks.
    const secondVerdict = await submit(BOUNDS_SUBMISSIONS[1]);
    const lockedVerdict = await submit(BOUNDS_SUBMISSIONS[2]);
    check(
      `${prefix}: the two later ordered wrong answers are the remaining mismatches, the last of which locks the ceiling`,
      secondVerdict.outcome === 'mismatched' && lockedVerdict.outcome === 'locked',
      `${secondVerdict.outcome},${lockedVerdict.outcome}`,
    );

    const locked = await client.getConversation({ conversationId });
    check(
      `${prefix}: the locked case exposes no challenge, holds exactly the locked access and verification the last allowed attempt settles, and grants nothing`,
      locked.challenge === null
        && locked.access === 'locked'
        && locked.verificationState === 'locked',
      `access=${locked.access} state=${locked.verificationState}`,
    );

    const final = await readMountedProofBounds(conversationId, BOUNDS_SUBMISSIONS);
    check(
      `${prefix}: the challenge holds three sequential counted slots, each recording the mismatch it realized and the public submission it was counted for, the three verdicts beside them, the last of which locks, the turn released, the intent terminated as the product terminates a lock reached before its deadline, and no grant, second issue or publication beyond its one prompt`,
      final !== null
        && JSON.stringify(final.slots.map((slot) => slot.outcome))
          === JSON.stringify(['mismatched', 'mismatched', 'mismatched'])
        && JSON.stringify(final.verdicts.map((verdict) => verdict.result))
          === JSON.stringify(['mismatched', 'mismatched', 'locked'])
        && final.slots.every(
          (slot, index) =>
            slot.attemptNumber === index + 1
            && slot.apiSubmissionDigest === digest(BOUNDS_SUBMISSIONS[index])
            && slot.submissionRefDigest === final.expectedSubmissionRefDigests[index],
        )
        && final.verdicts.every(
          (verdict, index) =>
            verdict.attemptNumber === index + 1
            && verdict.correlationDigest === final.slots[index].correlationDigest
            && verdict.submissionRefDigest === final.expectedSubmissionRefDigests[index],
        )
        && new Set(final.slots.map((slot) => slot.correlationDigest)).size === 3
        && final.proofScopes === 1
        && final.turns === 0
        && final.completions === 0
        && final.continuations === 0
        && final.identities === 0
        && final.withheld === 1
        && final.prompts === 1
        && final.replies === 0
        && final.provider.invocations === 3
        && final.provider.results === 3
        && final.provider.correlations === 3
        && JSON.stringify(final.provider.outcomes) === JSON.stringify(['mismatched', 'mismatched', 'mismatched'])
        && final.provider.attribution.length === 3
        && final.provider.attribution.every(
          (entry, index) =>
            entry.correlationDigest === final.slots[index].correlationDigest
            && entry.invocations === 1
            && entry.results === 1
            && JSON.stringify(entry.outcomes) === JSON.stringify(['mismatched'])
            && entry.issueKeyDigests.length === 1
            && entry.issueKeyDigests[0] === final.issueKeyDigest,
        )
        && final.issueKeyDigest === initial.issueKeyDigest
        && final.provider.issuanceAcceptances === 1
        && final.provider.issuanceKeys === 1
        && final.intentState === 'unavailable',
      JSON.stringify(final),
    );
    if (final === null) return null;

    // ---- one further fresh ordinary submission, after the terminal lock: the route's declared 409.
    const refusalLane = createObservingFetch({
      expectedResponses: { ...DEFAULT_EXPECTED, verify: { status: 409, code: 'verification_unavailable' } },
    });
    const refusalClient = laneClient({ sdk, origin: APP_ORIGIN, lane: refusalLane });
    let refusal = null;
    try {
      await submit(BOUNDS_SUBMISSIONS[3], refusalClient);
    } catch (error) {
      refusal = error;
    }
    check(
      `${prefix}: a further fresh submission after the terminal lock is refused as verification_unavailable`,
      refusal !== null && refusal.status === 409 && refusal.code === 'verification_unavailable',
      `${refusal?.status ?? 0}:${refusal?.code ?? 'no_failure'}`,
    );
    check(
      `${prefix}: that refusal is one attributed verify answer carrying its own request id`,
      refusalLane.records.length === 1
        && refusalLane.records[0].operation === 'verify'
        && typeof refusal?.requestId === 'string'
        && UUID.test(refusal.requestId),
      refusalLane.records.map((record) => `${record.method}:${record.operation}:${record.status}`).join(','),
    );
    checkSdkLaneContract(`${prefix} refusal`, refusalLane.records);

    const afterRefusal = await readMountedProofBounds(conversationId, BOUNDS_SUBMISSIONS);
    check(
      `${prefix}: the refused submission added no slot, verdict, provider check, prompt, grant or issue`,
      afterRefusal !== null && JSON.stringify(afterRefusal) === JSON.stringify(final),
      afterRefusal === null ? 'observation_unavailable' : 'state_moved',
    );

    // ---- one ordinary valid fresh message on the locked case: the challenge can issue no proof, so
    // the send is refused before it is admitted. That is this mode's evidence of no implicit renewal
    // at the lock, and only at the lock: the compiled prepared-recovery lane observes the separate
    // question of renewal after an expiry.
    const stateBeforeSend = await readMountedState(conversationId);
    const heldRefusalsBefore = await readIntakeRefusalCount('challenge_not_pending');
    const sendLane = createObservingFetch({
      expectedResponses: { ...DEFAULT_EXPECTED, send: { status: 409, code: 'verification_unavailable' } },
    });
    const sendClient = laneClient({ sdk, origin: APP_ORIGIN, lane: sendLane });
    let sendRefusal = null;
    try {
      await sendClient.sendMessage({
        conversationId,
        clientMessageId: BOUNDS_FRESH_MESSAGE,
        text: BOUNDS_TEXT,
      });
    } catch (error) {
      sendRefusal = error;
    }
    check(
      `${prefix}: a fresh valid message on the locked case is refused as verification_unavailable`,
      sendRefusal !== null && sendRefusal.status === 409 && sendRefusal.code === 'verification_unavailable',
      `${sendRefusal?.status ?? 0}:${sendRefusal?.code ?? 'no_failure'}`,
    );
    check(
      `${prefix}: that refusal is one attributed send answer carrying a canonical request id the envelope and the header both state`,
      sendLane.records.length === 1
        && sendLane.records[0].operation === 'send'
        && typeof sendRefusal?.requestId === 'string'
        && UUID.test(sendRefusal.requestId)
        && sendLane.records[0].body?.error?.requestId === sendRefusal.requestId
        && sendLane.records[0].requestId === sendRefusal.requestId,
      sendLane.records.map((record) => `${record.method}:${record.operation}:${record.status}`).join(','),
    );
    checkSdkLaneContract(`${prefix} send refusal`, sendLane.records);

    const stateAfterSend = await readMountedState(conversationId);
    check(
      `${prefix}: the refused fresh message left no receipt of its own and changed no admission, receipt identity, replay fingerprint, turn or transcript`,
      stateBeforeSend !== null
        && stateAfterSend !== null
        && receiptFor(stateAfterSend, BOUNDS_FRESH_MESSAGE) === null
        && stateAfterSend.admissions === stateBeforeSend.admissions
        && stateAfterSend.fingerprints === stateBeforeSend.fingerprints
        && JSON.stringify(receiptIdentities(stateAfterSend)) === JSON.stringify(receiptIdentities(stateBeforeSend))
        && JSON.stringify(stateAfterSend.turns) === JSON.stringify(stateBeforeSend.turns)
        && JSON.stringify(stateAfterSend.transcript) === JSON.stringify(stateBeforeSend.transcript)
        && JSON.stringify(stateAfterSend.members) === JSON.stringify(stateBeforeSend.members),
      stateBeforeSend === null || stateAfterSend === null ? 'observation_unavailable' : 'state_moved',
    );
    const heldRefusalsAfter = await readIntakeRefusalCount('challenge_not_pending');
    check(
      `${prefix}: the refused message is exactly one further challenge_not_pending guard decision of this company, counted over the one the proof refusal already left`,
      heldRefusalsBefore !== null && heldRefusalsAfter === heldRefusalsBefore + 1,
      `before=${heldRefusalsBefore ?? 'unavailable'} after=${heldRefusalsAfter ?? 'unavailable'}`,
    );

    const afterSendRefusal = await readMountedProofBounds(conversationId, BOUNDS_SUBMISSIONS);
    check(
      `${prefix}: the refused message left the proof bounds the lock settled unchanged — same scope, key, slots, verdicts, counts and realized effects`,
      afterSendRefusal !== null && JSON.stringify(afterSendRefusal) === JSON.stringify(final),
      afterSendRefusal === null ? 'observation_unavailable' : 'state_moved',
    );

    // Every ordinary answer of this lane — the start, the send, the reads, the three submissions, the
    // bodyless recovery and the refused fresh message — is held against the response its own operation
    // declares.
    checkSdkLaneContract(`${prefix} SDK walk`, lane.records);
    const booking = checkNoBookingWrite(prefix, 'the proof lane realized no booking write');

    const summary = {
      label: 'conversations-mounted-proof-bounds',
      conversation: digest(conversationId),
      statuses: {
        start: 201,
        send: 202,
        first: 200,
        retry: 200,
        second: 200,
        third: 200,
        refused: 409,
        freshSend: 409,
      },
      counts: {
        slots: final.slots.length,
        checks: final.provider.invocations,
        results: final.provider.results,
        correlations: final.provider.correlations,
        turns: final.turns,
        withheld: final.withheld,
        prompts: final.prompts,
        replies: final.replies,
        issuances: final.provider.issuanceAcceptances,
      },
      provider: final.provider,
      effects: { bookingLedger: booking.observed },
      unproven: 'a provider timeout or a process killed inside the proof transaction',
    };
    const path = writeMountedObservationFile('mounted-proof-bounds-observation.json', summary);
    console.log(
      path === null
        ? `observation mounted-proof-bounds slots=${summary.counts.slots} checks=${summary.counts.checks}`
        : `observation mounted-proof-bounds written=true digest=${digest(readFileSync(path, 'utf8'))}`,
    );
    reportMountedLaneRemaining(
      prefix,
      'the ordinary attempt ceiling is all this lane reaches. No provider timeout or pending proof is '
        + 'controlled here, no clock is moved to a challenge deadline, no process is killed inside the '
        + 'proof transaction, no provider return is delayed past its slot and no publication, '
        + 'transaction or second issue is controlled. A definitive provider rejection, recovery outside '
        + 'the approved ordinary support and any concurrent arrival stay unrun.',
    );
    return summary;
  } finally {
    await closeLive();
  }
}

/**
 * `--mounted-first-writer`: the first contention of new rows, on two real compiled listeners.
 *
 * What this lane exercises, in order: a fresh pair on which the conversation the first race contends
 * for does not exist at all; one start key presented twice at once, each prepared SDK call reaching
 * this driver's pre-Fetch checkpoint and neither forwarded until both had arrived, so the two
 * deliveries are released together there and each then travels to its own listener — two `201`
 * answers naming one conversation and one created instant, and exactly one committed start; that
 * conversation's first message id presented twice at once the same way — two `202` answers, one
 * receipt, one acceptance instant, one admission, one witness/checkpoint binding and one occupied
 * turn in the committed rows, with nothing published; a second first conversation of the same
 * tenant, whose own first turn is then contended by two distinct valid first messages released
 * together from that checkpoint — exactly one ordinary `202` receipt and exactly one contract-typed
 * `409 turn_pending`, one owned intake block of this company, and no receipt, turn or replay
 * fingerprint for the refused message; both listeners then proved closed and replaced by one
 * ordinary compiled process, after which both start keys replay their own conversation and instant
 * and both admitted messages are recovered by the exact bodyless receipt retry, with the committed
 * receipt identities, witness, decision, checkpoint bindings and reservation instants unchanged.
 *
 * The arrival barrier is one local checkpoint in this driver, ahead of native Fetch: both prepared
 * SDK calls reach it, the last arrival releases both, and each then receives its own real answer
 * from its own listener. That is what this lane measures — a deterministic pre-Fetch dispatch
 * checkpoint and two real distinct deliveries. It measures no simultaneous socket arrival and no
 * interleaving of the two transactions inside the database; that ordering is the server's own and
 * is observed afterwards in the committed rows. Nothing here drops a response, kills a process,
 * sends a proof or publishes a reply: each lane ends at its own held first turn, awaiting
 * verification.
 */
async function runMountedFirstWriterLane({ sdk }) {
  const prefix = 'mounted first writer';
  await prepareMountedLane({ prefix, lanePair: SELECTED_PAIR });

  const live = [];
  const closeLive = async () => {
    for (const listener of live) {
      await stopProcess(listener.state);
      untrackApplication(listener.state);
    }
  };

  const origins = [APP_ORIGIN, SECOND_APP_ORIGIN];

  /**
   * One predetermined pair, on the two listeners, released together by its own arrival barrier.
   *
   * `request` is handed one lane client per listener and its index, so a pair of equal requests and a
   * pair of different ones are the same mechanism. The two assertions here are the mechanism's own:
   * both prepared calls reached this Fetch's checkpoint and were released there before either was
   * forwarded to native Fetch, and each is its own request on its own listener with its own
   * canonical id — an answer that carried no id, or the same id twice, could not be attributed to a
   * request at all, so this lane requires both ids to be canonical and distinct.
   */
  const raceOnBothListeners = async (label, request) => {
    const barrier = createArrivalBarrier({ parties: 2 });
    const lanes = [
      createObservingFetch({ arrival: barrier }),
      createObservingFetch({ port: SECOND_APP_PORT, arrival: barrier }),
    ];
    const outcomes = await Promise.allSettled([
      request(laneClient({ sdk, origin: APP_ORIGIN, lane: lanes[0] }), 0),
      request(laneClient({ sdk, origin: SECOND_APP_ORIGIN, lane: lanes[1] }), 1),
    ]);
    check(
      `${prefix}: both ${label} requests reached their own Fetch before either was forwarded`,
      barrier.count === 2
        && lanes.every((lane) => lane.records.length === 1 && lane.records[0].arrival?.outcome === 'released'),
      `arrivals=${barrier.count}`
        + ` outcomes=${lanes.map((lane) => lane.records[0]?.arrival?.outcome ?? 'none').join(',')}`,
    );
    check(
      `${prefix}: the ${label} pair is two own requests on two listeners, with distinct canonical request ids`,
      lanes.every((lane, index) => lane.records.length === 1 && lane.records[0].target.startsWith(`${origins[index]}/`))
        && lanes.every((lane) => UUID.test(lane.records[0]?.requestId ?? ''))
        && lanes[0].records[0].requestId !== lanes[1].records[0]?.requestId,
      `requests=${lanes.map((lane) => lane.records.length).join(',')}`
        + ` ids=${lanes.map((lane) => (UUID.test(lane.records[0]?.requestId ?? '') ? 'canonical' : 'missing')).join(',')}`,
    );
    return { barrier, lanes, outcomes };
  };

  /**
   * Whether one recorded wire is a declared answer of its own route.
   *
   * The lane records each answer against the response it expected, and an answer is read here against a
   * candidate the race itself allows for that same operation: its declared status, the headers that
   * response requires and the body the artifact declares — `$ref`s, `allOf` intersections and the inline
   * code enum included. One route with two candidates is how one race is distinguished without a second
   * contract: a lane either answered that route's accepted shape or its declared refusal shape.
   */
  const wireIsDeclared = (record, candidate) =>
    record !== undefined
    && record !== null
    && sdkContractIssues({ ...record, expected: candidate }).length === 0;

  /** The stable point of one held first turn: one inbound member and its one issued prompt. */
  const awaitAttachment = (where, conversationId) =>
    waitFor(`${prefix}: ${where} bound challenge's attachment`, async () => {
      const state = await readMountedState(conversationId);
      if (state === null) return null;
      return transcriptCount(state, 'customer', 'receipt_linked_inbound') === 1
        && transcriptCount(state, 'assistant', 'issued_prompt') === 1
        ? state
        : null;
    });

  try {
    // ---- the fresh pair holds nothing: the row the first race contends for does not exist yet.
    const empty = await readTenantConversationCount();
    check(
      `${prefix}: the fresh pair holds no conversation of this tenant before the first delivery`,
      empty === 0,
      `conversations=${empty === null ? 'unavailable' : empty}`,
    );
    if (empty !== 0) return null;

    const first = await startMountedListener({ prefix: `${prefix} first` });
    const second = await startMountedListener({ prefix: `${prefix} second`, port: SECOND_APP_PORT });
    live.push(first, second);
    const client = laneClient({ sdk, origin: APP_ORIGIN, lane: createObservingFetch() });

    // ---- 1. one start key, two first writers, both held at the checkpoint before forwarding.
    const startRace = await raceOnBothListeners('start', (lane) =>
      lane.startConversation({ idempotencyKey: FIRST_WRITER_START_KEY }));
    const startAnswers = startRace.outcomes
      .filter((outcome) => outcome.status === 'fulfilled')
      .map((outcome) => outcome.value);
    check(
      `${prefix}: both equal start deliveries answer the one conversation and the one created instant`,
      startAnswers.length === 2
        && UUID.test(startAnswers[0].conversationId ?? '')
        && startAnswers.every((answer) =>
          answer.conversationId === startAnswers[0].conversationId
            && answer.createdAt === startAnswers[0].createdAt),
      `answers=${startAnswers.length}`,
    );
    const conversationId = startAnswers[0]?.conversationId ?? null;
    if (typeof conversationId !== 'string' || !UUID.test(conversationId)) return null;
    const startedAt = startAnswers[0].createdAt;
    check(
      `${prefix}: each racing start is its own declared 201 on its own listener`,
      startRace.lanes.every((lane) => lane.records[0]?.operation === 'start' && lane.records[0]?.status === 201),
      startRace.lanes.map((lane) => lane.records[0]?.status ?? 'none').join(','),
    );
    check(
      `${prefix}: each racing start wire is the start route's own declared success answer`,
      startRace.lanes.every((lane) => wireIsDeclared(lane.records[0], { status: CONTRACT_STATUS.start, code: null })),
      startRace.lanes.map((lane) => lane.records[0]?.operation ?? 'none').join(','),
    );
    check(
      `${prefix}: each equal start answer carries that conversation's canonical Location and no-store`,
      startRace.lanes.every((lane) =>
        lane.records[0]?.location === startLocation(conversationId) && lane.records[0]?.cacheControl === 'no-store'),
    );
    const afterStart = await readTenantConversationCount();
    check(
      `${prefix}: the equal-K contention committed exactly one durable start`,
      afterStart === 1,
      `conversations=${afterStart === null ? 'unavailable' : afterStart}`,
    );
    const beforeSend = await readMountedState(conversationId);
    check(
      `${prefix}: that conversation had no admission, receipt or turn before its first message`,
      beforeSend !== null
        && beforeSend.admissions === 0
        && beforeSend.receipts.length === 0
        && beforeSend.turns.length === 0,
      beforeSend === null ? 'observation_unavailable' : `receipts=${beforeSend.receipts.length}`,
    );
    // The start answer is held against the row it is about: the created instant the answer replays and
    // the exact start key the row was admitted under. Neither value is printed; the key is reported only
    // as whether the row carries it.
    check(
      `${prefix}: the durable start row carries that answer's created instant and exactly that start key`,
      beforeSend !== null
        && beforeSend.createdAt === instantOf(startedAt)
        && beforeSend.startKey === FIRST_WRITER_START_KEY,
      beforeSend === null
        ? 'observation_unavailable'
        : `created=${beforeSend.createdAt === instantOf(startedAt)}`
          + ` startKey=${beforeSend.startKey === FIRST_WRITER_START_KEY}`,
    );
    if (beforeSend === null) return null;

    // ---- 2. that conversation's first message id, presented twice at once.
    const duplicateRace = await raceOnBothListeners('first message', (lane) =>
      lane.sendMessage({ conversationId, clientMessageId: FIRST_WRITER_MESSAGE, text: M1_TEXT }));
    const duplicateAnswers = duplicateRace.outcomes
      .filter((outcome) => outcome.status === 'fulfilled')
      .map((outcome) => outcome.value);
    check(
      `${prefix}: both equal first-message deliveries answer the one receipt and acceptance instant`,
      duplicateAnswers.length === 2
        && duplicateAnswers.every((answer) =>
          answer.status === 'accepted'
            && answer.clientMessageId === FIRST_WRITER_MESSAGE
            && UUID.test(answer.messageId ?? '')
            && answer.messageId === duplicateAnswers[0].messageId
            && answer.acceptedAt === duplicateAnswers[0].acceptedAt),
      `answers=${duplicateAnswers.length}`,
    );
    const receipt = duplicateAnswers[0] ?? null;
    if (receipt === null) return null;
    check(
      `${prefix}: each duplicate first message is its own declared 202 on its own listener`,
      duplicateRace.lanes.every((lane) => lane.records[0]?.operation === 'send' && lane.records[0]?.status === 202),
      duplicateRace.lanes.map((lane) => lane.records[0]?.status ?? 'none').join(','),
    );
    check(
      `${prefix}: each duplicate first message wire is the send route's own declared receipt answer`,
      duplicateRace.lanes.every((lane) => wireIsDeclared(lane.records[0], { status: CONTRACT_STATUS.send, code: null })),
      duplicateRace.lanes.map((lane) => lane.records[0]?.operation ?? 'none').join(','),
    );

    const challenge = await waitFor(`${prefix}: the first conversation's challenge`, async () => {
      const state = await client.getConversation({ conversationId });
      return state.challenge ?? null;
    });
    check(
      `${prefix}: the challenge is exposed while that first turn is held and unproved`,
      UUID.test(challenge.challengeId) && Number.isFinite(Date.parse(challenge.expiresAt ?? '')),
    );

    const attachedFirst = await awaitAttachment('the first conversation', conversationId);
    const firstReceipt = receiptFor(attachedFirst, FIRST_WRITER_MESSAGE);
    check(
      `${prefix}: the equal-M contention committed one admission, one receipt, its checkpoint and its turn`,
      attachedFirst.admissions === 1
        && attachedFirst.receipts.length === 1
        && attachedFirst.checkpoints.length === 1
        && attachedFirst.turns.length === 1
        && attachedFirst.turn?.clientMessageId === FIRST_WRITER_MESSAGE
        && firstReceipt?.messageId === receipt.messageId
        && firstReceipt?.acceptedAt === instantOf(receipt.acceptedAt)
        && (firstReceipt?.witness ?? '') !== ''
        && attachedFirst.checkpoints[0].checkpointId === firstReceipt?.checkpointId
        && attachedFirst.checkpoints[0].decisionId === firstReceipt?.decisionId,
      `admissions=${attachedFirst.admissions} receipts=${attachedFirst.receipts.length}`
        + ` turns=${attachedFirst.turns.length} checkpoints=${attachedFirst.checkpoints.length}`,
    );
    check(
      `${prefix}: that first turn is the one owned slot, with one fingerprint and nothing published`,
      attachedFirst.fingerprints === 1
        && attachedFirst.conversations === 1
        && attachedFirst.members.length === 2
        && attachedFirst.verdicts.length === 0
        && attachedFirst.completions.length === 0
        && attachedFirst.continuations.length === 0
        && transcriptCount(attachedFirst, 'assistant', 'model_reply') === 0,
      `fingerprints=${attachedFirst.fingerprints} members=${attachedFirst.members.length}`
        + ` replies=${transcriptCount(attachedFirst, 'assistant', 'model_reply')}`,
    );
    // Both equal-M answers are that exact conversation's one receipt, and the receipt of that C is the
    // one both of them answered: the row is read for this conversation alone, so an answer carrying
    // another C's identity could not match it.
    check(
      `${prefix}: both equal-M receipts are that exact conversation's one receipt and no other`,
      duplicateAnswers.length === 2
        && duplicateAnswers.every((answer) =>
          answer.conversationId === conversationId
            && answer.clientMessageId === FIRST_WRITER_MESSAGE
            && answer.messageId === firstReceipt?.messageId
            && answer.acceptedAt === firstReceipt?.acceptedAt)
        && attachedFirst.receipts.length === 1
        && firstReceipt?.state === 'accepted'
        && firstReceipt?.ordinal !== null,
      `answers=${duplicateAnswers.length} receipts=${attachedFirst.receipts.length}`
        + ` same=${duplicateAnswers.every((answer) => answer.messageId === firstReceipt?.messageId)}`,
    );

    // ---- 3. another first conversation of the same tenant: two distinct valid first messages race.
    const secondStartLane = createObservingFetch();
    const secondStartAnswer = await laneClient({ sdk, origin: APP_ORIGIN, lane: secondStartLane })
      .startConversation({ idempotencyKey: FIRST_WRITER_SECOND_START_KEY });
    const secondConversationId = secondStartAnswer.conversationId;
    check(
      `${prefix}: the second first conversation is its own canonical conversation`,
      secondStartLane.records.length === 1
        && secondStartLane.records[0].operation === 'start'
        && secondStartLane.records[0].status === 201
        && UUID.test(secondConversationId ?? '')
        && secondConversationId !== conversationId,
      `status=${secondStartLane.records[0]?.status ?? 'none'}`,
    );
    if (typeof secondConversationId !== 'string' || !UUID.test(secondConversationId)) return null;
    const refusalsBefore = await readIntakeRefusalCount('turn_pending');

    const distinctMessages = [FIRST_WRITER_RACE_A, FIRST_WRITER_RACE_B];
    const distinctRace = await raceOnBothListeners('distinct first message', (lane, index) =>
      lane.sendMessage({ conversationId: secondConversationId, clientMessageId: distinctMessages[index], text: M1_TEXT }));
    const acceptedIndex = distinctRace.outcomes.findIndex(
      (outcome) => outcome.status === 'fulfilled' && outcome.value.status === 'accepted',
    );
    const refusedIndex = distinctRace.outcomes.findIndex((outcome) => outcome.status === 'rejected');
    check(
      `${prefix}: exactly one of the two distinct first messages answers an ordinary accepted receipt`,
      acceptedIndex !== -1
        && refusedIndex !== -1
        && acceptedIndex !== refusedIndex
        && distinctRace.outcomes.filter((outcome) => outcome.status === 'fulfilled').length === 1,
      distinctRace.outcomes.map((outcome) => outcome.status).join(','),
    );
    if (acceptedIndex === -1 || refusedIndex === -1) return null;
    const winnerMessage = distinctMessages[acceptedIndex];
    const refusedMessage = distinctMessages[refusedIndex];
    const winnerReceipt = distinctRace.outcomes[acceptedIndex].value;
    const refused = distinctRace.outcomes[refusedIndex].reason;
    check(
      `${prefix}: the other distinct first message is refused the contract's typed 409 turn_pending`,
      refused?.name === 'ConversationsError' && refused?.status === 409 && refused?.code === 'turn_pending',
      refused === null ? 'no_refusal' : `${refused.name}:${refused.code}:${refused.status}`,
    );
    check(
      `${prefix}: the race answers one 202 and one 409, each an own send on its own listener`,
      distinctRace.lanes.filter((lane) => lane.records[0]?.status === 202).length === 1
        && distinctRace.lanes.filter((lane) => lane.records[0]?.status === 409).length === 1
        && distinctRace.lanes.every((lane) => lane.records[0]?.operation === 'send'),
      distinctRace.lanes.map((lane) => lane.records[0]?.status ?? 'none').join(','),
    );
    // The two wires are told apart by the send route's own contract and not by a status alone: one lane
    // answered the route's declared receipt, the other the declared refusal whose own code enum names
    // `turn_pending`. Either answer read against the other candidate would fail, so the pair cannot pass
    // as two of the same wire.
    check(
      `${prefix}: one racing wire is the send route's declared receipt and the other its declared 409`,
      wireIsDeclared(distinctRace.lanes[acceptedIndex].records[0], { status: CONTRACT_STATUS.send, code: null })
        && wireIsDeclared(distinctRace.lanes[refusedIndex].records[0], { status: CONTRACT_STATUS.send, code: 'turn_pending' })
        && !wireIsDeclared(distinctRace.lanes[refusedIndex].records[0], { status: CONTRACT_STATUS.send, code: null }),
      `accepted=${distinctRace.lanes[acceptedIndex].records[0]?.status ?? 'none'}`
        + ` refused=${distinctRace.lanes[refusedIndex].records[0]?.status ?? 'none'}`,
    );
    const refusedLane = distinctRace.lanes[refusedIndex];
    check(
      `${prefix}: the observed refusal is the contract's own 409 envelope for that request`,
      refusedLane.records[0]?.body?.error?.code === 'turn_pending'
        && typeof refused?.requestId === 'string'
        && refusedLane.records[0]?.body?.error?.requestId === refused.requestId
        && refusedLane.records[0]?.requestId === refused.requestId,
      `code=${refusedLane.records[0]?.body?.error?.code ?? 'none'}`,
    );

    const attachedSecond = await awaitAttachment('the second conversation', secondConversationId);
    const secondReceipt = receiptFor(attachedSecond, winnerMessage);
    const refusalsAfter = await readIntakeRefusalCount('turn_pending');
    check(
      `${prefix}: the refused first message is exactly one owned intake block of this company`,
      refusalsBefore === 0 && refusalsAfter === 1,
      `before=${refusalsBefore ?? 'unavailable'} after=${refusalsAfter ?? 'unavailable'}`,
    );
    check(
      `${prefix}: that conversation committed one receipt — the winner's own — its checkpoint and its turn`,
      attachedSecond.admissions === 1
        && attachedSecond.receipts.length === 1
        && attachedSecond.checkpoints.length === 1
        && attachedSecond.turns.length === 1
        && attachedSecond.turn?.clientMessageId === winnerMessage
        && winnerReceipt.conversationId === secondConversationId
        && winnerReceipt.clientMessageId === winnerMessage
        && secondReceipt?.messageId === winnerReceipt.messageId
        && secondReceipt?.acceptedAt === instantOf(winnerReceipt.acceptedAt)
        && (secondReceipt?.witness ?? '') !== '',
      `admissions=${attachedSecond.admissions} receipts=${attachedSecond.receipts.length}`
        + ` turns=${attachedSecond.turns.length}`,
    );
    check(
      `${prefix}: the refused message left no receipt, turn or fingerprint and nothing was published`,
      receiptFor(attachedSecond, refusedMessage) === null
        && attachedSecond.fingerprints === 2
        && attachedSecond.conversations === 2
        && attachedSecond.members.length === 2
        && attachedSecond.verdicts.length === 0
        && transcriptCount(attachedSecond, 'assistant', 'model_reply') === 0,
      `fingerprints=${attachedSecond.fingerprints} members=${attachedSecond.members.length}`,
    );

    // ---- 4. both listeners closed, an ordinary process restarted, every identity recovered.
    await closeMountedListener(`${prefix} second`, second);
    await closeMountedListener(`${prefix} first`, first);
    live.length = 0;
    const restarted = await startMountedListener({ prefix: `${prefix} restarted` });
    live.push(restarted);

    const recoveryLane = createObservingFetch();
    const recoveryClient = laneClient({ sdk, origin: APP_ORIGIN, lane: recoveryLane });
    const restartStart = await recoveryClient.startConversation({ idempotencyKey: FIRST_WRITER_START_KEY });
    check(
      `${prefix}: the same start key replays the same conversation and created instant`,
      restartStart.conversationId === conversationId && restartStart.createdAt === startedAt,
    );
    const restartReceipt = await recoveryClient.retryMessage({
      conversationId,
      clientMessageId: FIRST_WRITER_MESSAGE,
    });
    check(
      `${prefix}: the exact bodyless receipt retry answers the same message and acceptance instant`,
      restartReceipt.status === 'accepted'
        && restartReceipt.conversationId === conversationId
        && restartReceipt.clientMessageId === FIRST_WRITER_MESSAGE
        && restartReceipt.messageId === receipt.messageId
        && restartReceipt.acceptedAt === receipt.acceptedAt,
    );
    const secondStartReplay = await recoveryClient.startConversation({
      idempotencyKey: FIRST_WRITER_SECOND_START_KEY,
    });
    check(
      `${prefix}: the second start key replays the second conversation and its created instant`,
      secondStartReplay.conversationId === secondConversationId
        && secondStartReplay.createdAt === secondStartAnswer.createdAt,
    );
    const secondReceiptReplay = await recoveryClient.retryMessage({
      conversationId: secondConversationId,
      clientMessageId: winnerMessage,
    });
    check(
      `${prefix}: its bodyless receipt retry answers that winner's own message and instant`,
      secondReceiptReplay.status === 'accepted'
        && secondReceiptReplay.conversationId === secondConversationId
        && secondReceiptReplay.clientMessageId === winnerMessage
        && secondReceiptReplay.messageId === winnerReceipt.messageId
        && secondReceiptReplay.acceptedAt === winnerReceipt.acceptedAt,
    );
    check(
      `${prefix}: each recovery is its own request and each receipt retry travelled bodyless`,
      recoveryLane.records.length === 4
        && recoveryLane.records.filter((record) => record.operation === 'send_retry').length === 2
        && recoveryLane.records.filter((record) => record.operation === 'start').length === 2
        && recoveryLane.records
          .filter((record) => record.operation === 'send_retry')
          .every((record) => record.bodyless === true)
        && recoveryLane.records.every((record) => (record.requestId ?? '') !== '')
        && new Set(recoveryLane.records.map((record) => record.requestId)).size === 4,
      `requests=${recoveryLane.records.map((record) => record.operation).join(',')}`,
    );

    const recoveredFirst = await readMountedState(conversationId);
    const recoveredSecond = await readMountedState(secondConversationId);
    check(
      `${prefix}: the restart finds each committed receipt, witness, checkpoint and slot unchanged`,
      recoveredFirst !== null
        && recoveredSecond !== null
        && JSON.stringify(receiptIdentities(recoveredFirst)) === JSON.stringify(receiptIdentities(attachedFirst))
        && JSON.stringify(checkpointIdentities(recoveredFirst)) === JSON.stringify(checkpointIdentities(attachedFirst))
        && recoveredFirst.turn?.clientMessageId === FIRST_WRITER_MESSAGE
        && recoveredFirst.turn?.reservedAt === attachedFirst.turn?.reservedAt
        && JSON.stringify(receiptIdentities(recoveredSecond)) === JSON.stringify(receiptIdentities(attachedSecond))
        && JSON.stringify(checkpointIdentities(recoveredSecond)) === JSON.stringify(checkpointIdentities(attachedSecond))
        && recoveredSecond.turn?.clientMessageId === winnerMessage
        && recoveredSecond.turn?.reservedAt === attachedSecond.turn?.reservedAt,
      recoveredFirst === null || recoveredSecond === null ? 'observation_unavailable' : 'identity_mismatch',
    );
    check(
      `${prefix}: each held first turn still holds its one issued prompt and published nothing`,
      [recoveredFirst, recoveredSecond].every((state) =>
        state !== null
          && state.admissions === 1
          && state.receipts.length === 1
          && state.turns.length === 1
          && state.members.length === 2
          && transcriptCount(state, 'customer', 'receipt_linked_inbound') === 1
          && transcriptCount(state, 'assistant', 'issued_prompt') === 1
          && transcriptCount(state, 'assistant', 'model_reply') === 0
          && state.verdicts.length === 0
          && state.completions.length === 0),
      `turns=${recoveredFirst?.turns.length ?? 'unavailable'}/${recoveredSecond?.turns.length ?? 'unavailable'}`,
    );
    check(
      `${prefix}: the tenant holds exactly the two conversations and two fingerprints this lane wrote`,
      recoveredFirst?.conversations === 2
        && recoveredFirst?.fingerprints === 2
        && recoveredSecond?.conversations === 2
        && recoveredSecond?.fingerprints === 2,
      `conversations=${recoveredFirst?.conversations ?? 'unavailable'}`
        + ` fingerprints=${recoveredFirst?.fingerprints ?? 'unavailable'}`,
    );

    const ledger = await readProviderLedgerCounts();
    check(
      `${prefix}: the provider realized one issuance effect per conversation and entered no proof check`,
      ledger !== null
        && ledger.issuanceInvocations === 2
        && ledger.issuanceAcceptances === 2
        && ledger.issuanceKeys === 2
        && ledger.proofInvocations === 0
        && ledger.proofCorrelations === 0
        && ledger.results === 0
        && ledger.matchedResults === 0,
      ledger === null
        ? 'unavailable'
        : `issuance=${ledger.issuanceInvocations} proof=${ledger.proofInvocations} results=${ledger.results}`,
    );
    if (recoveredFirst === null || recoveredSecond === null) return null;

    const summary = {
      label: 'conversations-mounted-first-writer',
      conversations: [digest(conversationId), digest(secondConversationId)],
      statuses: { start: [201, 201], firstMessage: [202, 202], distinctFirst: [202, 409] },
      counts: {
        conversations: recoveredFirst.conversations,
        admissions: [recoveredFirst.admissions, recoveredSecond.admissions],
        receipts: [recoveredFirst.receipts.length, recoveredSecond.receipts.length],
        turns: [recoveredFirst.turns.length, recoveredSecond.turns.length],
        members: [recoveredFirst.members.length, recoveredSecond.members.length],
        modelReplies: [
          transcriptCount(recoveredFirst, 'assistant', 'model_reply'),
          transcriptCount(recoveredSecond, 'assistant', 'model_reply'),
        ],
        fingerprints: recoveredFirst.fingerprints,
        turnPending: refusalsAfter,
      },
      provider: ledger,
      listeners: { first: APP_PORT, second: SECOND_APP_PORT },
    };
    const path = writeMountedObservationFile('mounted-first-writer-observation.json', summary);
    console.log(
      path === null
        ? `observation mounted-first-writer conversations=${summary.counts.conversations}`
          + ` turns=${summary.counts.turns.join(',')}`
        : `observation mounted-first-writer written=true digest=${digest(readFileSync(path, 'utf8'))}`,
    );
    reportMountedLaneRemaining(
      prefix,
      'every lane ends at a held first turn: no proof is sent, nothing is published and nothing is '
        + 'released, so a publication, a final reply and a checkpoint rollback stay owed here. Two '
        + 'distinct start keys racing for one new conversation, unequal first messages racing where a '
        + 'committed predecessor already holds the turn, a process killed inside the intake transaction '
        + 'and a lost final reply are not run either. What the barrier measures is one local '
        + 'checkpoint ahead of native Fetch: both prepared calls reached it, both were released by '
        + 'the last arrival and each then received its own real answer from its own listener — no '
        + 'simultaneous socket arrival and no interleaving inside the database transactions, which '
        + 'this lane reads back from the committed rows instead.',
    );
    return summary;
  } finally {
    await closeLive();
  }
}

// -------------------------------------------------------------- the mounted page-append lane

/**
 * The `CaseMessage` reply link of every guarded reply of one conversation, scoped to its own case.
 *
 * `readMountedState` carries the committed membership but not the stored reply target, so this is the
 * one further read the append boundary needs: for each `model_reply` member of this conversation, the
 * receipt of the turn it answers — that receipt's client message id and admitted message id — and the
 * id its own `inReplyToMessageId` names. The join is scoped by this company, by this conversation's
 * case and by the visibility row of that same member, so no reply of another case can be read as one
 * of these. Identifiers leave this function only as values this driver compares and never as a line.
 */
async function readMountedReplyTargets(conversationId) {
  const client = new PrismaClient({ datasourceUrl: pair().application.url });
  try {
    const rows = await client.$queryRawUnsafe(
      `SELECT receipt."clientMessageId"::text AS client_message_id,
              receipt."messageId"::text AS inbound_message_id,
              reply."messageId"::text AS reply_message_id,
              COALESCE(reply."inReplyToMessageId"::text, '') AS reply_to
         FROM "CaseMessage" reply
         JOIN "Conversation" c
           ON c."companyId" = reply."companyId" AND c."caseId" = reply."caseId"
         JOIN "ConversationMessageVisibility" v
           ON v."companyId" = reply."companyId" AND v."messageId" = reply."messageId"
          AND v."conversationId" = c."conversationId"
          AND v."role" = 'assistant' AND v."provenance" = 'model_reply'
         JOIN "ConversationReceipt" receipt
           ON receipt."companyId" = c."companyId" AND receipt."conversationId" = c."conversationId"
          AND receipt."messageId" = reply."inReplyToMessageId"
        WHERE c."companyId" = $1::uuid AND c."conversationId" = $2::uuid
        ORDER BY v."sequence" ASC`,
      COMPANY_ID,
      conversationId,
    );
    return rows.map((row) => ({
      clientMessageId: row.client_message_id,
      inboundMessageId: row.inbound_message_id,
      replyMessageId: row.reply_message_id,
      replyTo: row.reply_to ?? '',
    }));
  } catch {
    return null;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * The one scoped proof binding of this conversation's first message, read on this driver's own
 * connection.
 *
 * `readMountedState` carries the proof scope count, not the identity of the scope behind it, so this
 * is the one further read the append boundary needs to hold that binding rather than its cardinality:
 * the `ConversationProofScope` row itself — its verification identity, its immutable provider issue
 * key, the admitted client message it was bound to and the public challenge alias — joined to exactly
 * the `Conversation` of this company, this conversation and its own attached case, so no scope of
 * another case can be read as one of these. Identifiers leave this function only as values this
 * driver compares and never as a line.
 */
async function readMountedProofBinding(conversationId, clientMessageId) {
  const client = new PrismaClient({ datasourceUrl: pair().application.url });
  try {
    const rows = await client.$queryRawUnsafe(
      `SELECT scope."verificationId"::text AS verification_id,
              scope."issueKey"::text AS issue_key,
              scope."clientMessageId"::text AS client_message_id,
              scope."challengeAlias"::text AS challenge_alias
         FROM "ConversationProofScope" scope
         JOIN "Conversation" c
           ON c."companyId" = scope."companyId" AND c."conversationId" = scope."conversationId"
          AND c."caseId" = scope."caseId"
        WHERE c."companyId" = $1::uuid AND c."conversationId" = $2::uuid
          AND scope."clientMessageId" = $3::uuid`,
      COMPANY_ID,
      conversationId,
      clientMessageId,
    );
    return rows.map((row) => ({
      verificationId: row.verification_id,
      issueKey: row.issue_key,
      clientMessageId: row.client_message_id,
      challengeAlias: row.challenge_alias,
    }));
  } catch {
    return null;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * One bounded walk from a continuation this surface issued, as the members and roles it delivered.
 *
 * The token is followed only while the surface keeps issuing one, so a page that answers a token it
 * already answered cannot make this loop run forever: `maxSteps` is a bound of this lane, and an end
 * that is not `null` is reported as not ended rather than as a finished walk. Every continued page is
 * held to two facts about the request that carried it: its exact prepared target bytes, computed here
 * with the independent formatter, and the bound size of one it inherits from the size-one first page
 * it continues. `null` — a missing target or a page of another size — is counted, never thrown, so the
 * caller states the whole claim in one check.
 */
async function walkMountedPage({ client, lane, conversationId, token, maxSteps = 8 }) {
  const members = [];
  let cursor = token;
  let steps = 0;
  let targetMismatches = 0;
  let boundMismatches = 0;
  while (typeof cursor === 'string' && steps < maxSteps) {
    const before = lane.records.length;
    const page = await client.listMessages({ conversationId, cursor });
    const expected = `${APP_ORIGIN}${BASE_PATH}/${conversationId}/messages?cursor=${formatQueryComponent(cursor)}`;
    if (lane.records[before]?.target !== expected) targetMismatches += 1;
    if (page.messages.length !== 1) boundMismatches += 1;
    members.push(...page.messages.map((message) => ({ messageId: message.messageId, role: message.role })));
    cursor = page.nextCursor;
    steps += 1;
  }
  return { members, steps, targetMismatches, boundMismatches, ended: cursor === null };
}

/**
 * `--mounted-page-append`: the ordinary append boundary of one verified transcript.
 *
 * What this lane exercises, in order: one authorized start and one predetermined factual message,
 * admitted with its own receipt, and the challenge that turn issued read from the State; one ordinary
 * proof of it, and the three members read back as one snapshot — the receipt's own inbound the
 * admission committed, the prompt the issuance committed and the guarded reply the completion
 * published — with the slot released, one scope, one verified verdict, one completed completion and
 * the released turn; the provider's own ledger counted before that proof and immediately after it, so
 * exactly one proof entry and one realized `matched` result are attributed to that one submission;
 * the size-one first page of that order, whose one member is the first durable identity and whose
 * continuation is a token this surface really issued, walked once from that token as a baseline; one
 * distinct follow-up message on the same, now verified conversation, whose committed inbound and
 * guarded reply are awaited as the two rows appended after the original three, with its receipt
 * compared against the answer's own client message id, server message id and accepted instant, the
 * admitted count held at exactly two, the durable visibility counter at exactly five, the original
 * three members held as whole rows — identity, role and provenance — and the first turn's one
 * identity-verified audit row, one scope, one verdict, one completion and its exact continuation row
 * compared with the settled read, together with the exact scoped proof binding of that first message,
 * read as one tuple on the settled checkpoint, on the committed append and after both walks; the
 * stored reply target of both turns, read on this driver's own connection, each answering the
 * receipt-linked inbound it belongs to; the token issued before the append resumed after that commit
 * and read to its null end, which has to answer exactly the suffix and the roles the baseline walk
 * collected and no appended member; a new first page with a genuine fresh cursor walk, which have to
 * deliver the whole appended order in the order the committed rows hold; and one scoped read after
 * both walks, which has to hold the ordered members, the receipt identities, the one proof scope with
 * its verdict, the completion, the continuation, the empty turn slot and the durable admission and
 * visibility counters at exactly what the committed append left them — two and five, the same values
 * that snapshot holds — while the guard's own decision and fingerprint rows stay outside that claim
 * because no read of this lane may move them. A final scoped read states that this case held zero
 * handoff records at that checkpoint and that its measured audits hold exactly one identity_verified
 * at the settled count with no handoff_started or handoff_completed among them.
 *
 * Every request is an ordinary authorized one of the installed SDK over one observing Fetch, and every
 * answer is held against the response its own operation declares in the installed artifact. Nothing
 * here drops an answer, stops a process, controls a provider deadline, races two commits or presents a
 * malformed, foreign or stale cursor: the append it walks is the ordinary sequential one of two turns
 * whose first is settled before the second is sent. A paused, nonselected or retired cursor is
 * excluded from this lane — it is not work this lane authorizes: no manipulated continuation is
 * presented and no answer for one is claimed.
 */
async function runMountedPageAppendLane({ sdk }) {
  const prefix = 'mounted page append';
  await prepareMountedLane({ prefix, lanePair: SELECTED_PAIR });

  const live = [];
  const closeLive = async () => {
    for (const listener of live) {
      await stopProcess(listener.state);
      untrackApplication(listener.state);
    }
  };

  try {
    const listener = await startMountedListener({ prefix });
    live.push(listener);

    const lane = createObservingFetch();
    const client = laneClient({ sdk, origin: APP_ORIGIN, lane });

    // ---- the ordinary start, the one factual request and its own receipt.
    const start = await client.startConversation({ idempotencyKey: PAGE_APPEND_START_KEY });
    const conversationId = start.conversationId;
    check(
      `${prefix}: the SDK start names a canonical conversation`,
      typeof conversationId === 'string' && UUID.test(conversationId),
    );
    if (typeof conversationId !== 'string' || !UUID.test(conversationId)) return null;

    const first = await client.sendMessage({
      conversationId,
      clientMessageId: PAGE_APPEND_MESSAGE,
      text: M1_TEXT,
    });
    check(
      `${prefix}: the initial message is admitted with a server message of its own`,
      first.status === 'accepted'
        && first.conversationId === conversationId
        && first.clientMessageId === PAGE_APPEND_MESSAGE
        && UUID.test(first.messageId ?? '')
        && Number.isFinite(Date.parse(first.acceptedAt ?? '')),
      `status=${lane.records.at(-1)?.status ?? 'none'}`,
    );

    const challenge = await waitFor(`${prefix}: the held challenge`, async () => {
      const state = await client.getConversation({ conversationId });
      return state.challenge ?? null;
    });
    const held = await waitFor(`${prefix}: the held turn and its issued prompt`, async () => {
      const state = await readMountedState(conversationId);
      return state !== null && state.turns.length === 1 && state.members.length === 2 ? state : null;
    });
    check(
      `${prefix}: the held turn is the admitted message with no scope or verdict yet`,
      held.turns.length === 1
        && held.turn?.clientMessageId === PAGE_APPEND_MESSAGE
        && held.admissions === 1
        && held.proofScopes === 0
        && held.verdicts.length === 0
        && held.members.length === 2,
      `turns=${held.turns.length} scopes=${held.proofScopes} members=${held.members.length}`,
    );

    const ledgerBeforeProof = await readProviderLedgerCounts();
    const proof = await client.submitVerification({
      conversationId,
      challengeId: challenge.challengeId,
      submissionId: PAGE_APPEND_SUBMISSION,
      code: VERIFICATION_CODE,
    });
    check(`${prefix}: the ordinary proof answers a verified outcome`, proof.outcome === 'verified', proof.outcome);

    // ---- the three independently committed members and the released slot. Each was written by its own
    // step — the admission, the issuance and the completion — and this one snapshot is taken only once
    // all three are committed and the slot is free.
    const settled = await waitFor(`${prefix}: the three committed members and the released slot`, async () => {
      const state = await readMountedState(conversationId);
      return state !== null
        && state.memberRows.length === 3
        && state.turns.length === 0
        && transcriptCount(state, 'assistant', 'model_reply') === 1
        ? state
        : null;
    });
    const originalRows = settled.memberRows;
    check(
      `${prefix}: the settled order is the receipt's inbound, the issued prompt and the guarded reply`,
      originalRows.length === 3
        && originalRows[0].messageId === first.messageId
        && originalRows[0].role === 'customer'
        && originalRows[0].provenance === 'receipt_linked_inbound'
        && originalRows[1].role === 'assistant'
        && originalRows[1].provenance === 'issued_prompt'
        && originalRows[2].role === 'assistant'
        && originalRows[2].provenance === 'model_reply'
        && new Set(originalRows.map((row) => row.messageId)).size === 3,
      `members=${originalRows.length}`,
    );
    const firstReceipt = receiptFor(settled, PAGE_APPEND_MESSAGE);
    check(
      `${prefix}: the ordinary receipt stands accepted under the answer's own identity and instant`,
      firstReceipt?.state === 'accepted'
        && firstReceipt.messageId === first.messageId
        && firstReceipt.acceptedAt === instantOf(first.acceptedAt),
      firstReceipt === null ? 'no_receipt' : `state=${firstReceipt.state}`,
    );
    check(
      `${prefix}: the completion left one scope, one verified verdict, one completion and no held slot`,
      settled.proofScopes === 1
        && settled.verdicts.length === 1
        && settled.verdicts[0].result === 'verified'
        && settled.completions.length === 1
        && settled.completions[0].state === 'completed'
        && settled.continuations.length === 1
        && settled.turns.length === 0,
      `scopes=${settled.proofScopes} verdicts=${settled.verdicts.length} turns=${settled.turns.length}`,
    );
    // ---- the exact scoped proof binding as the settled checkpoint holds it, before any page of this
    // lane is read: the two later reads of the same line are compared with this one.
    const bindingSettled = await readMountedProofBinding(conversationId, PAGE_APPEND_MESSAGE);
    const ledgerAfterProof = await readProviderLedgerCounts();
    check(
      `${prefix}: the proof entered the provider once, its issuance was entered once and realized one matched result under one issue key`,
      ledgerBeforeProof !== null
        && ledgerAfterProof !== null
        && ledgerBeforeProof.proofInvocations === 0
        && ledgerBeforeProof.results === 0
        && ledgerAfterProof.proofInvocations === 1
        && ledgerAfterProof.results === 1
        && ledgerAfterProof.matchedResults === 1
        && ledgerAfterProof.proofCorrelations === 1
        && ledgerAfterProof.issuanceInvocations === 1
        && ledgerAfterProof.issuanceAcceptances === 1
        && ledgerAfterProof.issuanceKeys === 1,
      ledgerAfterProof === null
        ? 'unavailable'
        : `proof=${ledgerAfterProof.proofInvocations} results=${ledgerAfterProof.results}`
          + ` issued=${ledgerAfterProof.issuanceInvocations} matched=${ledgerAfterProof.matchedResults}`
          + ` keys=${ledgerAfterProof.issuanceKeys}`,
    );

    // ---- the size-one first page of the settled order, and the continuation it really issues.
    const firstPage = await client.listMessages({ conversationId, limit: 1 });
    check(
      `${prefix}: the size-one first page delivers exactly the first durable member`,
      firstPage.messages.length === 1
        && firstPage.messages[0].messageId === originalRows[0].messageId
        && firstPage.messages[0].role === originalRows[0].role,
      `messages=${firstPage.messages.length}`,
    );
    const token = firstPage.nextCursor;
    check(
      `${prefix}: the size-one first page issues one real continuation`,
      typeof token === 'string' && token !== '',
      `nextCursor=${token === null ? 'null' : 'issued'}`,
    );
    if (typeof token !== 'string' || token === '') return null;

    // ---- the baseline walk. It is also the read the later resume is compared with, so this lane can
    // state that the baseline left the token and the rows exactly as it found them.
    const baseline = await walkMountedPage({ client, lane, conversationId, token });
    check(
      `${prefix}: the baseline walk delivers the original suffix in order and reaches its null end`,
      baseline.ended
        && baseline.members.length === 2
        && JSON.stringify(baseline.members)
          === JSON.stringify(originalRows.slice(1).map(({ messageId, role }) => ({ messageId, role })))
        && baseline.targetMismatches === 0
        && baseline.boundMismatches === 0,
      `members=${baseline.members.length} steps=${baseline.steps} targets=${baseline.targetMismatches}`,
    );

    const effectsBeforeFollowUp = await readCaseBookingCounts(conversationId);
    const pagesBeforeFollowUp = lane.records.filter((record) => record.operation === 'read_messages').length;

    // ---- the distinct follow-up on the same, now verified conversation: no challenge is issued, so no
    // second proof is presented and the two rows this turn writes are all this commit adds.
    const followUp = await client.sendMessage({
      conversationId,
      clientMessageId: PAGE_APPEND_FOLLOW_UP,
      text: M1_TEXT,
    });
    check(
      `${prefix}: the follow-up is a distinct admitted message of the same verified conversation`,
      followUp.status === 'accepted'
        && followUp.conversationId === conversationId
        && followUp.clientMessageId === PAGE_APPEND_FOLLOW_UP
        && UUID.test(followUp.messageId ?? '')
        && followUp.messageId !== first.messageId,
      `status=${followUp.status ?? 'none'}`,
    );

    const appended = await waitFor(`${prefix}: the committed follow-up pair and the released slot`, async () => {
      const state = await readMountedState(conversationId);
      return state !== null
        && state.memberRows.length === 5
        && state.turns.length === 0
        && transcriptCount(state, 'assistant', 'model_reply') === 2
        ? state
        : null;
    });
    const appendedReceipt = receiptFor(appended, PAGE_APPEND_FOLLOW_UP);

    // ---- the new receipt, against the scoped rows of this conversation and the answer's own instant.
    check(
      `${prefix}: the follow-up's committed receipt is the answer's own identity and accepted instant`,
      appended.receipts.length === settled.receipts.length + 1
        && appended.admissions === 2
        && appended.visibility === 5
        && appended.admissions === settled.admissions + 1
        && appended.conversations === settled.conversations
        && appendedReceipt?.state === 'accepted'
        && appendedReceipt.messageId === followUp.messageId
        && appendedReceipt.acceptedAt === instantOf(followUp.acceptedAt)
        && (appendedReceipt.witness ?? '') !== ''
        && (appendedReceipt.checkpointId ?? '') !== '',
      appendedReceipt === null
        ? 'no_receipt'
        : `receipts=${appended.receipts.length} admissions=${appended.admissions}`
          + ` visibility=${appended.visibility}`,
    );
    check(
      `${prefix}: the original three members stay the exact ordered prefix of the appended order`,
      appended.memberRows.length === 5
        && JSON.stringify(appended.memberRows.slice(0, 3)) === JSON.stringify(originalRows)
        && appended.memberRows[3].messageId === appendedReceipt?.messageId
        && appended.memberRows[3].role === 'customer'
        && appended.memberRows[3].provenance === 'receipt_linked_inbound'
        && appended.memberRows[4].role === 'assistant'
        && appended.memberRows[4].provenance === 'model_reply'
        && appended.memberRows[4].messageId !== appendedReceipt?.messageId,
      `members=${appended.memberRows.length} replies=${transcriptCount(appended, 'assistant', 'model_reply')}`,
    );
    check(
      `${prefix}: the append left the settled scope count, verdicts, completions, continuations and receipt identity of the first turn as they were`,
      appended.proofScopes === settled.proofScopes
        && JSON.stringify(appended.verdicts) === JSON.stringify(settled.verdicts)
        && JSON.stringify(appended.completions) === JSON.stringify(settled.completions)
        && JSON.stringify(appended.continuations) === JSON.stringify(settled.continuations)
        && receiptFor(appended, PAGE_APPEND_MESSAGE)?.messageId === first.messageId
        && receiptFor(appended, PAGE_APPEND_MESSAGE)?.acceptedAt === instantOf(first.acceptedAt)
        && appended.turns.length === 0,
      `scopes=${appended.proofScopes} verdicts=${appended.verdicts.length}`
        + ` continuations=${appended.continuations.length} turns=${appended.turns.length}`,
    );
    // ---- the same exact scoped binding, read again on the committed append: same line, same tuple.
    const bindingAppended = await readMountedProofBinding(conversationId, PAGE_APPEND_MESSAGE);

    // ---- both turns' stored reply links, on this driver's own connection.
    const replyTargets = await readMountedReplyTargets(conversationId);
    check(
      `${prefix}: both guarded replies answer the receipt-linked inbound of their own turn`,
      replyTargets !== null
        && replyTargets.length === 2
        && replyTargets.every((row) => row.replyTo === row.inboundMessageId)
        && replyTargets[0].clientMessageId === PAGE_APPEND_MESSAGE
        && replyTargets[0].inboundMessageId === first.messageId
        && replyTargets[0].replyMessageId === originalRows[2].messageId
        && replyTargets[1].clientMessageId === PAGE_APPEND_FOLLOW_UP
        && replyTargets[1].inboundMessageId === appendedReceipt?.messageId
        && replyTargets[1].replyMessageId === appended.memberRows[4].messageId,
      replyTargets === null ? 'unreadable' : `replies=${replyTargets.length}`,
    );

    // ---- the exact token issued before that commit, resumed after it and read to its null end.
    const resumed = await walkMountedPage({ client, lane, conversationId, token });
    check(
      `${prefix}: the old continuation answers exactly its original suffix and then null`,
      resumed.ended
        && resumed.members.length === baseline.members.length
        && JSON.stringify(resumed.members) === JSON.stringify(baseline.members)
        && resumed.steps === baseline.steps
        && resumed.targetMismatches === 0
        && resumed.boundMismatches === 0,
      `members=${resumed.members.length} steps=${resumed.steps} targets=${resumed.targetMismatches}`,
    );

    // ---- a new first page and a genuine fresh walk: the whole appended order, in committed order.
    const freshFirstPage = await client.listMessages({ conversationId, limit: 1 });
    const fresh = await walkMountedPage({ client, lane, conversationId, token: freshFirstPage.nextCursor });
    const delivered = [
      ...freshFirstPage.messages.map((message) => ({ messageId: message.messageId, role: message.role })),
      ...fresh.members,
    ];
    check(
      `${prefix}: a new first page and a fresh walk deliver exactly the fresh complete order`,
      freshFirstPage.messages.length === 1
        && fresh.ended
        && fresh.targetMismatches === 0
        && fresh.boundMismatches === 0
        && JSON.stringify(delivered)
          === JSON.stringify(appended.memberRows.map(({ messageId, role }) => ({ messageId, role }))),
      `delivered=${delivered.length} members=${appended.memberRows.length}`,
    );
    check(
      `${prefix}: the page requests of this lane are the ones each walk made`,
      lane.records.filter((record) => record.operation === 'read_messages').length
        === pagesBeforeFollowUp + resumed.steps + 1 + fresh.steps,
      `pages=${lane.records.filter((record) => record.operation === 'read_messages').length}`,
    );

    // ---- one scoped read after both walks: the committed append is exactly what they found. The
    // read is the same bounded snapshot the append was awaited at, held against it in every fact a
    // page read may not move — the ordered members with their roles and provenance, the receipt
    // identities, the durable admission and visibility sequence counters, the one proof scope with
    // its verdict, the completion, the continuation and the empty slot. Those two counters are this
    // conversation's committed admission and visibility sequence counters, not HTTP request budget
    // usage: how many requests a walk spends is a separate count this comparison does not read. The
    // guard's own decision and fingerprint rows are read records no page of this lane may write.
    const stable = await readMountedState(conversationId);
    check(
      `${prefix}: both cursor walks left the committed append, its counters and its receipts exactly as they were`,
      stable !== null
        && JSON.stringify(stable.memberRows) === JSON.stringify(appended.memberRows)
        && JSON.stringify(receiptIdentities(stable)) === JSON.stringify(receiptIdentities(appended))
        && stable.admissions === 2
        && stable.visibility === 5
        && stable.admissions === appended.admissions
        && stable.visibility === appended.visibility
        && stable.proofScopes === appended.proofScopes
        && JSON.stringify(stable.verdicts) === JSON.stringify(appended.verdicts)
        && JSON.stringify(stable.completions) === JSON.stringify(appended.completions)
        && JSON.stringify(stable.continuations) === JSON.stringify(appended.continuations)
        && stable.turns.length === 0
        && stable.turn === null,
      stable === null
        ? 'unreadable'
        : `members=${stable.memberRows.length} receipts=${stable.receipts.length}`
          + ` admissions=${stable.admissions} visibility=${stable.visibility}`
          + ` verdicts=${stable.verdicts.length} turns=${stable.turns.length}`,
    );

    // ---- and the same exact scoped binding once more, so the one line of this conversation is held
    // by identity and not only by count: settled, appended and after both walks are one tuple.
    const bindingStable = await readMountedProofBinding(conversationId, PAGE_APPEND_MESSAGE);
    check(
      `${prefix}: the one scoped proof binding of the first message is the same tuple before the append and after both walks`,
      bindingSettled !== null
        && bindingAppended !== null
        && bindingStable !== null
        && bindingSettled.length === 1
        && bindingAppended.length === 1
        && bindingStable.length === 1
        && JSON.stringify(bindingAppended) === JSON.stringify(bindingSettled)
        && JSON.stringify(bindingStable) === JSON.stringify(bindingSettled),
      bindingSettled === null || bindingAppended === null || bindingStable === null
        ? 'unreadable'
        : `scopes=${bindingSettled.length}/${bindingAppended.length}/${bindingStable.length}`
          + ` same=${JSON.stringify(bindingAppended) === JSON.stringify(bindingSettled)
            && JSON.stringify(bindingStable) === JSON.stringify(bindingSettled)}`,
    );

    // ---- the provider's own ledger and the case's effects, after the append and both walks.
    const ledgerAfter = await readProviderLedgerCounts();
    check(
      `${prefix}: the follow-up and the walks added no provider entry and changed no realized count`,
      ledgerAfter !== null
        && ledgerAfterProof !== null
        && ledgerAfter.proofInvocations === ledgerAfterProof.proofInvocations
        && ledgerAfter.results === ledgerAfterProof.results
        && ledgerAfter.matchedResults === ledgerAfterProof.matchedResults
        && ledgerAfter.proofCorrelations === ledgerAfterProof.proofCorrelations
        && ledgerAfter.issuanceInvocations === ledgerAfterProof.issuanceInvocations
        && ledgerAfter.issuanceAcceptances === 1
        && ledgerAfter.issuanceKeys === 1,
      ledgerAfter === null ? 'unavailable' : `proof=${ledgerAfter.proofInvocations} results=${ledgerAfter.results}`,
    );
    const effects = await readCaseBookingCounts(conversationId);
    check(
      `${prefix}: the case's own booking proposal and operation counts are zero, before the append and after it`,
      effectsBeforeFollowUp !== null
        && effects !== null
        && effectsBeforeFollowUp.proposals === 0
        && effectsBeforeFollowUp.operations === 0
        && effects.proposals === 0
        && effects.operations === 0,
      effects === null ? 'unreadable' : `proposals=${effects.proposals} operations=${effects.operations}`,
    );
    const observation = await readObservation(conversationId);
    check(
      `${prefix}: at this final checkpoint the case carries zero handoff records and no pending turn`,
      observation !== null && observation.handoffs === 0 && observation.pendingTurns === 0,
      observation === null ? 'unreadable' : `handoffs=${observation.handoffs} turns=${observation.pendingTurns}`,
    );
    check(
      `${prefix}: the measured case audits hold exactly one identity_verified at its settled count and no handoff_started or handoff_completed`,
      [appended, stable].every((state) => state !== null
        && auditKindCount(state, 'identity_verified') === 1
        && auditKindCount(state, 'identity_verified') === auditKindCount(settled, 'identity_verified')
        && (state.audits ?? []).every((row) => row.kind !== 'handoff_started' && row.kind !== 'handoff_completed')),
      `identity=${auditKindCount(appended, 'identity_verified')}/${auditKindCount(stable, 'identity_verified')}`
        + ` kinds=${(appended?.audits ?? []).length}/${(stable?.audits ?? []).length}`,
    );
    checkSdkLaneContract(`${prefix} SDK walk`, lane.records);
    const booking = checkNoBookingWrite(prefix, 'the ordinary lane realized no booking write');

    const summary = {
      label: 'conversations-mounted-page-append',
      conversation: digest(conversationId),
      digests: {
        membersBefore: digest(originalRows.map((row) => row.messageId).join(',')),
        membersAfter: digest(appended.memberRows.map((row) => row.messageId).join(',')),
        continuation: digest(token),
      },
      statuses: { start: 201, send: 202, proof: 200, page: 200, followUp: 202 },
      counts: {
        membersBefore: originalRows.length,
        membersAfter: appended.memberRows.length,
        admissions: appended.admissions,
        receipts: appended.receipts.length,
        turns: appended.turns.length,
        proofScopes: appended.proofScopes,
        verdicts: appended.verdicts.length,
        completions: appended.completions.length,
        modelReplies: transcriptCount(appended, 'assistant', 'model_reply'),
        pages: lane.records.filter((record) => record.operation === 'read_messages').length,
        baselineSteps: baseline.steps,
        resumedSteps: resumed.steps,
        freshSteps: fresh.steps,
        resumedMembers: resumed.members.length,
        freshMembers: delivered.length,
        proposals: effects?.proposals ?? null,
        operations: effects?.operations ?? null,
        handoffs: observation?.handoffs ?? null,
        replyTargets: replyTargets?.length ?? null,
      },
      provider: ledgerAfter,
      effects: { bookingLedger: booking.observed },
      unproven: 'excluded from this lane, and not outcomes it authorizes: a race, an outage, fault control, '
        + 'a malformed, foreign, stale, paused or nonselected cursor, a cursor presented after retirement, '
        + 'late attachment, a provider deadline and any retry raced against a delayed original. What it '
        + 'measures is the ordinary sequential append of two turns.',
    };
    const observationFile = failed === 0
      ? writeMountedObservationFileExclusive('mounted-page-append-observation.json', summary)
      : { observed: 'skipped', path: null };
    console.log(
      failed !== 0
        ? `observation mounted-page-append written=false contributing_checks_failed=${failed}`
        : observationFile.observed === 'prior_artifact'
          ? 'observation mounted-page-append written=false reason=a prior artifact holds that path'
          : observationFile.path === null
            ? `observation mounted-page-append members=${summary.counts.membersBefore}+`
              + `${summary.counts.membersAfter - summary.counts.membersBefore}`
              + ` receipts=${summary.counts.receipts} replies=${summary.counts.modelReplies}`
              + ` verdicts=${summary.counts.verdicts} completions=${summary.counts.completions}`
              + ` turns=${summary.counts.turns} proposals=${summary.counts.proposals}`
              + ` operations=${summary.counts.operations} handoffs=${summary.counts.handoffs}`
              + ` provider_proof=${ledgerAfter?.proofInvocations ?? 'unavailable'}`
              + ` provider_results=${ledgerAfter?.results ?? 'unavailable'}`
              + ` provider_keys=${ledgerAfter?.issuanceKeys ?? 'unavailable'}`
            : `observation mounted-page-append written=true digest=${digest(readFileSync(observationFile.path, 'utf8'))}`,
    );
    reportMountedLaneRemaining(
      prefix,
      'this lane walks the ordinary sequential append boundary of one verified transcript: the first '
        + 'turn is settled and released before the second is sent, so no overlapping commit, no late '
        + 'attachment, no provider or projection outage and no fault control is measured. A malformed, '
        + 'foreign or stale cursor, a paused or nonselected cursor, an inverted walk, a cursor presented '
        + 'after retirement and a retry raced against a delayed original are excluded from this lane, '
        + 'not work it authorizes.',
    );
    return summary;
  } finally {
    await closeLive();
  }
}

// ---------------------------------------------------------- the ordinary origin-cutover handoff

/**
 * The caller-chosen identities of the rollout lane: one start key, one admitted message and the one
 * submission that answers the challenge that message's turn issued.
 *
 * The submission is a new literal of this lane and not one any other lane presented, so the proof it
 * settles is this lane's own attempt against this lane's own challenge, and its recovery is never a
 * retry of somebody else's row.
 */
const ROLLOUT_START_KEY = 'cccc0001-0001-4001-8001-000000000001';
const ROLLOUT_MESSAGE = 'cccc0002-0002-4002-8002-000000000002';
const ROLLOUT_SUBMISSION = 'cccc0003-0003-4003-8003-000000000003';

/**
 * The two fixed diagnostics this lane stops on, and nothing else.
 *
 * A stopped lane says the same sentence whatever value failed it: the facts that did fail are already
 * their own scored lines, and a diagnostic assembled from a failing value is exactly what this file
 * refuses to print. Neither sentence claims that anything after the gate was observed, because
 * nothing after it was run.
 */
const HANDOFF_GATE_FAILURE = 'the handoff prerequisite was not met, so no successor writer was started, no traffic '
  + 'was put through one and no later stage of this lane is claimed';
const PROCESS_GATE_FAILURE = 'the expected compiled process could not be shown to be a distinct process of its own '
  + 'entry, so no traffic was put through it and no stage it would have answered is claimed';

/** The one line a stopped lane prints, in the driver's own bounded form. */
function reportLaneStop(prefix, reason) {
  console.log(`${prefix}: STOPPED — ${reason}`);
}

/**
 * The commit the approved previous fence-aware tree has to be checked out at.
 *
 * It is a commit, not a branch or a tag: a tree that moved forward would be a different binary, and
 * the lane's whole claim is that the process it hands over *from* is the one this pin names. The pin
 * is compared once, at lane start, before any process of this run exists.
 */
const COMPATIBLE_TREE_PIN = 'fb133fac83ee3a0bf977ce887a1039f0cdeb02fa';

/** The legacy surface both flag-off processes of this lane answer, and the header its session travels in. */
const LEGACY_SESSION_ROUTE = '/channels/web-chat/sessions';
const LEGACY_CONVERSATION_ROUTE = '/channels/web-chat/conversation';
const CHAT_SESSION_HEADER = 'x-teekirol-chat-session';
/** The contract's own session-id shape (`CHAT_SESSION_ID_PATTERN`), so a real session is recognizable. */
const CHAT_SESSION_PATTERN = /^[A-Za-z0-9_-]{24,96}$/u;

/**
 * The approved previous fence-aware tree, resolved from the one variable that names it.
 *
 * Nothing is inferred and no default is offered: the operator names an absolute directory, that
 * directory's own `apps/api/dist/main.js` has to exist, and its Git HEAD is read once here. The tree is
 * never built, checked out, fetched, written to or asked for a second revision — one `git rev-parse`
 * inside it, whose stdout is parsed and never printed, and then only the verdict and a digest label.
 *
 * This is the *post-fence* previous binary: it is fence-aware, which is why it can hand over from the
 * migrated schema at all. It is deliberately not the pre-fence SQL writer, and no observation of this
 * lane can stand for that writer's phase — the SQL half of the cutover is the rehearsal's own command.
 */
function requireCompatibleTree() {
  const named = process.env.CONVERSATIONS_HTTP_COMPATIBLE_TREE?.trim() ?? '';
  if (named === '') {
    fatal('CONVERSATIONS_HTTP_COMPATIBLE_TREE is required: it names the approved previous fence-aware tree.');
  }
  let tree;
  try {
    tree = realpathSync(named);
  } catch {
    fatal('CONVERSATIONS_HTTP_COMPATIBLE_TREE must be an existing directory.');
  }
  if (!statSync(tree).isDirectory()) fatal('CONVERSATIONS_HTTP_COMPATIBLE_TREE must be an existing directory.');
  const main = join(tree, 'apps', 'api', 'dist', 'main.js');
  if (!existsSync(main)) {
    fatal('the compatible tree has no compiled apps/api/dist/main.js: build it in that tree first.');
  }
  const head = spawnSync('git', ['-C', tree, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    timeout: 20_000,
    maxBuffer: 1_024,
  });
  if (head.status !== 0 || typeof head.stdout !== 'string') {
    fatal("the compatible tree's Git HEAD could not be read: it must be a Git checkout.");
  }
  const revision = head.stdout.trim();
  if (!/^[0-9a-f]{40}$/u.test(revision)) fatal("the compatible tree's Git HEAD is not a commit id.");
  return { tree, main, revision, pinned: revision === COMPATIBLE_TREE_PIN };
}

/** One compiled artifact's own label: a digest of its bytes, or the fact that it could not be read. */
function artifactDigest(path) {
  try {
    return createHash('sha256').update(readFileSync(path)).digest('hex').slice(0, 12);
  } catch {
    return 'unreadable';
  }
}

/**
 * The process one compiled entry really is, read from the kernel rather than asserted.
 *
 * A child can be the entry it was handed only if the image the kernel runs is the interpreter this
 * driver spawned *and* the child's own argument vector names that exact entry. `/proc/<pid>/exe` is the
 * image — for a Node child that is the interpreter, which is why the artifact itself is settled by
 * `/proc/<pid>/cmdline` — and both facts are reduced to booleans before anything is printed. Where
 * `/proc` is not mounted the observation is reported `unmeasured` instead of being scored as a pass.
 */
function processIdentity(state, entry) {
  const pid = state?.child?.pid;
  if (!Number.isInteger(pid)) {
    return { pid: null, observed: 'unmeasured', exeMatches: null, cmdlineMatches: null };
  }
  try {
    const image = realpathSync(`/proc/${pid}/exe`);
    const argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\u0000').filter((part) => part !== '');
    return {
      pid,
      observed: 'read',
      exeMatches: image === realpathSync(process.execPath),
      cmdlineMatches: argv.includes(realpathSync(entry)),
    };
  } catch {
    return { pid, observed: 'unmeasured', exeMatches: null, cmdlineMatches: null };
  }
}

/**
 * One lane process's kernel identity, admitted only as a distinct process of the entry it should be.
 *
 * The identity itself is `processIdentity`'s: the interpreter `/proc/<pid>/exe` names and the entry
 * the child's own argument vector names. What this adds is the refusal to use it. A PID this lane
 * already admitted is not a new process, an unreadable `/proc` is not the entry asked for, and a
 * writer admitted on either would score traffic nobody can attribute — so all three are one gate, and
 * a process that fails it puts no request of this lane through itself.
 */
function requireLaneProcess(prefix, stage, state, entry, seen) {
  const identity = processIdentity(state, entry);
  const own = identity.observed === 'read'
    && identity.exeMatches === true
    && identity.cmdlineMatches === true;
  const distinct = Number.isInteger(identity.pid) && !seen.has(identity.pid);
  check(
    `${prefix}: the ${stage} process is a distinct process of its own compiled entry`,
    own && distinct,
    `pid=${identity.pid ?? 'none'} observed=${identity.observed} distinct=${distinct}`,
  );
  if (!(own && distinct)) {
    reportLaneStop(prefix, PROCESS_GATE_FAILURE);
    return null;
  }
  seen.add(identity.pid);
  return identity;
}

/**
 * Stop one handoff child on its own termination signal and report exactly how it left.
 *
 * `stopProcess` is the driver's bound and does escalate; the handoff lane has to *report* the
 * escalation instead of hiding it, because a child that needed `SIGKILL` did not accept its signal and
 * that is a different fact from an exit code. The grace is the same ten seconds, so a failing run
 * still ends and still leaves nothing behind.
 *
 * Two facts are reported beside the exit itself, because a stop that was never a handoff cannot stand
 * for one: `preExited` says the child had already gone before this lane signalled it, and `signalled`
 * says the signal was really passed to a child that was still there.
 */
async function stopHandoff(state) {
  if (state === null || state === undefined) {
    return { exited: false, code: undefined, signal: undefined, escalated: false, preExited: false, signalled: false };
  }
  if (state.code !== undefined) {
    return {
      exited: true,
      code: state.code,
      signal: state.signal,
      escalated: false,
      preExited: true,
      signalled: false,
    };
  }
  const signalled = state.child.kill('SIGTERM');
  const grace = boundedDelay(10_000);
  const settled = await Promise.race([state.exited, grace.promise]);
  grace.clear();
  if (settled === null && state.code === undefined) {
    state.child.kill('SIGKILL');
    await state.exited;
    return {
      exited: true,
      code: state.code,
      signal: state.signal,
      escalated: true,
      preExited: false,
      signalled,
    };
  }
  return {
    exited: true,
    code: state.code,
    signal: state.signal,
    escalated: false,
    preExited: false,
    signalled,
  };
}

/**
 * Whether one handoff child left on the signal this lane sent it, and nothing else.
 *
 * This is the one predicate the gated handoffs, the last scored stop and the observation's own
 * `exitedNormally` answer all read, so a run cannot state an ordinary exit it did not earn: the child
 * was still running when it was signalled, it left on that signal, it needed no escalation and its code
 * is not a killed one.
 */
function ordinaryHandoffExit(exit) {
  return exit.exited
    && exit.preExited === false
    && exit.signalled === true
    && exit.escalated === false
    && (exit.code === 0 || exit.signal === 'SIGTERM');
}

/** The first transport code on a failed request's own cause chain, and nothing else about it. */
function transportCode(error) {
  for (let current = error; current !== null && current !== undefined; current = current.cause) {
    if (typeof current.code === 'string' && /^E[A-Z0-9]{1,16}$/u.test(current.code)) return current.code;
  }
  return 'unmeasured';
}

/**
 * Whether the loopback port one process bound now refuses connections.
 *
 * `closed` is earned by the transport's own `ECONNREFUSED` and by nothing else. A request that runs
 * into this driver's own timeout is `unmeasured` and fails the claim: an unanswered probe cannot tell a
 * process that left from a listener that is alive and busy, or a socket that lingers in the kernel.
 * The states are the finding, so a later start is never released on a timeout read as closure.
 */
async function observePortClosure(origin) {
  try {
    await fetch(`${origin}/health`, { signal: AbortSignal.timeout(1_000) });
    return 'open';
  } catch (error) {
    return transportCode(error) === 'ECONNREFUSED' ? 'closed' : 'unmeasured';
  }
}

/**
 * Stop one writer of the handoff and refuse to release the next one unless the handoff really happened.
 *
 * This is a gate and not a scored assertion, because the three facts it states are the prerequisites of
 * starting a successor at all: the child was still running when this lane signalled it, it left on that
 * signal with no escalation and no killed code, and the port it bound then really refused connections.
 * A `SIGKILL` earns nothing here — an escalation is a different fact from an exit — and neither does a
 * stop of a child that had already gone, which proves nothing about what would have happened to a
 * running writer. On a failing prerequisite the lane stops with one fixed diagnostic: no successor is
 * started, and no stage after this one is claimed.
 */
async function requireHandoffGate(prefix, stage, state) {
  const exit = await stopHandoff(state);
  untrackApplication(state);
  const ordinary = ordinaryHandoffExit(exit);
  check(
    `${prefix}: the ${stage} process leaves on the SIGTERM this lane sent it, having still been running`,
    ordinary,
    `code=${exit.code ?? 'none'} signal=${exit.signal ?? 'none'} pre_exited=${exit.preExited}`
      + ` signalled=${exit.signalled} escalated=${exit.escalated}`,
  );
  if (!ordinary) {
    reportLaneStop(prefix, HANDOFF_GATE_FAILURE);
    return { ok: false, exit };
  }
  const closure = await observePortClosure(APP_ORIGIN);
  check(
    `${prefix}: the port the ${stage} process bound refuses connections before the next writer starts`,
    closure === 'closed',
    `observed=${closure}`,
  );
  if (closure !== 'closed') {
    reportLaneStop(prefix, HANDOFF_GATE_FAILURE);
    return { ok: false, exit };
  }
  return { ok: true, exit, closure };
}

/**
 * One flag-off compiled process of the approved previous tree, on this lane's own loopback port.
 *
 * `overrides` is the caller's own explicit environment for that process — this lane hands both of its
 * flag-off processes the one legacy session file they share — and it is empty everywhere else.
 */
async function startCompatibleProcess({ prefix, compatible, label, overrides = {} }) {
  return startApplication({
    label: `${prefix}-${label}`,
    env: appEnv({ flag: 'false', overrides }),
    entry: compatible.main,
    cwd: compatible.tree,
  });
}

/** One ordinary legacy web-chat session, started by whichever process answers on this origin. */
async function startLegacySession(origin) {
  const answer = await httpJson(`${origin}${LEGACY_SESSION_ROUTE}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  const sessionId = answer.body?.session?.sessionId;
  return {
    status: answer.status,
    sessionId: typeof sessionId === 'string' && CHAT_SESSION_PATTERN.test(sessionId) ? sessionId : null,
    transcriptEntries: Array.isArray(answer.body?.transcript) ? answer.body.transcript.length : null,
  };
}

/** The legacy conversation that session may read on this origin, under its exact own header. */
async function readLegacyConversation(origin, sessionId) {
  const answer = await httpJson(`${origin}${LEGACY_CONVERSATION_ROUTE}`, {
    headers: { [CHAT_SESSION_HEADER]: sessionId },
  });
  return {
    status: answer.status,
    sessionId: answer.body?.session?.sessionId ?? null,
    transcriptEntries: Array.isArray(answer.body?.transcript) ? answer.body.transcript.length : null,
  };
}

/**
 * `--mounted-origin-rollout`: one ordinary ordered process handoff and the mounted traffic around it.
 *
 * What this lane is: an application-level cutover proof on one literal loopback port, reused in order
 * by four real processes — the approved previous fence-aware tree flag off, this checkout's enabled
 * candidate, that same previous tree flag off as a rollback, and this checkout's enabled candidate
 * again. Between them the lane adds the ordinary legacy traffic the pilot already answers (one session
 * and its own conversation read, resumed later by the rollback process and beside fresh legacy
 * traffic), one admitted Conversations turn left at its stable awaiting-verification state across two
 * process changes, and then the exact start-key replay, the exact bodyless receipt retry and one
 * ordinary proof of that turn's own challenge once the candidate returns.
 *
 * The phases are a prerequisite chain rather than a scoreboard. Each writer is signalled while it is
 * still running, has to leave on that signal without escalation, and the port it bound has to refuse
 * connections before the next one is started; each of the four is read from `/proc` — after its own
 * readiness answer, and for the handed-over writer after it has published the predecessor policy
 * revision — and has to be a distinct process of the entry it should be before any scored legacy or
 * SDK request of this lane is put through it. No claim is made about the readiness and policy requests
 * that reach a process before that check. A
 * missing prerequisite stops the lane with one fixed diagnostic and claims nothing after it. The
 * lane's own credentials are provisioned with no listener of this lane alive — after the old process
 * is gone and before the enabled candidate exists, never beside a writer.
 *
 * The last phase finishes the turn the lane knowingly left awaiting verification: the exact challenge
 * the earlier candidate issued is answered with this fixture's code as one ordinary new proof, and
 * what is read back is one verified verdict, one completion, one published reply and the released
 * slot, with exactly one matched provider proof and no second receipt. That is pending verification
 * recovery followed by an ordinary new proof — not the reconciliation of a preexisting pending,
 * in-flight or unknown legacy mutation, of which this lane has none: every row it proves was committed
 * by a process it started, in front of it.
 *
 * What it is not, and says so: no database principal is revoked, no role is drained or made NOLOGIN,
 * nothing is quarantined, no writer-generation barrier is moved, no in-flight mutation is drained, no
 * stale lease is taken over, no queued legacy operation is reconciled, and the process it hands over
 * from is fence-aware — never the pre-fence SQL writer. The SQL half of the cutover is
 * `rehearse-cutover.sh`, a separate command that this lane neither runs nor restates. Its own three
 * phases are reported separately: the SQL rehearsal is untouched, the process phase is the ordered
 * handoff, and the mounted phase is the traffic above.
 */
async function runMountedOriginRolloutLane({ sdk }) {
  const prefix = 'mounted origin rollout';
  const compatible = requireCompatibleTree();
  const candidateMain = join(API_DIR, 'dist/main.js');
  check(
    `${prefix}: the compatible tree is the pinned fence-aware commit`,
    compatible.pinned,
    `revision=${compatible.revision.slice(0, 12)} pinned=${COMPATIBLE_TREE_PIN.slice(0, 12)}`,
  );
  if (!compatible.pinned) {
    reportMountedLaneRemaining(
      prefix,
      'the tree named by CONVERSATIONS_HTTP_COMPATIBLE_TREE is not the pinned commit, so nothing was '
        + 'handed over, no traffic was moved and no mounted fact is claimed.',
    );
    return null;
  }
  console.log(
    `${prefix}: artifacts compatible=${artifactDigest(compatible.main)} candidate=${artifactDigest(candidateMain)}`,
  );

  // One private file both flag-off processes of this lane are handed. The legacy session store is a
  // file that both revisions already read through `CONCIERGE_CHAT_SESSION_FILE`, and its default lives
  // in the per-process `CONCIERGE_FIXTURE_DIR` that `appEnv` makes new for every child — so without
  // this one path the session the previous process starts is a session the rollback process has never
  // heard of. It is this lane's own file under its own private directory, written by whichever flag-off
  // process answers at the time, and the previous one is gone before the rollback exists, so the two
  // never hold it at once. The enabled candidate is deliberately not handed it: no request of this
  // lane reads a legacy session from that surface.
  const legacySessionFile = join(privateDir('legacy-sessions-'), 'chat-sessions.json');

  const prepared = await prepareMountedLane({
    prefix,
    lanePair: SELECTED_PAIR,
    flagOff: compatible,
    retainFlagOff: true,
    flagOffEnv: { CONCIERGE_CHAT_SESSION_FILE: legacySessionFile },
  });
  const previous = prepared.flagOff;
  if (previous === null) return null;
  const seenPids = new Set();

  try {
    // ---- phase 1: the ordinary legacy surface the previous fence-aware process already answers.
    const previousIdentity = requireLaneProcess(prefix, 'handed-over', previous, compatible.main, seenPids);
    if (previousIdentity === null) return null;
    const legacyFirst = await startLegacySession(APP_ORIGIN);
    check(
      `${prefix}: the previous process starts one ordinary legacy session`,
      legacyFirst.status === 201 && legacyFirst.sessionId !== null && legacyFirst.transcriptEntries === 0,
      `status=${legacyFirst.status}`,
    );
    const legacySessionId = legacyFirst.sessionId;
    if (legacySessionId === null) return null;
    const legacyResumeBefore = await readLegacyConversation(APP_ORIGIN, legacySessionId);
    check(
      `${prefix}: that session reads its own empty legacy conversation back`,
      legacyResumeBefore.status === 200
        && legacyResumeBefore.sessionId === legacySessionId
        && legacyResumeBefore.transcriptEntries === 0,
      `status=${legacyResumeBefore.status}`,
    );
    // A conversation this process could not own even if it routed the surface, asked before the lane's
    // own conversation exists. It is the same framework shape the rollback is held to, and it claims
    // nothing about ownership: no conversation of this lane is named here.
    const unownedPath = `${BASE_PATH}/${randomUUID()}`;
    const previousV1 = await httpJson(`${APP_ORIGIN}${unownedPath}`, {
      method: 'GET',
      headers: { authorization: `Bearer ${BEARER}`, 'x-teekirol-subject': SUBJECT },
    });
    check(
      `${prefix}: the previous process answers no v1 route, with the framework's own 404 shape`,
      previousV1.status === 404
        && previousV1.body?.statusCode === 404
        && previousV1.body?.error === 'Not Found'
        && previousV1.body?.message === `Cannot GET ${unownedPath}`,
      `status=${previousV1.status} error=${previousV1.body?.error ?? 'none'}`,
    );

    // ---- phase 2: the ordinary handoff, as a prerequisite. The old child has to still be running when
    // this lane signals it, leave on that signal without escalation, and its port has to refuse
    // connections before anything is allowed to take it.
    const handoff = await requireHandoffGate(prefix, 'previous', previous);
    if (!handoff.ok) return null;

    // The principal is provisioned here and not before: the manifest's credentials are written into
    // the lane's database with no listener of this lane alive — after the old process really left and
    // before the enabled candidate exists — so nothing of this lane is provisioned beside a writer.
    await runOfflineProvisioning({ prefix: `${prefix}: `, processLabel: `${prefix}-provision` });

    // ---- phase 3: the enabled candidate of this checkout, on the same port, holding one turn.
    const candidate = await startMountedListener({ prefix: `${prefix} candidate` });
    const candidateIdentity = requireLaneProcess(prefix, 'candidate', candidate.state, candidateMain, seenPids);
    if (candidateIdentity === null) return null;
    const startLane = createObservingFetch();
    const client = laneClient({ sdk, origin: APP_ORIGIN, lane: startLane });
    const startAnswer = await client.startConversation({ idempotencyKey: ROLLOUT_START_KEY });
    const conversationId = startAnswer.conversationId;
    check(
      `${prefix}: the candidate SDK start names a canonical conversation`,
      typeof conversationId === 'string' && UUID.test(conversationId),
    );
    if (typeof conversationId !== 'string' || !UUID.test(conversationId)) return null;
    const admitted = await client.sendMessage({
      conversationId,
      clientMessageId: ROLLOUT_MESSAGE,
      text: M1_TEXT,
    });
    check(
      `${prefix}: the candidate admits one ordinary first message`,
      admitted.status === 'accepted'
        && admitted.conversationId === conversationId
        && admitted.clientMessageId === ROLLOUT_MESSAGE
        && UUID.test(admitted.messageId ?? ''),
    );
    const heldChallenge = await waitFor(`${prefix}: the held challenge`, async () => {
      const state = await client.getConversation({ conversationId });
      return state.challenge ?? null;
    });
    check(
      `${prefix}: the challenge is exposed while the turn is held and unproved`,
      UUID.test(heldChallenge.challengeId) && Number.isFinite(Date.parse(heldChallenge.expiresAt ?? '')),
    );
    const held = await readMountedState(conversationId);
    const heldProvider = await readProviderLedgerCounts();
    check(`${prefix}: the candidate's committed rows are readable`, held !== null, 'observation_unavailable');
    if (held === null) return null;
    const heldReceipt = receiptFor(held, ROLLOUT_MESSAGE);
    // The answer the SDK gave is held against the receipt this driver read for this exact C and M on
    // its own connection, not against another SDK answer: the acceptance the caller was told is the
    // one the candidate committed, down to the server message id and the acceptance instant.
    check(
      `${prefix}: the accepted receipt echoes the requested C and M and is exactly the persisted receipt`,
      heldReceipt !== null
        && admitted.conversationId === conversationId
        && admitted.clientMessageId === ROLLOUT_MESSAGE
        && admitted.messageId === heldReceipt.messageId
        && admitted.acceptedAt === heldReceipt.acceptedAt,
      heldReceipt === null ? 'receipt_absent' : `ordinal=${heldReceipt.ordinal ?? 'none'}`,
    );
    check(
      `${prefix}: the candidate committed one admitted turn and no proof, verdict or reply`,
      held.turns.length === 1
        && held.turn?.clientMessageId === ROLLOUT_MESSAGE
        && held.admissions === 1
        && held.verdicts.length === 0
        && held.proofScopes === 0
        && transcriptCount(held, 'assistant', 'model_reply') === 0,
      `turns=${held.turns.length} admissions=${held.admissions} verdicts=${held.verdicts.length}`
        + ` scopes=${held.proofScopes}`,
    );
    check(
      `${prefix}: the held turn realized one issuance and no proof entry`,
      heldProvider !== null
        && heldProvider.issuanceAcceptances === 1
        && heldProvider.issuanceKeys === 1
        && heldProvider.proofInvocations === 0
        && heldProvider.proofCorrelations === 0
        && heldProvider.results === 0,
      heldProvider === null ? 'ledger_unavailable' : `acceptances=${heldProvider.issuanceAcceptances}`
        + ` proof=${heldProvider.proofInvocations} results=${heldProvider.results}`,
    );

    // One exact request, built once and asked of two processes: `GET` on this conversation's own path
    // with the credential and the subject header this surface reads. The enabled candidate answers it
    // as its own contract's `read` for the conversation it owns, at the awaiting-verification state the
    // held turn really is in; the rollback below can only answer the framework's own 404, because a
    // path it never routes reaches no handler of the surface at all.
    const ownedReadPath = `${BASE_PATH}/${conversationId}`;
    const ownedReadHeaders = {
      authorization: `Bearer ${BEARER}`,
      'x-teekirol-subject': SUBJECT,
    };
    const candidateRead = await httpJson(`${APP_ORIGIN}${ownedReadPath}`, {
      method: 'GET',
      headers: ownedReadHeaders,
    });
    checkWire(`${prefix}: the candidate's read of the conversation it owns`, candidateRead, {
      operation: 'read',
      status: 200,
    });
    check(
      `${prefix}: the owning candidate's read is the held awaiting-verification state`,
      candidateRead.body?.conversationId === conversationId
        && candidateRead.body?.verificationState === 'answerable'
        && candidateRead.body?.challenge?.challengeId === heldChallenge.challengeId
        && candidateRead.body?.challenge?.expiresAt === heldChallenge.expiresAt,
      `state=${candidateRead.body?.verificationState ?? 'no_state'}`,
    );

    const candidateStop = await requireHandoffGate(prefix, 'candidate', candidate.state);
    if (!candidateStop.ok) return null;

    // ---- phase 4: the rollback is the previous tree flag off again, handed the same legacy session
    // file the handed-over process wrote. It answers mounted health, no v1 route, the same legacy
    // session and fresh legacy traffic, and it changes nothing of the held work.
    const rollback = await startCompatibleProcess({
      prefix,
      compatible,
      label: 'rollback',
      overrides: { CONCIERGE_CHAT_SESSION_FILE: legacySessionFile },
    });
    const rollbackIdentity = requireLaneProcess(prefix, 'rollback', rollback, compatible.main, seenPids);
    if (rollbackIdentity === null) return null;
    const rollbackHealth = await httpJson(`${APP_ORIGIN}/health`);
    check(
      `${prefix}: the rollback process answers mounted health`,
      rollbackHealth.status === 200 && rollbackHealth.body?.status === 'ok',
      `status=${rollbackHealth.status}`,
    );
    const rollbackV1 = await httpJson(`${APP_ORIGIN}${ownedReadPath}`, {
      method: 'GET',
      headers: ownedReadHeaders,
    });
    // The same request the owning candidate answered `200`, and a status alone buys nothing here: what
    // is required is the framework's own answer for a route this tree does not have — a `404` whose
    // body is its `statusCode`/`Not Found`/`Cannot GET` triple for this exact path. This surface's own
    // envelope carries a code and a request id, so its absence is what tells the two apart.
    const v1RouteAbsentUnderRollback = rollbackV1.status === 404
      && rollbackV1.body?.statusCode === 404
      && rollbackV1.body?.error === 'Not Found'
      && rollbackV1.body?.message === `Cannot GET ${ownedReadPath}`
      && rollbackV1.body?.code === undefined
      && rollbackV1.body?.requestId === undefined;
    check(
      `${prefix}: the rollback process answers no v1 route, with the framework's own 404 shape`,
      v1RouteAbsentUnderRollback,
      `status=${rollbackV1.status} error=${rollbackV1.body?.error ?? 'none'}`,
    );
    const resumed = await readLegacyConversation(APP_ORIGIN, legacySessionId);
    check(
      `${prefix}: the same legacy session resumes on the rollback process`,
      resumed.status === 200 && resumed.sessionId === legacySessionId,
      `status=${resumed.status}`,
    );
    const freshLegacy = await startLegacySession(APP_ORIGIN);
    check(
      `${prefix}: fresh legacy traffic is answered by the rollback process`,
      freshLegacy.status === 201 && freshLegacy.sessionId !== null && freshLegacy.sessionId !== legacySessionId,
      `status=${freshLegacy.status}`,
    );
    const heldUnderRollback = await readMountedState(conversationId);
    const providerUnderRollback = await readProviderLedgerCounts();
    // The two predicates below are the scored claims themselves, named once and read twice: by the
    // checks that score them and by the bounded observation, so the file cannot state a different
    // comparison from the one that passed.
    const heldUnchangedUnderRollback = heldUnderRollback !== null
      && heldUnderRollback.receipts.length === held.receipts.length
      && heldUnderRollback.turns.length === 1
      && heldUnderRollback.turn?.clientMessageId === ROLLOUT_MESSAGE
      && heldUnderRollback.turn?.reservedAt === held.turn?.reservedAt
      && heldUnderRollback.admissions === held.admissions
      && heldUnderRollback.fingerprints === held.fingerprints
      && heldUnderRollback.cases === held.cases
      && heldUnderRollback.verdicts.length === 0
      && transcriptCount(heldUnderRollback, 'assistant', 'model_reply') === 0;
    check(
      `${prefix}: the disabled process left the held Conversations identity exactly as it stood`,
      heldUnchangedUnderRollback,
      heldUnderRollback === null
        ? 'observation_unavailable'
        : `receipts=${heldUnderRollback.receipts.length} turns=${heldUnderRollback.turns.length}`
          + ` admissions=${heldUnderRollback.admissions}`,
    );
    const rollbackReceipt = heldUnderRollback === null ? null : receiptFor(heldUnderRollback, ROLLOUT_MESSAGE);
    check(
      `${prefix}: the receipt the candidate committed is the one the rollback process left`,
      rollbackReceipt !== null
        && rollbackReceipt.messageId === heldReceipt?.messageId
        && rollbackReceipt.acceptedAt === heldReceipt?.acceptedAt
        && rollbackReceipt.witness === heldReceipt?.witness,
    );
    const providerUnchangedUnderRollback = providerUnderRollback !== null
      && heldProvider !== null
      && providerUnderRollback.issuanceInvocations === heldProvider.issuanceInvocations
      && providerUnderRollback.issuanceAcceptances === heldProvider.issuanceAcceptances
      && providerUnderRollback.issuanceKeys === heldProvider.issuanceKeys
      && providerUnderRollback.proofInvocations === heldProvider.proofInvocations
      && providerUnderRollback.proofCorrelations === heldProvider.proofCorrelations
      && providerUnderRollback.results === heldProvider.results
      && providerUnderRollback.matchedResults === heldProvider.matchedResults;
    check(
      `${prefix}: the disabled process invoked no provider and published nothing`,
      providerUnchangedUnderRollback,
      providerUnderRollback === null ? 'ledger_unavailable' : `issuance=${providerUnderRollback.issuanceInvocations}`
        + ` proof=${providerUnderRollback.proofInvocations}`,
    );

    const rollbackStop = await requireHandoffGate(prefix, 'rollback', rollback);
    if (!rollbackStop.ok) return null;

    // ---- phase 5: the enabled candidate returns, as a distinct process, and replays the exact
    // identities. A re-enabled surface answers the work it already committed and adds no provider entry
    // of its own; the turn is still held here, at the same awaiting-verification state, and is finished
    // further below.
    const restored = await startMountedListener({ prefix: `${prefix} restored` });
    const restoredIdentity = requireLaneProcess(prefix, 'restored', restored.state, candidateMain, seenPids);
    if (restoredIdentity === null) return null;
    const replayLane = createObservingFetch();
    const replayClient = laneClient({ sdk, origin: APP_ORIGIN, lane: replayLane });
    const startReplay = await replayClient.startConversation({ idempotencyKey: ROLLOUT_START_KEY });
    check(
      `${prefix}: the exact start key replays its own conversation and created instant`,
      startReplay.conversationId === conversationId && startReplay.createdAt === startAnswer.createdAt,
    );
    const receiptReplay = await replayClient.retryMessage({ conversationId, clientMessageId: ROLLOUT_MESSAGE });
    check(
      `${prefix}: the exact bodyless receipt retry echoes the requested C and M`,
      receiptReplay.status === 'accepted'
        && receiptReplay.conversationId === conversationId
        && receiptReplay.clientMessageId === ROLLOUT_MESSAGE,
    );
    const restoredProvider = await readProviderLedgerCounts();
    check(
      `${prefix}: re-enabling the candidate invoked no further provider entry`,
      restoredProvider !== null
        && heldProvider !== null
        && restoredProvider.issuanceInvocations === heldProvider.issuanceInvocations
        && restoredProvider.issuanceAcceptances === heldProvider.issuanceAcceptances
        && restoredProvider.proofInvocations === heldProvider.proofInvocations
        && restoredProvider.results === heldProvider.results,
      restoredProvider === null ? 'ledger_unavailable' : `issuance=${restoredProvider.issuanceInvocations}`
        + ` proof=${restoredProvider.proofInvocations}`,
    );
    const restoredState = await readMountedState(conversationId);
    check(
      `${prefix}: the restored candidate left the same receipt, turn and held state`,
      restoredState !== null
        && restoredState.receipts.length === held.receipts.length
        && restoredState.turns.length === 1
        && restoredState.turns[0]?.reservedAt === held.turn?.reservedAt
        && restoredState.admissions === held.admissions
        && restoredState.proofScopes === 0
        && restoredState.verdicts.length === 0
        && transcriptCount(restoredState, 'assistant', 'model_reply') === 0,
      restoredState === null ? 'observation_unavailable' : `receipts=${restoredState.receipts.length}`
        + ` turns=${restoredState.turns.length}`,
    );
    // The retry's answer is held against the receipt the restored candidate persisted, read here for
    // this exact C and M, and that receipt is the one the earlier candidate committed.
    const restoredReceipt = receiptFor(restoredState, ROLLOUT_MESSAGE);
    check(
      `${prefix}: the retried receipt is exactly the restored persisted receipt of the same admission`,
      restoredReceipt !== null
        && restoredReceipt.messageId === heldReceipt?.messageId
        && restoredReceipt.acceptedAt === heldReceipt?.acceptedAt
        && receiptReplay.messageId === restoredReceipt.messageId
        && receiptReplay.acceptedAt === restoredReceipt.acceptedAt,
      restoredReceipt === null ? 'receipt_absent' : `ordinal=${restoredReceipt.ordinal ?? 'none'}`,
    );

    // ---- the held turn finished: the exact challenge the earlier candidate issued, answered by one
    // ordinary new proof.
    //
    // The order is the claim. This is pending verification recovery on a turn this lane itself left
    // awaiting verification across two process changes, followed by an ordinary new proof carrying the
    // fixture's own code — not the reconciliation of a preexisting pending, in-flight or unknown
    // mutation: the challenge, the receipt and the occupied turn were committed by a process this lane
    // started, in front of it, and nothing about them was ever unknown. What the proof settled is read
    // back independently of every answer above, on this driver's own connections.
    const restoredChallenge = await waitFor(`${prefix}: the challenge the candidate issued`, async () => {
      const state = await replayClient.getConversation({ conversationId });
      return state.challenge ?? null;
    });
    check(
      `${prefix}: the restored candidate exposes the exact challenge that was issued`,
      restoredChallenge.challengeId === heldChallenge.challengeId
        && restoredChallenge.expiresAt === heldChallenge.expiresAt,
    );
    const proofLane = createObservingFetch();
    const proofClient = laneClient({ sdk, origin: APP_ORIGIN, lane: proofLane });
    const verdict = await proofClient.submitVerification({
      conversationId,
      challengeId: heldChallenge.challengeId,
      submissionId: ROLLOUT_SUBMISSION,
      code: VERIFICATION_CODE,
    });
    check(
      `${prefix}: the ordinary valid proof of the held challenge settles as verified`,
      verdict.outcome === 'verified',
      `outcome=${verdict.outcome}`,
    );
    // A verdict that is not `verified` fails the line above on its own; the two bounds below are waited
    // for only when the proof really settled as verified, so a refusal ends with the honest reads of what
    // it left rather than with a bound expiring over work nothing claims.
    const proved = verdict.outcome === 'verified';
    if (proved) {
      await waitFor(`${prefix}: the case authority to be proved`, async () => {
        const state = await proofClient.getConversation({ conversationId });
        return state.access === 'verified' ? state : null;
      });
    }
    const finalized = proved
      ? await waitFor(`${prefix}: the held turn's finalized reply`, async () => {
        const page = await proofClient.listMessages({ conversationId, limit: 100 });
        return page.messages.filter((message) => message.role !== 'customer').length >= 2 ? page : null;
      })
      : null;
    check(
      `${prefix}: the held turn holds its one admitted inbound and one visible reply`,
      finalized !== null && finalized.messages.filter((message) => message.role === 'customer').length === 1,
      finalized === null ? `outcome=${verdict.outcome}` : `messages=${finalized.messages.length}`,
    );
    const publishedReply = finalized?.messages.filter((message) => message.role !== 'customer').at(-1) ?? null;
    check(`${prefix}: the finalized reply is a server message of its own`, UUID.test(publishedReply?.messageId ?? ''));

    const completed = await readMountedState(conversationId);
    check(`${prefix}: the proved turn can be read back`, completed !== null, 'observation_unavailable');
    if (completed === null) return null;
    // The ordered page and the committed index are the same list: every public member id of the final
    // page, in its own order, against the exact committed sequence `readMountedState` read here.
    const publicMembers = (finalized?.messages ?? []).map((message) => message.messageId);
    const committedMembers = completed.memberRows;
    check(
      `${prefix}: the final ordered page is the committed transcript order, member for member`,
      finalized !== null
        && JSON.stringify(publicMembers) === JSON.stringify(completed.members)
        && JSON.stringify((finalized?.messages ?? []).map((message) => message.role))
          === JSON.stringify(committedMembers.map((member) => member.role)),
      `page=${publicMembers.length} committed=${completed.members.length}`,
    );
    // Three members and one meaning each: the inbound of the held receipt, the one prompt the issuance
    // published, and the one model reply the page shows last. The inbound is the held receipt's own
    // server message id, and exactly one member carries a reply's provenance, with the published reply's
    // id. Nothing here is printed but enum members and counts.
    check(
      `${prefix}: the three members are the inbound, the issued prompt and the one reply, in that order`,
      committedMembers.length === 3
        && committedMembers[0]?.role === 'customer'
        && committedMembers[0]?.provenance === 'receipt_linked_inbound'
        && committedMembers[0]?.messageId === heldReceipt?.messageId
        && committedMembers[1]?.role === 'assistant'
        && committedMembers[1]?.provenance === 'issued_prompt'
        && committedMembers[2]?.role === 'assistant'
        && committedMembers[2]?.provenance === 'model_reply'
        && committedMembers.filter((member) => member.provenance === 'model_reply').length === 1
        && committedMembers[2]?.messageId === publishedReply?.messageId
        && committedMembers[2]?.messageId === publicMembers.at(-1),
      `members=${committedMembers.map((member) => member.provenance).join('|')}`,
    );
    check(
      `${prefix}: the proof is one persisted verified verdict with one completed continuation`,
      completed.verdicts.length === 1
        && completed.verdicts[0].result === 'verified'
        && completed.completions.length === 1
        && completed.completions[0].state === 'completed'
        && completed.continuations.length === 1
        && completed.continuations[0].state === 'completed',
      `verdicts=${completed.verdicts.length} completions=${completed.completions.length}`,
    );
    check(
      `${prefix}: exactly one reply was published and the exact slot was released`,
      transcriptCount(completed, 'assistant', 'model_reply') === 1
        && completed.turns.length === 0
        && completed.admissions === held.admissions,
      `replies=${transcriptCount(completed, 'assistant', 'model_reply')} turns=${completed.turns.length}`,
    );
    check(
      `${prefix}: the conversation still holds the one receipt the candidate committed`,
      completed.receipts.length === held.receipts.length
        && receiptFor(completed, ROLLOUT_MESSAGE)?.messageId === heldReceipt?.messageId
        && receiptFor(completed, ROLLOUT_MESSAGE)?.acceptedAt === heldReceipt?.acceptedAt,
      `receipts=${completed.receipts.length}`,
    );
    const settledProvider = await readProviderLedgerCounts();
    check(
      `${prefix}: the provider issued nothing further and realized exactly one matched proof`,
      settledProvider !== null
        && heldProvider !== null
        && settledProvider.issuanceInvocations === heldProvider.issuanceInvocations
        && settledProvider.issuanceAcceptances === heldProvider.issuanceAcceptances
        && settledProvider.issuanceKeys === heldProvider.issuanceKeys
        && settledProvider.proofInvocations === 1
        && settledProvider.proofCorrelations === 1
        && settledProvider.results === 1
        && settledProvider.matchedResults === 1,
      settledProvider === null ? 'ledger_unavailable' : `issuance=${settledProvider.issuanceInvocations}`
        + ` proof=${settledProvider.proofInvocations} matched=${settledProvider.matchedResults}`,
    );

    // The last writer of the lane starts no successor, so its own stop is scored rather than gated —
    // and an escalation still earns nothing: a child that needed `SIGKILL` did not accept its signal.
    const restoredExit = await stopHandoff(restored.state);
    untrackApplication(restored.state);
    check(
      `${prefix}: the restored candidate stops on its own termination signal`,
      ordinaryHandoffExit(restoredExit),
      `code=${restoredExit.code ?? 'none'} signal=${restoredExit.signal ?? 'none'}`
        + ` escalated=${restoredExit.escalated}`,
    );

    // The lane's whole evidence hangs on one gate: this file is written, and the success line printed,
    // only when every contributing check of the run passed — the artifact and preparation checks above,
    // the four kernel identities, every scored answer and the last writer's own stop. `failed` is the
    // driver's count of exactly those checks, so a single failure leaves any earlier observation file
    // where it is rather than replacing it with a summary of a run that did not hold.
    const earned = failed === 0;
    const exits = [handoff.exit, candidateStop.exit, rollbackStop.exit, restoredExit];
    const summary = {
      label: 'conversations-mounted-origin-rollout',
      phases: {
        sql: 'separate-command-unchanged',
        process: 'previous-candidate-rollback-candidate',
        mounted: 'legacy-held-replay-proof',
      },
      artifacts: {
        compatible: artifactDigest(compatible.main),
        candidate: artifactDigest(candidateMain),
        pinned: compatible.pinned,
      },
      processes: {
        previousPid: previousIdentity.pid,
        candidatePid: candidateIdentity.pid,
        rollbackPid: rollbackIdentity.pid,
        restoredPid: restoredIdentity.pid,
        distinct: seenPids.size === 4,
        exitedNormally: exits.every(ordinaryHandoffExit),
        escalated: exits.some((exit) => exit.escalated),
      },
      mounted: {
        legacyStart: legacyFirst.status,
        legacyResumeBefore: legacyResumeBefore.sessionId === legacySessionId,
        legacyResumeUnderRollback: resumed.sessionId === legacySessionId,
        freshLegacyUnderRollback: freshLegacy.status === 201,
        v1AbsentUnderRollback: v1RouteAbsentUnderRollback,
        heldUnchangedUnderRollback,
        providerUnchangedUnderRollback,
        startKeyReplayed: startReplay.conversationId === conversationId,
        receiptReplayed: receiptReplay.messageId === restoredReceipt?.messageId
          && receiptReplay.acceptedAt === restoredReceipt?.acceptedAt,
        // The admission instant of the receipt the lane verified, as the receipt itself carries it.
        // It is a timestamp, not an identity, so it is stated here rather than reduced to a digest.
        receiptAcceptedAt: restoredReceipt?.acceptedAt ?? null,
        challengeRecovered: restoredChallenge.challengeId === heldChallenge.challengeId,
        heldTurnVerified: verdict.outcome === 'verified',
        visibleReplyPublished: UUID.test(publishedReply?.messageId ?? ''),
        exactSlotReleased: completed.turns.length === 0,
      },
      digests: {
        conversation: digest(conversationId),
        message: digest(admitted.messageId ?? ''),
        legacySession: digest(legacySessionId),
        startKey: digest(ROLLOUT_START_KEY),
        submission: digest(ROLLOUT_SUBMISSION),
        challenge: digest(heldChallenge.challengeId),
        // The public reply and the public page are stated as bounded digests in their own order, so a
        // SQL oracle can compare them against an independent record of the same members without this
        // ever printing a message id.
        reply: digest(publishedReply?.messageId ?? ''),
        members: publicMembers.map((messageId) => digest(messageId ?? '')),
      },
      counts: {
        receipts: held.receipts.length,
        receiptsAfterProof: completed.receipts.length,
        turns: held.turns.length,
        turnsAfterProof: completed.turns.length,
        admissions: held.admissions,
        verdicts: completed.verdicts.length,
        modelReplies: transcriptCount(completed, 'assistant', 'model_reply'),
        issuanceAcceptances: heldProvider?.issuanceAcceptances ?? null,
        proofInvocations: settledProvider?.proofInvocations ?? null,
        matchedResults: settledProvider?.matchedResults ?? null,
      },
      listeners: { port: APP_PORT },
    };
    const path = earned ? writeMountedObservationFile('mounted-origin-rollout-observation.json', summary) : null;
    console.log(
      !earned
        ? `observation mounted-origin-rollout written=false contributing_checks_failed=${failed}`
        : path === null
          ? `observation mounted-origin-rollout receipts=${summary.counts.receipts} turns=${summary.counts.turns}`
            + ` verdicts=${summary.counts.verdicts}`
          : `observation mounted-origin-rollout written=true digest=${digest(readFileSync(path, 'utf8'))}`,
    );
    console.log(
      `${prefix}: phases — sql rehearsal=separate command, unchanged and not run here;`
        + ' process=previous-candidate-rollback-candidate on one loopback port;'
        + ' mounted=legacy session, held turn, start-key replay, bodyless receipt retry and one proof',
    );
    reportMountedLaneRemaining(
      prefix,
      'the turn this lane left awaiting verification is finished by one ordinary proof of the exact '
        + 'challenge its own candidate issued, presented to the candidate that returned: that is pending '
        + 'verification recovery followed by a new proof, and not the reconciliation of a preexisting '
        + 'pending, in-flight or unknown legacy mutation, of which this lane has none. No queued legacy '
        + 'operation is reconciled, no database principal was revoked, no role was drained or made '
        + 'NOLOGIN, nothing was quarantined, no writer-generation barrier moved, no in-flight mutation '
        + 'drained, no stale lease taken over and no barrier overlap measured; the process this lane '
        + 'hands over from is the fence-aware previous binary and never the pre-fence SQL writer, whose '
        + 'phase is the SQL rehearsal command alone. The rollback states only that the disabled process '
        + 'left the held Conversations rows and the provider counts exactly as the candidate committed '
        + 'them — not that it would drain nothing under a live load — and the fresh legacy session it '
        + 'answers is not resumed by any later process of this lane.',
    );
    return summary;
  } finally {
    // Every process of this lane is registered for the lifecycle close; this only makes its own
    // ordering explicit, so a failure inside the lane still ends with nothing of it still listening.
    for (const state of [...started.applications]) {
      await stopProcess(state);
      untrackApplication(state);
    }
  }
}

/** Dispatch the one selected mounted mode, on its own pair and with its own ports. */
async function runMountedMode({ sdk }) {
  if (MODE === '--mounted-intake') {
    await requireFreePorts({
      includeRefusal: false,
      extra: [['second compiled listener', SECOND_APP_PORT]],
    });
    return runMountedIntakeLane({ sdk });
  }
  if (MODE === '--mounted-first-writer') {
    await requireFreePorts({
      includeRefusal: false,
      extra: [['second compiled listener', SECOND_APP_PORT]],
    });
    return runMountedFirstWriterLane({ sdk });
  }
  if (MODE === '--mounted-proof-bounds') {
    await requireFreePorts({ includeRefusal: false });
    return runMountedProofBoundsLane({ sdk });
  }
  if (MODE === '--mounted-page-append') {
    await requireFreePorts({ includeRefusal: false });
    return runMountedPageAppendLane({ sdk });
  }
  if (MODE === '--mounted-origin-rollout') {
    await requireFreePorts({ includeRefusal: false });
    return runMountedOriginRolloutLane({ sdk });
  }
  await requireFreePorts({ includeRefusal: false });
  return runMountedSingleTurnLane({ sdk });
}

// ------------------------------------------------------------------------------------- lifecycle

/** Everything this run started, so a failure at any point still closes it. */
const started = { assistants: [], applications: [] };

/** Write the bounded observation file when a private root was named, and never create it here. */
function writeObservationFile(observation) {
  if (RETAINED_ROOT === null) return null;
  const path = join(RETAINED_ROOT, 'http-fixture-observation.json');
  writeFileSync(path, `${JSON.stringify(observation, null, 2)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

/**
 * What the fixture provider's own booking ledger holds, as a bounded observation, or that it was not
 * observed at all.
 *
 * This file is the composed application's, not this driver's: it is written only when a booking
 * operation is realized, and this run never creates, seeds or empties it. With a private retained
 * root named, the fixture provider writes it there — outside the transient credential scratch — so a
 * coordinator can read the same effects after both journeys. What comes back is a bounded fact
 * (whether a root was named, one state, one byte count), never the ledger's content: presence alone
 * settles this claim, so the entry is inspected with `lstat` and its bytes are never read.
 *
 * The states are the finding. `absent` is earned by the entry's own inspection answering `ENOENT`
 * under a named root that is still there, and by nothing else. `lstat` also keeps a dangling entry
 * observable, so a broken link is `present` rather than credited as the absence claimed here. A root
 * nobody named is `unmeasured`, and so is a root or an entry this driver could not inspect for any
 * other reason, because a directory this driver could not read is not a file that is not there and
 * neither is evidence that the fixture realized no booking write.
 */
function readBookingLedger() {
  if (RETAINED_ROOT === null) return { named: false, observed: 'unmeasured', reason: 'no_private_root' };
  try {
    // The root first: only a root that is still there makes a missing entry mean an absence.
    if (!lstatSync(RETAINED_ROOT).isDirectory()) {
      return { named: true, observed: 'unmeasured', reason: 'private_root_unobservable' };
    }
  } catch (error) {
    return { named: true, observed: 'unmeasured', reason: inspectionReason(error) };
  }
  try {
    return {
      named: true,
      observed: 'present',
      bytes: lstatSync(join(RETAINED_ROOT, BOOKING_FIXTURE_NAME)).size,
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return { named: true, observed: 'absent' };
    return { named: true, observed: 'unmeasured', reason: inspectionReason(error) };
  }
}

/** A bounded reason for one failed inspection: a filesystem code when it is one, never a message. */
function inspectionReason(error) {
  return typeof error?.code === 'string' && /^[A-Z0-9_]{1,32}$/u.test(error.code)
    ? error.code
    : 'inspection_error';
}

/**
 * The one booking claim this run may make: absence, a realized write, or nothing at all.
 *
 * Absence is a passing check only when the named private path was really observed without the file;
 * a present ledger fails the claim; an unmeasured ledger is reported and skipped rather than scored,
 * so a run that named no root cannot earn a pass for a file it never looked at.
 */
function checkNoBookingWrite(prefix, claim) {
  // A shared fixture is composed instead of the in-process simulator, so this run's own snapshot file
  // is written by no process of it and proves neither absence nor a write. The shared provider's
  // realized state is measured during this run's own primary SDK/curl journey — one baseline, one
  // sample after each of its five supported steps and the closing per-lane read — from its snapshot
  // and its authenticated booking read, and a row of its recorder is a pre-dedup invocation taken
  // before the execution layer decides to apply, so a count of those rows is not a booking effect.
  // This claim is reported unmeasured here rather than passed, and never passed on the recorder.
  if (SHARED_BOOKING !== null) {
    console.log(
      `SKIP  ${prefix}: ${claim} (Pre-dedup invocations come from the recorder. Realized state comes`
        + ' from the standalone snapshot and authenticated booking read.)',
    );
    return { named: RETAINED_ROOT !== null, observed: 'unmeasured', reason: 'shared_fixture_measured_elsewhere' };
  }
  const ledger = readBookingLedger();
  if (ledger.observed === 'present') {
    check(`${prefix}: ${claim}`, false, `ledger_present bytes=${ledger.bytes}`);
  } else if (ledger.observed === 'absent') {
    check(`${prefix}: ${claim}`, true);
  } else {
    console.log(`SKIP  ${prefix}: ${claim} (booking ledger unmeasured: ${safeDetail(ledger.reason)})`);
  }
  return ledger;
}

// ---------------------------------------------------- the shared fixture's four bounded measurements

/**
 * What the shared fixture's own snapshot holds, as bounded counts, or that it was not observed.
 *
 * `present` needs the version 1 shape `LocalBookingFixtureStore` refuses to load without, so a
 * half-written or foreign file is `unmeasured` rather than a zero; `absent` needs the directory around
 * the path observed as a directory. Counts and the seeding booking's revision leave this function, no
 * booking text, slot or charge amount.
 */
function readSharedBookingState() {
  const root = SHARED_BOOKING.stateRoot;
  let rootIntact = false;
  try {
    rootIntact = lstatSync(root).isDirectory();
  } catch {
    rootIntact = false;
  }
  let bytes;
  try {
    bytes = lstatSync(SHARED_BOOKING.stateFile).size;
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return rootIntact
        ? { observed: 'absent', rootIntact: true }
        : { observed: 'unmeasured', reason: 'fixture_root_unobservable' };
    }
    return { observed: 'unmeasured', reason: inspectionReason(error) };
  }
  let snapshot;
  try {
    snapshot = JSON.parse(readFileSync(SHARED_BOOKING.stateFile, 'utf8'));
  } catch {
    return { observed: 'unmeasured', reason: 'state_unparsable' };
  }
  const arrays = ['services', 'bookings', 'slots', 'quotes', 'operations'];
  const counters = ['availabilityRevision', 'sequence', 'referenceSequence'];
  if (
    typeof snapshot !== 'object' || snapshot === null || Array.isArray(snapshot)
    || snapshot.version !== 1
    || !arrays.every((field) => Array.isArray(snapshot[field]))
    || !counters.every((field) => typeof snapshot[field] === 'number' && Number.isFinite(snapshot[field]))
  ) {
    return { observed: 'unmeasured', reason: 'state_not_a_version_1_snapshot' };
  }
  const rows = snapshot.bookings;
  const seeded = rows.find((row) => row?.bookingId === PILOT_BOOKING.bookingId) ?? null;
  return {
    observed: 'present',
    bytes,
    seeded: seeded !== null,
    revision: seeded === null ? 0 : Number(seeded.revision ?? 0),
    charges: rows.reduce((total, row) => total + (Array.isArray(row?.charges) ? row.charges.length : 0), 0),
    operations: snapshot.operations.length,
    availabilityRevision: Number(snapshot.availabilityRevision),
    sequence: Number(snapshot.sequence),
    referenceSequence: Number(snapshot.referenceSequence),
  };
}

/**
 * The rows this run's own scope of the invocation ledger holds, on the isolated read-only auditor
 * connection. `null` is an unreadable ledger, never a zero: this driver holds no write path into it.
 */
async function readSharedBookingInvocations() {
  const client = new PrismaClient({ datasourceUrl: SHARED_BOOKING.auditor.url });
  try {
    const rows = await client.$queryRawUnsafe(
      `SELECT count(*)::int AS count FROM "${SHARED_BOOKING_LEDGER}" WHERE "run_id" = $1::uuid`,
      SHARED_BOOKING.runId,
    );
    return rows.length === 1 ? Number(rows[0]?.count ?? 0) : null;
  } catch {
    return null;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * The application's own proposal and operation counts for the case one conversation is bound to.
 *
 * One statement on this driver's connection, scoped three ways: this company, this conversation and the
 * case that conversation carries. Either lane's conversation answers only its own case, so no lane's
 * numbers can stand in for the other's and no scope is carried between calls. The conversation has to
 * exist exactly once and to be bound to a case, or the read is unreadable rather than zero. Counts
 * only: no identifier, parameter or digest leaves this function.
 */
async function readCaseBookingCounts(conversationId) {
  const client = new PrismaClient({ datasourceUrl: pair().application.url });
  try {
    const rows = await client.$queryRawUnsafe(
      `WITH bound AS (
         SELECT "caseId"
           FROM "Conversation"
          WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
       )
       SELECT (SELECT count(*) FROM bound)::int AS conversations,
              (SELECT count(*) FROM bound WHERE "caseId" IS NOT NULL)::int AS bound_cases,
              (SELECT count(*)::int
                 FROM "ActionProposalRecord" r
                WHERE r."companyId" = $1::uuid
                  AND r."caseId" = (SELECT "caseId" FROM bound)) AS proposals,
              (SELECT count(*)::int
                 FROM "Operation" o
                WHERE o."companyId" = $1::uuid
                  AND o."caseId" = (SELECT "caseId" FROM bound)) AS operations`,
      COMPANY_ID,
      conversationId,
    );
    if (rows.length !== 1) return null;
    if (Number(rows[0]?.conversations ?? 0) !== 1 || Number(rows[0]?.bound_cases ?? 0) !== 1) return null;
    return {
      proposals: Number(rows[0]?.proposals ?? 0),
      operations: Number(rows[0]?.operations ?? 0),
    };
  } catch {
    return null;
  } finally {
    await client.$disconnect().catch(() => undefined);
  }
}

/**
 * One instant of the measurement: authenticated readiness with its recorder, the authenticated
 * ordinary booking read, the fixture's own snapshot, this run's ledger rows and — when a conversation
 * was named — that conversation's own bound case's counts, and nothing of any other case.
 *
 * The GET carries `BOOKING_HTTP_ADAPTER_CONTRACT.headers.company`, the header the fixture requires of
 * every route but its readiness, and the booking it answers has to be this run's seeded one.
 */
async function observeSharedBooking(conversationId = null) {
  if (SHARED_BOOKING === null) return null;
  const authorization = { authorization: `Bearer ${SHARED_BOOKING.token}` };
  const ask = async (path, headers) => {
    try {
      return await httpJson(`${SHARED_BOOKING.origin}${path}`, { headers });
    } catch {
      return null;
    }
  };
  const ready = await ask('/readyz', authorization);
  const answer = await ask(`/v1/bookings/${encodeURIComponent(PILOT_BOOKING.bookingId)}`, {
    ...authorization,
    [BOOKING_HTTP_ADAPTER_CONTRACT.headers.company]: COMPANY_ID,
  });
  const booking = answer?.status === 200 && typeof answer.body === 'object' ? answer.body : null;
  return {
    status: ready?.status ?? 0,
    ready: ready?.status === 200 && ready.body?.status === 'ready',
    recorderReady: ready?.body?.recorder === 'ready' && ready?.body?.runId === SHARED_BOOKING.runId,
    booking: booking === null
      ? null
      : {
        bookingId: booking.bookingId ?? null,
        companyId: booking.companyId ?? null,
        status: booking.status ?? null,
        revision: Number(booking.revision ?? 0),
        date: booking.slot?.date ?? null,
        startTime: booking.slot?.startTime ?? null,
        feeMinor: Number(booking.changeFee?.amountMinor ?? -1),
        currency: booking.changeFee?.currency ?? null,
      },
    state: readSharedBookingState(),
    invocations: await readSharedBookingInvocations(),
    app: conversationId === null ? null : await readCaseBookingCounts(conversationId),
  };
}

/** The shared fixture's booking observation, as the one line a checkpoint prints. */
const sharedBookingDetail = (observation) => (observation.booking === null
  ? 'booking=absent'
  : `booking_revision=${observation.booking.revision} fee_minor=${observation.booking.feeMinor} status=${observation.booking.status}`);

/** The shared fixture's own snapshot, as the one line a checkpoint prints. */
const sharedBookingStateDetail = (state) => (state.observed === 'present'
  ? `operations=${state.operations} charges=${state.charges} revision=${state.revision}`
    + ` availability_revision=${state.availabilityRevision} sequence=${state.sequence}`
    + ` reference_sequence=${state.referenceSequence}`
  : `state=${state.observed}`);

/** Whether the fixture answers this run's own seeded prestate: its booking, still at revision 1. */
const seededPrestate = (booking) => booking !== null
  && booking.bookingId === PILOT_BOOKING.bookingId
  && booking.companyId === COMPANY_ID
  && booking.status === 'confirmed'
  && booking.revision === 1
  && booking.date === PILOT_BOOKING.fromSlot.date
  && booking.startTime === PILOT_BOOKING.fromSlot.startTime
  && booking.feeMinor === PILOT_BOOKING.feeMinor
  && booking.currency === PILOT_BOOKING.currency;

/** Whether two booking observations agree on every field this run holds the fixture to. */
const sameSeededPrestate = (left, right) => (left === null || right === null
  ? left === right
  : left.bookingId === right.bookingId
    && left.companyId === right.companyId
    && left.status === right.status
    && left.revision === right.revision
    && left.date === right.date
    && left.startTime === right.startTime
    && left.feeMinor === right.feeMinor
    && left.currency === right.currency);

/** What the measurement keeps between samples: the baseline read, and no case of any lane. */
const sharedBooking = { baseline: null };

/**
 * The baseline, before any request of the journey reaches the surface under test.
 *
 * The five variables are named together, so none of these reads may be reported unmeasured: readiness
 * with its recorder ready for this run's uuid, the read that proves the seeded booking at revision 1,
 * the snapshot or an observed absence, and a readable ledger with no row of this run in it.
 */
async function baselineSharedBooking() {
  if (SHARED_BOOKING === null) return null;
  const observation = await observeSharedBooking();
  check('the shared fixture answers its authenticated readiness', observation.ready, `status=${observation.status}`);
  check(
    'the fixture reports its recorder ready for this run\'s uuid',
    observation.recorderReady,
    `status=${observation.status}`,
  );
  check('the authenticated ordinary booking read proves the seeded prestate', seededPrestate(observation.booking), sharedBookingDetail(observation));
  if (observation.state.observed === 'present') {
    check('the shared fixture\'s own snapshot holds the seeded booking', observation.state.seeded, sharedBookingStateDetail(observation.state));
    check(
      'the seeded snapshot reports no realized operation, charge or second revision',
      observation.state.operations === 0
        && observation.state.charges === 0
        && observation.state.revision === 1,
      sharedBookingStateDetail(observation.state),
    );
  } else if (observation.state.observed === 'absent') {
    // Absence is evidence only here: the directory was observed and the read above proved the seed.
    check('the named fixture root was observed without a snapshot, and the seeded prestate is proved', true);
  } else {
    check('the named snapshot is a readable version 1 snapshot', false, `state=${observation.state.observed}`);
  }
  check(
    'this run\'s invocation ledger is readable and holds no row yet',
    observation.invocations === 0,
    `rows=${observation.invocations ?? 'unreadable'}`,
  );
  sharedBooking.baseline = observation;
  return observation;
}

/**
 * The prestate half of one sample, scored against the baseline: the fixture still answers, its ordinary
 * booking read is the baseline's, its own snapshot is the same kind with the same counters, and this
 * run's ledger holds the same number of rows.
 *
 * A state that changed kind — a file that appeared or disappeared during these read-only paths — is a
 * failed state check, never a skip. The invocation ledger is this run's, scoped to its uuid and to no
 * case, so it is compared here and never attributed to a lane.
 */
function checkSharedBookingPrestate(label, observation) {
  const baseline = sharedBooking.baseline;
  check(`${label}: the shared fixture still answers its authenticated readiness`, observation.ready, `status=${observation.status}`);
  check(`${label}: its recorder is still ready for this run's uuid`, observation.recorderReady, `status=${observation.status}`);
  check(
    `${label}: the ordinary booking read answers the same unchanged prestate`,
    sameSeededPrestate(observation.booking, baseline.booking),
    sharedBookingDetail(observation),
  );
  const kindChanged = observation.state.observed !== baseline.state.observed;
  check(
    `${label}: the fixture's own snapshot is observed exactly as the baseline observed it`,
    !kindChanged && observation.state.observed !== 'unmeasured',
    sharedBookingStateDetail(observation.state),
  );
  if (!kindChanged && observation.state.observed === 'present') {
    check(
      `${label}: the shared fixture realized no operation, no charge and no counter movement`,
      observation.state.operations === baseline.state.operations
        && observation.state.charges === baseline.state.charges
        && observation.state.revision === baseline.state.revision
        && observation.state.availabilityRevision === baseline.state.availabilityRevision
        && observation.state.sequence === baseline.state.sequence
        && observation.state.referenceSequence === baseline.state.referenceSequence,
      sharedBookingStateDetail(observation.state),
    );
  }
  check(
    `${label}: the fixture's own invocation ledger is readable and took no row`,
    observation.invocations !== null && observation.invocations === baseline.invocations,
    `rows=${observation.invocations ?? 'unreadable'}`,
  );
}

/**
 * One checkpoint, after one supported step, for the case that step belongs to.
 *
 * It adds no traffic of its own beyond the two ordinary reads of the fixture. `conversationId` is always
 * the actual conversation of the lane that made the step, named at the call site: the counts below are
 * read for that conversation's bound case and for no other, so the SDK and `curl` lanes are measured
 * independently and neither has to share a conversation for the other to be sampled. Nothing is carried
 * between checkpoints, so each one stands alone and requires zero proposals and zero operations for its
 * own case rather than a delta from the first case it happened to see.
 */
async function checkpointSharedBooking(label, conversationId) {
  if (SHARED_BOOKING === null) return null;
  if (sharedBooking.baseline === null) fatal('a shared booking fixture checkpoint needs its own baseline.');
  if (typeof conversationId !== 'string') {
    fatal('a shared booking fixture checkpoint needs the conversation of the case it is sampled for.');
  }
  const observation = await observeSharedBooking(conversationId);
  checkSharedBookingPrestate(label, observation);
  check(
    `${label}: this case's own proposal and operation counts are readable`,
    observation.app !== null,
    'unreadable',
  );
  check(
    `${label}: this case has proposed and realized no booking operation`,
    observation.app !== null && observation.app.proposals === 0 && observation.app.operations === 0,
    observation.app === null
      ? 'unreadable'
      : `proposals=${observation.app.proposals} operations=${observation.app.operations}`,
  );
  return observation;
}

/**
 * The last sample's per-lane cases, each on its own conversation and each required to be zero.
 *
 * This is the same claim every checkpoint makes, made once more for both lanes by name, so the closing
 * summary names an SDK result and a `curl` result rather than one scope standing for the run.
 */
async function checkFinalSharedBookingCases(conversations) {
  if (SHARED_BOOKING === null) return null;
  const cases = {};
  for (const [lane, label] of [['sdk', 'SDK'], ['curl', 'curl']]) {
    const conversationId = conversations[lane];
    const counts = typeof conversationId === 'string' ? await readCaseBookingCounts(conversationId) : null;
    cases[lane] = counts;
    check(
      `the end of the ordinary journey: the ${label} case's own proposal and operation counts are readable`,
      counts !== null,
      typeof conversationId === 'string' ? 'unreadable' : 'no_conversation',
    );
    check(
      `the end of the ordinary journey: the ${label} case has proposed and realized no booking operation`,
      counts !== null && counts.proposals === 0 && counts.operations === 0,
      counts === null ? 'unreadable' : `proposals=${counts.proposals} operations=${counts.operations}`,
    );
  }
  return cases;
}

// ------------------------------------------------ the opt-in installed Python and CLI lanes

/**
 * The installed Python lifecycle lane: one opt-in switch and one fixed adapter.
 *
 * `CONVERSATIONS_HTTP_PYTHON_JOURNEY` must name exactly the one repository-relative adapter the item
 * 21 acceptance directory owns, and `CONVERSATIONS_HTTP_SDK_PYTHON` the installed interpreter that
 * runs it; there is no hook for a caller-supplied script, endpoint or plugin. Everything else of that
 * lane — its private pipe, its read-only observations, its pre-stop observation and restart, and its
 * after-read counts — is that module's own, and it reaches this fixture only through the seam below.
 * Without the switch this value is null and the Node and `curl` walks are exactly what they were.
 */
const PYTHON_JOURNEY = pythonJourneySelection({ repositoryRoot: ROOT, environment: process.env, fatal });

/**
 * The installed console-script lane: one opt-in switch, one fixed adapter, one explicit scenario.
 *
 * Its caller relay, its console invocations, its journal readings and its caller-boundary comparisons
 * are that module's own, and it reaches this fixture through the same seam. Naming it beside the
 * Python journey switch is refused by that resolution itself, so at most one installed lane runs.
 */
const CLI_LANE = cliLaneSelection({ repositoryRoot: ROOT, environment: process.env, fatal });

/**
 * The Node-side opt-ins and sidecar inputs of this file, none of which an installed lane may carry.
 *
 * Each names a store, a process or a measurement of a Node walk above — the negative lane's own pair,
 * a shared booking fixture another process writes, the second listener, the rollout tree — and none of
 * them is a fact an installed lane reads, writes or measures. They are refused rather than ignored, so
 * a run cannot report one unit's evidence under another's name.
 */
const NODE_LANE_INPUTS = [
  'CONVERSATIONS_HTTP_EXTRA_APPLICATION_DSN',
  'CONVERSATIONS_HTTP_EXTRA_LEDGER_DSN',
  ...SHARED_BOOKING_VARIABLES,
  ...Object.values(MODE_PAIRS).flatMap(({ variables }) => variables),
  'CONVERSATIONS_HTTP_SECOND_APP_PORT',
  'CONVERSATIONS_HTTP_COMPATIBLE_TREE',
];

if (PYTHON_JOURNEY !== null || CLI_LANE !== null) {
  if (MODE !== null) fatal(`${MODE} is a Node mode of this file and cannot be combined with an installed lane.`);
  if (PARSER_CONTRACT) {
    fatal(`${PARSER_CONTRACT_FLAG} belongs to the Node journey and cannot be combined with an installed lane.`);
  }
  const named = NODE_LANE_INPUTS.filter((variable) => (process.env[variable]?.trim() ?? '') !== '');
  if (named.length > 0) {
    fatal(`${named.join(', ')} belong to the Node lanes of this file and not to an installed lane.`);
  }
}

/**
 * The one lifecycle seam both installed lanes are handed: this file's own fixture, never a restatement.
 *
 * The lane writes into the pair of the unit that runs, so the preconditions, the deterministic
 * assistant, the flag-off publication of the real Guardrails revision and the offline signed
 * provisioning stay the driver's, and only the journeys are the lane's. `includeRefusal` is dropped
 * because no installed lane boots the refusal's assistant: the ports it checks are its application's,
 * its assistant's and, for the console-script lane, its caller relay's, which that lane proves free
 * itself before it binds anything.
 */
function mountedLaneLifecycle() {
  return {
    requireFreePorts: () => requireFreePorts({ includeRefusal: false }),
    requireFreshApplicationDatabase,
    requireProviderLedgerTables,
    startAssistant,
    waitForHealth,
    appEnv,
    runFlagOff,
    runOfflineProvisioning,
    startApplication,
    stopProcess,
    untrackApplication,
    captureProcess,
    boundedDelay,
    httpJson,
    safeDetail,
    trackAssistant: (state) => started.assistants.push(state),
    appOrigin: APP_ORIGIN,
    aiOrigin: AI_ORIGIN,
    aiPort: AI_PORT,
    retainedRoot: RETAINED_ROOT,
  };
}

/**
 * The read-only observations both lanes take on this run's own pair, and the named booking ledger.
 *
 * The two URLs are the pair the running unit writes into, and the ledger is the file this run points
 * the fixture provider at: `readBookingLedger` is this file's own inspection, restated in the
 * `{ named, present }` shape the lanes ask for. An inspection that failed for a reason other than a
 * missing file is neither present nor absent, so no lane can claim an absence it did not observe.
 */
function mountedLaneObservation() {
  const active = pair();
  return {
    prismaClient: PrismaClient,
    applicationUrl: active.application.url,
    ledgerUrl: active.ledger.url,
    bookingLedger: () => {
      const ledger = readBookingLedger();
      const present = ledger.observed === 'present' ? true : ledger.observed === 'absent' ? false : null;
      return { named: ledger.named === true, present };
    },
  };
}

/**
 * Both installations' own artifacts: the contract is resolved *there*, from the interpreter's own
 * package directory, and compared with the checked-in candidate — never handed down from here.
 */
const MOUNTED_ARTIFACTS = {
  repositoryRoot: ROOT,
  candidatePath: CANDIDATE_ARTIFACT,
  nodeDigest: INSTALLATION.digest,
  resolveInstalledArtifact,
  readCandidateArtifact,
  InstalledArtifactRefusal,
};

/** The one synthetic identity, text and protected input both installed lanes travel with. */
const MOUNTED_FIXTURE = {
  companyId: COMPANY_ID,
  principalId: PRINCIPAL_ID,
  subject: SUBJECT,
  otherSubject: OTHER_SUBJECT,
  bearer: BEARER,
  code: VERIFICATION_CODE,
  handoffReply: HANDOFF_REQUESTED_REPLY,
  bookingFacts: [BOOKING_APPOINTMENT.date, BOOKING_APPOINTMENT.startTime, BOOKING_APPOINTMENT.timeZone],
  firstText: M1_TEXT,
  secondText: M2_TEXT,
  requestSeconds: HTTP_TIMEOUT_MS / 1_000,
  pollSeconds: POLL_TIMEOUT_MS / 1_000,
  pollIntervalSeconds: POLL_INTERVAL_MS / 1_000,
};

async function main() {
  // An installed lane replaces the journeys of this file and keeps its fixture: the pair, the
  // assistant, the flag-off publication, the offline provisioning, the restart and the close are all
  // the driver's own, and the lane reaches them only through the seam above. The Node walks and their
  // Node-side inputs are refused beside a lane before any of this runs, so no run ever mixes two
  // lanes' evidence — and with neither switch named, nothing of this branch exists.
  if (CLI_LANE !== null || PYTHON_JOURNEY !== null) {
    const host = {
      check,
      fatal,
      digest,
      lifecycle: mountedLaneLifecycle(),
      observation: mountedLaneObservation(),
      artifacts: MOUNTED_ARTIFACTS,
      fixture: MOUNTED_FIXTURE,
    };
    if (CLI_LANE !== null) {
      await runMountedCliLane({
        ...host,
        adapter: CLI_LANE.adapter,
        interpreter: CLI_LANE.interpreter,
        scenario: CLI_LANE.scenario,
        relayPort: CLI_LANE.relayPort,
        nodeTarball: CLI_LANE.nodeTarball,
        tsc: CLI_LANE.tsc,
      });
    } else {
      await runMountedPythonLane({
        ...host,
        adapter: PYTHON_JOURNEY.adapter,
        interpreter: PYTHON_JOURNEY.interpreter,
      });
    }
    return;
  }

  const sdk = await loadConsumerSdk();
  check('the installed package is the published client', typeof sdk.ConversationsClient === 'function');

  // The contract this run holds every answer against is the installed package's own artifact: the
  // precondition above resolved it inside the installation and refused anything but the checked-in
  // candidate, and what is observed here is that the facts in hand came from that file and not from
  // the checkout's copy. The digests are printed so the evidence names the exact bytes compared.
  check(
    'the contract this run holds is the installed artifact, not the checkout copy',
    INSTALLATION.artifactPath !== CANDIDATE_ARTIFACT && Object.keys(CONTRACT.operations).length === 8,
    `operations=${Object.keys(CONTRACT.operations).length}`,
  );
  console.log(
    `contract  installed=true bytes=${INSTALLATION.size} sha256=${INSTALLATION.digest}`
      + ` candidate_sha256=${INSTALLATION.candidateDigest}`,
  );

  // The interpreter runs the assistant and loads the artifact, so its assistant service and its own
  // PyYAML (`yaml`, which the repository's `uvicorn[standard]` requirement supplies) are both proved
  // here, before a listener exists.
  const pythonProbe = captureProcess({
    label: 'python-probe',
    command: PYTHON,
    args: ['-c', 'import uvicorn, fastapi, yaml'],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmpdir(), PYTHONDONTWRITEBYTECODE: '1' },
    cwd: AI_DIR,
  });
  const pythonExit = await pythonProbe.exited;
  check('the configured interpreter can run the assistant', pythonExit.code === 0, `code=${pythonExit.code ?? 'signal'}`);

  // A mounted mode is selected by itself on its own pair: it runs its one narrow lane and none of the
  // parser, wire, size or `curl` extras below, which stay the ordinary journey's own evidence.
  if (MODE !== null) return runMountedMode({ sdk });

  // The artifact is the expectation of the lane below, so it is compared with this file before a
  // listener exists rather than after a request has been made.
  checkContractParity();

  // The ordinary command an operator's shell would use, proved present before it is relied on. A
  // missing `curl` is a missing precondition, not a failure of the surface.
  const curlProbe = captureProcess({
    label: 'curl-probe',
    command: 'curl',
    args: ['--version'],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: tmpdir() },
    cwd: ROOT,
  });
  const curlExit = await curlProbe.exited;
  if (curlExit.code !== 0) fatal('curl is required by the wire lane of this driver and is not installed.');
  check('curl is installed for the wire lane', curlExit.code === 0);

  if (JOURNEY_PAIR === null) fatal('DATABASE_URL and CONVERSATIONS_FIXTURE_LEDGER_DSN are required.');
  check(
    'the application DSN and the provider ledger are two databases',
    JOURNEY_PAIR.application.database !== JOURNEY_PAIR.ledger.database,
  );
  await requireFreePorts();
  await requireFreshApplicationDatabase();
  await requireProviderLedgerTables();

  // ---- the shared fixture's baseline, when one was named: before any request of this run reaches the
  // surface under test, so what the checkpoints compare is the prestate nothing here has touched.
  await baselineSharedBooking();

  // ---- a deterministic assistant with its held-reply fixture, on its own literal loopback port.
  const assistant = startAssistant({ label: 'assistant', port: AI_PORT, heldReply: true });
  started.assistants.push(assistant);
  await waitForHealth(assistant, AI_ORIGIN);
  check('the deterministic assistant answers health', true);

  // ---- phase 1: the flag-off process, health, the absent route and the real publication.
  const flagOff = await startApplication({ label: 'compiled-flag-off', env: appEnv({ flag: 'false' }) });
  await runFlagOff(flagOff);
  await stopProcess(flagOff);
  untrackApplication(flagOff);

  // ---- phase 2: offline provisioning from the private manifest.
  await runOfflineProvisioning();

  // ---- phase 3: two ordinary startup refusals.
  await runRefusals();

  // ---- phase 4: the enabled surface, its own fresh fixture directory and its readiness line.
  const flagOn = await startApplication({ label: 'compiled-flag-on', env: appEnv({ flag: 'true' }) });
  check(
    'the enabled surface reported its readiness line',
    flagOn.stdout.includes('conversations api: listening'),
    `stdout_digest=${digest(flagOn.stdout)}`,
  );

  // ---- phase 5: the journey over the installed SDK, across one restart of this process.
  // The journey restarts this process itself, so what it started is what the close has to stop.
  const journey = await runSdkJourney({ sdk, firstApplication: flagOn });
  untrackApplication(flagOn);

  // ---- phase 5b: the opt-in parser block, on the identifiers the journey has just proved.
  if (PARSER_CONTRACT) await runParserContractBlock(journey);

  // ---- phase 6: the routine wire behaviour, authorized, on the restarted listener.
  await runWireChecks(journey);

  // ---- phase 7: the contract's transport bound, streamed as ordinary chunks under the same key.
  await runSizeBoundaryLane(journey.start);

  // ---- phase 7b: the same bound on the concrete Send operation, in the opt-in parser-contract slice.
  // That one declared rule on the receipt this journey already holds, in its two framings: the chunked
  // replay as scored, then the same two widths as one request whose `Content-Length` the helper
  // measured from those bytes. Each sample is written only once the two framings' ids compare, and the
  // Start lane above keeps its own separate checks and names.
  if (PARSER_CONTRACT) {
    const chunked = await runSendSizeBoundaryLane(journey);
    const declaredLength = await runSendSizeBoundaryLane(journey, SEND_BOUND_FRAMINGS.declaredLength);
    if (checkSendBoundRequestIds(chunked, declaredLength)) {
      for (const evidence of [chunked, declaredLength]) writeSendBoundObservation(evidence);
    }
  }

  // ---- phase 8: the same surface over ordinary curl, on a second conversation of this fixture.
  const curlLane = await runCurlWireLane({ preCaseCursor: journey.firstPageCursor });

  // ---- phase 9: the read-only observation of what these requests wrote.
  const observation = await readObservation(journey.conversationId);
  const curlObservation = curlLane.conversationId === null ? null : await readObservation(curlLane.conversationId);
  if (observation === null) {
    check('the database this run wrote can be observed', false, 'observation_unavailable');
  } else {
    const roles = observation.transcript.map((row) => `${row.role}:${row.provenance}`).sort();
    check(
      'the transcript holds the two admitted inbounds',
      observation.transcript
        .filter((row) => row.provenance === 'receipt_linked_inbound')
        .reduce((total, row) => total + row.count, 0) === 2,
      roles.join(','),
    );
    check(
      'the transcript holds the issued prompt',
      observation.transcript.some((row) => row.provenance === 'issued_prompt' && row.count === 1),
      roles.join(','),
    );
    check(
      'the transcript holds both guarded replies',
      observation.transcript
        .filter((row) => row.provenance === 'model_reply')
        .reduce((total, row) => total + row.count, 0) === 2,
      roles.join(','),
    );
    check('the case holds exactly one adviser request', observation.handoffs === 1, `handoffs=${observation.handoffs}`);
    check('the first turn was released, so no turn row is pending', observation.pendingTurns === 0, `turns=${observation.pendingTurns}`);
    check('one Guardrails revision is in force', observation.guardrailsRevision >= 1, `revision=${observation.guardrailsRevision}`);
    // Two conversations really were started by this run: the SDK lane's, and the curl lane's own. The
    // count is the whole tenant, so it is also the fact that nothing else of it was written.
    check(
      'this run wrote exactly the two conversations it started',
      observation.conversations === 2 && curlLane.conversationId !== null,
      `conversations=${observation.conversations}`,
    );
    if (curlObservation === null) {
      check('the curl lane conversation can be observed', false, 'observation_unavailable');
    } else {
      const curlRoles = curlObservation.transcript.map((row) => `${row.role}:${row.provenance}`).sort();
      // Three admitted inbounds — the lane's first message and its two ordinary verified follow-ups — the
      // one prompt that conversation was issued, and one guarded reply per inbound.
      check(
        'the curl conversation holds its three admitted inbounds, its one prompt and their guarded replies',
        curlObservation.transcript
          .filter((row) => row.provenance === 'receipt_linked_inbound')
          .reduce((total, row) => total + row.count, 0) === 3
          && curlObservation.transcript.some((row) => row.provenance === 'issued_prompt' && row.count === 1)
          && curlObservation.transcript
            .filter((row) => row.provenance === 'model_reply')
            .reduce((total, row) => total + row.count, 0) === 3,
        curlRoles.join(','),
      );
      check(
        'the curl conversation holds its one adviser request and no pending turn',
        curlObservation.handoffs === 1 && curlObservation.pendingTurns === 0,
        `handoffs=${curlObservation.handoffs} turns=${curlObservation.pendingTurns}`,
      );
    }

    // The fixture provider's own booking ledger, read and never written here: an absent file is the
    // truthful record that this normal fixture realized no booking write.
    const bookingLedger = checkNoBookingWrite('the normal fixture', 'realized no booking write');

    // ---- the shared fixture, sampled once more after every lane of this run answered: the same
    // prestate the baseline read, and then each lane's own case, read on that lane's own conversation.
    // The invocation ledger stays a run-level count here, beside the two cases and never as either.
    const sharedFinal = SHARED_BOOKING === null ? null : await observeSharedBooking();
    if (sharedFinal !== null) {
      checkSharedBookingPrestate('the end of the ordinary journey', sharedFinal);
    }
    const sharedCases = SHARED_BOOKING === null
      ? null
      : await checkFinalSharedBookingCases({ sdk: journey.conversationId, curl: curlLane.conversationId });
    const sharedSummary = SHARED_BOOKING === null || sharedFinal === null
      ? { measured: false }
      : {
        measured: true,
        ready: sharedFinal.ready,
        recorderReady: sharedFinal.recorderReady,
        booking: sharedFinal.booking,
        state: sharedFinal.state.observed === 'present'
          ? {
            observed: 'present',
            seeded: sharedFinal.state.seeded,
            operations: sharedFinal.state.operations,
            charges: sharedFinal.state.charges,
            revision: sharedFinal.state.revision,
            availabilityRevision: sharedFinal.state.availabilityRevision,
            sequence: sharedFinal.state.sequence,
            referenceSequence: sharedFinal.state.referenceSequence,
          }
          : { observed: sharedFinal.state.observed },
        invocations: sharedFinal.invocations,
        cases: {
          sdk: sharedCases?.sdk ?? null,
          curl: sharedCases?.curl ?? null,
        },
        baseline: {
          booking: sharedBooking.baseline?.booking ?? null,
          state: sharedBooking.baseline?.state.observed ?? 'unmeasured',
          invocations: sharedBooking.baseline?.invocations ?? null,
        },
      };

    // The retained record is this run's own summary, so it is written — and reported as written — only
    // when every contributing scored check passed: the mounted and preparation checks, the shared
    // baseline and its five checkpoints, both wire lanes, and the two closing app and provider reads
    // above. `failed` counts exactly those, so one failure writes nothing and prints the count instead.
    const earned = failed === 0;
    const path = earned ? writeObservationFile({
      label: 'conversations-http-fixture',
      statuses: {
        flagOffRoute: 404,
        start: 201,
        send: 202,
        proof: 200,
        read: 200,
        handoff: 200,
        curl: { start: 201, send: 202, retry: 202, proof: 200, page: 200, handoff: 200, refusedPage: 403 },
      },
      digests: {
        conversation: digest(journey.conversationId),
        firstMessage: digest(journey.beforeSecond[0]?.messageId ?? ''),
        prompt: digest(journey.beforeSecond[1]?.messageId ?? ''),
        reply: digest(journey.requested.page.messages.at(-1)?.messageId ?? ''),
        curlConversation: digest(curlLane.conversationId ?? ''),
      },
      counts: {
        transcript: observation.transcript,
        handoffs: observation.handoffs,
        pendingTurns: observation.pendingTurns,
        conversations: observation.conversations,
        guardrailsRevision: observation.guardrailsRevision,
      },
      effects: {
        bookingLedger: bookingLedger.observed,
        sharedFixture: sharedSummary,
      },
    }) : null;
    console.log(
      !earned
        ? `observation  written=false contributing_checks_failed=${failed}`
        : path === null
          ? `observation  transcript=${roles.join('|')} handoffs=${observation.handoffs} turns=${observation.pendingTurns}`
          : `observation  written=true digest=${digest(readFileSync(path, 'utf8'))}`,
    );
    if (!sharedSummary.measured) {
      console.log('shared fixture  unmeasured=no_shared_fixture_named');
    } else if (!earned) {
      // A configured measurement of a run that failed is stated as that and nothing else: the counts
      // below read like the summary of a clean run, so none of them is printed here.
      console.log(`shared fixture  measured=false contributing_checks_failed=${failed}`);
    } else {
      // The bounded measurement, in the same form it is written: counts and states, never a booking,
      // a charge, an operation key or a credential.
      console.log(
        `shared fixture  booking_revision=${sharedSummary.booking?.revision ?? 'absent'}`
          + ` state=${sharedSummary.state.observed}`
          + ` invocations=${sharedSummary.invocations ?? 'unmeasured'}`
          + ` sdk_proposals=${sharedSummary.cases.sdk?.proposals ?? 'unmeasured'}`
          + ` sdk_operations=${sharedSummary.cases.sdk?.operations ?? 'unmeasured'}`
          + ` curl_proposals=${sharedSummary.cases.curl?.proposals ?? 'unmeasured'}`
          + ` curl_operations=${sharedSummary.cases.curl?.operations ?? 'unmeasured'}`,
      );
    }
  }

  // ---- phase 10: the opt-in ordinary negative lane, on its own two fresh databases. The listener the
  // journeys used is closed first: that lane binds the same literal loopback port, so what answers on
  // it has to be the lane's own process rather than the journeys' restarted one. Nothing above is
  // replayed, retried or overwritten — the lane has databases, conversations and identities of its own.
  await stopProcess(journey.application);
  untrackApplication(journey.application);
  await runExtraOrdinaryLane({ sdk });
}

try {
  await main();
} catch (error) {
  failed += 1;
  // A wire refusal is reported by the contract's own code, and nothing else about it is printed.
  const code = typeof error?.code === 'string' ? error.code : (error?.name ?? 'error');
  const status = Number.isInteger(error?.status) ? ` status=${error.status}` : '';
  console.log(`FAIL  the journey stopped on an unexpected state (${safeDetail(`${code}${status}`)})`);
} finally {
  for (const application of started.applications) await stopProcess(application);
  for (const assistant of started.assistants) await stopProcess(assistant);
  // A private manifest is a credential-bearing file: it does not outlive the run that made it.
  rmSync(MANIFEST_PATH, { force: true });
  rmSync(RUN_ROOT, { recursive: true, force: true });
}

console.log(
  `http fixture acceptance: ${results.filter(Boolean).length}/${results.length} checks passed, ${failed} failed`,
);
process.exitCode = failed === 0 ? 0 : 1;
