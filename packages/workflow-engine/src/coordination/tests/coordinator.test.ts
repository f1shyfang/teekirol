/**
 * Coordinator suites for the two operations an API call reaches directly.
 *
 * `propose` is the only place an inquiry starts, and `reconcileCase` is the only place an
 * operator settles one case's ambiguous send. Both are tested here for the decisions the
 * independent review found missing: a repeated initiation resolves to the outcome it already
 * produced and mints nothing, and a scoped reconciliation settles this case's effect and no
 * other, without dispatching, without re-enabling a consent and without calling the transport
 * to send.
 *
 * The store is in memory (see `support.ts`) because the point is control flow, not storage;
 * the PostgreSQL suites in `@teekirol/db` prove the conditional writes this control flow is
 * built on.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  coordinationReviewCauses,
  outreachConsentDigest,
  type CoordinationAuditEvent,
  type CoordinationRun,
  type CoordinationScope,
  type OutreachConsent,
  type OutreachDelivery,
  type OutreachEvidence,
  type OutreachPublication,
} from '@teekirol/shared-types';

import { CoordinationCoordinator } from '../coordinator.js';
import {
  dispatchOutreachStep,
  interpretAndPublishStep,
  reconcileCaseEffects,
  runMaintenance,
} from '../dispatch.js';
import type { OutreachTransportPort } from '../ports.js';
import {
  ACTOR_ID,
  CASE_ID,
  COMPANY,
  CONSENT_EXPIRES,
  FixedClock,
  NOW,
  OTHER_CASE_ID,
  PROPOSED_AT,
  SESSION_BINDING,
  SequentialIds,
  VERIFICATION_ID,
  FakeCoordinationStore,
  depsFor,
  deliveryDocument,
  emptyWorld,
  openCase,
  outreachTerms,
  runDocument,
  inboxEventDocument,
  taskDocuments,
  testTransport,
  reviewOpenedAudit,
  refusingTransport,
  scriptedGuard,
  type World,
} from './support.js';

/**
 * A store whose sweep listing settles the row it returned, as another worker's receipt would
 * between the sweep's read and its write.
 */
class SettledAfterListingStore extends FakeCoordinationStore {
  constructor(
    world: World,
    ids: SequentialIds,
    private readonly settle: (row: OutreachDelivery) => void,
  ) {
    super(world, ids);
  }

  override async transaction<T>(
    companyId: string,
    work: (scope: CoordinationScope) => Promise<T>,
  ): Promise<T> {
    return super.transaction(companyId, (scope) =>
      work({
        ...scope,
        coordination: {
          ...scope.coordination,
          deliveries: {
            ...scope.coordination.deliveries,
            listUnresolved: async (callCompanyId: string, now: string, limit?: number) => {
              const rows = await scope.coordination.deliveries.listUnresolved(callCompanyId, now, limit);
              const first = rows[0];
              if (first !== undefined) this.settle(first);
              return rows;
            },
          },
        },
      }),
    );
  }
}

function coordinatorFor(world: World, receipts: Record<string, string> = {}) {
  const clock = new FixedClock();
  const ids = new SequentialIds();
  const store = new FakeCoordinationStore(world, ids);
  const transport = testTransport(world, receipts);
  const deps = depsFor({ store, clock, ids, transport });
  const coordinator = new CoordinationCoordinator({
    store,
    clock,
    ids,
    directory: deps.directory,
    policy: deps.policy,
    authority: deps.authority,
    transport,
    outreach: deps.outreach,
    evidence: deps.evidence,
    contentGuard: deps.contentGuard,
    providerAccountRef: deps.providerAccountRef,
    directoryId: deps.directoryId,
    replyHandleKey: deps.replyHandleKey,
  });
  return { coordinator, deps, clock, ids, store };
}

function closedConsent(input: {
  readonly proposalId: string;
  readonly requestId: string;
  readonly status: 'declined' | 'expired' | 'revoked';
  readonly caseId?: string;
}): OutreachConsent {
  const terms = outreachTerms();
  return {
    contractVersion: '1.0',
    grantId: 'cccccccc-0000-4000-8000-00000000000c',
    proposalId: input.proposalId,
    companyId: COMPANY,
    caseId: input.caseId ?? CASE_ID,
    requestId: input.requestId,
    terms,
    consentDigest: outreachConsentDigest(terms),
    proposedAt: PROPOSED_AT,
    status: input.status,
  };
}

/** A live grant with the identity a resume re-checks: customer, session and verification. */
function activeConsent(input: {
  readonly proposalId: string;
  readonly requestId: string;
  readonly grantId?: string;
  readonly caseId?: string;
}): OutreachConsent {
  const terms = outreachTerms();
  return {
    contractVersion: '1.0',
    grantId: input.grantId ?? 'cccccccc-0000-4000-8000-00000000000a',
    proposalId: input.proposalId,
    companyId: COMPANY,
    caseId: input.caseId ?? CASE_ID,
    requestId: input.requestId,
    terms,
    consentDigest: outreachConsentDigest(terms),
    proposedAt: PROPOSED_AT,
    status: 'active',
    grantedBy: { kind: 'customer', actorId: ACTOR_ID },
    sessionBinding: SESSION_BINDING,
    verificationId: VERIFICATION_ID,
    consentedAt: PROPOSED_AT,
  };
}

function proposeInput(requestId: string) {
  return {
    companyId: COMPANY,
    caseId: CASE_ID,
    actorId: ACTOR_ID,
    sessionBinding: SESSION_BINDING,
    verificationId: VERIFICATION_ID,
    requestId,
    merchantRef: 'merchant.step-free.alpha',
  };
}

test('a replayed initiation resolves to the closed proposal it produced and mints nothing', async () => {
  const world = emptyWorld();
  const closed = closedConsent({
    proposalId: 'dddddddd-0000-4000-8000-000000000001',
    requestId: 'chat.request.1',
    status: 'declined',
  });
  (world.consents as OutreachConsent[]).push(closed);
  const { coordinator, ids } = coordinatorFor(world);

  const replay = await coordinator.propose(proposeInput('chat.request.1'));
  assert.equal(replay.kind, 'closed', 'a request that already closed is not re-opened');
  if (replay.kind !== 'closed') return;
  assert.equal(replay.proposalId, closed.proposalId, 'the stored proposal is returned as it stands');
  assert.equal(replay.status, 'declined', 'the closed decision is reported as the status it holds');
  assert.equal(replay.consentDigest, closed.consentDigest, 'no fresh terms are minted');
  assert.equal(ids.count, 0, 'the replay allocates no proposal id');
  assert.equal(world.consents.length, 1, 'the replay records no second proposal');

  // The same request, again: still the closed outcome, and still nothing new.
  const repeated = await coordinator.propose(proposeInput('chat.request.1'));
  assert.equal(repeated.kind, 'closed');
  assert.equal(world.consents.length, 1);
  assert.equal(world.audits.length, 0, 'a replay writes no audit row');

  // A genuinely new inquiry arrives under its own request id and is proposed normally.
  const fresh = await coordinator.propose(proposeInput('chat.request.2'));
  assert.equal(fresh.kind, 'proposed');
  assert.equal(world.consents.length, 2);
  assert.equal(world.consents[1]?.requestId, 'chat.request.2');
  assert.equal(world.audits.length, 1);
});

