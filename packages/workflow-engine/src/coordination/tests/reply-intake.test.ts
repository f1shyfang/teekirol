/**
 * Suites for a merchant reply that arrives while the inquiry is held for review.
 *
 * A run in review has stopped work, so intake quarantines a reply for it — except when the
 * review is the one a settled send answers: the send outcome nobody has accounted for yet. That
 * answer is the reply the inquiry is waiting for, so it is kept, held against the prewritten
 * intent until the receipt catches up. These suites pin that narrow exception and everything it
 * must not become: intake never reopens the run, never interprets or publishes the answer, and a
 * review opened for a conflict, an unread reply or a quarantine keeps the conservative
 * disposition. The projection is read through the coordinator, so the point of the test is what
 * the customer would see, not merely which row was written.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  coordinationReviewCauses,
  type CoordinationAuditEvent,
  type CoordinationRun,
  type CoordinationRunStatus,
  type CoordinationScope,
  type CoordinationTask,
  type OutreachDelivery,
  type OutreachEvidence,
  type OutreachPublication,
  type RecordOutreachEvidenceInput,
  type TrustedOutreachCallback,
} from '@teekirol/shared-types';

import { CoordinationCoordinator } from '../coordinator.js';
import type { CoordinationContentGuardPort } from '../content-guard.js';
import { outreachReplyHandleDigest } from '../specialists.js';
import {
  CASE_ID,
  COMPANY,
  CONSENT_EXPIRES,
  FakeCoordinationStore,
  FixedClock,
  NOW,
  PROVIDER_ACCOUNT,
  SequentialIds,
  depsFor,
  emptyWorld,
  openCase,
  reviewOpenedAudit,
  runDocument,
  taskDocuments,
  allowingGuard,
  benignReplyContent,
  scriptedGuard,
  testTransport,
  type World,
} from './support.js';

/** The opaque handle the fixture send was prepared with; only its digest is stored. */
const REPLY_HANDLE = 'rf1e2d3c4b5a69788796a5b4c3d2e1f00112233';
const MERCHANT_PRINCIPAL = 'principal.merchant.alpha';
const THREAD_REF = 'thread.fixture.team.0001';

interface IntakeSubject {
  readonly world: World;
  readonly run: CoordinationRun;
  readonly tasks: readonly CoordinationTask[];
  readonly delivery: OutreachDelivery;
}

/**
 * A case with one consent-free run, its two steps and the send that run dispatched.
 *
 * The defaults are the row an ambiguous send leaves behind: claimed once, unacknowledged, and
 * still asking for the lookup that would settle it.
 */
