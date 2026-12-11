/**
 * The installed Python lifecycle lane: the item 21 half of the mounted fixture driver.
 *
 * The checked-in HTTP fixture driver (`../conversations/http-fixture-acceptance.mjs`) owns the
 * fixture — two literal loopback ports, the deterministic assistant, the flag-off publication of the
 * real Guardrails revision, the offline signed provisioning, two fresh databases, the named booking
 * ledger and the lifecycle close — and keeps its own Node and `curl` walk exactly as it was. This
 * module is the one opt-in seam it dispatches to, and it holds everything that is specific to the
 * installed Python SDK:
 *
 *  * the fixed adapter it may ever run, and the installed interpreter that runs it;
 *  * the private JSON-lines pipe the child and this parent speak, and the bound on each wait;
 *  * the read-only scoped observations the child cannot take for itself, as SQL of this module's
 *    own, on read-only transactions proved to be read-only;
 *  * the one ordinary case's after-read counts, in the application database and in the provider's
 *    own ledger.
 *
 * Nothing of the driver's shared lifecycle is re-implemented here: the caller injects it, explicitly,
 * as `lifecycle`. That is what keeps the default walk untouched — this module is only ever reached
 * when `CONVERSATIONS_HTTP_PYTHON_JOURNEY` names the one fixed adapter.
 *
 * The child is the *installed* distribution, run in isolated mode, never this checkout's `src`
 * layout. Its contract is not sent to it: the child reads the artifact its own installation ships, at
 * the resource path that installation puts it, verifies those bytes against the hand-written accepted
 * pin, and judges every request and answer with the same strict oracle the phase 6 contract group
 * uses. This parent records what the case wrote afterwards, and prints only counts, booleans and
 * digests.
 */

import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, sep } from 'node:path';

/** The one adapter this lane may ever execute, named unchanged by the driver's opt-in switch. */
export const PYTHON_JOURNEY_RELATIVE = 'tests/acceptance/conversations-python/lifecycle_journey.py';

/**
 * The caller-chosen identities of this lane.
 *
 * Its own start key, its two messages and its submission, so nothing of this lane can replay, retry
 * or prove anything of the Node and `curl` journeys — and the reverse holds too, because no two
 * lanes and no two runs ever name the same conversation.
 */
const START_KEY = '1a1a1a1a-1111-4111-8111-111111111101';
const M1 = '1a1a1a1a-1111-4111-8111-111111111102';
const M2 = '1a1a1a1a-1111-4111-8111-111111111103';
const SUBMISSION = '1a1a1a1a-1111-4111-8111-111111111104';

/** The nil UUID: the "no conversation of this run yet" scope of the lane's own before-read. */
const NIL_UUID = '00000000-0000-4000-8000-000000000000';

/** The bounds of the private pipe: one line, and one wait for the child's next line or exit. */
const LINE_LIMIT = 64 * 1024;
const ANSWER_TIMEOUT_MS = 120_000;
const EXIT_TIMEOUT_MS = 30_000;

/** The tail of a child stream this lane keeps, and never prints raw. */
const CAPTURE_LIMIT = 8 * 1024;

/** One canonical hyphenated UUID, the spelling every identifier of this surface uses. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

/** The interpreter search path a child of this lane is given, and nothing else of the environment. */
const CHILD_PATH = process.env.PATH ?? '/usr/bin:/bin';

/**
 * The opt-in switch, resolved before any fixture I/O.
 *
 * `CONVERSATIONS_HTTP_PYTHON_JOURNEY` must name exactly the one repository-relative adapter path
 * above; there is no hook for a caller-supplied script, endpoint or plugin. With it,
 * `CONVERSATIONS_HTTP_SDK_PYTHON` must name the absolute interpreter of a venv the distribution was
 * installed into and which also carries this oracle's own YAML reader, because the child loads the
 * artifact its installation ships rather than a bundle handed to it. Without the switch nothing of
 * this module exists and the driver's own walk is unchanged.
 */