test('a closed request id is answered, not reused to name another merchant', async () => {
  const world = emptyWorld();
  const closed = closedConsent({
    proposalId: 'dddddddd-0000-4000-8000-000000000003',
    requestId: 'chat.request.rekey',
    status: 'declined',
  });
  (world.consents as OutreachConsent[]).push(closed);
  const { coordinator } = coordinatorFor(world);

  // The same request and merchant still report the closed decision without minting terms.
  const replay = await coordinator.propose(proposeInput('chat.request.rekey'));
  assert.equal(replay.kind, 'closed');

  // The same key naming another merchant is a different question, not a replayed one.
  const refused = await coordinator.propose({
    ...proposeInput('chat.request.rekey'),
    merchantRef: 'merchant.step-free.beta',
  });
  assert.equal(refused.kind, 'refused', 'a closed key cannot be repurposed');
  if (refused.kind !== 'refused') return;
  assert.match(refused.reason, /different merchant/);
  assert.equal(world.consents.length, 1, 'the key records no second proposal');
});

test('a scoped reconcile settles this case and leaves another case untouched', async () => {
  const world = emptyWorld();
  (world.cases as ReturnType<typeof openCase>[]).push(openCase(OTHER_CASE_ID));
  const ids = new SequentialIds();

  const stage = (caseId: string, status: CoordinationRun['status']) => {
    const run = runDocument({ runId: ids.uuid(), caseId, status, grantId: ids.uuid() });
    const tasks = taskDocuments({
      run,
      outreachTaskId: ids.uuid(),
      evidenceTaskId: ids.uuid(),
    });
    const consent = closedConsent({
      proposalId: ids.uuid(),
      requestId: `chat.request.${caseId.slice(-4)}`,
      status: 'revoked',
      caseId,
    });
    const delivery = deliveryDocument({
      run,
      intentId: ids.uuid(),
      taskId: tasks[0]!.taskId,
      grantId: consent.grantId,
      proposalId: consent.proposalId,
      state: 'unknown',
      requiresReconciliation: true,
    });
    (world.consents as OutreachConsent[]).push(consent);
    (world.runs as CoordinationRun[]).push(run);
    (world.tasks as ReturnType<typeof taskDocuments>).push(...tasks);
    (world.deliveries as ReturnType<typeof deliveryDocument>[]).push(delivery);
    return { run, tasks, consent, delivery };
  };

  const target = stage(CASE_ID, 'running');
  const other = stage(OTHER_CASE_ID, 'running');
  const receipts = {
    [target.delivery.sendKey]: 'receipt.fixture.target',
    [other.delivery.sendKey]: 'receipt.fixture.other',
  };
  const { deps } = coordinatorFor(world, receipts);

  const report = await reconcileCaseEffects(deps, COMPANY, CASE_ID);
  assert.equal(report.reconciled, 1, 'the report counts what this case actually settled');

  const settled = world.deliveries.find((row) => row.intentId === target.delivery.intentId);
  assert.equal(settled?.state, 'accepted');
  assert.equal(settled?.requiresReconciliation, false);
  assert.equal(settled?.providerReceiptRef, 'receipt.fixture.target');

  const untouched = world.deliveries.find((row) => row.intentId === other.delivery.intentId);
  assert.equal(untouched?.state, 'unknown', 'another case keeps its own effect');
  assert.equal(
    world.lookups.includes(other.delivery.sendKey),
    false,
    'the scoped operation does not read another case\'s key',
  );

  // The live run finishes its contact step and waits; nothing was sent.
  const contact = world.tasks.find((row) => row.taskId === target.tasks[0]!.taskId);
  assert.equal(contact?.state, 'completed');
  const run = world.runs.find((row) => row.runId === target.run.runId);
  assert.equal(run?.status, 'waiting');
  assert.equal(world.publications.length, 0, 'a reconcile publishes nothing');
});

test('a scoped reconcile settles a cancelled run without reopening it or its consent', async () => {
  const world = emptyWorld();
  const ids = new SequentialIds();
  const run = runDocument({ runId: ids.uuid(), caseId: CASE_ID, status: 'cancelled', grantId: ids.uuid() });
  const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  const consent = closedConsent({
    proposalId: ids.uuid(),
    requestId: 'chat.request.cancelled',
    status: 'revoked',
  });
  const delivery = deliveryDocument({
    run,
    intentId: ids.uuid(),
    taskId: tasks[0]!.taskId,
    grantId: consent.grantId,
    proposalId: consent.proposalId,
    state: 'in_flight',
    requiresReconciliation: true,
  });
  (world.consents as OutreachConsent[]).push(consent);
  (world.runs as CoordinationRun[]).push(run);
  (world.tasks as ReturnType<typeof taskDocuments>).push(...tasks);
  (world.deliveries as ReturnType<typeof deliveryDocument>[]).push(delivery);

  const { deps } = coordinatorFor(world, { [delivery.sendKey]: 'receipt.fixture.cancelled' });
  const report = await reconcileCaseEffects(deps, COMPANY, CASE_ID);
  assert.equal(report.reconciled, 1);

  const settled = world.deliveries.find((row) => row.intentId === delivery.intentId);
  assert.equal(settled?.state, 'accepted', 'the effect is recorded as what happened');
  assert.equal(settled?.acknowledgedAt, NOW);

  const stored = world.runs.find((row) => row.runId === run.runId);
  assert.equal(stored?.status, 'cancelled', 'a late receipt does not resume the inquiry');
  assert.equal(
    world.consents[0]?.status,
    'revoked',
    'a cancelled consent is never re-enabled by a received message',
  );
  const contact = world.tasks.find((row) => row.taskId === tasks[0]!.taskId);
  assert.equal(contact?.state, 'ready', 'a stopped run does not advance its steps');
  assert.equal(world.audits.length, 1, 'the settlement is audited once');
  assert.equal(world.audits[0]?.kind, 'send_acknowledged');
});