function heldSubject(input: {
  readonly status?: CoordinationRunStatus;
  readonly deliveryState?: OutreachDelivery['state'];
  readonly acknowledgedAt?: string;
  readonly requiresReconciliation?: boolean;
  readonly leaseGeneration?: number;
  readonly providerReceiptRef?: string;
  readonly cause?: string;
  readonly legacyReason?: string;
  readonly caseStatus?: string;
  readonly published?: boolean;
}): IntakeSubject {
  const ids = new SequentialIds();
  const world = emptyWorld({ ...openCase(), ...(input.caseStatus === undefined ? {} : { status: input.caseStatus }) });
  const run = runDocument({
    runId: ids.uuid(),
    caseId: CASE_ID,
    status: input.status ?? 'needs_review',
    grantId: ids.uuid(),
  });
  (world.runs as CoordinationRun[]).push(run);
  const tasks = taskDocuments({ run, outreachTaskId: ids.uuid(), evidenceTaskId: ids.uuid() });
  (world.tasks as CoordinationTask[]).push(...tasks);

  const delivery: OutreachDelivery = {
    contractVersion: '1.0',
    intentId: ids.uuid(),
    companyId: COMPANY,
    caseId: CASE_ID,
    runId: run.runId,
    taskId: tasks[0]!.taskId,
    grantId: run.grantId ?? ids.uuid(),
    proposalId: ids.uuid(),
    sendKey: `outreach.send-${run.runId}`,
    consentDigest: `sha256:${'b7'.repeat(32)}`,
    directoryId: 'fixture-directory',
    directoryVersion: '2026-04-01.1',
    merchantRef: 'merchant.step-free.alpha',
    destinationRef: 'dest.fixture.alpha.inbox',
    channel: 'email',
    questionId: 'step-free-entry',
    questionVersion: '1.0.0',
    providerAccountRef: PROVIDER_ACCOUNT,
    threadRef: THREAD_REF,
    replyHandleDigest: outreachReplyHandleDigest(REPLY_HANDLE),
    attempt: 1,
    maxAttempts: 3,
    state: input.deliveryState ?? 'unknown',
    leaseGeneration: input.leaseGeneration ?? 1,
    preparedAt: '2026-04-02T01:05:00.000Z',
    expiresAt: CONSENT_EXPIRES,
    requiresReconciliation: input.requiresReconciliation ?? true,
    ...(input.acknowledgedAt === undefined ? {} : { acknowledgedAt: input.acknowledgedAt }),
    ...(input.providerReceiptRef === undefined ? {} : { providerReceiptRef: input.providerReceiptRef }),
  };
  (world.deliveries as OutreachDelivery[]).push(delivery);

  if (input.cause !== undefined) {
    (world.audits as CoordinationAuditEvent[]).push(reviewOpenedAudit({ run, cause: input.cause }));
  }
  if (input.legacyReason !== undefined) {
    // The row a review opened before causes existed left behind: a sentence and nothing else.
    (world.audits as CoordinationAuditEvent[]).push({
      contractVersion: '1.0',
      eventId: ids.uuid(),
      companyId: COMPANY,
      caseId: CASE_ID,
      runId: run.runId,
      occurredAt: NOW,
      kind: 'operator_review_opened',
      actorKind: 'service',
      reason: input.legacyReason,
    });
  }
  if (input.published === true) {
    (world.publications as OutreachPublication[]).push({
      contractVersion: '1.0',
      publicationId: ids.uuid(),
      resultId: `outreach.result-${run.runId}`,
      companyId: COMPANY,
      caseId: CASE_ID,
      runId: run.runId,
      outcome: 'needs_review',
      reason: 'the send outcome is unknown',
      publishedAt: NOW,
    });
  }

  return { world, run, tasks, delivery };
}

function coordinatorFor(
  world: World,
  makeStore?: (world: World, ids: SequentialIds) => FakeCoordinationStore,
  guard: CoordinationContentGuardPort = allowingGuard(),
) {
  const clock = new FixedClock();
  const ids = new SequentialIds();
  const store = makeStore === undefined ? new FakeCoordinationStore(world, ids) : makeStore(world, ids);
  const transport = testTransport(world, {});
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
    contentGuard: guard,
    providerAccountRef: deps.providerAccountRef,
    directoryId: deps.directoryId,
    replyHandleKey: deps.replyHandleKey,
  });
  return { coordinator, clock, ids, store };
}

/** One authenticated, correlated, timely answer, as the API hands it over after verification. */
function trustedReply(overrides: Partial<TrustedOutreachCallback> = {}): TrustedOutreachCallback {
  return {
    companyId: COMPANY,
    providerAccountRef: PROVIDER_ACCOUNT,
    providerEventId: 'event.fixture.held.0001',
    receivedAt: '2026-04-02T01:20:00.000Z',
    serverReceivedAt: NOW,
    payloadDigest: `sha256:${'a1'.repeat(32)}`,
    replyHandle: REPLY_HANDLE,
    merchantPrincipalRef: MERCHANT_PRINCIPAL,
    threadRef: THREAD_REF,
    answer: { kind: 'answer', answer: 'yes' },
    ...overrides,
  };
}

