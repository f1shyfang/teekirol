import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { migrate, schemaUrl } from './db.mjs';
import { ROOT as root, loopbackProblem, pythonPath } from './env.mjs';
import { check, section } from './report.mjs';
import { start, stop } from '../../team/lib/harness.mjs';



async function port() {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') return reject(new Error('no loopback port'));
      server.close((error) => error ? reject(error) : resolve(address.port));
    });
  });
}

async function runChild(label, script, args, env, logFile) {
  const handle = start(label, process.execPath, [script, ...args], { cwd: root, env });
  let timer;
  try {
    const result = await Promise.race([handle.exited, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} exceeded the rehearsal deadline`)), 150_000);
    })]);
    return { ...result, stdout: handle.log.join('') };
  } finally {
    clearTimeout(timer);
    await stop(handle);
    await writeFile(logFile, handle.log.join(''), { mode: 0o600 });
  }
}

export async function runPersistedShadow({ url, outDir, run, mode = 'shadow' }) {
  const checks = [];
  try {
    const refused = loopbackProblem(url);
    if (refused !== null) throw new Error(refused);
    const database = schemaUrl(url, `${run}_${mode}`);
    await mkdir(outDir, { recursive: true, mode: 0o700 });
    const setup = await migrate(database, 'coach-shadow-migrate');
    const migrationReport = join(outDir, 'shadow-migration.log');
    await writeFile(migrationReport, setup.log, { mode: 0o600 });
    if (!setup.ok) throw new Error(`the isolated shadow schema migration failed (see ${migrationReport})`);
    const fixtureDir = join(outDir, 'shadow-fixture');
    await mkdir(fixtureDir, { mode: 0o700 });
    const [apiPort, webPort, aiPort] = await Promise.all([port(), port(), port()]);
    const actorCases = '3b2dc41a-adf6-4a9f-bc43-372264524c1e';
    const env = {
      DATABASE_URL: database,
      PILOT_API_PORT: String(apiPort), PILOT_WEB_PORT: String(webPort), PILOT_AI_PORT: String(aiPort),
      PILOT_PYTHON: pythonPath(), CONCIERGE_AI_URL: `http://127.0.0.1:${aiPort}`,
      CONCIERGE_FIXTURE_DIR: fixtureDir, CONCIERGE_ANALYTICS_ENABLED: '1', CONCIERGE_TEAM_ENABLED: '0',
      CONCIERGE_VERIFICATION_CODE: '442233', CONCIERGE_VERIFICATION_CONTACT: '+61412345678',
      CONCIERGE_ANALYTICS_READER_ID: '0be984f1-d20c-4fb9-9e92-b88b5d7e7925',
      CONCIERGE_ANALYTICS_REVIEWER_ID: '6bcc94ba-e06f-4cc8-ac4e-004f3824ffa5',
      CONCIERGE_OPERATOR_TOKEN: randomUUID(),
      CONCIERGE_ANALYTICS_READER_TOKEN: randomUUID(),
      CONCIERGE_ANALYTICS_REVIEWER_TOKEN: randomUUID(),
      CONCIERGE_ANALYTICS_READER_CAPABILITIES: 'aggregate_read',
      CONCIERGE_ANALYTICS_REVIEWER_CAPABILITIES: 'aggregate_read,billing_review',
      CONCIERGE_ANALYTICS_READER_CASES: actorCases, CONCIERGE_ANALYTICS_REVIEWER_CASES: actorCases,
      ...(mode === 'fresh' ? {
        CONCIERGE_ANALYTICS_AUTHOR_ID: '7a7bb49b-635a-4ad7-a6de-f56d09d01b83',
        CONCIERGE_ANALYTICS_AUTHOR_TOKEN: randomUUID(),
        CONCIERGE_ANALYTICS_AUTHOR_CAPABILITIES: 'billing_review,billing_adjudication',
        CONCIERGE_ANALYTICS_AUTHOR_CASES: actorCases,
      } : {}),
    };
    const pilot = await runChild('coach-shadow-pilot', join(root, 'tests/acceptance/pilot/run-pilot.mjs'), [],
      { ...env, CONCIERGE_MODE: '' }, join(outDir, 'shadow-pilot.log'));
    if (pilot.code !== 0) throw new Error(`the normal shadow pilot exited with status ${pilot.code}`);
    const clock = await runChild('coach-shadow-clock', fileURLToPath(import.meta.url), ['clock', mode],
      { ...env, CONCIERGE_MODE: 'fixture' }, join(outDir, 'shadow-clock.log'));
    const prefix = 'COACH_CLOCK_RESULT ';
    const resultLine = clock.stdout.split('\n').find((line) => line.startsWith(prefix));
    if (resultLine === undefined) throw new Error(`the real shadow clock check exited with status ${clock.code}`);
    const report = JSON.parse(resultLine.slice(prefix.length));
    for (const [index, evidence] of report.result.entries()) {
      checks.push(check(`coach.${mode}.persisted-clock.${index + 1}`,
        evidence.expected, evidence.actual ?? null, evidence.name, [report.caseId, report.operationId]));
    }
    if (clock.code !== 0 && checks.every((row) => row.status === 'pass')) {
      throw new Error(`the shadow clock check exited with status ${clock.code}`);
    }
  } catch (error) {
    checks.push(check(`coach.${mode}.persisted-clock`, { completed: true },
      { completed: false }, error instanceof Error ? error.message : String(error)));
  }
  return section(`persisted-${mode}-clock`, mode === 'retention' ? 'Independent proof and audit clocks' : 'Persisted booking clock and contact', checks);
}

