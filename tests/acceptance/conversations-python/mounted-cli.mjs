/**
 * The installed CLI lane: the item 21 half of the mounted fixture driver for the actual console script.
 *
 * The checked-in HTTP fixture driver (`../conversations/http-fixture-acceptance.mjs`) owns the
 * fixture — two literal loopback ports, the deterministic assistant, the flag-off publication of the
 * real Guardrails revision, the offline signed provisioning, two fresh databases, the named booking
 * ledger and the lifecycle close — and keeps its own Node and `curl` walk exactly as it was. This
 * module is the second opt-in seam it dispatches to, and it holds everything specific to the
 * *installed Python console script* and to the wheel's own example:
 *
 *  * the fixed adapter it may ever run, the installed interpreter that runs it, the one scenario of
 *    the invocation and the caller relay's own literal loopback port;
 *  * the private JSON-lines pipe the child and this parent speak, and the bound on each wait;
 *  * the one helper this parent runs itself, when the scenario's caller is not the console script:
 *    the checked-in `offline-consumer.sh --cli`, on the packed tarball the operator named, so the
 *    ordinary *Node* quickstart is driven on the same fixture with the same readings;
 *  * the read-only scoped observations the child cannot take for itself, as SQL of this module's own,
 *    on read-only transactions proved to be read-only: one ordinary one-turn case, its proof, and the
 *    provider-owned ledger behind it.
 *
 * Nothing of the driver's shared lifecycle is re-implemented here: the caller injects it, explicitly,
 * as `lifecycle`. That is what keeps the default walk untouched — this module is only ever reached
 * when `CONVERSATIONS_HTTP_CLI_LANE` names the one fixed adapter. The caller relay, the drop, the
 * console invocations and the journal readings are the child's own; what this parent adds is what a
 * caller cannot see: the application's rows, the provider ledger's realized rows, and the named
 * booking ledger's absence.
 *
 * The child is the *installed* distribution, run in isolated mode, never this checkout's `src`
 * layout. Its contract is not sent to it: the child reads the artifact its own installation ships,
 * verifies those bytes against the hand-written accepted pin, and judges every request and answer it
 * relays with the same strict oracle the phase 6 contract group uses. This parent records what the
 * case wrote afterwards, and prints only counts, booleans and digests.
 */

import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, sep } from 'node:path';

/** The one adapter this lane may ever execute, named unchanged by the driver's opt-in switch. */
export const CLI_LANE_RELATIVE = 'tests/acceptance/conversations-python/cli_lifecycle.py';

/** The checked-in packed-tarball consumer helper the Node quickstart scenario runs unchanged. */
const OFFLINE_HELPER_RELATIVE = 'tests/acceptance/conversations/offline-consumer.sh';

/** The bound on one helper run: a full offline install, a strict compile and the quickstart. */
const HELPER_TIMEOUT_MS = 600_000;

/** The closed set of scenarios: exactly one is chosen by the invocation, never a default. */
export const CLI_SCENARIOS = Object.freeze([
  'lost-start',
  'lost-send',
  'lost-proof',
  'example',
  'node-quickstart',
]);

/** The nil UUID: the "no conversation of this run yet" scope of the lane's own before-read. */
const NIL_UUID = '00000000-0000-4000-8000-000000000000';

/** The bounds of the private pipe: one line, and one wait for the child's next line or exit. */
const LINE_LIMIT = 64 * 1024;
const ANSWER_TIMEOUT_MS = 600_000;
const EXIT_TIMEOUT_MS = 30_000;

/**
 * The bound on the ordinary work that continues after a console invocation has exited.
 *
 * The application releases the held model reply behind the proof as ordinary asynchronous work: the
 * verified page is committed first, so a caller may read it while the one continuation is still being
 * completed. This lane therefore waits, bounded, on its own read-only observations before it takes
 * the exact counts — never on a second transcript request.
 */
const SETTLE_TIMEOUT_MS = 120_000;
const SETTLE_INTERVAL_MS = 500;

/** The tail of a child stream this lane keeps, and never prints raw. */
const CAPTURE_LIMIT = 8 * 1024;

/** One canonical hyphenated UUID, the spelling every identifier of this surface uses. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The interpreter search path a child of this lane is given, and nothing else of the environment. */
const CHILD_PATH = process.env.PATH ?? '/usr/bin:/bin';

/**
 * The opt-in switch, resolved before any fixture I/O.
 *
 * `CONVERSATIONS_HTTP_CLI_LANE` must name exactly the one repository-relative adapter above; there
 * is no hook for a caller-supplied script, endpoint or plugin. With it, `CONVERSATIONS_HTTP_SDK_PYTHON`
 * must name the absolute interpreter of a venv the distribution was installed into and which also
 * carries this oracle's own YAML reader, and the invocation must name exactly one scenario and the
 * literal loopback port of its caller relay. Without the switch nothing of this module exists and the
 * driver's own walk is unchanged. The two installed lanes are one at a time: naming both is refused
 * rather than resolved to whichever was read first. The `node-quickstart` scenario names two further
 * inputs of its own — the absolute `.tgz` the helper installs and the standalone compiler it compiles
 * with — and no other scenario may carry them.
 */