test('an answer for a run held on an unsettled send is kept, and nothing about the run moves', async () => {
  const subject = heldSubject({ cause: coordinationReviewCauses.sendUnsettled });
  const { coordinator } = coordinatorFor(subject.world);

  const result = await coordinator.ingestReply(trustedReply(), benignReplyContent());
  assert.equal(result.kind, 'recorded');
  if (result.kind !== 'recorded') return;
  assert.equal(result.state, 'pending_acknowledgement', 'the send has no receipt yet, so the answer waits');

  const run = subject.world.runs.find((row) => row.runId === subject.run.runId);
  assert.equal(run?.status, 'needs_review', 'intake does not reopen the inquiry');
  assert.equal(run?.revision, 1, 'the run is not transitioned at all');
  assert.deepEqual(subject.world.publications, [], 'intake never publishes an answer nobody has joined');
  assert.equal(
    subject.world.tasks.find((row) => row.taskId === subject.tasks[1]!.taskId)?.state,
    'pending',
    'a held answer opens no step',
  );

  const inbox = subject.world.inbox[0];
  assert.equal(inbox?.state, 'attached', 'the durable disposition is an answer, not a quarantine');
  assert.equal(inbox?.intentId, subject.delivery.intentId, 'the event is bound to the send it answered');
  assert.equal(inbox?.evidenceId, result.evidenceId);

  const status = await coordinator.status({ companyId: COMPANY, caseId: CASE_ID });
  assert.equal(status.receivedButUnprocessed, true, 'the customer is not told the merchant was silent');
  assert.equal(status.caseState, 'needs_review');
});

test('an answer the receipt already settled is accepted, and the review still holds it back', async () => {
  const subject = heldSubject({
    cause: coordinationReviewCauses.sendUnsettled,
    deliveryState: 'accepted',
    acknowledgedAt: '2026-04-02T01:15:00.000Z',
    requiresReconciliation: false,
  });
  const { coordinator } = coordinatorFor(subject.world);

  const result = await coordinator.ingestReply(trustedReply(), benignReplyContent());
  assert.equal(result.kind, 'recorded');
  if (result.kind !== 'recorded') return;
  assert.equal(result.state, 'accepted', 'the acknowledged send accepts the answer immediately');
  assert.equal(
    subject.world.tasks.find((row) => row.taskId === subject.tasks[1]!.taskId)?.state,
    'ready',
    'the step is ready for the operator resume that will work it',
  );

  // Working the case is inert while the run is in review: no interpretation, no publication.
  assert.equal(await coordinator.runDueWork(COMPANY), 0, 'a run held for review claims no work');
  assert.deepEqual(subject.world.publications, [], 'the answer is published only on a resumed run');
  assert.equal(subject.world.runs.find((row) => row.runId === subject.run.runId)?.status, 'needs_review');
});

test('the later authoritative acceptance promotes the answer held for it', async () => {
  const subject = heldSubject({ cause: coordinationReviewCauses.sendUnsettled });
  const { coordinator } = coordinatorFor(subject.world);

  const held = await coordinator.ingestReply(trustedReply(), benignReplyContent());
  assert.equal(held.kind, 'recorded');
  if (held.kind !== 'recorded') return;
  assert.equal(held.state, 'pending_acknowledgement');

  // The provider's receipt arrives afterwards, as the lookup or its callback would record it.
  const index = subject.world.deliveries.findIndex((row) => row.intentId === subject.delivery.intentId);
  (subject.world.deliveries as OutreachDelivery[])[index] = {
    ...subject.delivery,
    state: 'accepted',
    requiresReconciliation: false,
    acknowledgedAt: '2026-04-02T01:40:00.000Z',
    providerReceiptRef: 'receipt.fixture.held',
  };

  await coordinator.maintenance(COMPANY);

  const promoted = subject.world.evidence.find((row) => row.evidenceId === held.evidenceId);
  assert.equal(promoted?.state, 'accepted', 'the receipt promotes the answer it was waiting for');
  assert.equal(
    subject.world.tasks.find((row) => row.taskId === subject.tasks[1]!.taskId)?.state,
    'ready',
    'the promotion opens the step the resume will claim',
  );
  assert.equal(
    subject.world.runs.find((row) => row.runId === subject.run.runId)?.status,
    'needs_review',
    'a promotion is not a resume',
  );
  assert.deepEqual(subject.world.publications, [], 'nothing is published while the run is held');
});