/** Materialize two trusted pre-existing delivery states; only the local ledger can attest the older effect. */
async function olderMerchantReceipt({ client, operation, at, require, fixtureDir, verify }) {
  const { companyId, caseId } = operation;
  const { createLocalOutreachLedger } = require('@teekirol/integrations/outreach');
  const { createConciergeStore } = require('@teekirol/db');
  const ledger = createLocalOutreachLedger(join(fixtureDir, 'coach-merchant-ledger'));
  const digest = `sha256:${'a'.repeat(64)}`;
  const grantId = randomUUID();
  const proposalId = randomUUID();
  const validUntil = new Date(at + 86_400_000);
  const historicalAt = new Date(at - 73 * 3_600_000);
  const { older, newer } = await client.$transaction(async (tx) => {
    await tx.outreachConsent.create({ data: {
      grantId, companyId, caseId, proposalId, requestId: 'coach-shadow-historical-consent',
      terms: {}, consentDigest: digest, status: 'expired', proposedAt: historicalAt, expiresAt: validUntil,
      directoryId: 'fixture-directory', directoryVersion: '2026-04-01.1', merchantRef: 'fixture.merchant',
    } });
    async function createHistory(state, offset) {
      const runId = randomUUID();
      const taskId = randomUUID();
      const intentId = randomUUID();
      const preparedAt = new Date(historicalAt.getTime() + offset);
      const sendKey = `coach-shadow-${runId}`;
      const threadRef = `fixture.thread.${runId}`;
      await tx.coordinationRun.create({ data: {
        companyId, caseId, runId, grantId, requestId: sendKey, requestDigest: digest,
        templateId: 'fixture-template', templateVersion: '1.0.0', status: state === 'unknown' ? 'cancelled' : 'answered',
        deadline: validUntil, createdAt: preparedAt, updatedAt: preparedAt,
      } });
      await tx.coordinationTask.create({ data: {
        companyId, runId, taskId, stepKey: 'contact-fixture', role: 'outreach', capability: 'outreach_send',
        projection: 'outreach_task', dependsOn: [], state: 'completed', maxAttempts: 3, updatedAt: preparedAt,
      } });
      await tx.outreachDelivery.create({ data: {
        intentId, companyId, caseId, runId, taskId, grantId, proposalId, sendKey,
        consentDigest: digest, directoryId: 'fixture-directory', directoryVersion: '2026-04-01.1',
        merchantRef: 'fixture.merchant', destinationRef: 'fixture.destination', channel: 'email',
        questionId: 'fixture-question', questionVersion: '1.0.0', providerAccountRef: 'fixture-account',
        threadRef, replyHandleDigest: digest, attempt: 1, maxAttempts: 3, state, leaseGeneration: 1,
        preparedAt, expiresAt: validUntil, lastAttemptAt: preparedAt, requiresReconciliation: state === 'unknown',
        ...(state === 'accepted' ? { providerReceiptRef: 'fixture.receipt.already-settled', acknowledgedAt: preparedAt } : {}),
      } });
      return { runId, intentId, sendKey, threadRef };
    }
    return { older: await createHistory('unknown', 0), newer: await createHistory('accepted', 1_000) };
  });
  const store = createConciergeStore({ prisma: client, clock: () => new Date(at) });
  const outstanding = () => store.transaction(companyId, ({ coordination }) =>
    coordination.deliveries.listOutstandingForCase(companyId, caseId));
  verify('older cancelled delivery remains outstanding with Team disabled',
    (await outstanding()).map((entry) => entry.intentId), [older.intentId]);
  verify('no receipt exists in the independent local ledger before lookup',
    ledger.read({ companyId, sendKey: older.sendKey }), null);
  return async () => {
    ledger.install({
      version: 1, transportId: 'coach-shadow-synthetic', companyId, caseId, sendKey: older.sendKey,
      channel: 'email', destinationRef: 'fixture.destination', subject: 'Fixture booking enquiry',
      question: 'Was the local fixture enquiry delivered?', messageDigest: digest, replyHandleDigest: digest,
      threadRef: older.threadRef, providerReceiptRef: 'fixture.receipt.historical-delivery',
      state: 'accepted', recordedAt: historicalAt.toISOString(), expiresAt: validUntil.toISOString(), effectCount: 1,
    });
    const receipt = ledger.read({ companyId, sendKey: older.sendKey });
    if (receipt === null) throw new Error('The local historical receipt disappeared.');
    const before = createHash('sha256').update(await readFile(ledger.filePathFor(companyId, older.sendKey))).digest('hex');
    const settle = () => store.transaction(companyId, ({ coordination }) =>
      coordination.deliveries.reconcile({
        companyId, caseId, runId: older.runId, intentId: older.intentId, expectedLeaseGeneration: 1,
        state: 'accepted', recordedAt: new Date(at).toISOString(), providerReceiptRef: receipt.providerReceiptRef,
      }));
    const first = await settle();
    const second = await settle();
    verify('only the old delivery settles through the scoped repository',
      { first: first.kind, second: second.kind, outstanding: (await outstanding()).length,
        newer: (await client.outreachDelivery.findUnique({ where: { intentId: newer.intentId } }))?.providerReceiptRef },
      { first: 'recorded', second: 'already_recorded', outstanding: 0, newer: 'fixture.receipt.already-settled' });
    verify('receipt replay leaves the independent historical ledger unchanged',
      createHash('sha256').update(await readFile(ledger.filePathFor(companyId, older.sendKey))).digest('hex'), before);
  };
}

/** Move a previously eligible case through the proof and audit clocks independently. */
async function retentionClock({ operation, client, require, maintenance, setClock, current, verify }) {
  const { companyId, caseId } = operation;
  const [binding] = await client.$queryRaw`
    SELECT a."dispatchAt"
    FROM "AnalyticsEntitlement" e
    JOIN "AnalyticsShadowDecision" d ON d."companyId" = e."companyId" AND d."decisionId" = e."currentDecisionId"
    JOIN "AnalyticsDispatchAuthorization" a ON a."companyId" = d."companyId" AND a."caseId" = d."caseId"
      AND a."authorizationId"::text = d."authority"->>'dispatchAuthorizationId'
    WHERE e."companyId" = ${companyId}::uuid AND e."caseId" = ${caseId}::uuid
  `;
  if (binding === undefined) throw new Error('The retained positive control has no dispatch authority.');
  const { createConciergeStore } = require('@teekirol/db');
  const cutoff = binding.dispatchAt.getTime() + 7 * 86_400_000;
  let milliseconds = cutoff - 1;
  const advance = (value) => { milliseconds = value; setClock(value); };
  const clock = () => new Date(milliseconds);
  const store = createConciergeStore({ prisma: client, clock });
  const tenant = (work) => store.transaction(companyId, ({ analytics }) => work(analytics));
  const sweep = () => tenant((analytics) => analytics.inventory.runBackfill({ pageSize: 2, maxPages: 30 }));
  const subject = await client.analyticsSubject.findFirstOrThrow({ where: { companyId, caseId } });
  advance(cutoff - 1);
  await maintenance();
  verify('previously eligible survives one millisecond before seven days', (await current())?.unitCount, 1);
  advance(cutoff);
  await maintenance();
  verify('the same current unit is withdrawn at seven days', (await current())?.unitCount, 0);
  await sweep();
  await maintenance();
  verify('rolling proof expiry survives a fresh inventory scan', (await current())?.unitCount, 0);
  await tenant((analytics) => analytics.retention.setSchedule({ sourceDays: 7, derivedDays: 7, auditDays: 3 }));
  const ref = await tenant((analytics) => analytics.retention.recordDeletionEpoch({
    scope: 'case', scopeId: caseId, reason: 'fixture_audit_lifetime',
    effectiveAt: clock().toISOString(), recordedAt: clock().toISOString(),
  }));
  const auditRows = () => client.analyticsDeletionEpoch.count({ where: { companyId, epoch: ref.epoch } });
  advance(cutoff + 3 * 86_400_000 - 1);
  await maintenance();
  verify('minimal audit remains one millisecond before configured three days', await auditRows(), 1);
  advance(cutoff + 3 * 86_400_000);
  await maintenance();
  verify('the configured boundary purges the audit envelope', await auditRows(), 0);
  const fence = await tenant((analytics) => analytics.retention.readSubjectFence({ subjectId: subject.subjectId }));
  verify('the audit purge preserves the durable fence and removes its rationale',
    { epoch: fence?.tombstoneEpoch ?? null, reason: fence?.tombstoneReason ?? null },
    { epoch: ref.epoch, reason: null });
  await sweep();
  await maintenance();
  const links = await client.analyticsEvidenceLink.count({ where: { companyId, subjectId: subject.subjectId, deletedAt: null } });
  verify('audit purge and fresh replay restore neither evidence nor a unit',
    { links, units: (await current())?.unitCount ?? null }, { links: 0, units: 0 });
}