test('a timely answer is not reported as silence when its evidence is gone', async () => {
  const world = emptyWorld();
  const ids = new SequentialIds();
  // A run whose deadline passed while the answer was waiting to be interpreted, and whose
  // evidence retention removed: the inbox event is the only record that a reply arrived.
  const run = runDocument({ runId: ids.uuid(), caseId: CASE_ID, status: 'running', grantId: ids.uuid() });
  (world.runs as CoordinationRun[]).push({ ...run, deadline: '2026-04-01T00:00:00.000Z' });
  const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as ReturnType<typeof taskDocuments>).push(...tasks);
  const consent = closedConsent({ proposalId: ids.uuid(), requestId: 'chat.request.timely', status: 'revoked' });
  (world.consents as OutreachConsent[]).push(consent);

  const delivery = deliveryDocument({
    run,
    intentId: ids.uuid(),
    taskId: tasks[0]!.taskId,
    grantId: consent.grantId,
    proposalId: consent.proposalId,
    state: 'accepted',
    acknowledgedAt: '2026-04-02T01:20:00.000Z',
    providerReceiptRef: 'receipt.fixture.timely',
  });
  (world.deliveries as ReturnType<typeof deliveryDocument>[]).push(delivery);
  (world.inbox as ReturnType<typeof inboxEventDocument>[]).push(
    inboxEventDocument({ intentId: delivery.intentId, eventId: 'event.fixture.timely' }),
  );

  const { coordinator } = coordinatorFor(world);
  await coordinator.maintenance(COMPANY);

  const publication = world.publications.find((row) => row.runId === run.runId);
  assert.equal(publication?.outcome, 'needs_review', 'a recorded answer that was never interpreted needs a person');
  assert.match(publication?.reason ?? '', /answered before the deadline/);
  assert.equal(
    world.runs.find((row) => row.runId === run.runId)?.status,
    'needs_review',
    'the customer is not told the merchant was silent',
  );

  // The same run without that record is genuinely unanswered, and says so.
  const silent = emptyWorld();
  const silentRun = runDocument({ runId: ids.uuid(), caseId: CASE_ID, status: 'running', grantId: ids.uuid() });
  (silent.runs as CoordinationRun[]).push({ ...silentRun, deadline: '2026-04-01T00:00:00.000Z' });
  const silentTasks = taskDocuments({
    run: silentRun,
    outreachTaskId: ids.uuid(),
    evidenceTaskId: ids.uuid(),
  });
  (silent.tasks as ReturnType<typeof taskDocuments>).push(...silentTasks);
  const silentConsent = closedConsent({
    proposalId: ids.uuid(),
    requestId: 'chat.request.silent',
    status: 'revoked',
  });
  (silent.consents as OutreachConsent[]).push(silentConsent);
  const silentDelivery = deliveryDocument({
    run: silentRun,
    intentId: ids.uuid(),
    taskId: silentTasks[0]!.taskId,
    grantId: silentConsent.grantId,
    proposalId: silentConsent.proposalId,
    state: 'accepted',
    acknowledgedAt: '2026-04-02T01:20:00.000Z',
    providerReceiptRef: 'receipt.fixture.silent',
  });
  (silent.deliveries as ReturnType<typeof deliveryDocument>[]).push(silentDelivery);

  const { coordinator: silentCoordinator } = coordinatorFor(silent);
  await silentCoordinator.maintenance(COMPANY);

  const silentPublication = silent.publications.find((row) => row.runId === silentRun.runId);
  assert.equal(silentPublication?.outcome, 'inconclusive');
  assert.match(silentPublication?.reason ?? '', /did not answer/);
});

/** A send intent row for one run, as dispatch writes it before the provider is called. */
function acceptedDelivery(input: {
  readonly run: CoordinationRun;
  readonly intentId: string;
  readonly taskId: string;
  readonly grantId: string;
  readonly proposalId: string;
  readonly providerReceiptRef?: string;
}) {
  return deliveryDocument({
    run: input.run,
    intentId: input.intentId,
    taskId: input.taskId,
    grantId: input.grantId,
    proposalId: input.proposalId,
    state: 'accepted',
    acknowledgedAt: '2026-04-02T01:20:00.000Z',
    ...(input.providerReceiptRef === undefined ? {} : { providerReceiptRef: input.providerReceiptRef }),
  });
}

test('a split lease closes the stranded contact step from the receipt, even on its last attempt', async () => {
  const world = emptyWorld();
  const ids = new SequentialIds();
  const run = runDocument({ runId: ids.uuid(), caseId: CASE_ID, status: 'running', grantId: ids.uuid() });
  (world.runs as CoordinationRun[]).push(run);
  const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });

  // The send result committed and the step completion was fenced: the contact step is still
  // claimed under an expired lease, and its attempt budget is spent, so no dispatch will ever
  // see it as due work again.
  (world.tasks as ReturnType<typeof taskDocuments>).push(
    {
      ...tasks[0]!,
      state: 'claimed',
      attemptCount: tasks[0]!.maxAttempts,
      claimToken: '00000000-0000-4000-8000-00000000c1a1',
      claimExpiresAt: '2026-04-02T01:00:00.000Z',
      claimedBy: 'coordinator.worker',
    },
    tasks[1]!,
  );

  const consent = closedConsent({ proposalId: ids.uuid(), requestId: 'chat.request.split', status: 'revoked' });
  (world.consents as OutreachConsent[]).push(consent);
  const delivery = acceptedDelivery({
    run,
    intentId: ids.uuid(),
    taskId: tasks[0]!.taskId,
    grantId: consent.grantId,
    proposalId: consent.proposalId,
    providerReceiptRef: 'receipt.fixture.split',
  });
  (world.deliveries as ReturnType<typeof deliveryDocument>[]).push(delivery);

  // The answer arrived before the receipt caught up, so it is still held.
  (world.evidence as OutreachEvidence[]).push({
    contractVersion: '1.0',
    evidenceId: ids.uuid(),
    companyId: COMPANY,
    caseId: CASE_ID,
    runId: run.runId,
    taskId: tasks[1]!.taskId,
    intentId: delivery.intentId,
    answer: 'yes',
    source: {
      kind: 'merchant_email',
      providerAccountRef: 'mailbox.fixture.team',
      providerEventId: 'event.fixture.split',
      directoryId: 'fixture-directory',
      directoryVersion: '2026-04-01.1',
      merchantRef: 'merchant.step-free.alpha',
      merchantDisplayName: 'Alpha Community Hall',
      merchantPrincipalRef: 'principal.merchant.alpha',
      replyHandleDigest: delivery.replyHandleDigest,
      threadRef: 'thread.fixture.team.0001',
    },
    dedupeKey: 'ev.fixture.split',
    receivedAt: '2026-04-02T01:19:00.000Z',
    recordedAt: '2026-04-02T01:19:00.000Z',
    expiresAt: CONSENT_EXPIRES,
    state: 'pending_acknowledgement',
  });

  const clock = new FixedClock();
  const store = new FakeCoordinationStore(world, ids);
  const sends: string[] = [];
  const transport: OutreachTransportPort = {
    ...testTransport(world, {}),
    send: async (request) => {
      sends.push(request.sendKey);
      return { kind: 'accepted', providerReceiptRef: 'receipt.unexpected', acceptedAt: NOW };
    },
  };
  const deps = depsFor({ store, clock, ids, transport });
  const report = await runMaintenance(deps, COMPANY);

  const contact = world.tasks.find((row) => row.taskId === tasks[0]!.taskId);
  assert.equal(contact?.state, 'completed', 'the stranded step is closed from its receipt');
  assert.equal(contact?.attemptCount, tasks[0]!.maxAttempts, 'recovery spends no further attempt');
  const evidenceStep = world.tasks.find((row) => row.taskId === tasks[1]!.taskId);
  assert.equal(evidenceStep?.state, 'ready', 'the evidence dependency can proceed');
  const held = world.evidence.find((row) => row.intentId === delivery.intentId);
  assert.equal(held?.state, 'accepted', 'the held answer is released by the receipt');
  assert.equal(world.runs.find((row) => row.runId === run.runId)?.status, 'waiting');

  assert.deepEqual(sends, [], 'no provider call is made for a send that already left');
  assert.deepEqual(world.lookups, [], 'the stored receipt is not looked up again');
  assert.equal(
    world.audits.filter((row) => row.kind === 'send_acknowledged').length,
    0,
    'a stored acknowledgement is not acknowledged a second time',
  );
  assert.equal(report.reconciled, 0, 'a repaired dependent state records no new receipt');
});