test('a replay of the same callback records one answer and nothing else', async () => {
  const subject = heldSubject({ cause: coordinationReviewCauses.sendUnsettled });
  const { coordinator } = coordinatorFor(subject.world);

  const first = await coordinator.ingestReply(trustedReply(), benignReplyContent());
  assert.equal(first.kind, 'recorded');
  const replay = await coordinator.ingestReply(trustedReply(), benignReplyContent());
  assert.equal(replay.kind, 'duplicate', 'the provider event is deduplicated before anything is written');
  if (first.kind !== 'recorded' || replay.kind !== 'duplicate') return;
  assert.equal(replay.evidenceId, first.evidenceId);

  assert.equal(subject.world.evidence.length, 1, 'a replay records no second answer');
  assert.equal(subject.world.inbox.length, 1, 'a replay adds no second event');
  assert.equal(subject.world.evidence[0]?.state, 'pending_acknowledgement');
});

test('a review a settled send cannot answer keeps the conservative quarantine', async () => {
  // A review opened because a reply could not be read: a receipt cannot clear it, so this reply is
  // quarantined rather than kept as if the inquiry were still waiting.
  for (const review of [
    { cause: coordinationReviewCauses.unsupportedReply },
    { cause: coordinationReviewCauses.replyQuarantined },
    { cause: coordinationReviewCauses.evidenceConflict },
    { legacyReason: 'the merchant returned conflicting answers' },
  ] as const) {
    const subject = heldSubject(review);
    const { coordinator } = coordinatorFor(subject.world);
    const result = await coordinator.ingestReply(trustedReply(), benignReplyContent());
    assert.equal(result.kind, 'quarantined', `${'cause' in review ? review.cause : review.legacyReason} is not an answer`);
    assert.equal(subject.world.inbox[0]?.state, 'quarantined');
    assert.equal(subject.world.inbox[0]?.evidenceId, undefined, 'a quarantine attaches no evidence');
    assert.deepEqual(subject.world.evidence, []);
    assert.equal(
      subject.world.runs.find((row) => row.runId === subject.run.runId)?.status,
      'needs_review',
    );
    const status = await coordinator.status({ companyId: COMPANY, caseId: CASE_ID });
    assert.equal(status.receivedButUnprocessed, undefined, 'a quarantined reply is not a timely answer');
  }
});

test('the send-only sentences written before causes existed are read the same way intake decides', async () => {
  for (const legacy of [
    { reason: 'the send outcome is unknown', held: true },
    { reason: 'an unacknowledged send needs review', held: true },
    { reason: 'the merchant replied with something nobody has read', held: false },
  ]) {
    const subject = heldSubject({ legacyReason: legacy.reason });
    const { coordinator } = coordinatorFor(subject.world);
    const result = await coordinator.ingestReply(trustedReply(), benignReplyContent());
    assert.equal(result.kind, legacy.held ? 'recorded' : 'quarantined', legacy.reason);
    assert.equal(subject.world.inbox[0]?.state, legacy.held ? 'attached' : 'quarantined', legacy.reason);
  }
});

test('a closed case and a published run keep the conservative disposition', async () => {
  const closed = heldSubject({ cause: coordinationReviewCauses.sendUnsettled, caseStatus: 'closed' });
  const closedIntake = await coordinatorFor(closed.world).coordinator.ingestReply(trustedReply(), benignReplyContent());
  assert.equal(closedIntake.kind, 'quarantined', 'a closed case accepts no new answer');
  assert.equal(closed.world.inbox[0]?.state, 'quarantined');

  const published = heldSubject({ cause: coordinationReviewCauses.sendUnsettled, published: true });
  const publishedIntake = await coordinatorFor(published.world).coordinator.ingestReply(trustedReply(), benignReplyContent());
  assert.equal(publishedIntake.kind, 'quarantined', 'a run that published its result is finished');
  assert.equal(published.world.inbox[0]?.state, 'quarantined');
});