/** Verify the protected disposition endpoint and refusal to reuse the original effect after reopening. */
async function adjudicateClock({ apiUrl, caseScope, messageId, client, require, now, setClock, maintenance, current, verify }) {
  const { companyId, caseId } = caseScope;
  const { createConciergeStore } = require('@teekirol/db');
  const [hold] = await client.$queryRaw`
    SELECT h."holdId", h."dispositionRevision", s."sourceGeneration"
    FROM "AnalyticsResolutionHold" h
    JOIN "AnalyticsSubject" s ON s."companyId" = h."companyId" AND s."caseId" = h."caseId"
    WHERE h."companyId" = ${companyId}::uuid AND h."caseId" = ${caseId}::uuid
      AND h."canonicalMessageId" = ${messageId}::uuid
  `;
  if (hold === undefined) throw new Error('The authentic objection did not produce an adjudicable hold.');
  const path = `${apiUrl}/analytics/cases/${caseId}/holds/${hold.holdId}/dispositions`;
  const request = {
    revision: hold.dispositionRevision, evidenceGeneration: hold.sourceGeneration,
    requestKey: 'coach-persisted-dispute', disposition: 'remain_disputed',
    reason: 'The synthetic complaint remains disputed pending independent corroboration.',
  };
  const post = async (token, body) => {
    const result = await fetch(path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: result.status, ...await result.json() };
  };
  const reviewer = process.env.CONCIERGE_ANALYTICS_REVIEWER_TOKEN;
  const denied = await post(process.env.CONCIERGE_ANALYTICS_READER_TOKEN, request);
  const stale = await post(reviewer, { ...request, evidenceGeneration: hold.sourceGeneration + 1 });
  const accepted = await post(reviewer, request);
  await maintenance();
  const repeated = await post(reviewer, request);
  const conflict = await post(reviewer, { ...request, reason: 'A changed request using the original key.' });
  const [decisions] = await client.$queryRaw`
    SELECT count(*)::int n FROM "AnalyticsHoldDisposition"
    WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid AND "holdId" = ${hold.holdId}::uuid
  `;
  verify('billing adjudication requires scope and the current revision, then replays one exact decision',
    {
      statuses: [denied.status, stale.status, accepted.status, repeated.status, conflict.status],
      disposition: accepted.data?.state ?? null,
      same: repeated.data?.recordId === accepted.data?.recordId && repeated.data?.replayed === true,
      decisions: decisions.n, units: (await current())?.unitCount ?? null,
    },
    { statuses: [403, 409, 200, 200, 409], disposition: 'open', same: true, decisions: 1, units: 0 });

  const store = createConciergeStore({ prisma: client, clock: () => new Date(now()) });
  const transition = (status) => store.transaction(companyId, ({ cases }) =>
    cases.updateStatus(companyId, caseId, status, new Date(now()).toISOString()));
  setClock(now() + 3_600_000);
  await transition('open');
  await maintenance();
  verify('a persisted reopen holds the same ticket at zero', (await current())?.unitCount, 0);
  setClock(now() + 3_600_000);
  await transition('resolved');
  setClock(now() + 72 * 3_600_000);
  await maintenance();
  const facts = await client.analyticsLifecycleEvent.findMany({
    where: { companyId, caseId, kind: { in: ['case_reopened', 'case_re_resolved'] } },
    orderBy: { effectiveAt: 'asc' },
  });
  verify('a repeated resolved state cannot qualify the pre-reopen merchant effect at any deadline',
    { lifecycle: facts.map((event) => event.kind), units: (await current())?.unitCount ?? null },
    { lifecycle: ['case_reopened', 'case_re_resolved'], units: 0 });
}

/** Each variant supplies a distinct synthetic import of the same original business effect. */
async function persistedAuthorityVariants({ client, operation, now, setClock, maintenance, readBoth, expectedReads, ledgerPath, verify }) {
  const { companyId, caseId, operationId } = operation;
  const baseline = await client.analyticsDispatchAuthorization.findFirstOrThrow({
    where: { companyId, caseId, operationId },
  });
  const before = createHash('sha256').update(await readFile(ledgerPath)).digest('hex');
  const histories = [
    {
      name: 'wrong confirmer subject', reason: 'wrong_confirmer_subject', state: 'excluded',
      patch: { confirmationActorId: '2a2b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d' },
    },
    {
      name: 'operator-only confirmation', reason: 'operator_only_confirmation', state: 'excluded',
      patch: {
        actorKind: 'operator', actorId: '2a2b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d',
        confirmationActorId: '2a2b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d',
      },
    },
    {
      name: 'wrong verified booking', reason: 'wrong_verified_booking', state: 'excluded',
      patch: { resourceId: '2a2b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d' },
    },
    {
      name: 'verification expired at dispatch', reason: 'missing_historical_binding', state: 'hold',
      patch: { verification: { ...baseline.verification, dispatch: {
        ...baseline.verification.dispatch, expiresAt: baseline.dispatchAt.toISOString(),
      } } },
    },
    { name: 'missing historical binding', reason: 'missing_historical_binding', state: 'hold', patch: null },
  ];
  // Replacing a local imported row exercises ordinary capture and does not disable any trigger.
  const importProof = (patch) => client.$transaction(async (tx) => {
    await tx.analyticsDispatchAuthorization.deleteMany({ where: { companyId, caseId, operationId } });
    if (patch !== null) await tx.analyticsDispatchAuthorization.create({ data: { ...baseline, ...patch } });
  });
  try {
    for (const variant of histories) {
      setClock(now() + 1_000);
      await importProof(variant.patch);
      const immediate = await readBoth();
      await maintenance();
      const latest = await client.analyticsShadowDecision.findFirstOrThrow({
        where: { companyId, caseId }, orderBy: { revision: 'desc' },
      });
      verify(`persisted history: ${variant.name} suppresses eligibility for its exact gate`, {
        immediate, settled: await readBoth(), state: latest.state, reason: latest.reasons.includes(variant.reason),
      }, {
        immediate: expectedReads(0), settled: expectedReads(0), state: variant.state, reason: true,
      });
    }
  } finally {
    setClock(now() + 1_000);
    await importProof({});
    await maintenance();
  }
  verify('restoring the original proof revalidates the same booking and original entitlement', {
    reads: await readBoth(), stable: createHash('sha256').update(await readFile(ledgerPath)).digest('hex') === before,
    keys: await client.analyticsEntitlement.count({ where: { companyId, caseId } }),
  }, { reads: expectedReads(1), stable: true, keys: 1 });
}