test('a stored acknowledgement without a receipt reference is repaired but never matches a new one', async () => {
  const world = emptyWorld();
  const ids = new SequentialIds();
  const run = runDocument({ runId: ids.uuid(), caseId: CASE_ID, status: 'running', grantId: ids.uuid() });
  (world.runs as CoordinationRun[]).push(run);
  const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as ReturnType<typeof taskDocuments>).push(...tasks);
  const consent = closedConsent({ proposalId: ids.uuid(), requestId: 'chat.request.legacy', status: 'revoked' });
  (world.consents as OutreachConsent[]).push(consent);

  // A row acknowledged before receipt references were stored: it has no reference to compare.
  const legacy = acceptedDelivery({
    run,
    intentId: ids.uuid(),
    taskId: tasks[0]!.taskId,
    grantId: consent.grantId,
    proposalId: consent.proposalId,
  });
  (world.deliveries as ReturnType<typeof deliveryDocument>[]).push({
    ...legacy,
    state: 'unknown',
    requiresReconciliation: true,
    acknowledgedAt: undefined,
  });

  // The provider names a receipt for the same key.
  const { deps } = coordinatorFor(world, { [legacy.sendKey]: 'receipt.fixture.legacy' });
  const report = await reconcileCaseEffects(deps, COMPANY, CASE_ID);
  assert.equal(report.reconciled, 1, 'the receipt the provider named is recorded once');

  const settled = world.deliveries.find((row) => row.intentId === legacy.intentId);
  assert.equal(settled?.providerReceiptRef, 'receipt.fixture.legacy');
  assert.equal(settled?.acknowledgedAt, NOW);

  // The stored row now carries a reference; a different one is not the same fact.
  const divergent = await deps.store.transaction(COMPANY, (scope) =>
    scope.coordination.deliveries.reconcile({
      companyId: COMPANY,
      caseId: CASE_ID,
      runId: run.runId,
      intentId: legacy.intentId,
      expectedLeaseGeneration: settled?.leaseGeneration ?? 0,
      state: 'accepted',
      recordedAt: '2026-04-02T03:00:00.000Z',
      providerReceiptRef: 'receipt.fixture.other',
    }),
  );
  assert.equal(divergent.kind, 'fenced', 'a second identity for one send is refused');
  assert.equal(divergent.intent?.providerReceiptRef, 'receipt.fixture.legacy');
});

test('an answered result keeps its answer and its received time after retention purges the evidence', async () => {
  const world = emptyWorld();
  const ids = new SequentialIds();
  const consent = closedConsent({ proposalId: ids.uuid(), requestId: 'chat.request.answered', status: 'revoked' });
  (world.consents as OutreachConsent[]).push(consent);
  const run = runDocument({
    runId: ids.uuid(),
    caseId: CASE_ID,
    status: 'running',
    grantId: consent.grantId,
  });
  (world.runs as CoordinationRun[]).push(run);
  const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as ReturnType<typeof taskDocuments>).push(
    tasks[0]!,
    { ...tasks[1]!, state: 'completed' },
  );
  const delivery = acceptedDelivery({
    run,
    intentId: ids.uuid(),
    taskId: tasks[0]!.taskId,
    grantId: consent.grantId,
    proposalId: consent.proposalId,
    providerReceiptRef: 'receipt.fixture.answered',
  });
  (world.deliveries as ReturnType<typeof deliveryDocument>[]).push(delivery);

  // The publication carries the answer and the time it was received; the evidence row it named
  // has been purged, so nothing of it remains in the world.
  const answeredAt = '2026-04-02T01:25:00.000Z';
  (world.publications as OutreachPublication[]).push({
    contractVersion: '1.0',
    publicationId: ids.uuid(),
    resultId: `outreach.result-${run.runId}`,
    companyId: COMPANY,
    caseId: CASE_ID,
    runId: run.runId,
    outcome: 'answered',
    answer: 'yes',
    attribution: {
      merchantRef: 'merchant.step-free.alpha',
      directoryVersion: '2026-04-01.1',
      displayName: 'Alpha Community Hall',
    },
    answeredAt,
    publishedAt: '2026-04-02T01:26:00.000Z',
  });

  const { coordinator } = coordinatorFor(world);
  const projection = await coordinator.status({ companyId: COMPANY, caseId: CASE_ID });
  assert.equal(projection.caseState, 'answered');
  assert.equal(projection.answer, 'yes', 'the answer outlives its evidence');
  assert.equal(projection.answeredAt, answeredAt, 'the received time travels with the answer');
  assert.equal(projection.attribution?.displayName, 'Alpha Community Hall');
  assert.equal(projection.pendingEffect, false);
  assert.equal(projection.receivedButUnprocessed, undefined, 'a published answer is processed');
});

test('a received answer without a result is a typed disposition, and a quarantined event is not an answer', async () => {
  const world = emptyWorld();
  const ids = new SequentialIds();
  const consent = closedConsent({ proposalId: ids.uuid(), requestId: 'chat.request.disposition', status: 'revoked' });
  (world.consents as OutreachConsent[]).push(consent);
  const run = runDocument({
    runId: ids.uuid(),
    caseId: CASE_ID,
    status: 'needs_review',
    grantId: consent.grantId,
  });
  (world.runs as CoordinationRun[]).push(run);
  const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as ReturnType<typeof taskDocuments>).push(...tasks);
  const delivery = acceptedDelivery({
    run,
    intentId: ids.uuid(),
    taskId: tasks[0]!.taskId,
    grantId: consent.grantId,
    proposalId: consent.proposalId,
    providerReceiptRef: 'receipt.fixture.disposition',
  });
  (world.deliveries as ReturnType<typeof deliveryDocument>[]).push(delivery);

  // Only a quarantined event: an authenticated message nobody has read is not an answer.
  (world.inbox as ReturnType<typeof inboxEventDocument>[]).push(
    inboxEventDocument({ intentId: delivery.intentId, eventId: 'event.fixture.quarantined', state: 'quarantined' }),
  );
  const { coordinator } = coordinatorFor(world);
  const withoutAnswer = await coordinator.status({ companyId: COMPANY, caseId: CASE_ID });
  assert.equal(withoutAnswer.caseState, 'needs_review');
  assert.equal(withoutAnswer.receivedButUnprocessed, undefined);

  // A durable, attached answer that retention left behind gives the projection its fact.
  (world.inbox as ReturnType<typeof inboxEventDocument>[])[0] = inboxEventDocument({
    intentId: delivery.intentId,
    eventId: 'event.fixture.quarantined',
    state: 'attached',
  });
  const withAnswer = await coordinator.status({ companyId: COMPANY, caseId: CASE_ID });
  assert.equal(withAnswer.receivedButUnprocessed, true, 'the durable record is what carries the fact');
  assert.equal(withAnswer.reason, 'an operator needs to review the outcome', 'the copy is not parsed from a reason');
});