export function cliLaneSelection({ repositoryRoot, environment, fatal }) {
  const named = environment.CONVERSATIONS_HTTP_CLI_LANE?.trim() ?? '';
  const scenario = environment.CONVERSATIONS_HTTP_CLI_SCENARIO?.trim() ?? '';
  const relayPort = environment.CONVERSATIONS_HTTP_CLI_RELAY_PORT?.trim() ?? '';
  if (named === '') {
    if (
      scenario !== ''
      || relayPort !== ''
      || (environment.CONVERSATIONS_HTTP_CLI_NODE_TARBALL?.trim() ?? '') !== ''
      || (environment.CONVERSATIONS_HTTP_CLI_TSC?.trim() ?? '') !== ''
    ) {
      fatal('CONVERSATIONS_HTTP_CLI_SCENARIO, CONVERSATIONS_HTTP_CLI_RELAY_PORT, CONVERSATIONS_HTTP_CLI_NODE_TARBALL and CONVERSATIONS_HTTP_CLI_TSC are inputs of the CLI lane only.');
    }
    return null;
  }
  if (named !== CLI_LANE_RELATIVE) fatal(`CONVERSATIONS_HTTP_CLI_LANE must name exactly ${CLI_LANE_RELATIVE}.`);
  if ((environment.CONVERSATIONS_HTTP_PYTHON_JOURNEY?.trim() ?? '') !== '') {
    fatal('one installed lane at a time: CONVERSATIONS_HTTP_PYTHON_JOURNEY and CONVERSATIONS_HTTP_CLI_LANE are exclusive.');
  }
  const adapter = join(repositoryRoot, CLI_LANE_RELATIVE);
  if (!existsSync(adapter)) fatal('the fixed Python CLI adapter is missing from this checkout.');
  const interpreter = environment.CONVERSATIONS_HTTP_SDK_PYTHON?.trim() ?? '';
  if (interpreter === '') fatal('CONVERSATIONS_HTTP_SDK_PYTHON is required.');
  if (!isAbsolute(interpreter)) fatal('CONVERSATIONS_HTTP_SDK_PYTHON must be an absolute path.');
  if (!existsSync(interpreter)) fatal('CONVERSATIONS_HTTP_SDK_PYTHON must name an existing interpreter.');
  if (!CLI_SCENARIOS.includes(scenario)) {
    fatal(`CONVERSATIONS_HTTP_CLI_SCENARIO must name exactly one of ${CLI_SCENARIOS.join(', ')}.`);
  }
  if (!/^[0-9]{4,5}$/u.test(relayPort)) {
    fatal('CONVERSATIONS_HTTP_CLI_RELAY_PORT must be one decimal loopback port.');
  }
  const port = Number(relayPort);
  if (!(port > 1024 && port <= 65_535)) fatal('CONVERSATIONS_HTTP_CLI_RELAY_PORT must be a port a process may bind.');
  //: The Node quickstart is the one scenario whose caller is not the installed Python console script:
  //: the parent runs the checked-in offline helper on a packed tarball the operator already produced.
  //: Its two inputs are named here and only for it, so no other scenario can be handed a tarball or a
  //: compiler it would silently ignore.
  const nodeTarball = environment.CONVERSATIONS_HTTP_CLI_NODE_TARBALL?.trim() ?? '';
  const tsc = environment.CONVERSATIONS_HTTP_CLI_TSC?.trim() ?? '';
  if (scenario !== 'node-quickstart') {
    if (nodeTarball !== '' || tsc !== '') {
      fatal('CONVERSATIONS_HTTP_CLI_NODE_TARBALL and CONVERSATIONS_HTTP_CLI_TSC are inputs of the node-quickstart scenario only.');
    }
    return { adapter, interpreter, scenario, relayPort: port };
  }
  if (!isAbsolute(nodeTarball) || !nodeTarball.endsWith('.tgz') || !existsSync(nodeTarball)) {
    fatal('CONVERSATIONS_HTTP_CLI_NODE_TARBALL must name the absolute .tgz npm pack produced.');
  }
  if (!isAbsolute(tsc) || !existsSync(tsc)) {
    fatal('CONVERSATIONS_HTTP_CLI_TSC must name the absolute standalone compiler the helper compiles with.');
  }
  return { adapter, interpreter, scenario, relayPort: port, nodeTarball, tsc };
}

/**
 * The lane's own read-only observations, as one closure over the injected connection factory.
 *
 * Every statement below runs on a transaction that was put in read-only mode before its first
 * statement and then *proved* to be read-only, so a statement that tried to write would be refused by
 * PostgreSQL rather than by a convention. The relation and column names are fixed literals of this
 * module; every identifier and value a caller supplies travels as a parameter. Nothing here shares a
 * connection with the compiled process, and nothing of the application's rows is returned beyond a
 * count, an equality flag or an opaque identity this case already holds.
 */