/**
 * A store whose evidence write reports the quarantine another transaction would cause — a run
 * that closed, or a result that landed, between the case lock and the insert.
 */
class QuarantiningEvidenceStore extends FakeCoordinationStore {
  override async transaction<T>(
    companyId: string,
    work: (scope: CoordinationScope) => Promise<T>,
  ): Promise<T> {
    return super.transaction(companyId, (scope) =>
      work({
        ...scope,
        coordination: {
          ...scope.coordination,
          evidence: {
            ...scope.coordination.evidence,
            recordEvidence: async (input: RecordOutreachEvidenceInput) => {
              const recorded = await scope.coordination.evidence.recordEvidence(input);
              if (recorded.kind !== 'recorded') return recorded;
              const quarantined: OutreachEvidence = { ...recorded.evidence, state: 'quarantined' };
              const index = this.world.evidence.findIndex(
                (row) => row.evidenceId === quarantined.evidenceId,
              );
              (this.world.evidence as OutreachEvidence[])[index] = quarantined;
              return { kind: 'recorded' as const, evidence: quarantined };
            },
          },
        },
      }),
    );
  }
}

test('a quarantine the store reports is never attached, timely or woken', async () => {
  const subject = heldSubject({ cause: coordinationReviewCauses.sendUnsettled });
  const { coordinator } = coordinatorFor(subject.world, (world, ids) => new QuarantiningEvidenceStore(world, ids));

  const result = await coordinator.ingestReply(trustedReply(), benignReplyContent());
  assert.equal(result.kind, 'quarantined', 'the store answered for the answer, not the caller');
  assert.equal(subject.world.inbox[0]?.state, 'quarantined', 'the event is not an attached answer');
  assert.equal(subject.world.inbox[0]?.evidenceId, undefined);
  assert.equal(
    subject.world.evidence.some((row) => row.state === 'quarantined'),
    true,
    'the row keeps the disposition the store gave it',
  );
  assert.equal(
    subject.world.tasks.find((row) => row.taskId === subject.tasks[1]!.taskId)?.state,
    'pending',
    'a quarantined row wakes no work',
  );

  const status = await coordinator.status({ companyId: COMPANY, caseId: CASE_ID });
  assert.equal(status.receivedButUnprocessed, undefined, 'a quarantine is not a timely receipt');
  assert.equal(subject.world.runs.find((row) => row.runId === subject.run.runId)?.status, 'needs_review');
});

test('a send that never left or is already settled keeps the conservative quarantine', async () => {
  for (const settled of [
    {
      label: 'a prepared intent no claim moved',
      deliveryState: 'prepared',
      leaseGeneration: 0,
      requiresReconciliation: false,
    },
    {
      label: 'a refusal the provider wrote down',
      deliveryState: 'failed',
      providerReceiptRef: 'receipt.fixture.refused',
      requiresReconciliation: false,
    },
    {
      label: 'a proved absence',
      deliveryState: 'failed',
      requiresReconciliation: false,
    },
  ] as const) {
    const { label, ...row } = settled;
    const subject = heldSubject({ cause: coordinationReviewCauses.sendUnsettled, ...row });
    const { coordinator } = coordinatorFor(subject.world);

    const result = await coordinator.ingestReply(trustedReply(), benignReplyContent());
    assert.equal(result.kind, 'quarantined', label);
    assert.equal(subject.world.inbox[0]?.state, 'quarantined', label);
    assert.deepEqual(subject.world.evidence, [], `${label} is not an answer`);
    const status = await coordinator.status({ companyId: COMPANY, caseId: CASE_ID });
    assert.equal(status.receivedButUnprocessed, undefined, `${label} is not a timely receipt`);
  }
});