test('a replayed initiation resolves before the open-case gate, even once the case is closed', async () => {
  const world = emptyWorld({ ...openCase(), status: 'closed' });
  const closed = closedConsent({
    proposalId: 'dddddddd-0000-4000-8000-000000000002',
    requestId: 'chat.request.closed-case',
    status: 'declined',
  });
  (world.consents as OutreachConsent[]).push(closed);
  const { coordinator, ids } = coordinatorFor(world);

  const replay = await coordinator.propose(proposeInput('chat.request.closed-case'));
  assert.equal(replay.kind, 'closed', 'the stored outcome answers a replay on a closed case');
  if (replay.kind !== 'closed') return;
  assert.equal(replay.proposalId, closed.proposalId);
  assert.equal(replay.consentDigest, closed.consentDigest);
  assert.equal(ids.count, 0, 'the replay mints nothing');
  assert.equal(world.consents.length, 1);

  // A genuinely new inquiry is still refused by the closed case.
  const fresh = await coordinator.propose(proposeInput('chat.request.after-close'));
  assert.equal(fresh.kind, 'refused');
});

test('an operator resume is held by an effect an older run left behind', async () => {
  // The review is the operator's to release, so the case is the one they claimed.
  const world = emptyWorld({ ...openCase(), ownerKind: 'operator', ownerId: ACTOR_ID, automationPaused: true });
  const ids = new SequentialIds();
  const consent = closedConsent({ proposalId: ids.uuid(), requestId: 'chat.request.resume', status: 'revoked' });
  (world.consents as OutreachConsent[]).push(consent);

  // An older, cancelled run whose send is still unaccounted for.
  const earlier = runDocument({
    runId: ids.uuid(),
    caseId: CASE_ID,
    status: 'cancelled',
    grantId: consent.grantId,
    createdAt: '2026-04-02T00:10:00.000Z',
  });
  (world.runs as CoordinationRun[]).push(earlier);
  const earlierTasks = taskDocuments({ run: earlier, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as ReturnType<typeof taskDocuments>).push(...earlierTasks);
  (world.deliveries as ReturnType<typeof deliveryDocument>[]).push({
    ...deliveryDocument({
      run: earlier,
      intentId: ids.uuid(),
      taskId: earlierTasks[0]!.taskId,
      grantId: consent.grantId,
      proposalId: consent.proposalId,
    }),
    state: 'unknown',
    requiresReconciliation: true,
  });

  // The latest run is the one an operator would resume.
  const latest = runDocument({
    runId: ids.uuid(),
    caseId: CASE_ID,
    status: 'needs_review',
    grantId: ids.uuid(),
    createdAt: '2026-04-02T01:00:00.000Z',
  });
  (world.runs as CoordinationRun[]).push(latest);

  const { coordinator } = coordinatorFor(world);
  const refusal = await coordinator.release({
    companyId: COMPANY,
    caseId: CASE_ID,
    operatorId: ACTOR_ID,
    resume: true,
  });
  assert.equal(refusal.kind, 'refused', 'the case, not the latest run, decides');
  assert.match(
    refusal.kind === 'refused' ? refusal.reason : '',
    /may have been sent/,
  );
  assert.equal(world.runs.find((row) => row.runId === latest.runId)?.status, 'needs_review');
});

test('a run in review keeps its status while its received answer is completed for a later resume', async () => {
  // A held inquiry on a case the operator holds: the resume is theirs to make.
  const world = emptyWorld({ ...openCase(), ownerKind: 'operator', ownerId: ACTOR_ID, automationPaused: true });
  const ids = new SequentialIds();
  const consent = activeConsent({ proposalId: ids.uuid(), requestId: 'chat.request.review' });
  (world.consents as OutreachConsent[]).push(consent);
  const run = runDocument({
    runId: ids.uuid(),
    caseId: CASE_ID,
    status: 'needs_review',
    grantId: consent.grantId,
  });
  (world.runs as CoordinationRun[]).push(run);
  // The review was opened because the send's outcome was unknown; its cause is the durable,
  // narrow basis an operator's resume is decided on.
  (world.audits as CoordinationAuditEvent[]).push(
    reviewOpenedAudit({ run, cause: coordinationReviewCauses.sendUnsettled }),
  );
  const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as ReturnType<typeof taskDocuments>).push(...tasks);
  const delivery = acceptedDelivery({
    run,
    intentId: ids.uuid(),
    taskId: tasks[0]!.taskId,
    grantId: consent.grantId,
    proposalId: consent.proposalId,
    providerReceiptRef: 'receipt.fixture.review',
  });
  (world.deliveries as ReturnType<typeof deliveryDocument>[]).push(delivery);
  (world.evidence as OutreachEvidence[]).push({
    contractVersion: '1.0',
    evidenceId: ids.uuid(),
    companyId: COMPANY,
    caseId: CASE_ID,
    runId: run.runId,
    taskId: tasks[1]!.taskId,
    intentId: delivery.intentId,
    answer: 'yes',
    source: {
      kind: 'merchant_email',
      providerAccountRef: 'mailbox.fixture.team',
      providerEventId: 'event.fixture.review',
      directoryId: 'fixture-directory',
      directoryVersion: '2026-04-01.1',
      merchantRef: 'merchant.step-free.alpha',
      merchantDisplayName: 'Alpha Community Hall',
      merchantPrincipalRef: 'principal.merchant.alpha',
      replyHandleDigest: delivery.replyHandleDigest,
      threadRef: 'thread.fixture.team.0001',
    },
    dedupeKey: 'ev.fixture.review',
    receivedAt: '2026-04-02T01:19:00.000Z',
    recordedAt: '2026-04-02T01:19:00.000Z',
    expiresAt: CONSENT_EXPIRES,
    state: 'pending_acknowledgement',
  });

  const { coordinator } = coordinatorFor(world);
  await coordinator.maintenance(COMPANY);

  assert.equal(
    world.runs.find((row) => row.runId === run.runId)?.status,
    'needs_review',
    'a settlement never reopens a run in review on its own',
  );
  assert.equal(world.tasks.find((row) => row.taskId === tasks[0]!.taskId)?.state, 'completed');
  assert.equal(world.evidence.find((row) => row.intentId === delivery.intentId)?.state, 'accepted');
  assert.equal(
    world.tasks.find((row) => row.taskId === tasks[1]!.taskId)?.state,
    'ready',
    'the evidence dependency is satisfied for a deliberate resume',
  );

  // The operator's own resume is the only thing that re-opens the run.
  const released = await coordinator.release({
    companyId: COMPANY,
    caseId: CASE_ID,
    operatorId: ACTOR_ID,
    resume: true,
  });
  assert.equal(released.kind, 'released');
  assert.equal(world.runs.find((row) => row.runId === run.runId)?.status, 'running');
  assert.equal(
    world.tasks.find((row) => row.taskId === tasks[1]!.taskId)?.state,
    'ready',
    'the resumed run can work the answer it already holds',
  );
});