function observations({ Prisma, applicationUrl, ledgerUrl, fixture }) {
  async function readOnlyRows(url, statement, parameters = []) {
    const client = new Prisma({ datasourceUrl: url });
    try {
      return await client.$transaction(async (transaction) => {
        await transaction.$executeRawUnsafe('SET TRANSACTION READ ONLY');
        const mode = await transaction.$queryRawUnsafe('SHOW transaction_read_only');
        if (mode?.[0]?.transaction_read_only !== 'on') {
          throw new Error('the observation transaction is not read only');
        }
        return await transaction.$queryRawUnsafe(statement, ...parameters);
      });
    } finally {
      await client.$disconnect().catch(() => undefined);
    }
  }

  /**
   * The application-side counts of one conversation of this tenant.
   *
   * Everything is counted for the one synthetic company and, where the row names a conversation, for
   * the one conversation this case started, so a shared database cannot contribute somebody else's
   * rows to this run's evidence. The counts are the ordinary one-turn shape: one start binding, one
   * accepted receipt, one receipt-linked inbound, one issued prompt, one guarded reply, no occupied
   * turn and no handoff.
   */
  async function observeOneTurn(conversationId) {
    const rows = await readOnlyRows(
      applicationUrl,
      `SELECT
         (SELECT count(*)::int FROM "Conversation"
           WHERE "companyId" = $1::uuid) AS "conversations",
         (SELECT count(*)::int FROM "Conversation"
           WHERE "companyId" = $1::uuid AND "conversationId" = $3::uuid
             AND "principalId" = $2::uuid) AS "startBindings",
         (SELECT count(*)::int FROM "ConversationReceipt"
           WHERE "companyId" = $1::uuid AND "conversationId" = $3::uuid) AS "receipts",
         (SELECT count(*)::int FROM "ConversationReceipt"
           WHERE "companyId" = $1::uuid AND "conversationId" = $3::uuid
             AND "state"::text = 'accepted') AS "acceptedReceipts",
         (SELECT count(*)::int FROM "ConversationMessageVisibility"
           WHERE "companyId" = $1::uuid AND "conversationId" = $3::uuid
             AND "provenance"::text = 'receipt_linked_inbound') AS "receiptLinkedInbounds",
         (SELECT count(*)::int FROM "ConversationMessageVisibility"
           WHERE "companyId" = $1::uuid AND "conversationId" = $3::uuid
             AND "provenance"::text = 'issued_prompt') AS "issuedPrompts",
         (SELECT count(*)::int FROM "ConversationMessageVisibility"
           WHERE "companyId" = $1::uuid AND "conversationId" = $3::uuid
             AND "provenance"::text = 'model_reply') AS "modelReplies",
         (SELECT count(*)::int FROM "ConversationTurn"
           WHERE "conversationId" = $3::uuid) AS "occupiedTurns",
         (SELECT count(*)::int FROM "HandoffRecord" h
            JOIN "Conversation" c
              ON c."companyId" = h."companyId" AND c."caseId" = h."caseId"
           WHERE c."conversationId" = $3::uuid) AS "handoffs",
         (SELECT count(*)::int FROM "HandoffRecord" h
            JOIN "Conversation" c
              ON c."companyId" = h."companyId" AND c."caseId" = h."caseId"
           WHERE c."conversationId" = $3::uuid
             AND h.status::text = 'requested') AS "requestedHandoffs",
         (SELECT count(*)::int FROM "AuditEventRecord" a
            JOIN "Conversation" c
              ON c."companyId" = a."companyId" AND c."caseId" = a."caseId"
           WHERE c."conversationId" = $3::uuid
             AND a.details->>'handoffRequestOnly' = 'true') AS "handoffRequestAudits",
         (SELECT count(*)::int FROM "ActionProposalRecord"
           WHERE "companyId" = $1::uuid) AS "proposals",
         (SELECT count(*)::int FROM "Operation"
           WHERE "companyId" = $1::uuid) AS "operations",
         (SELECT coalesce(max(revision), 0)::int FROM "GuardSettingsRevisionRecord"
           WHERE "companyId" = $1::uuid) AS "guardRevision"`,
      [fixture.companyId, fixture.principalId, conversationId],
    );
    return rows[0] ?? {};
  }

  /** The application's own proof records: one scope, one verified verdict and its held completion. */
  async function observeProof(conversationId) {
    const rows = await readOnlyRows(
      applicationUrl,
      `SELECT
         (SELECT count(*)::int FROM "ConversationProofScope"
           WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid) AS "scopes",
         (SELECT count(*)::int FROM "ConversationProofVerdict"
           WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
             AND result::text = 'verified') AS "verifiedVerdicts",
         (SELECT count(*)::int FROM "ConversationProofCompletion"
           WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
             AND state::text = 'completed') AS "completedCompletions",
         (SELECT count(*)::int FROM "ConversationContinuation"
           WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
             AND state::text = 'completed') AS "completedContinuations"`,
      [fixture.companyId, conversationId],
    );
    const scope = await readOnlyRows(
      applicationUrl,
      `SELECT "verificationId"::text AS "verificationId", "issueKey"::text AS "issueKey"
         FROM "ConversationProofScope"
        WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid`,
      [fixture.companyId, conversationId],
    );
    return { ...(rows[0] ?? {}), scope: scope.length === 1 ? scope[0] : null };
  }

  /** The provider-owned ledger's counts for this tenant, on its own read-only connection. */
  async function observeProviderLedger() {
    const rows = await readOnlyRows(
      ledgerUrl,
      `SELECT
         (SELECT count(*)::int FROM conversations_fixture.issuance_invocation
           WHERE company_id = $1::uuid) AS "issuanceInvocations",
         (SELECT count(*)::int FROM conversations_fixture.issuance_acceptance
           WHERE company_id = $1::uuid) AS "issuanceAcceptances",
         (SELECT count(*)::int FROM conversations_fixture.proof_check_invocation
           WHERE company_id = $1::uuid) AS "proofInvocations",
         (SELECT count(*)::int FROM conversations_fixture.proof_check_result
           WHERE company_id = $1::uuid) AS "proofResults"`,
      [fixture.companyId],
    );
    return rows[0] ?? {};
  }

  /** The one realized provider acceptance and verdict, joined on the provider's own identities. */
  async function observeProviderIdentity() {
    const rows = await readOnlyRows(
      ledgerUrl,
      `SELECT a.verification_id::text AS "verificationId", a.issue_key::text AS "issueKey",
              r.correlation::text AS "correlation", r.outcome AS "outcome",
              (SELECT count(*)::int FROM conversations_fixture.issuance_invocation i
                WHERE i.company_id = a.company_id
                  AND i.verification_id = a.verification_id
                  AND i.issue_key = a.issue_key) AS "issueInvocations",
              (SELECT count(*)::int FROM conversations_fixture.proof_check_invocation p
                WHERE p.company_id = r.company_id
                  AND p.verification_id = r.verification_id
                  AND p.issue_key = r.issue_key
                  AND p.correlation = r.correlation) AS "checkInvocations"
         FROM conversations_fixture.issuance_acceptance a
         JOIN conversations_fixture.proof_check_result r
           ON r.company_id = a.company_id
          AND r.verification_id = a.verification_id
          AND r.issue_key = a.issue_key
        WHERE a.company_id = $1::uuid`,
      [fixture.companyId],
    );
    return rows.length === 1 ? rows[0] : null;
  }

  return {
    observeOneTurn,
    observeProof,
    observeProviderLedger,
    observeProviderIdentity,
  };
}