test('an ambiguity already on the record refuses the hold, whichever review row sorts last', async () => {
  // The rows are written in the same millisecond, so the ids break the tie. The ambiguity sorts
  // first and the send-only review last: reading only the last review would keep the answer, so
  // the durable facts have to decide instead. Each shape is what a real review leaves behind —
  // the typed audit row before the review it opened, and the quarantine cause on the review row.
  for (const ambiguity of [
    (run: CoordinationRun): CoordinationAuditEvent => ({
      ...reviewOpenedAudit({ run, cause: coordinationReviewCauses.replyQuarantined }),
      eventId: '00000000-0000-4000-8000-00000000a0a1',
    }),
    (run: CoordinationRun): CoordinationAuditEvent => ({
      contractVersion: '1.0',
      eventId: '00000000-0000-4000-8000-00000000a0a2',
      companyId: COMPANY,
      caseId: CASE_ID,
      runId: run.runId,
      occurredAt: NOW,
      kind: 'evidence_conflicting',
      actorKind: 'service',
      reason: 'the merchant returned conflicting answers',
    }),
  ]) {
    const subject = heldSubject({});
    const audits = subject.world.audits as CoordinationAuditEvent[];
    audits.push(
      ambiguity(subject.run),
      reviewOpenedAudit({ run: subject.run, cause: coordinationReviewCauses.sendUnsettled }),
    );
    const { coordinator } = coordinatorFor(subject.world);

    const result = await coordinator.ingestReply(trustedReply(), benignReplyContent());
    assert.equal(result.kind, 'quarantined', 'a person already has to read this run');
    assert.equal(subject.world.inbox[0]?.state, 'quarantined');
    assert.deepEqual(subject.world.evidence, [], 'an ambiguous run keeps no second answer');
  }
});

test('a new conflict during an eligible intake is recorded and stays held for a person', async () => {
  const subject = heldSubject({ cause: coordinationReviewCauses.sendUnsettled });
  // The answer this inquiry already holds. It is not ambiguity: the send-only review is intact.
  (subject.world.evidence as OutreachEvidence[]).push({
    contractVersion: '1.0',
    evidenceId: '00000000-0000-4000-8000-0000000000f1',
    companyId: COMPANY,
    caseId: CASE_ID,
    runId: subject.run.runId,
    taskId: subject.tasks[1]!.taskId,
    intentId: subject.delivery.intentId,
    answer: 'yes',
    source: {
      kind: 'merchant_email',
      providerAccountRef: PROVIDER_ACCOUNT,
      providerEventId: 'event.fixture.held.0000',
      directoryId: 'fixture-directory',
      directoryVersion: '2026-04-01.1',
      merchantRef: 'merchant.step-free.alpha',
      merchantDisplayName: 'Alpha Community Hall',
      merchantPrincipalRef: MERCHANT_PRINCIPAL,
      replyHandleDigest: outreachReplyHandleDigest(REPLY_HANDLE),
      threadRef: THREAD_REF,
    },
    dedupeKey: 'ev.fixture.held.0000',
    receivedAt: '2026-04-02T01:18:00.000Z',
    recordedAt: '2026-04-02T01:18:00.000Z',
    expiresAt: CONSENT_EXPIRES,
    state: 'accepted',
  });
  const { coordinator } = coordinatorFor(subject.world);

  const result = await coordinator.ingestReply(
    trustedReply({ answer: { kind: 'answer', answer: 'no' } }),
    benignReplyContent('No, that is not possible.'),
  );
  assert.equal(result.kind, 'recorded');
  if (result.kind !== 'recorded') return;
  assert.equal(result.state, 'conflicting', 'the second answer is recorded against the first');

  const opened = subject.world.audits.filter((row) => row.kind === 'operator_review_opened');
  assert.equal(
    opened[opened.length - 1]?.detail?.cause,
    coordinationReviewCauses.evidenceConflict,
    'the conflict is the cause a person is asked to read',
  );
  assert.equal(
    subject.world.audits.some((row) => row.kind === 'evidence_conflicting'),
    true,
    'the conflict is on the durable record',
  );
  assert.equal(
    subject.world.runs.find((row) => row.runId === subject.run.runId)?.status,
    'needs_review',
    'intake does not decide which answer stands',
  );
  assert.equal(
    subject.world.tasks.find((row) => row.taskId === subject.tasks[1]!.taskId)?.state,
    'pending',
    'a conflicting answer opens no step',
  );
  assert.deepEqual(subject.world.publications, [], 'nothing is published for a conflict');
});