test('an empty ledger is not proof of non-delivery unless the transport accounts for every send', async () => {
  const build = (absenceIsFinal: boolean) => {
    const world = emptyWorld();
    const ids = new SequentialIds();
    const run = runDocument({ runId: ids.uuid(), caseId: CASE_ID, status: 'running', grantId: ids.uuid() });
    (world.runs as CoordinationRun[]).push(run);
    const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
    (world.tasks as ReturnType<typeof taskDocuments>).push(...tasks);
    const consent = closedConsent({ proposalId: ids.uuid(), requestId: 'chat.request.absent', status: 'revoked' });
    (world.consents as OutreachConsent[]).push(consent);
    (world.deliveries as ReturnType<typeof deliveryDocument>[]).push({
      ...deliveryDocument({
        run,
        intentId: ids.uuid(),
        taskId: tasks[0]!.taskId,
        grantId: consent.grantId,
        proposalId: consent.proposalId,
      }),
      state: 'unknown',
      requiresReconciliation: true,
    });
    const base = testTransport(world, {});
    const transport: OutreachTransportPort = {
      ...base,
      guarantees: { idempotentSend: true, lookupSupported: true, absenceIsFinal },
    };
    const clock = new FixedClock();
    const store = new FakeCoordinationStore(world, ids);
    const deps = depsFor({ store, clock, ids, transport });
    return { world, ids, run, idsOfDelivery: world.deliveries[0]!.intentId, deps };
  };

  // A ledger that may not hold every send proves nothing: the effect stays unresolved.
  const unproven = build(false);
  await runMaintenance(unproven.deps, COMPANY);
  const unresolved = unproven.world.deliveries.find((row) => row.intentId === unproven.idsOfDelivery);
  assert.equal(unresolved?.state, 'unknown', 'an empty ledger is not a fact of non-delivery');
  assert.equal(unresolved?.requiresReconciliation, true);
  assert.equal(
    unproven.world.runs.find((row) => row.runId === unproven.run.runId)?.status,
    'needs_review',
    'a person decides what an unresolved lookup means',
  );

  // A transport that accounts for every send settles the effect instead of blocking the case.
  const proven = build(true);
  await runMaintenance(proven.deps, COMPANY);
  const failed = proven.world.deliveries.find((row) => row.intentId === proven.idsOfDelivery);
  assert.equal(failed?.state, 'failed', 'a proven absence is recorded as what happened');
  assert.equal(failed?.requiresReconciliation, false, 'nothing is left for reconciliation');
  assert.equal(failed?.notBefore, new Date(Date.parse(NOW) + 60_000).toISOString(), 'the retry is due later');
  assert.equal(proven.world.runs.find((row) => row.runId === proven.run.runId)?.status, 'running');
});

test('a send with no lookup available is opened for review under the case lock', async () => {
  const world = emptyWorld();
  const ids = new SequentialIds();
  const run = runDocument({ runId: ids.uuid(), caseId: CASE_ID, status: 'running', grantId: ids.uuid() });
  (world.runs as CoordinationRun[]).push(run);
  const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as ReturnType<typeof taskDocuments>).push(...tasks);
  const consent = closedConsent({ proposalId: ids.uuid(), requestId: 'chat.request.no-lookup', status: 'revoked' });
  (world.consents as OutreachConsent[]).push(consent);
  (world.deliveries as ReturnType<typeof deliveryDocument>[]).push({
    ...deliveryDocument({
      run,
      intentId: ids.uuid(),
      taskId: tasks[0]!.taskId,
      grantId: consent.grantId,
      proposalId: consent.proposalId,
    }),
    state: 'unknown',
    requiresReconciliation: true,
  });

  const base = testTransport(world, {});
  const transport: OutreachTransportPort = {
    ...base,
    guarantees: { idempotentSend: true, lookupSupported: false },
  };
  const clock = new FixedClock();
  const store = new FakeCoordinationStore(world, ids);
  const deps = depsFor({ store, clock, ids, transport });

  await runMaintenance(deps, COMPANY);
  // A second sweep reads the same unacknowledged row again, and must not reopen or re-audit
  // the review the first one already opened.
  await runMaintenance(deps, COMPANY);

  const delivery = world.deliveries[0];
  assert.equal(delivery?.state, 'review', 'a send nobody can look up is held for a person');
  assert.equal(delivery?.requiresReconciliation, true, 'the effect stays outstanding');
  assert.equal(
    world.runs.find((row) => row.runId === run.runId)?.status,
    'needs_review',
    'the run is opened for review',
  );
  assert.equal(
    world.audits.filter((row) => row.kind === 'operator_review_opened').length,
    1,
    'the review is audited once',
  );
});

test('a send another worker accepted after the sweep read it is not opened for review', async () => {
  const world = emptyWorld();
  const ids = new SequentialIds();
  const run = runDocument({ runId: ids.uuid(), caseId: CASE_ID, status: 'running', grantId: ids.uuid() });
  (world.runs as CoordinationRun[]).push(run);
  const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as ReturnType<typeof taskDocuments>).push(...tasks);
  const consent = closedConsent({ proposalId: ids.uuid(), requestId: 'chat.request.mid-sweep', status: 'revoked' });
  (world.consents as OutreachConsent[]).push(consent);
  (world.deliveries as ReturnType<typeof deliveryDocument>[]).push({
    ...deliveryDocument({
      run,
      intentId: ids.uuid(),
      taskId: tasks[0]!.taskId,
      grantId: consent.grantId,
      proposalId: consent.proposalId,
    }),
    state: 'unknown',
    requiresReconciliation: true,
  });

  const clock = new FixedClock();
  // The listing returns first and the settlement lands second, which is the order a sweep and
  // another worker's receipt reach the same send in.
  const store = new SettledAfterListingStore(world, ids, (row) => {
    const index = world.deliveries.findIndex((candidate) => candidate.intentId === row.intentId);
    (world.deliveries as OutreachDelivery[])[index] = {
      ...world.deliveries[index]!,
      state: 'accepted',
      requiresReconciliation: false,
      acknowledgedAt: NOW,
      providerReceiptRef: 'receipt.fixture.mid-sweep',
    };
  });
  const transport: OutreachTransportPort = {
    ...testTransport(world, {}),
    guarantees: { idempotentSend: true, lookupSupported: true, absenceIsFinal: false },
  };
  const deps = depsFor({ store, clock, ids, transport });

  const report = await runMaintenance(deps, COMPANY);

  const delivery = world.deliveries[0];
  assert.equal(delivery?.state, 'accepted', 'the settlement is kept, not overwritten by a stale sweep');
  assert.equal(delivery?.providerReceiptRef, 'receipt.fixture.mid-sweep');
  assert.equal(
    world.runs.find((row) => row.runId === run.runId)?.status,
    'running',
    'a send that is no longer outstanding does not reopen its run',
  );
  assert.equal(
    world.audits.filter((row) => row.kind === 'operator_review_opened').length,
    0,
    'no review is opened for a send another worker just accepted',
  );
  assert.equal(report.reconciled, 0, 'the sweep recorded no second receipt');
});

