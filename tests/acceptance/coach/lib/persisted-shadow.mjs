import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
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
    if (!setup.ok) throw new Error('the isolated shadow schema migration failed');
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
      if (mode === 'retention') {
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
          app = await NestFactory.create(ConciergeModule.register(composition),{logger:false});
          await app.listen(0,'127.0.0.1');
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
          await adjudicateClock({
            apiUrl: 'http://127.0.0.1:' + app.getHttpServer().address().port,
            caseScope: operation, messageId: receipt.messageId, client: prisma, require,
            now: () => instant, setClock: (value) => { instant = value; }, maintenance, current: entitlement, verify,
          });
          console.log(JSON.stringify({canonicalInboundMessageId: receipt.messageId}));
        }
      }
      const change=await readFile(ledgerPath);
      verify('independent booking file unchanged in elapsed time, worker and objection',createHash('sha256').update(change).digest('hex'),createHash('sha256').update(buffer).digest('hex'));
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