/** One settled marker, so a wait for the child's next line is never confused with its exit. */
const TIMED_OUT = Symbol('cli lane timed out');

/** Read one stream as bounded lines, without ever waiting on a stream that has ended. */
function createLineReader(stream, label) {
  let buffer = '';
  const waiters = [];
  let ended = false;
  const wake = () => {
    for (const settle of waiters.splice(0)) settle();
  };
  stream.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    wake();
  });
  stream.once('end', () => {
    ended = true;
    wake();
  });
  stream.once('error', () => {
    ended = true;
    wake();
  });
  return async function next() {
    for (;;) {
      const index = buffer.indexOf('\n');
      if (index !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        return line;
      }
      if (buffer.length > LINE_LIMIT) {
        throw new Error(`${label} wrote one line beyond this lane's bound`);
      }
      if (ended) {
        if (buffer === '') return null;
        const line = buffer;
        buffer = '';
        return line;
      }
      await new Promise((settle) => waiters.push(settle));
    }
  };
}

/**
 * Drive the installed child over its private pipe for one whole scenario.
 *
 * The child is started with the installed SDK's own interpreter in isolated mode, receives its whole
 * configuration as one JSON line on stdin, and never receives a DSN, a path or a secret as an
 * argument. Its stdout is the private control channel and its stderr is kept as a bounded tail that
 * is never printed; what an operator sees are the checks it reports and the checks this parent makes
 * from its own read-only observations. A child that stops answering is killed inside a bound.
 *
 * `onReady`, when the scenario has a caller of this parent's own, is what runs once the child has
 * bound its relay: the helper is started on this fixture's origin and this loop resumes on the lines
 * the child wrote meanwhile. Nothing else calls it.
 */