test('an unresolved lookup on a cancelled run records nothing and reopens nothing', async () => {
  const world = emptyWorld();
  const ids = new SequentialIds();
  const run = runDocument({ runId: ids.uuid(), caseId: CASE_ID, status: 'cancelled', grantId: ids.uuid() });
  (world.runs as CoordinationRun[]).push(run);
  const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as ReturnType<typeof taskDocuments>).push(...tasks);
  const consent = closedConsent({ proposalId: ids.uuid(), requestId: 'chat.request.cancelled-sweep', status: 'revoked' });
  (world.consents as OutreachConsent[]).push(consent);
  (world.deliveries as ReturnType<typeof deliveryDocument>[]).push({
    ...deliveryDocument({
      run,
      intentId: ids.uuid(),
      taskId: tasks[0]!.taskId,
      grantId: consent.grantId,
      proposalId: consent.proposalId,
    }),
    state: 'unknown',
    requiresReconciliation: true,
  });

  const transport: OutreachTransportPort = {
    ...testTransport(world, {}),
    guarantees: { idempotentSend: true, lookupSupported: true, absenceIsFinal: false },
  };
  const clock = new FixedClock();
  const store = new FakeCoordinationStore(world, ids);
  const deps = depsFor({ store, clock, ids, transport });

  await runMaintenance(deps, COMPANY);
  await runMaintenance(deps, COMPANY);

  assert.equal(world.deliveries[0]?.state, 'unknown', 'the row keeps the outcome nobody could resolve');
  assert.equal(
    world.runs.find((row) => row.runId === run.runId)?.status,
    'cancelled',
    'a cancelled run is not reopened by a sweep',
  );
  assert.equal(
    world.audits.filter((row) => row.kind === 'operator_review_opened').length,
    0,
    'a cancelled run is not audited as opened for review',
  );
});

test('a send rejected on its last attempt fails definitively instead of holding the case open', async () => {
  const world = emptyWorld();
  const ids = new SequentialIds();
  const terms = outreachTerms();
  const consent: OutreachConsent = {
    contractVersion: '1.0',
    grantId: ids.uuid(),
    proposalId: ids.uuid(),
    companyId: COMPANY,
    caseId: CASE_ID,
    requestId: 'chat.request.rejection',
    terms,
    consentDigest: outreachConsentDigest(terms),
    proposedAt: PROPOSED_AT,
    status: 'active',
    grantedBy: { kind: 'customer', actorId: ACTOR_ID },
    sessionBinding: SESSION_BINDING,
    verificationId: VERIFICATION_ID,
    consentedAt: PROPOSED_AT,
  };
  (world.consents as OutreachConsent[]).push(consent);
  const run = runDocument({
    runId: ids.uuid(),
    caseId: CASE_ID,
    status: 'running',
    grantId: consent.grantId,
  });
  (world.runs as CoordinationRun[]).push(run);
  const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as ReturnType<typeof taskDocuments>).push(...tasks);

  const clock = new FixedClock();
  const store = new FakeCoordinationStore(world, ids);
  const sends: string[] = [];
  const transport: OutreachTransportPort = {
    ...testTransport(world, {}),
    send: async (request) => {
      sends.push(request.sendKey);
      return { kind: 'rejected', reason: 'the provider refused the message' };
    },
  };
  // One attempt only, so the rejection arrives on the last one there is.
  const deps = { ...depsFor({ store, clock, ids, transport }), maxSendAttempts: 1 };

  const worked = await dispatchOutreachStep(deps, run, tasks[0]!.stepKey, NOW);
  assert.equal(worked, true, 'the attempt was made and its outcome recorded');
  assert.equal(sends.length, 1);

  const delivery = world.deliveries[0];
  assert.equal(delivery?.state, 'failed', 'a refusal is a definitive failure, not an unknown');
  assert.equal(delivery?.requiresReconciliation, false, 'nothing is left for reconciliation');
  assert.equal(delivery?.acknowledgedAt, undefined);

  const contact = world.tasks.find((row) => row.taskId === tasks[0]!.taskId);
  assert.equal(contact?.state, 'failed', 'the step is spent and terminal');
  assert.equal(
    world.runs.find((row) => row.runId === run.runId)?.status,
    'needs_review',
    'a person reviews a send the provider refused',
  );
  const outstanding = await deps.store.transaction(COMPANY, (scope) =>
    scope.coordination.deliveries.listOutstandingForCase(COMPANY, CASE_ID),
  );
  assert.deepEqual(outstanding, [], 'a refused send does not hold a fresh inquiry open');
  assert.deepEqual(
    world.audits.filter((row) => row.kind === 'send_failed').length,
    1,
    'the failure is audited once',
  );
  assert.deepEqual(
    world.audits.filter((row) => row.kind === 'send_acknowledged'),
    [],
    'nothing claims an acknowledgement',
  );
});

test('a receipt that lands after a concurrent cancel is recorded without reopening the inquiry', async () => {
  const world = emptyWorld();
  const ids = new SequentialIds();
  const terms = outreachTerms();
  const consent: OutreachConsent = {
    contractVersion: '1.0',
    grantId: ids.uuid(),
    proposalId: ids.uuid(),
    companyId: COMPANY,
    caseId: CASE_ID,
    requestId: 'chat.request.cancel-race',
    terms,
    consentDigest: outreachConsentDigest(terms),
    proposedAt: PROPOSED_AT,
    status: 'active',
    grantedBy: { kind: 'customer', actorId: ACTOR_ID },
    sessionBinding: SESSION_BINDING,
    verificationId: VERIFICATION_ID,
    consentedAt: PROPOSED_AT,
  };
  (world.consents as OutreachConsent[]).push(consent);
  const run = runDocument({
    runId: ids.uuid(),
    caseId: CASE_ID,
    status: 'running',
    grantId: consent.grantId,
  });
  (world.runs as CoordinationRun[]).push(run);
  const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as ReturnType<typeof taskDocuments>).push(...tasks);

  const clock = new FixedClock();
  const store = new FakeCoordinationStore(world, ids);
  const transport: OutreachTransportPort = {
    ...testTransport(world, {}),
    send: async () => {
      // The customer cancels while the provider is answering.
      const stored = world.runs.find((row) => row.runId === run.runId);
      if (stored !== undefined) (stored as { status: string }).status = 'cancelled';
      return { kind: 'accepted', providerReceiptRef: 'receipt.fixture.cancel-race', acceptedAt: NOW };
    },
  };
  const deps = depsFor({ store, clock, ids, transport });

  const worked = await dispatchOutreachStep(deps, run, tasks[0]!.stepKey, NOW);
  assert.equal(worked, true, 'the attempt was made and its receipt recorded');

  const delivery = world.deliveries[0];
  assert.equal(delivery?.state, 'accepted', 'the effect is recorded as what happened');
  assert.equal(delivery?.acknowledgedAt, NOW);
  assert.equal(delivery?.requiresReconciliation, false, 'a receipt asks for no reconciliation');

  const stored = world.runs.find((row) => row.runId === run.runId);
  assert.equal(stored?.status, 'cancelled', 'a receipt does not resume a cancelled inquiry');
  assert.equal(world.consents[0]?.status, 'active', 'the receipt changes no consent');
  const contact = world.tasks.find((row) => row.taskId === tasks[0]!.taskId);
  assert.notEqual(contact?.state, 'completed', 'a stopped run does not advance its steps');

  const acknowledged = world.audits.filter((row) => row.kind === 'send_acknowledged');
  assert.equal(acknowledged.length, 1, 'the receipt is audited once');
});