test('a receipt that arrives after the inquiry closed promotes no work', async () => {
  const subject = heldSubject({ cause: coordinationReviewCauses.sendUnsettled });
  const { coordinator, store } = coordinatorFor(subject.world);

  const held = await coordinator.ingestReply(trustedReply(), benignReplyContent());
  assert.equal(held.kind, 'recorded');
  if (held.kind !== 'recorded') return;
  assert.equal(held.state, 'pending_acknowledgement');

  // The operator cancelled the inquiry before the receipt the held answer was waiting for.
  const runIndex = subject.world.runs.findIndex((row) => row.runId === subject.run.runId);
  (subject.world.runs as CoordinationRun[])[runIndex] = {
    ...subject.run,
    status: 'cancelled',
    revision: 2,
  };
  const deliveryIndex = subject.world.deliveries.findIndex(
    (row) => row.intentId === subject.delivery.intentId,
  );
  (subject.world.deliveries as OutreachDelivery[])[deliveryIndex] = {
    ...subject.delivery,
    state: 'accepted',
    requiresReconciliation: false,
    acknowledgedAt: '2026-04-02T01:40:00.000Z',
    providerReceiptRef: 'receipt.fixture.late',
  };

  const promoted = await store.transaction(COMPANY, (scope) =>
    scope.coordination.evidence.acceptPending({
      companyId: COMPANY,
      evidenceId: held.evidenceId,
      acceptedAt: NOW,
    }),
  );
  assert.equal(promoted?.state, 'accepted', 'the receipt settles the answer it was written for');
  assert.equal(
    subject.world.tasks.find((row) => row.taskId === subject.tasks[1]!.taskId)?.state,
    'pending',
    'a closed run is not given work by a late receipt',
  );
  assert.equal(await coordinator.runDueWork(COMPANY), 0, 'nothing interprets for a closed run');
  assert.deepEqual(subject.world.publications, [], 'nothing is published for a closed run');
});

test('a withheld body for an accepted send is one quarantine and never an answer', async () => {
  const subject = heldSubject({
    cause: coordinationReviewCauses.sendUnsettled,
    deliveryState: 'accepted',
    acknowledgedAt: '2026-04-02T01:15:00.000Z',
    requiresReconciliation: false,
  });
  const guard = scriptedGuard({ reply: 'withhold' });
  const { coordinator } = coordinatorFor(subject.world, undefined, guard);

  const result = await coordinator.ingestReply(trustedReply(), benignReplyContent());
  assert.equal(result.kind, 'quarantined', 'a refused body is never an answer');
  assert.equal(guard.replyCalls.length, 1, 'the authenticated body reached the boundary once');
  assert.equal(guard.replyCalls[0]?.text, benignReplyContent().text, 'the guard decided the body it was given');

  assert.equal(subject.world.inbox.length, 1, 'one durable event identity is written');
  const inbox = subject.world.inbox[0];
  assert.equal(inbox?.state, 'quarantined', 'the event is kept as the quarantine it is');
  assert.equal(inbox?.evidenceId, undefined, 'a quarantine attaches no answer');
  assert.equal(inbox?.intentId, subject.delivery.intentId, 'the event stays bound to the send it answered');
  assert.deepEqual(subject.world.evidence, [], 'the refused body records no evidence row');
  assert.deepEqual(subject.world.publications, [], 'a withheld reply publishes nothing');

  const replay = await coordinator.ingestReply(trustedReply(), benignReplyContent());
  assert.equal(replay.kind, 'duplicate', 'the same provider event is deduplicated, not re-decided');
  assert.equal(guard.replyCalls.length, 1, 'a duplicate never reaches the boundary again');
  assert.equal(subject.world.inbox.length, 1, 'a replay adds no second event identity');
  assert.deepEqual(subject.world.evidence, []);
});