export function pythonJourneySelection({ repositoryRoot, environment, fatal }) {
  const named = environment.CONVERSATIONS_HTTP_PYTHON_JOURNEY?.trim() ?? '';
  if (named === '') return null;
  if (named !== PYTHON_JOURNEY_RELATIVE) {
    fatal(`CONVERSATIONS_HTTP_PYTHON_JOURNEY must name exactly ${PYTHON_JOURNEY_RELATIVE}.`);
  }
  const adapter = join(repositoryRoot, PYTHON_JOURNEY_RELATIVE);
  if (!existsSync(adapter)) fatal('the fixed Python lifecycle adapter is missing from this checkout.');
  const interpreter = environment.CONVERSATIONS_HTTP_SDK_PYTHON?.trim() ?? '';
  if (interpreter === '') fatal('CONVERSATIONS_HTTP_SDK_PYTHON is required.');
  if (!isAbsolute(interpreter)) fatal('CONVERSATIONS_HTTP_SDK_PYTHON must be an absolute path.');
  if (!existsSync(interpreter)) fatal('CONVERSATIONS_HTTP_SDK_PYTHON must name an existing interpreter.');
  return { adapter, interpreter };
}

/**
 * The lane's own read-only observations, as one closure over the injected connection factory.
 *
 * Every statement below runs on a transaction that was put in read-only mode before its first
 * statement and then *proved* to be read-only, so a statement that tried to write would be refused by
 * PostgreSQL rather than by a convention. The relation and column names are fixed literals of this
 * module; every identifier and value a caller supplies travels as a parameter. Nothing here shares a
 * connection with the compiled process.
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
   * The one scoped pre-stop observation: the held turn of exactly this case.
   *
   * It is a single exact join — conversation turn to its accepted receipt to the conversation, on the
   * company as well as the conversation — scoped by company, conversation, client message, principal
   * and start key, and it answers one count and the equality flags of the facts the caller already
   * holds. A missing row, a different principal, a different tenant, a state that is not `accepted`,
   * or a message id or admission instant that is not the one the dropped `202` carried all fail this
   * gate, and no value of the row is returned.
   */
  async function observeOccupiedTurn({ conversationId, clientMessageId, messageId, acceptedAt }) {
    const rows = await readOnlyRows(
      applicationUrl,
      `SELECT count(*)::int AS "count",
              coalesce(bool_and(r."messageId" = $3::uuid), false) AS "messageIdMatches",
              coalesce(bool_and(r."acceptedAt" = $4::timestamptz), false) AS "acceptedAtMatches",
              coalesce(bool_and(r."state"::text = 'accepted'), false) AS "acceptedState",
              coalesce(bool_and(r."principalId" = $5::uuid), false) AS "receiptPrincipalMatches",
              coalesce(bool_and(c."principalId" = $5::uuid), false) AS "conversationPrincipalMatches",
              coalesce(bool_and(c."companyId" = $6::uuid), false) AS "conversationCompanyMatches",
              coalesce(bool_and(c."startKey" = $7::uuid), false) AS "startKeyMatches"
         FROM "ConversationTurn" t
         JOIN "ConversationReceipt" r
           ON r."companyId" = t."companyId"
          AND r."conversationId" = t."conversationId"
          AND r."clientMessageId" = t."clientMessageId"
          AND r."state" = t."state"
         JOIN "Conversation" c
           ON c."companyId" = t."companyId"
          AND c."conversationId" = t."conversationId"
        WHERE t."companyId" = $6::uuid
          AND t."conversationId" = $1::uuid
          AND t."clientMessageId" = $2::uuid`,
      [conversationId, clientMessageId, messageId, acceptedAt, fixture.principalId, fixture.companyId, START_KEY],
    );
    return rows[0] ?? {};
  }

  /** The committed visibility of one conversation, in its committed order. */
  async function observeVisibility(conversationId) {
    const rows = await readOnlyRows(
      applicationUrl,
      `SELECT "messageId"::text AS "messageId", role::text AS "role", provenance::text AS "provenance"
         FROM "ConversationMessageVisibility"
        WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
        ORDER BY "sequence"`,
      [fixture.companyId, conversationId],
    );
    return {
      count: rows.length,
      messageIds: rows.map((row) => String(row.messageId)),
      roles: rows.map((row) => `${row.role}:${row.provenance}`),
      unique: new Set(rows.map((row) => String(row.messageId))).size,
    };
  }

  /**
   * The application-side counts of this tenant, on this lane's own read-only connection.
   *
   * Everything is counted for the one synthetic company and, where the row has a conversation, for
   * the one conversation this lane started, so a shared database cannot contribute somebody else's
   * rows to this run's evidence.
   */
  async function observeApplication(conversationId) {
    const rows = await readOnlyRows(
      applicationUrl,
      `SELECT
         (SELECT count(*)::int FROM "Conversation"
           WHERE "companyId" = $1::uuid) AS "conversations",
         (SELECT count(*)::int FROM "Conversation"
           WHERE "companyId" = $1::uuid AND "conversationId" = $3::uuid
             AND "principalId" = $2::uuid AND "startKey" = $4::uuid) AS "startBindings",
         (SELECT count(*)::int FROM "ConversationReceipt"
           WHERE "companyId" = $1::uuid AND "state"::text = 'accepted') AS "acceptedReceipts",
         (SELECT count(*)::int FROM "ConversationMessageVisibility"
           WHERE "companyId" = $1::uuid
             AND "provenance"::text = 'receipt_linked_inbound') AS "receiptLinkedInbounds",
         (SELECT count(*)::int FROM "ConversationMessageVisibility"
           WHERE "companyId" = $1::uuid
             AND "provenance"::text = 'issued_prompt') AS "issuedPrompts",
         (SELECT count(*)::int FROM "ConversationMessageVisibility"
           WHERE "companyId" = $1::uuid AND "provenance"::text = 'model_reply') AS "modelReplies",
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
         (SELECT count(*)::int FROM "ConversationTurn"
           WHERE "conversationId" = $3::uuid) AS "occupiedTurns",
         (SELECT count(*)::int FROM "ActionProposalRecord"
           WHERE "companyId" = $1::uuid) AS "proposals",
         (SELECT count(*)::int FROM "Operation"
           WHERE "companyId" = $1::uuid) AS "operations",
         (SELECT coalesce(max(revision), 0)::int FROM "GuardSettingsRevisionRecord"
           WHERE "companyId" = $1::uuid) AS "guardRevision"`,
      [fixture.companyId, fixture.principalId, conversationId, START_KEY],
    );
    return rows[0] ?? {};
  }

  /**
   * The provider-owned ledger's counts for this tenant, on its own read-only connection.
   *
   * The ledger is a different database from the application's, and only this company's rows are
   * counted: several fixtures may share one isolated ledger, and a whole-table count would be
   * evidence of somebody else's run.
   */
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

  /**
   * The one realized provider acceptance and verdict, joined by company, verification and issue key,
   * with the invocation rows each of them was realized from.
   *
   * Both realized tables are keyed by the provider's own identities, so this join is what makes the
   * claim "one issue invocation realized one acceptance and one proof invocation realized one
   * verdict" a statement about *this* challenge and not about a count that happens to be one: the two
   * sub-counts are the entries whose company, verification, issue key and correlation are exactly the
   * realized row's own.
   */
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

  /** The application's own proof records: one scope, one verified verdict, one completion and run. */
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
           WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid) AS "completions",
         (SELECT count(*)::int FROM "ConversationProofCompletion"
           WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
             AND state::text = 'completed') AS "completedCompletions",
         (SELECT count(*)::int FROM "ConversationContinuation"
           WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid) AS "continuations",
         (SELECT count(*)::int FROM "ConversationContinuation"
           WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
             AND state::text = 'completed') AS "completedContinuations"`,
      [fixture.companyId, conversationId],
    );
    const scope = await readOnlyRows(
      applicationUrl,
      `SELECT "verificationId"::text AS "verificationId", "issueKey"::text AS "issueKey",
              "challengeAlias"::text AS "challengeAlias"
         FROM "ConversationProofScope"
        WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid`,
      [fixture.companyId, conversationId],
    );
    const verdict = await readOnlyRows(
      applicationUrl,
      `SELECT "reservationId"::text AS "reservationId", "submissionRef"::text AS "submissionRef",
              result::text AS "result"
         FROM "ConversationProofVerdict"
        WHERE "companyId" = $1::uuid AND "conversationId" = $2::uuid
          AND result::text = 'verified'`,
      [fixture.companyId, conversationId],
    );
    return {
      ...(rows[0] ?? {}),
      scope: scope.length === 1 ? scope[0] : null,
      verdict: verdict.length === 1 ? verdict[0] : null,
    };
  }

  return { observeOccupiedTurn, observeVisibility, observeApplication, observeProviderLedger, observeProviderIdentity, observeProof };
}

/** One settled marker, so a wait for the child's next line is never confused with its exit. */
const TIMED_OUT = Symbol('lifecycle timed out');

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
 * Answer one read-only scoped observation the child asked for.
 *
 * The child never holds a DSN: what it asks for is one named scope and the opaque identifiers of its
 * own case, and what comes back is the count and the equality flags — or, for the committed
 * visibility, the ordered opaque message ids it needs to compare its own walk with. Every statement
 * runs on the parent's own read-only connection, and the parent states the facts it read itself.
 */
async function answerObservation(message, observe, check) {
  const scope = String(message.scope ?? '');
  if (scope === 'occupied_turn') {
    const conversationId = String(message.conversationId ?? '');
    const clientMessageId = String(message.clientMessageId ?? '');
    const messageId = String(message.messageId ?? '');
    const acceptedAt = String(message.acceptedAt ?? '');
    if (![conversationId, clientMessageId, messageId].every((value) => UUID.test(value)) || acceptedAt === '') {
      check('the lane named a complete held-turn scope to observe', false, 'scope');
      return null;
    }
    const row = await observe.observeOccupiedTurn({ conversationId, clientMessageId, messageId, acceptedAt });
    check(
      'the held turn is exactly one occupied row of an accepted receipt',
      Number(row.count) === 1 && row.acceptedState === true,
      `count=${row.count ?? 'none'}`,
    );
    check(
      'that row carries the message id and admission instant the dropped 202 carried',
      row.messageIdMatches === true && row.acceptedAtMatches === true,
    );
    check(
      'turn, receipt and conversation name one company, principal and start key',
      row.receiptPrincipalMatches === true
        && row.conversationPrincipalMatches === true
        && row.conversationCompanyMatches === true
        && row.startKeyMatches === true,
    );
    return row;
  }
  if (scope === 'visibility') {
    const conversationId = String(message.conversationId ?? '');
    if (!UUID.test(conversationId)) {
      check('the lane named one conversation to observe', false, 'scope');
      return null;
    }
    const visibility = await observe.observeVisibility(conversationId);
    check(
      'the conversation has a committed ordered visibility of its own',
      visibility.count > 0 && visibility.unique === visibility.count,
      `count=${visibility.count} unique=${visibility.unique}`,
    );
    return visibility;
  }
  check('the lane asked for a scope this driver knows', false, String(scope).slice(0, 40));
  return null;
}

/**
 * The bounded safe summary of one pre-stop sample, built from the result already in memory.
 *
 * It carries a count and the equality flags of this parent's own scoped statement and nothing else:
 * no message id, no admission instant, no conversation, no credential and no key. That is the whole
 * of what an operator needs to read the sample the stop was decided on, and all of it is a fact this
 * parent read itself, so the line can never become a copy of a row.
 */
function occupiedSampleLine(data) {
  const flag = (value) => (value === true ? 'true' : 'false');
  return [
    `count=${Number(data?.count ?? 0)}`,
    `accepted=${flag(data?.acceptedState)}`,
    `msg_eq=${flag(data?.messageIdMatches)}`,
    `adm_eq=${flag(data?.acceptedAtMatches)}`,
    `rcpt_principal_eq=${flag(data?.receiptPrincipalMatches)}`,
    `conv_principal_eq=${flag(data?.conversationPrincipalMatches)}`,
    `company_eq=${flag(data?.conversationCompanyMatches)}`,
    `start_key_eq=${flag(data?.startKeyMatches)}`,
  ].join(' ');
}

/** Whether one pre-stop observation settled every fact the caller already held. */
function heldTurnSettled(data) {
  return data !== null
    && Number(data.count) === 1
    && data.acceptedState === true
    && data.messageIdMatches === true
    && data.acceptedAtMatches === true
    && data.receiptPrincipalMatches === true
    && data.conversationPrincipalMatches === true
    && data.conversationCompanyMatches === true
    && data.startKeyMatches === true;
}

/**
 * Drive the installed Python child over its private pipe for one whole journey.
 *
 * The child is started with the installed SDK's own interpreter in isolated mode, receives its whole
 * configuration as one JSON line on stdin, and never receives a DSN, a path or a secret as an
 * argument. Its stdout is the private control channel and its stderr is kept as a bounded tail that
 * is never printed; what an operator sees are the checks it reports and the checks this parent makes
 * from its own read-only observations. A child that stops answering is killed inside a bound, and the
 * process this lane restarted at the child's request is handed back for the close.
 *
 * One request is a lifecycle action and not a read: `restart` carries the opaque identifiers of the
 * receipt the child was served before its answer was lost. This parent selects and compares that one
 * occupied turn, requires its count and every equality flag, and only then stops the compiled process
 * and starts the same stores and authority again — one round trip, with no second command and no
 * read between the observation and the stop.
 */
async function drivePythonJourney({ interpreter, adapter, config, firstApplication, env, lifecycle, observe, check, digest }) {
  const child = spawn(interpreter, ['-I', adapter], {
    env: { PATH: CHILD_PATH, PYTHONDONTWRITEBYTECODE: '1', TMPDIR: tmpdir() },
    cwd: tmpdir(),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const state = { label: 'python-journey', child, stdout: '', stderr: '', code: undefined, signal: undefined };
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
  // A child that exits before its pipe is closed is a finding, not an unhandled stream error.
  child.stdin.on('error', () => undefined);
  // Nothing of this lane may outlive the driver, including a `fatal` precondition that ends this
  // process while the child is mid-walk: its own pipe is closed and the child is killed there.
  const killChildOnExit = () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  };
  process.once('exit', killChildOnExit);
  const lines = createLineReader(child.stdout, 'the Python lane');
  const reply = (id, payload) => child.stdin.write(`${JSON.stringify({ type: 'reply', id, ok: true, ...payload })}\n`);
  let application = firstApplication;
  let done = null;
  let failed = null;
  try {
    child.stdin.write(`${JSON.stringify(config)}\n`);
    for (;;) {
      const timer = lifecycle.boundedDelay(ANSWER_TIMEOUT_MS);
      const outcome = await Promise.race([lines(), timer.promise.then(() => TIMED_OUT)]);
      timer.clear();
      if (outcome === TIMED_OUT) {
        check('the lane answered each request within its bound', false, 'timeout');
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
        check(`lane ${String(message.name).slice(0, 160)}`, message.ok === true, message.detail ?? '');
        continue;
      }
      if (message.type === 'note') {
        console.log(`python  ${lifecycle.safeDetail(message.text)}`);
        continue;
      }
      if (message.type === 'failed') {
        failed = String(message.reason ?? 'failure').slice(0, 80);
        continue;
      }
      if (message.type === 'done') {
        done = message;
        continue;
      }
      if (message.type === 'restart') {
        const data = await answerObservation(message, observe, check);
        const settled = heldTurnSettled(data);
        check(
          'the held turn settled before the compiled process was stopped',
          settled,
          settled ? '' : 'observation',
        );
        if (!settled) {
          reply(message.id, { ok: false });
          continue;
        }
        // The sample is stated where it was taken, from the result this parent already computed:
        // after the actual stop, the turn was occupied when sampled, with this count and these flags.
        const sample = lifecycle.safeDetail(occupiedSampleLine(data));
        await lifecycle.stopProcess(application);
        console.log(`python lane  the turn was occupied when sampled ${sample}`);
        lifecycle.untrackApplication(application);
        application = await lifecycle.startApplication({ label: 'python-restarted', env });
        const health = await lifecycle.httpJson(`${lifecycle.appOrigin}/health`);
        check(
          'the restarted compiled process answers health on the same stores',
          application.code === undefined && health.status === 200,
          `status=${health.status}`,
        );
        reply(message.id, { ok: true, data });
        continue;
      }
      if (message.type === 'observe') {
        const data = await answerObservation(message, observe, check);
        reply(message.id, data === null ? { ok: false } : { data });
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
  return { conversationId, application, stdout: digest(state.stdout), stderr: digest(state.stderr) };
}

/**
 * The opt-in ordinary journey of the installed Python SDK, on the driver's own fixture.
 *
 * It reuses what the driver already owns — the deterministic assistant, the flag-off publication of
 * the real Guardrails revision, the offline signed provisioning, the two-database precondition, the
 * literal ports, the named booking ledger and the lifecycle close — and replaces only the journeys:
 * one ordinary mounted case is driven by the installed Python distribution, and this parent takes the
 * read-only observations that case cannot take for itself.
 *
 * Before any fixture I/O the two installations are compared with this checkout: the external Node
 * installation's artifact was already resolved and is byte-identical to the candidate, and the
 * Python installation's own artifact is resolved here, from the interpreter's own package directory,
 * and has to be the same bytes. The child then reads that artifact from its own installation and
 * holds its answers against it at the accepted revision, so neither side ever contributes a table the
 * other trusts.
 */
export async function runMountedPythonLane(host) {
  const { lifecycle, artifacts, fixture, observation } = host;
  const check = (name, ok, detail = '') => host.check(`python: ${name}`, ok, detail);
  const fatal = host.fatal;
  const digest = host.digest;

  if (lifecycle.retainedRoot === null) {
    fatal('the Python lifecycle lane needs CONVERSATIONS_HTTP_FIXTURE_ROOT for its named booking ledger.');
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
  check(
    'both installations ship the one contract this checkout carries',
    pythonArtifact.digest === artifacts.nodeDigest && artifacts.nodeDigest === candidate.digest,
    `digest=${pythonArtifact.digest}`,
  );
  console.log(`python lane  contract_sha256=${pythonArtifact.digest}`);

  // ---- the preconditions every lane of this driver shares, before anything is started.
  await lifecycle.requireFreePorts();
  await lifecycle.requireFreshApplicationDatabase();
  await lifecycle.requireProviderLedgerTables();

  const assistant = lifecycle.startAssistant({ label: 'python-assistant', port: lifecycle.aiPort, heldReply: true });
  lifecycle.trackAssistant(assistant);
  await lifecycle.waitForHealth(assistant, lifecycle.aiOrigin);
  check('the deterministic assistant answers health', true);

  const flagOff = await lifecycle.startApplication({ label: 'python-flag-off', env: lifecycle.appEnv({ flag: 'false' }) });
  await lifecycle.runFlagOff(flagOff);
  await lifecycle.stopProcess(flagOff);
  lifecycle.untrackApplication(flagOff);

  await lifecycle.runOfflineProvisioning({ prefix: 'python: ', processLabel: 'python-provision' });

  // ---- the enabled surface, started once and restarted on the one environment below, so what the
  // recovery proves is the first process's durable state on the same stores and authority.
  const environment = lifecycle.appEnv({ flag: 'true' });
  const application = await lifecycle.startApplication({ label: 'python-compiled', env: environment });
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
    application: await observe.observeApplication(NIL_UUID),
    ledger: await observe.observeProviderLedger(),
  };
  check(
    'the application database starts with no conversation of this tenant',
    Number(before.application.conversations) === 0 && Number(before.application.acceptedReceipts) === 0,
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
    baseUrl: lifecycle.appOrigin,
    token: fixture.bearer,
    subject: fixture.subject,
    otherSubject: fixture.otherSubject,
    startKey: START_KEY,
    m1: M1,
    m2: M2,
    submission: SUBMISSION,
    m1Text: fixture.firstText,
    m2Text: fixture.secondText,
    code: fixture.code,
    expectedFacts: fixture.bookingFacts,
    handoffReply: fixture.handoffReply,
    requestTimeoutSeconds: fixture.requestSeconds,
    pollSeconds: fixture.pollSeconds,
    pollIntervalSeconds: fixture.pollIntervalSeconds,
    //: The installed artifact's own digest, measured above. The child resolves the same bytes from
    //: its own installation and refuses them unless they are the accepted pin and this value.
    contractSha256: pythonArtifact.digest,
  };
  const journey = await drivePythonJourney({
    interpreter: host.interpreter,
    adapter: host.adapter,
    config,
    firstApplication: application,
    env: environment,
    lifecycle,
    observe,
    check,
    digest,
  });
  if (journey.application !== application) {
    // The restarted process is this run's to close; the first one was stopped where the child asked.
    lifecycle.untrackApplication(application);
  }
  await lifecycle.stopProcess(journey.application);
  lifecycle.untrackApplication(journey.application);
  if (journey.conversationId === null) return;

  // ---- the trusted after-read: this lane's own counts, on its own read-only connections.
  const after = {
    application: await observe.observeApplication(journey.conversationId),
    ledger: await observe.observeProviderLedger(),
  };
  const proof = await observe.observeProof(journey.conversationId);
  const identity = await observe.observeProviderIdentity();
  const booking = observation.bookingLedger();

  check(
    'this run started exactly one conversation and one start binding of this tenant',
    Number(after.application.conversations) === 1 && Number(after.application.startBindings) === 1,
    `conversations=${after.application.conversations ?? 'unavailable'} bindings=${after.application.startBindings ?? 'unavailable'}`,
  );
  check(
    'the two turns were admitted as two accepted receipts',
    Number(after.application.acceptedReceipts) === 2,
    `receipts=${after.application.acceptedReceipts ?? 'unavailable'}`,
  );
  check(
    'both admissions are projected as receipt-linked inbounds',
    Number(after.application.receiptLinkedInbounds) === 2,
    `inbounds=${after.application.receiptLinkedInbounds ?? 'unavailable'}`,
  );
  check(
    'the case was issued one prompt and answered with two guarded replies',
    Number(after.application.issuedPrompts) === 1 && Number(after.application.modelReplies) === 2,
    `prompts=${after.application.issuedPrompts ?? 'unavailable'} replies=${after.application.modelReplies ?? 'unavailable'}`,
  );
  check(
    'the case holds one requested adviser handoff and its request-only audit',
    Number(after.application.requestedHandoffs) === 1 && Number(after.application.handoffRequestAudits) === 1,
    `handoffs=${after.application.requestedHandoffs ?? 'unavailable'} audits=${after.application.handoffRequestAudits ?? 'unavailable'}`,
  );
  check(
    'the proved case completed its proof and its held continuation once each',
    Number(proof.scopes) === 1
      && Number(proof.verifiedVerdicts) === 1
      && Number(proof.completions) === 1
      && Number(proof.completedCompletions) === 1
      && Number(proof.continuations) === 1
      && Number(proof.completedContinuations) === 1,
    `scopes=${proof.scopes ?? 'unavailable'} runs=${proof.continuations ?? 'unavailable'}`,
  );
  check(
    'no turn is occupied once both turns settled',
    Number(after.application.occupiedTurns) === 0,
    `turns=${after.application.occupiedTurns ?? 'unavailable'}`,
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
    'the provider acceptance and verdict are this case, by company, verification and issue key',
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
  check(
    'the one realized check is the verdict this case holds, by correlation',
    identity !== null && proof.verdict !== null && identity.correlation === proof.verdict.reservationId,
    'correlation',
  );
  // The fixture booking connector keeps no invocation counter of its own — the driver cannot observe
  // one — so the ledger file's absence is the truthful record here: a booking write would have
  // created it, and this ordinary case realized none.
  check(
    'the named booking ledger holds no realized write',
    booking.named === true && booking.present === false,
    `digest=${booking.digest ?? 'none'}`,
  );
  console.log(
    `python lane  conversation=${digest(journey.conversationId)} stdout=${journey.stdout} stderr=${journey.stderr}`,
  );
}