test('a message the guard withholds is never claimed, sent or recorded', async () => {
  const world = emptyWorld();
  const ids = new SequentialIds();
  const terms = outreachTerms();
  const consent: OutreachConsent = {
    contractVersion: '1.0',
    grantId: ids.uuid(),
    proposalId: ids.uuid(),
    companyId: COMPANY,
    caseId: CASE_ID,
    requestId: 'chat.request.withheld-send',
    terms,
    consentDigest: outreachConsentDigest(terms),
    proposedAt: PROPOSED_AT,
    status: 'active',
    grantedBy: { kind: 'customer', actorId: ACTOR_ID },
    sessionBinding: SESSION_BINDING,
    verificationId: VERIFICATION_ID,
    consentedAt: PROPOSED_AT,
  };
  (world.consents as OutreachConsent[]).push(consent);
  const run = runDocument({ runId: ids.uuid(), caseId: CASE_ID, status: 'running', grantId: consent.grantId });
  (world.runs as CoordinationRun[]).push(run);
  const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as ReturnType<typeof taskDocuments>).push(...tasks);

  const sends: string[] = [];
  const transport: OutreachTransportPort = {
    ...testTransport(world, {}),
    send: async (request) => {
      sends.push(request.sendKey);
      return { kind: 'accepted', providerReceiptRef: 'receipt.unexpected', acceptedAt: NOW };
    },
  };
  const guard = scriptedGuard({ send: 'withhold' });
  const store = new FakeCoordinationStore(world, ids);
  const deps = { ...depsFor({ store, clock: new FixedClock(), ids, transport }), contentGuard: guard };

  const worked = await dispatchOutreachStep(deps, run, tasks[0]!.stepKey, NOW);
  assert.equal(worked, false, 'a withheld message is not an attempt');
  assert.equal(guard.sendCalls.length, 1, 'the exact message was decided once');
  assert.equal(guard.sendCalls[0]?.question, terms.question, 'the guard decided the consented question');
  assert.deepEqual(sends, [], 'the transport is never asked to send it');
  assert.deepEqual(world.deliveries, [], 'nothing is prepared, claimed or left outstanding');
  assert.equal(
    world.tasks.find((row) => row.taskId === tasks[0]!.taskId)?.state,
    'failed',
    'the refused step is spent rather than retried',
  );
  assert.equal(
    world.runs.find((row) => row.runId === run.runId)?.status,
    'needs_review',
    'a person decides what the case does next',
  );
  assert.deepEqual(
    world.audits.filter((row) => row.kind === 'send_acknowledged' || row.kind === 'send_intent_prepared'),
    [],
    'nothing claims the message left or was prepared',
  );
});

test('a result the guard refuses is not published and holds the run for a person', async () => {
  const world = emptyWorld();
  const ids = new SequentialIds();
  const run = runDocument({ runId: ids.uuid(), caseId: CASE_ID, status: 'running', grantId: ids.uuid() });
  (world.runs as CoordinationRun[]).push(run);
  const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as ReturnType<typeof taskDocuments>).push(
    { ...tasks[0]!, state: 'completed' },
    { ...tasks[1]!, state: 'ready' },
  );

  // The answer the run is about to publish: accepted, attributed and inside its window.
  const intentId = ids.uuid();
  (world.evidence as OutreachEvidence[]).push({
    contractVersion: '1.0',
    evidenceId: ids.uuid(),
    companyId: COMPANY,
    caseId: CASE_ID,
    runId: run.runId,
    taskId: tasks[1]!.taskId,
    intentId,
    answer: 'yes',
    source: {
      kind: 'merchant_email',
      providerAccountRef: 'mailbox.fixture.team',
      providerEventId: 'event.fixture.published',
      directoryId: 'fixture-directory',
      directoryVersion: '2026-04-01.1',
      merchantRef: 'merchant.step-free.alpha',
      merchantDisplayName: 'Alpha Community Hall',
      merchantPrincipalRef: 'principal.merchant.alpha',
      replyHandleDigest: `sha256:${'c3'.repeat(32)}`,
      threadRef: 'thread.fixture.team.0001',
    },
    dedupeKey: 'ev.fixture.published',
    receivedAt: '2026-04-02T01:20:00.000Z',
    recordedAt: '2026-04-02T01:20:00.000Z',
    expiresAt: CONSENT_EXPIRES,
    state: 'accepted',
  });

  const transport = testTransport(world, {});
  const guard = scriptedGuard({ publication: 'withhold' });
  const deps = {
    ...depsFor({ store: new FakeCoordinationStore(world, ids), clock: new FixedClock(), ids, transport }),
    contentGuard: guard,
  };

  const published = await interpretAndPublishStep(deps, run, tasks[1]!.stepKey, NOW);
  assert.equal(published, false, 'a refused result is not an effect');
  assert.equal(guard.publicationCalls.length, 1, 'the result was offered to the boundary once');
  assert.equal(guard.publicationCalls[0]?.outcome, 'answered', 'the guard decided the answered result');
  assert.deepEqual(world.publications, [], 'no result is written for the customer');
  assert.deepEqual(world.lookups, [], 'publication touches no provider');
  assert.equal(
    world.tasks.find((row) => row.taskId === tasks[1]!.taskId)?.state,
    'failed',
    'the interpretation step is spent, not released for a retry',
  );
  const review = world.audits.filter((row) => row.kind === 'operator_review_opened');
  assert.equal(review.length, 1, 'the refusal opens one review');
  assert.equal(review[0]?.detail?.cause, coordinationReviewCauses.unsupportedReply, 'the review records why it opened');
  assert.equal(review[0]?.caseId, CASE_ID, 'the review is scoped to this case');
  assert.equal(
    world.runs.find((row) => row.runId === run.runId)?.status,
    'needs_review',
    'a person owns the result from here',
  );
});