async function freshResolution({
  operation, effect, app, client, composition, require, ledgerPath, now, setClock,
  maintenance, current, readBoth, expectedReads, verify,
}) {
  const { companyId, caseId } = operation;
  const { createConciergeStore } = require('@teekirol/db');
  const { createActionProposal } = require('@teekirol/shared-types');
  const { createPolicyRegistry } = require(join(root, 'apps/api/dist/concierge/policy.js'));
  const { GuardDecisionService } = require('@teekirol/guardrails');
  const { createGuardUnitOfWork } = require(join(root, 'apps/api/dist/guardrails/unit-of-work.js'));
  const { authoritativeQuoteFrom } = require(join(root, 'apps/api/dist/concierge/booking-facts.js'));
  const gateway = 'http://127.0.0.1:' + app.getHttpServer().address().port;
  const first = await client.caseMessage.findFirstOrThrow({
    where: { companyId, caseId, direction: 'inbound' }, orderBy: { createdAt: 'asc' },
  });
  const session = await composition.sessions.findByAddress(first.address);
  if (session === null) throw new Error('The fresh second-resolution fixture could not find the original scope.');
  const post = async (path, body, token) => {
    const response = await fetch(gateway + path, {
      method: 'POST', headers: {
        'content-type': 'application/json',
        ...(token === undefined ? { 'x-teekirol-chat-session': session.sessionId } : { authorization: `Bearer ${token}` }),
      }, body: JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
  const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
  const original = await readFile(ledgerPath);
  const originalEntitlement = await client.analyticsEntitlement.findFirstOrThrow({ where: { companyId, caseId } });
  setClock(now() + 3_600_000);
  const contact = { clientMessageId: randomUUID(), text: 'Thank you, I received the confirmation and have no further request.' };
  const followup = await post('/channels/web-chat/messages', contact);
  const duplicate = await post('/channels/web-chat/messages', contact);
  const hold = await client.analyticsResolutionHold.findFirstOrThrow({
    where: { companyId, caseId, canonicalMessageId: followup.data.messageId },
  });
  verify('ordinary harmless follow-up is held before worker and transport replay is canonical',
    { accepted: followup.status, same: followup.data.messageId === duplicate.data.messageId, read: await readBoth() },
    { accepted: 202, same: true, read: expectedReads(0) });
  await maintenance();
  const path = `/analytics/cases/${caseId}/holds/${hold.holdId}/dispositions`;
  const version = () => client.analyticsSubject.findFirstOrThrow({ where: { companyId, caseId } });
  const reviewer = process.env.CONCIERGE_ANALYTICS_REVIEWER_TOKEN;
  const adjudicator = process.env.CONCIERGE_ANALYTICS_AUTHOR_TOKEN;
  const disputedBody = {
    revision: 0, evidenceGeneration: (await version()).sourceGeneration, requestKey: 'coach-fresh-open-dispute',
    disposition: 'remain_disputed', reason: 'Check the independently retained receipt before closing the synthetic follow-up.',
  };
  const open = await post(path, disputedBody, reviewer);
  const conflictingReviewer = await post(path, {
    ...disputedBody, requestKey: 'coach-fresh-competing-exclusion', disposition: 'exclude_wrong_effect',
    reason: 'The other reviewer proposes exclusion using the previously observed revision.',
  }, adjudicator);
  const clear = {
    revision: 1, evidenceGeneration: (await version()).sourceGeneration, requestKey: 'coach-fresh-clear-dispute',
    disposition: 'clear_harmless', reason: 'The independent receipt and applied booking match this case and the customer confirmed receipt.',
  };
  const denied = await post(path, clear, reviewer);
  const handled = await post(path, clear, adjudicator);
  const repeated = await post(path, clear, adjudicator);
  const conflict = await post(path, { ...clear, reason: 'Different causal evidence with the same key.' }, adjudicator);
  await maintenance();
  const restored = await client.analyticsEntitlement.findFirstOrThrow({ where: { companyId, caseId } });
  verify('independent adjudication clears only its named harmless hold and preserves the first maturity clock', {
    statuses: [open.status, conflictingReviewer.status, denied.status, handled.status, repeated.status, conflict.status],
    exact: handled.data.data?.recordId === repeated.data.data?.recordId && repeated.data.data?.replayed === true,
    current: await readBoth(),
    originalDeadline: restored.observationDeadline?.toISOString() === originalEntitlement.observationDeadline?.toISOString(),
    originalKey: restored.entitlementKey === originalEntitlement.entitlementKey,
    oldLedger: sha(await readFile(ledgerPath)) === sha(original),
  }, { statuses: [200, 409, 403, 200, 200, 409], exact: true, current: expectedReads(1), originalDeadline: true, originalKey: true, oldLedger: true });
  if (handled.status !== 200) throw new Error('Independent harmless clearance was refused: ' + JSON.stringify(handled.data));

  const store = createConciergeStore({ prisma: client, clock: () => new Date(now()) });
  const transition = (status) => store.transaction(companyId, ({ cases }) =>
    cases.updateStatus(companyId, caseId, status, new Date(now()).toISOString()));
  const oldOriginal = await client.serviceCase.findFirstOrThrow({ where: { companyId, caseId } });
  setClock(now() + 60_000);
  await transition('open');
  setClock(now() + 60_000);
  await transition('resolved');
  setClock(now() + 72 * 3_600_000);
  await maintenance();
  const oldReasons = await client.analyticsShadowDecision.findFirstOrThrow({
    where: { companyId, caseId }, orderBy: { revision: 'desc' },
  });
  verify('an isolated old effect cannot mature a recorded re-resolution even with no open hold', {
    unit: (await current())?.unitCount,
    open: await client.analyticsResolutionHold.count({ where: { companyId, caseId, state: 'open' } }),
    oldEffectGate: oldReasons.reasons.includes('reopened_pending_re_resolution'),
  }, { unit: 0, open: 0, oldEffectGate: true });

  setClock(now() + 60_000);
  const objection = await post('/channels/web-chat/messages', {
    clientMessageId: randomUUID(), text: 'The replacement time still needs to be verified against the booking.',
  });
  const secondHold = await client.analyticsResolutionHold.findFirstOrThrow({
    where: { companyId, caseId, canonicalMessageId: objection.data.messageId },
  });
  const secondPath = `/analytics/cases/${caseId}/holds/${secondHold.holdId}/dispositions`;
  const corroborated = {
    revision: 0, evidenceGeneration: (await version()).sourceGeneration, requestKey: 'coach-fresh-corroborated',
    disposition: 'clear_corroborated', reason: 'The independently applied second change corroborates the new confirmation before this disposition.',
  };
  const premature = await post(secondPath, corroborated, reviewer);
  verify('ordinary clearance cannot reuse a resolution that precedes the named objection',
    { status: premature.status, held: (await current())?.unitCount }, { status: 403, held: 0 });

  setClock(now() + 60_000);
  await transition('open');
  const proofAt = new Date(now()).toISOString();
  const renewed = await post('/channels/web-chat/verification', { caseId, action: 'booking.update', requestNewCode: true });
  const verified = await post('/channels/web-chat/verification', {
    caseId, action: 'booking.update', code: process.env.CONCIERGE_VERIFICATION_CODE,
  });
  verify('fresh ordinary verification is renewed on the same reopened case',
    [renewed.status, verified.status, verified.data.outcome], [200, 200, 'verified']);
  if (verified.data.outcome !== 'verified') throw new Error('The regular verification route refused the reopened fixture: ' + JSON.stringify([renewed.data, verified.data]));

  const ledger = JSON.parse(original.toString('utf8'));
  const booked = ledger.bookings.find((row) => row.companyId === companyId && row.bookingId === effect.record.bookingId);
  if (booked === undefined) throw new Error('The independent fixture has no original booking scope.');
  const candidate = ledger.slots.find((row) => row.companyId === companyId && row.serviceId === booked.serviceId &&
    row.taken < row.capacity && (row.slot.date !== booked.slot.date || row.slot.startTime !== booked.slot.startTime));
  if (candidate === undefined) throw new Error('The independent fixture has no fresh available slot.');
  const quoteRead = await composition.booking.read({ kind: 'quote', bookingId: booked.bookingId, toSlot: candidate.slot },
    { companyId, caseId, correlationId: 'coach-second-resolution-quote' });
  if (quoteRead.status !== 'ok' || quoteRead.data.kind !== 'quote') throw new Error('The simulator refused the fresh independent quote.');
  const quote = quoteRead.data.quote;
  const proposal = createActionProposal({
    proposalId: randomUUID(), caseId, companyId, workflow: 'update_booking', action: 'booking.update',
    proposedBy: { kind: 'ai' }, proposedAt: proofAt, status: 'awaiting_confirmation',
    parameters: {
      bookingId: booked.bookingId, serviceId: booked.serviceId,
      fromSlot: { date: booked.slot.date, startTime: booked.slot.startTime }, toSlot: candidate.slot,
      feeMinor: quote.fee.amountMinor, currency: quote.fee.currency,
    },
  });
  const authoritativeQuote = authoritativeQuoteFrom(quote, {
    companyId, bookingId: booked.bookingId, serviceId: booked.serviceId,
    currentSlot: booked.slot, fromSlot: booked.slot, toSlot: candidate.slot,
    feeMinor: quote.fee.amountMinor, currency: quote.fee.currency, now: proofAt,
  });
  if (authoritativeQuote === null) throw new Error('The local connector quote is not an authoritative booking fact.');
  const guards = new GuardDecisionService({
    store: createGuardUnitOfWork(composition.store), clock: { now: () => proofAt }, ids: { next: () => randomUUID() },
  });
  const prepared = await guards.evaluateBooking({
    proposal: {
      companyId, caseId, proposalId: proposal.proposalId, action: proposal.action,
      parameters: proposal.parameters, parametersDigest: proposal.parametersDigest,
    },
    quote: authoritativeQuote, tenantLimitMinor: composition.config.policy.feeLimitMinor,
    now: proofAt, logicalRequestId: randomUUID(), actor: { kind: 'automation' },
    channel: 'web_chat', stage: 'preparation',
  });
  if (prepared.result.outcome !== 'allow') {
    throw new Error('The guard preparation returned ' + prepared.result.outcome + ':' +
      prepared.result.reasonCodes.join(','));
  }
  await composition.repositories.cases.recordProposal(proposal);
  const policy = createPolicyRegistry(composition.policyRepository);
  await composition.repositories.cases.recordDecision(await policy.evaluateProposal({ proposal, now: proofAt }));
  setClock(now() + 1_000);
  const confirmation = {
    caseId, proposalId: proposal.proposalId, parametersDigest: proposal.parametersDigest, acknowledgedEffects: true,
  };
  const sent = await post('/channels/web-chat/confirmation', confirmation);
  if (sent.data.outcome !== 'confirmed') throw new Error('Ordinary confirmation did not produce a fresh permitted effect: ' + JSON.stringify(sent.data));
  const secondBytes = await readFile(ledgerPath);
  const secondLedger = JSON.parse(secondBytes.toString('utf8'));
  const bound = await client.analyticsDispatchAuthorization.findFirstOrThrow({
    where: { companyId, caseId, operationId: sent.data.operation.operationId },
  });
  const fresh = secondLedger.operations.find((row) => row.record.operationKey === bound.operationKey);
  const freshEvent = await client.analyticsLifecycleEvent.findFirstOrThrow({
    where: { companyId, caseId, kind: 'case_re_resolved', evidence: { array_contains: [{
      source: 'operation', sourceId: bound.operationId,
    }] } }, orderBy: { effectiveAt: 'desc' },
  });
  if (fresh?.applied == null) throw new Error('The independent booking ledger lacks the fresh operation key.');
  const observed = Math.max(Date.parse(fresh.applied.appliedAt), freshEvent.effectiveAt.getTime());
  verify('the normal confirmation applied a distinct independent effect with matching historical authority', {
    outcome: sent.data.outcome, fresh: Boolean(fresh?.applied), changed: sha(secondBytes) !== sha(original),
    freshKey: bound.operationKey !== operation.operationKey && bound.operationKey === fresh?.record.operationKey,
    scope: [bound.actorId === bound.subjectActorId, bound.resourceId === booked.bookingId,
      bound.confirmationParametersDigest === proposal.parametersDigest],
    clocks: [Boolean(bound.verification.confirmation.validFrom), Boolean(bound.verification.dispatch.validFrom)],
    chronology: Date.parse(fresh?.applied?.appliedAt ?? '') >= Date.parse(proofAt) && Number.isFinite(observed),
  }, { outcome: 'confirmed', fresh: true, changed: true, freshKey: true, scope: [true, true, true], clocks: [true, true], chronology: true });

  await maintenance();
  const secondClear = { ...corroborated, evidenceGeneration: (await version()).sourceGeneration };
  const competingClearance = {
    ...secondClear, requestKey: 'coach-fresh-competing-corroboration',
    reason: 'A second reviewer independently matches the newly applied operation and confirmation.',
  };
  const contenders = [{ body: secondClear, token: reviewer }, { body: competingClearance, token: adjudicator }];
  const attempts = await Promise.all(contenders.map(({ body, token }) => post(secondPath, body, token)));
  const winner = contenders[attempts.findIndex((attempt) => attempt.status === 200)];
  const sameClear = winner == null ? null : await post(secondPath, winner.body, winner.token);
  const [closedHold] = await client.analyticsResolutionHold.findMany({
    where: { companyId, caseId, holdId: secondHold.holdId },
  });
  verify('competing authorized reviewers corroborate the fresh effect with one winner and one replayable receipt',
    { statuses: attempts.map((attempt) => attempt.status).sort((a, b) => a - b),
      replay: sameClear?.data.data?.replayed ?? false, holdState: closedHold?.state,
      holdDecisions: await client.analyticsHoldDisposition.count({ where: { companyId, holdId: secondHold.holdId } }) },
    { statuses: [200, 409], replay: true, holdState: 'cleared', holdDecisions: 1 });

  // Age the live verification past expiry, then replace the case's summary with the older
  // record. The newly captured binding remains evidence of the original valid dispatch.
  setClock(observed + (71 * 60 + 59) * 60_000);
  await client.serviceCase.updateMany({
    where: { companyId, caseId }, data: {
      verificationId: oldOriginal.verificationId, verificationStatus: 'expired',
      verificationExpiresAt: oldOriginal.verificationExpiresAt,
    },
  });
  await maintenance();
  verify('fresh 71:59 detail and aggregate remain zero with the replaced current verification summary',
    await readBoth(), expectedReads(0));
  setClock(observed + 72 * 3_600_000);
  await maintenance();
  const after = await client.analyticsEntitlement.findFirstOrThrow({ where: { companyId, caseId } });
  const [latest] = await client.$queryRaw`
    SELECT "authority" FROM "AnalyticsShadowDecision"
    WHERE "companyId" = ${companyId}::uuid AND "caseId" = ${caseId}::uuid
    ORDER BY "revision" DESC LIMIT 1
  `;
  await maintenance();
  verify('fresh 72:00 publishes exactly one current unit using the new historical binding and the original entitlement', {
    current: await readBoth(),
    key: after.entitlementKey === originalEntitlement.entitlementKey,
    newestBinding: latest.authority?.dispatchAuthorizationId === bound.authorizationId,
    oneKey: await client.analyticsEntitlement.count({ where: { companyId, caseId } }),
    ledgerStable: sha(await readFile(ledgerPath)) === sha(secondBytes),
    newEffects: secondLedger.operations.filter((row) => row.record.status === 'confirmed' &&
      !ledger.operations.some((old) => old.record.operationKey === row.record.operationKey)).length,
  }, { current: expectedReads(1), key: true, newestBinding: true, oneKey: 1, ledgerStable: true, newEffects: 1 });
  verify('the fresh effect is the sole step that changes the independent ledger hash', {
    original: sha(original), afterEffect: sha(secondBytes), afterAnalytics: sha(await readFile(ledgerPath)),
  }, { original: sha(original), afterEffect: sha(secondBytes), afterAnalytics: sha(secondBytes) });
  return secondBytes;
}

async function probeBookingClock(mode) {
  const require = createRequire(join(root, 'apps/api/package.json'));
  require('reflect-metadata');
  const { NestFactory } = require('@nestjs/core');
  const { PrismaClient } = require('@teekirol/db');
  const { createConciergeComposition } = require(join(root, 'apps/api/dist/concierge/composition.js'));
  const { ConciergeModule } = require(join(root, 'apps/api/dist/concierge/module.js'));
  const { loadConciergeConfig } = require(join(root, 'apps/api/dist/concierge/config.js'));
  const dbUrl = new URL(process.env.DATABASE_URL);
  if (dbUrl.hostname !== '127.0.0.1') throw new Error('Use the approved isolated loopback fixture database.');
  const { config, ledgerPath } = (() => {
    const config = loadConciergeConfig(process.env);
    if (!config.analytics.enabled) throw new Error('The fixture analytics flag is required.');
    return { config, ledgerPath: config.files.bookingFixture };
  })();
  const buffer = await readFile(ledgerPath);
  const ledger = JSON.parse(buffer.toString('utf8'));
  const effects = ledger.operations
    .filter(({record,applied}) => record.status === 'confirmed' && applied && ledger.bookings.some((booking) =>
        booking.companyId === record.companyId && booking.bookingId === record.bookingId &&
        booking.revision === applied.bookingRevision &&
        booking.slot.date === applied.toSlot.date && booking.slot.startTime === applied.toSlot.startTime))
    .sort((a,b) => b.applied.appliedAt.localeCompare(a.applied.appliedAt));
  if (!effects.length) throw new Error('No normal pilot effect matches current independent fixture state.');
  const effect = effects[0];
  const prisma = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
  let composition;
  let app;
  const result = [];
  const verify = (name, actual, expected) => result.push({name, actual, expected, pass:JSON.stringify(actual)===JSON.stringify(expected)});
  const sql = (q,...args) => prisma.$queryRawUnsafe(q,...args);
  try {
    const [operation] = await sql('SELECT "companyId","caseId","operationId","operationKey","parametersDigest","externalReference" FROM "Operation" WHERE "companyId"=$1::uuid AND "operationKey"=$2', effect.record.companyId,effect.record.operationKey);
    if (!operation) throw new Error('No scoped database operation matches the independent ledger key.');
    verify('database and fixture effect reference', operation.externalReference, effect.record.externalReference);
    verify('database and fixture effect digest', operation.parametersDigest, effect.record.parametersDigest);
    const [event] = await sql('SELECT "eventId","effectiveAt" FROM "AnalyticsLifecycleEvent" WHERE "companyId"=$1::uuid AND "caseId"=$2::uuid AND "kind" IN (\'case_resolved\',\'case_re_resolved\') AND "evidence" @> jsonb_build_array(jsonb_build_object(\'sourceId\',$3::text)) ORDER BY "effectiveAt" DESC LIMIT 1',operation.companyId,operation.caseId,operation.operationId);
    const auth = await sql('SELECT "confirmationId","verification" FROM "AnalyticsDispatchAuthorization" WHERE "companyId"=$1::uuid AND "caseId"=$2::uuid AND "operationId"=$3::uuid',operation.companyId,operation.caseId,operation.operationId);
    verify('exact captured verified lifecycle source exists', Boolean(event), true);
    verify('retained confirmation and dispatch success intervals', Boolean(auth[0]?.verification.confirmation.validFrom && auth[0]?.verification.dispatch.validFrom), true);
    if (!event) {
      console.log('COACH_CLOCK_RESULT ' + JSON.stringify({effectDigest:effect.record.parametersDigest,caseId:operation.caseId,operationId:operation.operationId,result}));
      process.exitCode=1;
    } else {
      const starts = Math.max(Date.parse(effect.applied.appliedAt),event.effectiveAt.getTime());
      let instant = starts + (71 * 60 + 59) * 60_000;
      const scopedConfig = {
        ...config, recoveryIntervalMs: 0,
        analytics: { ...config.analytics, sessions: config.analytics.sessions.map((session) => ({
          ...session, caseIds: [operation.caseId],
        })) },
      };
      composition = await createConciergeComposition({
        config: scopedConfig, prisma, clock: { now: () => new Date(instant).toISOString() }, log: () => {},
      });
      const readBoth = async () => {
        const [row] = await sql('SELECT "createdAt" FROM "ServiceCase" WHERE "companyId"=$1::uuid AND "caseId"=$2::uuid',
          operation.companyId, operation.caseId);
        const interval = new URLSearchParams({
          from: row.createdAt.toISOString(), to: new Date(row.createdAt.getTime() + 1).toISOString(),
        });
        const base = 'http://127.0.0.1:' + app.getHttpServer().address().port;
        const headers = { authorization: 'Bearer ' + process.env.CONCIERGE_ANALYTICS_REVIEWER_TOKEN };
        const [detail, overview] = await Promise.all([
          fetch(base + '/analytics/cases/' + operation.caseId, { headers }),
          fetch(base + '/analytics/overview?' + interval, { headers }),
        ]);
        if (detail.status !== 200 || overview.status !== 200) {
          throw new Error(`Scoped fixture reads returned ${detail.status} and ${overview.status}.`);
        }
        const one = (await detail.json()).data;
        const all = (await overview.json()).data;
        return {
          detail: one.entitlement?.unitCount ?? 0, aggregate: all.shadow.currentUnits,
          detailAsOf: one.asOf, aggregateAsOf: all.shadow.asOf,
        };
      };
      const expectedReads = (units) => ({
        detail: units, aggregate: units, detailAsOf: new Date(instant).toISOString(),
        aggregateAsOf: new Date(instant).toISOString(),
      });
      if (mode === 'shadow' || mode === 'fresh') {
        app = await NestFactory.create(ConciergeModule.register(composition), { logger: false });
        await app.listen(0, '127.0.0.1');
      }
      const maintenance = async () => {
        for (let i=0;i<22;i++) {
          const report=await composition.runMaintenance();
          if (report.errors.length) throw new Error(report.errors.join(', '));
        }
      };
      const entitlement = async () => {
        const [row] = await sql('SELECT "state"::text AS "state","unitCount" FROM "AnalyticsEntitlement" WHERE "companyId"=$1::uuid AND "caseId"=$2::uuid',operation.companyId,operation.caseId);
        return row ?? null;
      };
      await maintenance();
      verify('71:59 persisted entitlement',await entitlement(),{state:'pending',unitCount:0});
      if (mode === 'shadow') verify('71:59 detail and aggregate as-of reads', await readBoth(), expectedReads(0));
      instant=starts+72*60*60_000;
      if (mode === 'shadow') {
        // Team processing is disabled. An already durable, earlier run can still hold the case.
        const reconcile = await olderMerchantReceipt({
          client: prisma, operation, at: instant, require, fixtureDir: process.env.CONCIERGE_FIXTURE_DIR, verify,
        });
        await maintenance();
        verify('otherwise mature case is held by the older outstanding delivery', (await entitlement())?.unitCount, 0);
        await reconcile();
      }
      const competitor = await createConciergeComposition({
        config: { ...config, recoveryIntervalMs: 0 },
        clock: { now: () => new Date(instant).toISOString() },
        log: () => {},
      });
      try {
        const races = await Promise.all([composition.runMaintenance(), competitor.runMaintenance()]);
        if (races.some((report) => report.errors.length > 0)) {
          throw new Error(races.flatMap((report) => report.errors).join(', '));
        }
      } finally {
        await competitor.stop();
      }
      await maintenance();
      verify('72:00 persisted entitlement',await entitlement(),{state:'eligible',unitCount:1});
      await composition.runMaintenance();
      const [matured] = await sql(
        'SELECT count(*)::int AS n FROM "AnalyticsShadowDecision" WHERE "companyId"=$1::uuid AND "caseId"=$2::uuid AND "state"=\'eligible\' AND "unitCount"=1',
        operation.companyId, operation.caseId,
      );
      verify('competing workers and replay record one positive decision', matured.n, 1);
      if (mode === 'shadow') {
        verify('72:00 detail and aggregate as-of reads', await readBoth(), expectedReads(1));
        const changedLedger = JSON.parse(buffer.toString('utf8'));
        const effected = changedLedger.bookings.find((entry) =>
          entry.companyId === operation.companyId && entry.bookingId === effect.record.bookingId);
        if (!effected) throw new Error('The independent fixture does not hold the effected booking.');
        effected.slot.startTime = effected.slot.startTime === '00:01' ? '00:02' : '00:01';
        const fixtureCopy = ledgerPath + '.held-for-proof-check';
        try {
          await writeFile(ledgerPath, JSON.stringify(changedLedger), { mode: 0o600 });
          verify('changed ledger proof suppresses both current reads without a tick', await readBoth(), expectedReads(0));
          await rename(ledgerPath, fixtureCopy);
          verify('missing ledger proof suppresses both current reads without a tick', await readBoth(), expectedReads(0));
        } finally {
          await writeFile(ledgerPath, buffer, { mode: 0o600 });
        }
      }
      let lastIndependent = buffer;
      if (mode === 'fresh') {
        await persistedAuthorityVariants({
          client: prisma, operation, now: () => instant, setClock: (value) => { instant = value; },
          maintenance, readBoth, expectedReads, ledgerPath, verify,
        });
        try {
          lastIndependent = await freshResolution({
            operation, effect, app, client: prisma, composition, require, ledgerPath,
            now: () => instant, setClock: (value) => { instant = value; },
            maintenance, current: entitlement, readBoth, expectedReads, verify,
          });
        } catch (error) {
          verify('ordinary resolution reaches fresh maturity', error instanceof Error ? error.message : String(error), 'completed');
        }
      } else if (mode === 'retention') {
        await retentionClock({
          operation, client: prisma, require, maintenance, current: entitlement, verify,
          setClock: (value) => { instant = value; },
        });
      } else {
        instant=starts+73*60*60_000;
        const [message]=await sql('SELECT "address" FROM "CaseMessage" WHERE "companyId"=$1::uuid AND "caseId"=$2::uuid AND "direction"=\'inbound\' ORDER BY "createdAt" LIMIT 1',operation.companyId,operation.caseId);
        const session = message ? await composition.sessions.findByAddress(message.address) : null;
        verify('retained original web chat session exists', Boolean(session), true);
        if (session) {
          const endpoint = 'http://127.0.0.1:'+app.getHttpServer().address().port+'/channels/web-chat/messages';
          const payload=JSON.stringify({clientMessageId:randomUUID(),text:'You moved the wrong booking, get me a person'});
          const post=()=>fetch(endpoint,{method:'POST',headers:{'Content-Type':'application/json','x-teekirol-chat-session':session.sessionId},body:payload});
          const first=await post();
          const receipt=await first.json();
          const second=await post();
          const retry=await second.json();
          verify('hour 73 normal inbound HTTP',first.status,202);
          verify('input replay uses same canonical message',retry.messageId,receipt.messageId);
          const [hold]=await sql('SELECT count(*)::int AS "count" FROM "AnalyticsResolutionHold" WHERE "companyId"=$1::uuid AND "caseId"=$2::uuid AND "canonicalMessageId"=$3::uuid AND "state"=\'open\'',operation.companyId,operation.caseId,receipt.messageId);
          verify('one canonical hold while worker stopped',hold.count,1);
          const held = await entitlement();
          verify('eligibility retracted before worker runs',held,{state:'retracted',unitCount:0});
          verify('73:00 detail and aggregate as-of reads before the tick', await readBoth(), expectedReads(0));
          await maintenance();
          verify('recompute after objection cannot restore unit', (await entitlement())?.unitCount,0);
          const [serviceCase]=await sql('SELECT "status"::text AS "status" FROM "ServiceCase" WHERE "companyId"=$1::uuid AND "caseId"=$2::uuid',operation.companyId,operation.caseId);
          verify('case keeps its original resolved status',serviceCase.status,'resolved');
          const [audit] = await sql(`
            SELECT count(*)::int AS n FROM "AnalyticsShadowDecision" withdrawn
            JOIN "AnalyticsShadowDecision" prior
              ON prior."companyId"=withdrawn."companyId" AND prior."caseId"=withdrawn."caseId"
              AND prior."decisionId"=withdrawn."supersedesDecisionId"
              AND prior."entitlementKey"=withdrawn."entitlementKey"
            WHERE withdrawn."companyId"=$1::uuid AND withdrawn."caseId"=$2::uuid
              AND withdrawn."state"='retracted' AND withdrawn."unitCount"=0
              AND withdrawn."retractionReason"='post_resolution_contact'
              AND prior."state"='eligible' AND prior."unitCount"=1
          `,operation.companyId,operation.caseId);
          verify('one audited retraction of the original eligible unit',audit.n,1);
          const [chronology] = await prisma.$queryRaw`
            SELECT h."openedAt", m."receivedAt", d."asOf", d."evaluatedAt", d."recordedAt", d."retractedAt",
                   prior."evaluatedAt" AS "priorEvaluatedAt"
            FROM "AnalyticsShadowDecision" d JOIN "AnalyticsShadowDecision" prior
              ON prior."companyId"=d."companyId" AND prior."caseId"=d."caseId"
              AND prior."decisionId"=d."supersedesDecisionId"
            JOIN "AnalyticsResolutionHold" h ON h."companyId"=d."companyId" AND h."caseId"=d."caseId"
              AND h."canonicalMessageId"=${receipt.messageId}::uuid
            JOIN "CaseMessage" m ON m."companyId"=h."companyId" AND m."messageId"=h."canonicalMessageId"
            WHERE d."companyId"=${operation.companyId}::uuid AND d."caseId"=${operation.caseId}::uuid
              AND d."retractionReason"='post_resolution_contact'
            ORDER BY d."revision" DESC LIMIT 1
          `;
          const at = new Date(instant).toISOString();
          const historical = [];
          for (const offset of [(71 * 60 + 59) * 60_000, 72 * 60 * 60_000, 73 * 60 * 60_000]) {
            const when = new Date(starts + offset);
            const [revision] = await prisma.$queryRaw`
              SELECT "unitCount" FROM "AnalyticsShadowDecision"
              WHERE "companyId"=${operation.companyId}::uuid AND "caseId"=${operation.caseId}::uuid
                AND "asOf" <= ${when}::timestamptz AND "recordedAt" <= ${when}::timestamptz
              ORDER BY "revision" DESC LIMIT 1
            `;
            historical.push(revision?.unitCount ?? null);
          }
          verify('one causal intake retraction preserves the 71:59, 72:00 and 73:00 decision history',
            { clocks: Object.values(chronology ?? {}).map((stamp) => stamp?.toISOString()), historical },
            { clocks: [...Array(6).fill(at), new Date(starts + 72 * 60 * 60_000).toISOString()], historical: [0,1,0] });
          await adjudicateClock({
            apiUrl: 'http://127.0.0.1:' + app.getHttpServer().address().port,
            caseScope: operation, messageId: receipt.messageId, client: prisma, require,
            now: () => instant, setClock: (value) => { instant = value; }, maintenance, current: entitlement, verify,
          });
          console.log(JSON.stringify({canonicalInboundMessageId: receipt.messageId}));
        }
      }
      const change=await readFile(ledgerPath);
      verify('analytics receipt handling and replay leave the independent booking ledger unchanged',createHash('sha256').update(change).digest('hex'),createHash('sha256').update(lastIndependent).digest('hex'));
      console.log('COACH_CLOCK_RESULT ' + JSON.stringify({caseId:operation.caseId,operationId:operation.operationId,resolvedEventId:event.eventId,effectDigest:effect.record.parametersDigest,result}));
      if (result.some(({pass})=>!pass)) process.exitCode=1;
    }
  } finally {
    if (app) await app.close();
    if (composition) await composition.stop();
    await prisma.$disconnect();
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href && process.argv[2] === 'clock') {
  await probeBookingClock(process.argv[3] ?? 'shadow');
}