async function driveCliCase({ interpreter, adapter, config, lifecycle, check, digest, onReady }) {
  const child = spawn(interpreter, ['-I', adapter], {
    env: { PATH: CHILD_PATH, PYTHONDONTWRITEBYTECODE: '1', TMPDIR: tmpdir() },
    cwd: tmpdir(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const state = { child, stdout: '', stderr: '', code: undefined, signal: undefined };
  child.stdout.on('data', (chunk) => {
    state.stdout = (state.stdout + chunk.toString('utf8')).slice(-CAPTURE_LIMIT);
  });
  child.stderr.on('data', (chunk) => {
    state.stderr = (state.stderr + chunk.toString('utf8')).slice(-CAPTURE_LIMIT);
  });
  state.exited = new Promise((settle) => {
    child.once('exit', (code, signal) => {
      state.code = code;
      state.signal = signal;
      settle({ code, signal });
    });
  });
  child.stdin.on('error', () => undefined);
  const killChildOnExit = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  process.once('exit', killChildOnExit);
  const lines = createLineReader(child.stdout, 'the CLI lane');
  let done = null;
  let failed = null;
  let helper = null;
  try {
    child.stdin.write(`${JSON.stringify(config)}\n`);
    for (;;) {
      const timer = lifecycle.boundedDelay(ANSWER_TIMEOUT_MS);
      const outcome = await Promise.race([lines(), timer.promise.then(() => TIMED_OUT)]);
      timer.clear();
      if (outcome === TIMED_OUT) {
        check('the lane answered within its bound', false, 'timeout');
        break;
      }
      if (outcome === null) break;
      const text = String(outcome).trim();
      if (text === '') continue;
      let message = null;
      try {
        message = JSON.parse(text);
      } catch {
        message = null;
      }
      if (message === null || typeof message !== 'object') {
        check('the lane writes one JSON line at a time', false, 'not_json');
        break;
      }
      if (message.type === 'check') {
        check(`${String(message.name).slice(0, 160)}`, message.ok === true, message.detail ?? '');
        continue;
      }
      if (message.type === 'note') {
        console.log(`cli  ${lifecycle.safeDetail(message.text)}`);
        continue;
      }
      if (message.type === 'failed') {
        failed = String(message.reason ?? 'failure').slice(0, 80);
        continue;
      }
      if (message.type === 'ready') {
        //: The one scenario whose caller this parent runs itself: the child has bound its relay and
        //: holds the fixture open, so the named helper is started here, on this fixture's own origin.
        if (onReady === undefined) {
          check('the lane spoke a request this driver knows', false, 'ready');
          break;
        }
        helper = onReady(message);
        continue;
      }
      if (message.type === 'done') {
        done = message;
        continue;
      }
      check('the lane spoke a request this driver knows', false, String(message.type).slice(0, 40));
      break;
    }
  } finally {
    process.removeListener('exit', killChildOnExit);
    if (state.code === undefined) {
      const grace = lifecycle.boundedDelay(EXIT_TIMEOUT_MS);
      const settled = await Promise.race([state.exited, grace.promise]);
      grace.clear();
      if (settled === null) child.kill('SIGKILL');
      const closing = lifecycle.boundedDelay(EXIT_TIMEOUT_MS);
      await Promise.race([state.exited, closing.promise]);
      closing.clear();
    }
  }
  check(
    'the lane exited cleanly and reported its own end',
    state.code === 0 && failed === null && done?.status === 'ok',
    failed === null ? `code=${state.code ?? 'signal'}` : `failure=${failed}`,
  );
  const conversationId =
    typeof done?.conversationId === 'string' && UUID.test(done.conversationId) ? done.conversationId : null;
  check('the lane names the conversation it really started', conversationId !== null, 'conversation');
  return { conversationId, helper, stdout: digest(state.stdout), stderr: digest(state.stderr) };
}

/**
 * The opt-in ordinary scenario of the installed console script, on the driver's own fixture.
 *
 * It reuses what the driver already owns — the deterministic assistant, the flag-off publication of
 * the real Guardrails revision, the offline signed provisioning, the two-database precondition, the
 * literal ports, the named booking ledger and the lifecycle close — and replaces only the journeys:
 * one scenario of the installed console script, or the packaged example, is driven at a caller
 * boundary this parent does not enter, and this parent takes the read-only observations that case
 * cannot take for itself.
 *
 * The `node-quickstart` scenario keeps the same fixture and the same after-reads, and changes only
 * who calls it: the checked-in offline helper runs the *packaged Node quickstart* of the named
 * tarball against this lane's own relay, which forwards every request unchanged, drops nothing and
 * judges every answer with the installed contract's oracle. This lane's observations are the same
 * ones, so the two ordinary quickstarts are compared on one fixture rather than on two.
 */
export async function runMountedCliLane(host) {
  const { lifecycle, artifacts, fixture, observation } = host;
  const check = (name, ok, detail = '') => host.check(`cli: ${name}`, ok, detail);
  const fatal = host.fatal;
  const digest = host.digest;

  if (lifecycle.retainedRoot === null) {
    fatal('the CLI lane needs CONVERSATIONS_HTTP_FIXTURE_ROOT for its named booking ledger.');
  }
  const appOrigin = new URL(lifecycle.appOrigin);
  const aiOrigin = new URL(lifecycle.aiOrigin);
  const relayOrigin = new URL(`http://${appOrigin.hostname}:${host.relayPort}`);
  if ([appOrigin.port, aiOrigin.port].map(Number).includes(host.relayPort)) {
    fatal('CONVERSATIONS_HTTP_CLI_RELAY_PORT must differ from the application and assistant ports.');
  }
  if (
    host.scenario === 'node-quickstart'
    && (typeof host.nodeTarball !== 'string' || host.nodeTarball === ''
      || typeof host.tsc !== 'string' || host.tsc === '')
  ) {
    fatal('the node-quickstart scenario needs the named tarball and the pinned compiler of its lane.');
  }
  for (const [label, origin] of [
    ['application', appOrigin],
    ['assistant', aiOrigin],
    ['relay', relayOrigin],
  ]) {
    let listening = false;
    try {
      await fetch(`${origin.origin}/health`, { signal: AbortSignal.timeout(1_000) });
      listening = true;
    } catch {
      listening = false;
    }
    if (listening) fatal(`the ${label} port ${origin.port} already answers: stop that process or name another port.`);
  }
  const probe = lifecycle.captureProcess({
    label: 'sdk-probe',
    command: host.interpreter,
    args: ['-I', '-c', 'import json, teekirol_conversations; print(json.dumps(list(teekirol_conversations.__path__)))'],
    env: { PATH: CHILD_PATH, PYTHONDONTWRITEBYTECODE: '1' },
    cwd: tmpdir(),
  });
  const probed = await probe.exited;
  check('the installed interpreter answers its own package location', probed.code === 0, `code=${probed.code ?? 'signal'}`);
  let directories = null;
  try {
    directories = JSON.parse(probe.stdout);
  } catch {
    directories = null;
  }
  if (!Array.isArray(directories) || directories.length !== 1) {
    fatal('the installed Python SDK did not resolve exactly one package directory.');
  }
  let installedRoot = null;
  try {
    installedRoot = realpathSync(String(directories[0]));
  } catch {
    fatal('the installed Python package directory could not be resolved.');
  }
  if (installedRoot === artifacts.repositoryRoot || installedRoot.startsWith(`${artifacts.repositoryRoot}${sep}`)) {
    fatal('the installed Python SDK must be resolved outside this checkout.');
  }
  const pythonArtifact = (() => {
    try {
      return artifacts.resolveInstalledArtifact({ installedRoot });
    } catch (error) {
      if (error instanceof artifacts.InstalledArtifactRefusal) {
        return fatal(`the installed Python artifact is refused (${error.code}): ${error.message}.`);
      }
      return fatal(`the installed Python artifact could not be resolved (${error?.code ?? error?.name ?? 'error'}).`);
    }
  })();
  const candidate = artifacts.readCandidateArtifact(artifacts.candidatePath);
  check(
    'the installed Python package ships the checked-in contract bytes',
    pythonArtifact.size === candidate.size && pythonArtifact.digest === candidate.digest,
    `digest=${pythonArtifact.digest}`,
  );
  console.log(`cli lane  scenario=${host.scenario} contract_sha256=${pythonArtifact.digest}`);

  // ---- the preconditions every lane of this driver shares, before anything is started.
  await lifecycle.requireFreePorts();
  await lifecycle.requireFreshApplicationDatabase();
  await lifecycle.requireProviderLedgerTables();

  const assistant = lifecycle.startAssistant({ label: 'cli-assistant', port: lifecycle.aiPort, heldReply: true });
  lifecycle.trackAssistant(assistant);
  await lifecycle.waitForHealth(assistant, lifecycle.aiOrigin);
  check('the deterministic assistant answers health', true);

  const flagOff = await lifecycle.startApplication({ label: 'cli-flag-off', env: lifecycle.appEnv({ flag: 'false' }) });
  await lifecycle.runFlagOff(flagOff);
  await lifecycle.stopProcess(flagOff);
  lifecycle.untrackApplication(flagOff);

  await lifecycle.runOfflineProvisioning({ prefix: 'cli: ', processLabel: 'cli-provision' });

  const environment = lifecycle.appEnv({ flag: 'true' });
  const application = await lifecycle.startApplication({ label: 'cli-compiled', env: environment });
  check(
    'the enabled surface reported its readiness line',
    application.stdout.includes('conversations api: listening'),
    `stdout_digest=${digest(application.stdout)}`,
  );

  const observe = observations({
    Prisma: observation.prismaClient,
    applicationUrl: observation.applicationUrl,
    ledgerUrl: observation.ledgerUrl,
    fixture,
  });

  // ---- the trusted before-read, on this lane's own read-only connections.
  const before = {
    application: await observe.observeOneTurn(NIL_UUID),
    ledger: await observe.observeProviderLedger(),
  };
  check(
    'the application database starts with no conversation of this tenant',
    Number(before.application.conversations) === 0 && Number(before.application.receipts) === 0,
    `conversations=${before.application.conversations ?? 'unavailable'}`,
  );
  check(
    'the provider ledger starts with no row of this tenant',
    ['issuanceInvocations', 'issuanceAcceptances', 'proofInvocations', 'proofResults'].every(
      (key) => Number(before.ledger[key] ?? -1) === 0,
    ),
    'ledger',
  );

  const config = {
    scenario: host.scenario,
    baseUrl: lifecycle.appOrigin,
    relayPort: host.relayPort,
    token: fixture.bearer,
    subject: fixture.subject,
    messageText: fixture.firstText,
    verificationCode: fixture.code,
    //: The installed artifact's own digest, measured above. The child resolves the same bytes from
    //: its own installation and refuses them unless they are the accepted pin and this value.
    contractSha256: pythonArtifact.digest,
  };

  /**
   * Run the checked-in offline helper's own `--cli` stage once, on this fixture.
   *
   * The helper is the packed-tarball consumer walk that already exists; this lane does not restate it
   * and does not touch the package or the quickstart it installs. It is given a private environment of
   * this run only — the relay origin, the bearer and the subject it must have — and the protected
   * synthetic input as a private 0600 file, never as an argument or a terminal. The compiled Node and
   * the standalone compiler are named explicitly on its PATH, so what runs is this run's Node and the
   * compiler the group resolved, and nothing an operator's shell happens to hold.
   */
  function runNodeQuickstartHelper() {
    const directory = mkdtempSync(join(tmpdir(), 'conversations-node-quickstart-'));
    const protectedInput = join(directory, 'input.txt');
    writeFileSync(protectedInput, `${fixture.firstText}\n${fixture.code}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    chmodSync(protectedInput, 0o600);
    check(
      'the helper input is one private 0600 file outside the checkout',
      (statSync(protectedInput).mode & 0o777) === 0o600
        && realpathSync(directory) !== artifacts.repositoryRoot
        && !realpathSync(directory).startsWith(`${artifacts.repositoryRoot}${sep}`),
      'input',
    );
    const toolPath = [dirname(process.execPath), dirname(host.tsc), '/usr/bin', '/bin'].join(delimiter);
    let helperOutcome = null;
    try {
      const record = spawnSync(
        '/bin/bash',
        [join(artifacts.repositoryRoot, OFFLINE_HELPER_RELATIVE), host.nodeTarball, '--cli', protectedInput],
        {
          cwd: directory,
          env: {
            PATH: toolPath,
            TSC: host.tsc,
            TEEKIROL_URL: relayOrigin.origin,
            TEEKIROL_TOKEN: fixture.bearer,
            TEEKIROL_SUBJECT: fixture.subject,
            HOME: directory,
            TMPDIR: directory,
            LANG: 'C.UTF-8',
            LC_ALL: 'C.UTF-8',
          },
          encoding: 'utf8',
          timeout: HELPER_TIMEOUT_MS,
          maxBuffer: 8 * 1024 * 1024,
        },
      );
      const lines = String(record.stdout ?? '').split('\n');
      const okLines = lines.filter((line) => line.startsWith('  ok  ')).length;
      const passed = lines.some((line) => line.trim() === 'offline consumer passed');
      const summary = lines.find((line) => line.startsWith('cli: ')) ?? '';
      const stateRun = summary.startsWith('cli: state exit 0');
      const resumed = summary.startsWith('cli: state exit 75') && summary.includes('resume exit 0');
      const stage = /^FAIL \[([a-z]+)\]/mu.exec(String(record.stderr ?? ''))?.[1] ?? 'none';
      check(
        'the existing offline helper completed every stage it ran on the named tarball',
        record.status === 0 && passed,
        `exit=${record.status ?? record.signal ?? 'signal'} stage=${stage}`,
      );
      check(
        'the helper ran the packaged quickstart in its own real Node state run',
        stateRun || resumed,
        stateRun ? 'state' : resumed ? 'resume' : 'state',
      );
      check(
        'the helper kept its own journal and invocation-output privacy readings in that run',
        lines.some((line) => line.includes('the attempt journal is 0600 and holds only origin, phase and opaque identifiers'))
          && lines.some((line) => line.includes('no invocation output or journal entry carried the message text')),
        `ok=${okLines}`,
      );
      console.log(
        `cli lane  quickstart helper checks=${okLines} state=${stateRun ? 'complete' : resumed ? 'resumed' : 'unknown'}`,
      );
      helperOutcome = { checks: okLines, stateRun, resumed };
    } finally {
      // The helper's own synthetic input is this run's to remove: it is unlinked after the
      // subprocess returns, whatever the record holds, so no copy of the text outlives the stage.
      rmSync(protectedInput, { force: true });
    }
    check(
      'the helper input is unlinked with its subprocess and leaves no copy outside the checkout',
      !existsSync(protectedInput),
      'input',
    );
    return helperOutcome;
  }

  const outcome = await driveCliCase({
    interpreter: host.interpreter,
    adapter: host.adapter,
    config,
    lifecycle,
    check,
    onReady: host.scenario === 'node-quickstart' ? runNodeQuickstartHelper : undefined,
    digest,
  });
  if (host.scenario === 'node-quickstart') {
    check(
      'the named helper ran while the relay held this fixture open',
      outcome.helper !== null && outcome.helper.checks > 0,
      outcome.helper === null ? 'helper' : `checks=${outcome.helper.checks}`,
    );
  }

  // ---- the ordinary asynchronous settlement behind the console script's own exit.
  // The case is complete at the caller boundary — the resumed invocation read its verified page — but
  // the application releases the held model reply after that page was committed, so the conversation
  // is written before its one continuation finishes. This waits, bounded, on this lane's own
  // read-only observations while the application still runs: one completed continuation, the one
  // model reply, and no turn still occupied. Only then are the exact final counts taken below.
  let polls = 0;
  let settled = false;
  if (outcome.conversationId !== null) {
    const conversationId = outcome.conversationId;
    const bound = lifecycle.boundedDelay(SETTLE_TIMEOUT_MS);
    try {
      for (;;) {
        polls += 1;
        const [turn, proof] = await Promise.all([
          observe.observeOneTurn(conversationId),
          observe.observeProof(conversationId),
        ]);
        if (
          Number(proof.completedContinuations) === 1
          && Number(turn.modelReplies) === 1
          && Number(turn.occupiedTurns) === 0
        ) {
          settled = true;
          break;
        }
        const interval = lifecycle.boundedDelay(SETTLE_INTERVAL_MS);
        const which = await Promise.race([
          interval.promise.then(() => 'interval'),
          bound.promise.then(() => 'bound'),
        ]);
        interval.clear();
        if (which === 'bound') break;
      }
    } finally {
      bound.clear();
    }
  }

  await lifecycle.stopProcess(application);
  lifecycle.untrackApplication(application);
  if (outcome.conversationId === null) return;
  check(
    'the one held continuation settled behind the exit before the final counts',
    settled,
    `polls=${polls}`,
  );

  // ---- the trusted after-read: this lane's own counts, on its own read-only connections.
  const after = {
    application: await observe.observeOneTurn(outcome.conversationId),
    ledger: await observe.observeProviderLedger(),
  };
  const proof = await observe.observeProof(outcome.conversationId);
  const identity = await observe.observeProviderIdentity();
  const booking = observation.bookingLedger();

  check(
    'this run started exactly one conversation and one start binding of this tenant',
    Number(after.application.conversations) === 1 && Number(after.application.startBindings) === 1,
    `conversations=${after.application.conversations ?? 'unavailable'} bindings=${after.application.startBindings ?? 'unavailable'}`,
  );
  check(
    'the one turn was admitted as one accepted receipt and projected once',
    Number(after.application.receipts) === 1
      && Number(after.application.acceptedReceipts) === 1
      && Number(after.application.receiptLinkedInbounds) === 1,
    `receipts=${after.application.receipts ?? 'unavailable'} inbounds=${after.application.receiptLinkedInbounds ?? 'unavailable'}`,
  );
  check(
    'the case was issued one prompt and answered with one held reply',
    Number(after.application.issuedPrompts) === 1 && Number(after.application.modelReplies) === 1,
    `prompts=${after.application.issuedPrompts ?? 'unavailable'} replies=${after.application.modelReplies ?? 'unavailable'}`,
  );
  check(
    'the case completed its proof and released its held continuation once each',
    Number(proof.scopes) === 1
      && Number(proof.verifiedVerdicts) === 1
      && Number(proof.completedCompletions) === 1
      && Number(proof.completedContinuations) === 1,
    `scopes=${proof.scopes ?? 'unavailable'} verdicts=${proof.verifiedVerdicts ?? 'unavailable'}`,
  );
  check(
    'no turn is occupied once the one turn settled',
    Number(after.application.occupiedTurns) === 0,
    `turns=${after.application.occupiedTurns ?? 'unavailable'}`,
  );
  check(
    'the case requested no adviser handoff and realized none',
    Number(after.application.handoffs) === 0
      && Number(after.application.requestedHandoffs) === 0
      && Number(after.application.handoffRequestAudits) === 0,
    `handoffs=${after.application.handoffs ?? 'unavailable'}`,
  );
  check(
    'the active guard revision is the one this run published',
    Number(after.application.guardRevision) >= 1,
    `revision=${after.application.guardRevision ?? 'unavailable'}`,
  );
  check(
    'the case realized no proposal and dispatched no operation',
    Number(after.application.proposals) === 0 && Number(after.application.operations) === 0,
    `proposals=${after.application.proposals ?? 'unavailable'} operations=${after.application.operations ?? 'unavailable'}`,
  );
  check(
    'the provider realized exactly one issue invocation and one acceptance',
    Number(before.ledger.issuanceInvocations ?? -1) === 0
      && Number(after.ledger.issuanceInvocations ?? -1) === 1
      && Number(before.ledger.issuanceAcceptances ?? -1) === 0
      && Number(after.ledger.issuanceAcceptances ?? -1) === 1,
    `invocations=${after.ledger.issuanceInvocations ?? 'unavailable'} acceptances=${after.ledger.issuanceAcceptances ?? 'unavailable'}`,
  );
  check(
    'the provider realized exactly one proof check and one matched verdict',
    Number(before.ledger.proofInvocations ?? -1) === 0
      && Number(after.ledger.proofInvocations ?? -1) === 1
      && Number(before.ledger.proofResults ?? -1) === 0
      && Number(after.ledger.proofResults ?? -1) === 1
      && identity?.outcome === 'matched',
    `invocations=${after.ledger.proofInvocations ?? 'unavailable'} results=${after.ledger.proofResults ?? 'unavailable'}`,
  );
  check(
    'the provider acceptance is this case, by company, verification and issue key',
    identity !== null
      && proof.scope !== null
      && identity.verificationId === proof.scope.verificationId
      && identity.issueKey === proof.scope.issueKey,
    'identity',
  );
  check(
    'each realized provider row was entered once, under its own issue key and correlation',
    identity !== null && Number(identity.issueInvocations) === 1 && Number(identity.checkInvocations) === 1,
    `issue_entries=${identity?.issueInvocations ?? 'none'} check_entries=${identity?.checkInvocations ?? 'none'}`,
  );
  // The fixture booking connector keeps no invocation counter of its own — the driver cannot observe
  // one — so the ledger file's absence is the truthful record here: a booking write would have
  // created it, and this ordinary one-turn case realized none. No pre-dedup invocation count is
  // claimed for it.
  check(
    'the named booking ledger holds no realized write',
    booking.named === true && booking.present === false,
    `digest=${booking.digest ?? 'none'}`,
  );
  console.log(
    `cli lane  conversation=${digest(outcome.conversationId)} stdout=${outcome.stdout} stderr=${outcome.stderr}`,
  );
}
