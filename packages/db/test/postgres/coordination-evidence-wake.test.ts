/**
 * Regression for the run that stalls after the merchant answered.
 *
 * The plan creates the evidence step `pending`, and a pending step holds no lease, so the
 * step is claimable only once accepting the run's answer opens it. Before this suite the
 * happy path recorded an accepted send, accepted the signed reply and then waited forever:
 * the send step was completed, the evidence step stayed `pending` with `attemptCount` 0 and
 * no publication was ever written. These cases pin the wake to the matching accepted answer
 * of the same company, run and task, and pin it against everything that must not open work:
 * a run that already decided its outcome, an answer past its expiry, a live claimant and a
 * completed step.
 *
 * The rows are the oracle: a test reads the task back and claims it, so passing means the
 * interpretation is actually reachable, not merely that some update ran.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { outreachConsentDigest, type CoordinationTask, type OutreachEvidence } from '@teekirol/shared-types';

import { COMPANY_A, freshHarness, type Harness } from '../support/harness.js';
import { nextUuid } from '../support/fixtures.js';
import { seedOpenBookingCase } from '../support/seed.js';
import {
  CONSENT_AT,
  CONSENT_EXPIRES,
  DISPATCH_AT,
  SESSION_BINDING,
  coordinationRun,
  coordinationTasks,
  coordinationTerms,
  deliveryIntent,
  evidenceDocument,
  publicationDocument,
} from '../support/coordination.js';

const CUSTOMER_ACTOR_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
const OUTREACH_STEP_KEY = 'contact-merchant';
const EVIDENCE_STEP_KEY = 'interpret-reply';
const ACKNOWLEDGED_AT = '2026-04-02T02:10:00.000Z';
const ACCEPTED_AT = '2026-04-02T02:20:00.000Z';
const CLAIMED_AT = '2026-04-02T02:30:00.000Z';
const COMPLETED_AT = '2026-04-02T02:31:00.000Z';

interface SeededCase {
  readonly caseId: string;
  readonly verificationId: string;
}

interface SeededRun {
  readonly caseId: string;
  readonly runId: string;
  readonly tasks: readonly CoordinationTask[];
  readonly outreachTaskId: string;
  readonly evidenceTaskId: string;
  readonly intentId: string;
}

/** One open, automation-owned case with a verified customer. */
async function seedCase(harness: Harness): Promise<SeededCase> {
  const snapshot = await seedOpenBookingCase(harness.store, COMPANY_A);
  return {
    caseId: snapshot.case.caseId,
    verificationId: snapshot.case.verification.verificationId,
  };
}

/** A run whose evidence step is still `pending`, with one prepared send intent. */
async function addRun(harness: Harness, subject: SeededCase): Promise<SeededRun> {
  const { caseId } = subject;

  const terms = coordinationTerms();
  const consentDigest = outreachConsentDigest(terms);
  const proposalId = nextUuid();
  const granted = await harness.store.transaction(COMPANY_A, async (scope) => {
    await scope.coordination.consents.recordProposal({
      companyId: COMPANY_A,
      caseId,
      proposalId,
      requestId: `coordination.proposal.${proposalId.slice(-8)}`,
      terms,
      consentDigest,
      proposedAt: CONSENT_AT,
    });
    return scope.coordination.consents.recordConsent({
      companyId: COMPANY_A,
      proposalId,
      consentDigest,
      actorId: CUSTOMER_ACTOR_ID,
      sessionBinding: SESSION_BINDING,
      verificationId: subject.verificationId,
      consentedAt: CONSENT_AT,
    });
  });
  if (granted.kind !== 'recorded') throw new Error(`the consent fixture was not granted: ${granted.kind}`);

  const runId = nextUuid();
  const run = coordinationRun({
    companyId: COMPANY_A,
    caseId,
    runId,
    requestId: `coordination.request.${runId.slice(-8)}`,
    grantId: granted.consent.grantId,
  });
  // Exactly the plan the coordinator instantiates: the evidence step starts pending.
  const tasks = coordinationTasks({ companyId: COMPANY_A, runId, now: CONSENT_AT });
  const outreachTaskId = tasks[0]!.taskId;
  const evidenceTaskId = tasks[1]!.taskId;
  await harness.store.transaction(COMPANY_A, (scope) =>
    scope.coordination.runs.insert({ companyId: COMPANY_A, run, tasks }),
  );

  const intent = deliveryIntent({
    companyId: COMPANY_A,
    caseId,
    runId,
    taskId: outreachTaskId,
    grantId: granted.consent.grantId,
    proposalId,
    preparedAt: DISPATCH_AT,
  });
  await harness.store.transaction(COMPANY_A, (scope) => scope.coordination.deliveries.prepare(intent));

  return { caseId, runId, tasks, outreachTaskId, evidenceTaskId, intentId: intent.intentId };
}

async function seedRun(harness: Harness): Promise<SeededRun> {
  return addRun(harness, await seedCase(harness));
}

/** The transport's affirmative receipt, as `recordResult` or `reconcile` would leave it. */
async function acknowledgeDelivery(harness: Harness, intentId: string): Promise<void> {
  const updated = await harness.prisma.outreachDelivery.updateMany({
    where: { companyId: COMPANY_A, intentId },
    data: {
      state: 'accepted',
      requiresReconciliation: false,
      acknowledgedAt: new Date(ACKNOWLEDGED_AT),
    },
  });
  assert.equal(updated.count, 1);
}

async function recordAnswer(
  harness: Harness,
  seeded: SeededRun,
  input: { answer?: 'yes' | 'no'; expiresAt?: string; allowRunInReview?: boolean } = {},
): Promise<OutreachEvidence> {
  const document = evidenceDocument({
    companyId: COMPANY_A,
    caseId: seeded.caseId,
    runId: seeded.runId,
    taskId: seeded.evidenceTaskId,
    intentId: seeded.intentId,
    eventId: `event.fixture.${randomUUID().slice(-8)}`,
    ...(input.answer === undefined ? {} : { answer: input.answer }),
  });
  const outcome = await harness.store.transaction(COMPANY_A, (scope) =>
    scope.coordination.evidence.recordEvidence({
      companyId: COMPANY_A,
      evidence: { ...document, ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }) },
      ...(input.allowRunInReview === true ? { allowRunInReview: true } : {}),
    }),
  );
  if (outcome.kind === 'duplicate') throw new Error('the fixture reused a dedupe key');
  if (outcome.kind === 'conflict') return outcome.evidence;
  return outcome.evidence;
}

/** Put the run into operator review, as the coordinator does when a send cannot be settled. */
async function holdInReview(harness: Harness, seeded: SeededRun): Promise<void> {
  const updated = await harness.prisma.coordinationRun.updateMany({
    where: { companyId: COMPANY_A, runId: seeded.runId },
    data: { status: 'needs_review' },
  });
  assert.equal(updated.count, 1);
}

/**
 * The row a dispatch nobody could settle leaves behind.
 *
 * `prepare` writes attempt 1 at generation 0, so only a claim moves the generation: it is what
 * makes the intent a message that may have left. The state and the reconciliation flag are what
 * the send's ambiguous outcome writes, so the row is the one a callback for that send arrives on.
 */
async function dispatchDelivery(harness: Harness, seeded: SeededRun): Promise<void> {
  const updated = await harness.prisma.outreachDelivery.updateMany({
    where: { companyId: COMPANY_A, intentId: seeded.intentId },
    data: { state: 'unknown', requiresReconciliation: true, leaseGeneration: 1 },
  });
  assert.equal(updated.count, 1);
}

async function readEvidenceTask(harness: Harness, taskId: string) {
  const row = await harness.prisma.coordinationTask.findFirstOrThrow({
    where: { companyId: COMPANY_A, taskId },
  });
  return row;
}

async function claimStep(harness: Harness, runId: string, stepKey: string, claimedAt: string) {
  return harness.store.transaction(COMPANY_A, (scope) =>
    scope.coordination.tasks.claim({
      companyId: COMPANY_A,
      runId,
      stepKey,
      claimedBy: 'worker.fixture',
      claimedAt,
      leaseMs: 600_000,
    }),
  );
}

test('a reply held for the acknowledgement opens the evidence step when the receipt arrives', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const recorded = await recordAnswer(harness, seeded);
    assert.equal(recorded.state, 'pending_acknowledgement', 'the send has no receipt yet');
    assert.equal(
      (await readEvidenceTask(harness, seeded.evidenceTaskId)).state,
      'pending',
      'an answer held for the receipt opens nothing',
    );

    await acknowledgeDelivery(harness, seeded.intentId);
    const accepted = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.acceptPending({
        companyId: COMPANY_A,
        evidenceId: recorded.evidenceId,
        acceptedAt: ACCEPTED_AT,
      }),
    );
    assert.equal(accepted?.state, 'accepted', 'the receipt accepts the held answer');

    const awoken = await readEvidenceTask(harness, seeded.evidenceTaskId);
    assert.equal(awoken.state, 'ready', 'the accepted answer opens the run\'s evidence step');
    assert.equal(awoken.attemptCount, 0, 'opening the step spends no attempt');
    assert.equal(awoken.claimToken, null);

    // Opening the step does not bypass the plan: the send step must still close first.
    const premature = await claimStep(harness, seeded.runId, EVIDENCE_STEP_KEY, CLAIMED_AT);
    assert.equal(premature.kind, 'not_ready', 'the declared dependency still fences the step');

    const send = await claimStep(harness, seeded.runId, OUTREACH_STEP_KEY, CLAIMED_AT);
    assert.equal(send.kind, 'claimed');
    if (send.kind !== 'claimed') return;
    await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.tasks.complete({
        companyId: COMPANY_A,
        taskId: send.task.taskId,
        claimToken: send.claimToken,
        leaseGeneration: send.task.leaseGeneration,
        updatedAt: COMPLETED_AT,
      }),
    );

    const interpretation = await claimStep(harness, seeded.runId, EVIDENCE_STEP_KEY, CLAIMED_AT);
    assert.equal(interpretation.kind, 'claimed', 'the interpretation is reachable, so a publication follows');
  } finally {
    await harness.close();
  }
});

test('a reply recorded after the acknowledgement opens the evidence step in the same transaction', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    await acknowledgeDelivery(harness, seeded.intentId);

    const recorded = await recordAnswer(harness, seeded);
    assert.equal(recorded.state, 'accepted', 'the acknowledged send accepts the answer immediately');
    assert.equal(
      (await readEvidenceTask(harness, seeded.evidenceTaskId)).state,
      'ready',
      'the intake opens the step without a second pass',
    );
  } finally {
    await harness.close();
  }
});

test('an answer for a run that already decided its outcome never reopens the step', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    await acknowledgeDelivery(harness, seeded.intentId);
    await harness.prisma.coordinationRun.updateMany({
      where: { companyId: COMPANY_A, runId: seeded.runId },
      data: { status: 'cancelled' },
    });

    const recorded = await recordAnswer(harness, seeded);
    assert.equal(recorded.state, 'quarantined', 'a closed inquiry keeps its outcome');
    assert.equal(
      (await readEvidenceTask(harness, seeded.evidenceTaskId)).state,
      'pending',
      'a late answer cannot open work',
    );
  } finally {
    await harness.close();
  }
});

test('an answer accepted past its expiry never reopens the step', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    const recorded = await recordAnswer(harness, seeded);
    assert.equal(recorded.state, 'pending_acknowledgement');

    await acknowledgeDelivery(harness, seeded.intentId);
    const late = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.acceptPending({
        companyId: COMPANY_A,
        evidenceId: recorded.evidenceId,
        acceptedAt: '2026-05-02T00:00:00.000Z',
      }),
    );
    assert.equal(late?.state, 'accepted');
    assert.equal(
      (await readEvidenceTask(harness, seeded.evidenceTaskId)).state,
      'pending',
      `an answer past ${CONSENT_EXPIRES} cannot open work`,
    );
  } finally {
    await harness.close();
  }
});

test('a live claimant and a completed step are left exactly as they are', async () => {
  const harness = await freshHarness();
  try {
    const subject = await seedCase(harness);
    const live = await addRun(harness, subject);
    const token = randomUUID();
    await harness.prisma.coordinationTask.updateMany({
      where: { companyId: COMPANY_A, taskId: live.evidenceTaskId },
      data: {
        state: 'claimed',
        claimToken: token,
        claimExpiresAt: new Date('2026-04-02T03:00:00.000Z'),
        claimedBy: 'worker.fixture',
        attemptCount: 1,
      },
    });
    await acknowledgeDelivery(harness, live.intentId);
    const recorded = await recordAnswer(harness, live);
    assert.equal(recorded.state, 'accepted');
    const claimedRow = await readEvidenceTask(harness, live.evidenceTaskId);
    assert.equal(claimedRow.state, 'claimed', 'another worker\'s live claim is not taken over');
    assert.equal(claimedRow.claimToken, token);

    const closed = await addRun(harness, subject);
    await harness.prisma.coordinationTask.updateMany({
      where: { companyId: COMPANY_A, taskId: closed.evidenceTaskId },
      data: { state: 'completed' },
    });
    await acknowledgeDelivery(harness, closed.intentId);
    const first = await recordAnswer(harness, closed);
    assert.equal(first.state, 'accepted');
    const conflicting = await recordAnswer(harness, closed, { answer: 'no' });
    assert.equal(conflicting.state, 'conflicting');
    assert.equal(
      (await readEvidenceTask(harness, closed.evidenceTaskId)).state,
      'completed',
      'neither acceptance nor a conflict reopens a completed step',
    );
  } finally {
    await harness.close();
  }
});

test('a reply for a run in review is kept pending when the send is not settled yet', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    await dispatchDelivery(harness, seeded);
    await holdInReview(harness, seeded);

    // The intake opts in, under the case lock, only for a send-only review; the store still decides.
    const recorded = await recordAnswer(harness, seeded, { allowRunInReview: true });
    assert.equal(recorded.state, 'pending_acknowledgement', 'the acknowledgeable send holds the answer');
    assert.equal(
      (await readEvidenceTask(harness, seeded.evidenceTaskId)).state,
      'pending',
      'an answer held for the receipt opens nothing',
    );

    const early = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.acceptPending({
        companyId: COMPANY_A,
        evidenceId: recorded.evidenceId,
        acceptedAt: ACCEPTED_AT,
      }),
    );
    assert.equal(early, null, 'the held answer is not accepted before its receipt');

    const status = await harness.prisma.$queryRaw<{ status: string }[]>`
      SELECT "status"::text AS "status" FROM "CoordinationRun"
      WHERE "companyId" = ${COMPANY_A}::uuid AND "runId" = ${seeded.runId}::uuid
    `;
    assert.equal(status[0]?.status, 'needs_review', 'a kept answer does not reopen the run');
    assert.equal(
      await harness.prisma.outreachPublication.count({ where: { companyId: COMPANY_A, runId: seeded.runId } }),
      0,
      'nothing is published while the inquiry is held',
    );
  } finally {
    await harness.close();
  }
});

test('the later authoritative acceptance promotes the answer held for a held run', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    await dispatchDelivery(harness, seeded);
    await holdInReview(harness, seeded);
    const recorded = await recordAnswer(harness, seeded, { allowRunInReview: true });
    assert.equal(recorded.state, 'pending_acknowledgement');

    await acknowledgeDelivery(harness, seeded.intentId);
    const promoted = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.acceptPending({
        companyId: COMPANY_A,
        evidenceId: recorded.evidenceId,
        acceptedAt: ACCEPTED_AT,
      }),
    );
    assert.equal(promoted?.state, 'accepted', 'the receipt arrives and the held answer becomes the answer');
    assert.equal(
      (await readEvidenceTask(harness, seeded.evidenceTaskId)).state,
      'ready',
      'the promotion opens the step the operator resume will claim',
    );
    assert.equal(
      await harness.prisma.coordinationRun.count({
        where: { companyId: COMPANY_A, runId: seeded.runId, status: 'needs_review' },
      }),
      1,
      'a promotion is not a resume',
    );
    assert.equal(
      await harness.prisma.outreachPublication.count({ where: { companyId: COMPANY_A, runId: seeded.runId } }),
      0,
      'the answer stays unpublished until the run is resumed',
    );
  } finally {
    await harness.close();
  }
});

test('without the opt-in a reply for a run in review is quarantined, and never promoted', async () => {
  const harness = await freshHarness();
  try {
    const seeded = await seedRun(harness);
    await dispatchDelivery(harness, seeded);
    await holdInReview(harness, seeded);

    const recorded = await recordAnswer(harness, seeded);
    assert.equal(recorded.state, 'quarantined', 'the default disposition is unchanged');
    await acknowledgeDelivery(harness, seeded.intentId);
    const accepted = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.evidence.acceptPending({
        companyId: COMPANY_A,
        evidenceId: recorded.evidenceId,
        acceptedAt: ACCEPTED_AT,
      }),
    );
    assert.equal(accepted?.state, 'quarantined', 'a quarantined answer is never accepted later');
    assert.equal(
      (await readEvidenceTask(harness, seeded.evidenceTaskId)).state,
      'pending',
      'a quarantined answer opens no work',
    );
  } finally {
    await harness.close();
  }
});

test('the opt-in cannot keep an answer for work that closed or already published', async () => {
  const harness = await freshHarness();
  try {
    // One case, two runs: the fixture case id is fixed, so a second case cannot be seeded.
    const subject = await seedCase(harness);
    const cancelled = await addRun(harness, subject);
    await dispatchDelivery(harness, cancelled);
    await harness.prisma.coordinationRun.updateMany({
      where: { companyId: COMPANY_A, runId: cancelled.runId },
      data: { status: 'cancelled' },
    });
    const late = await recordAnswer(harness, cancelled, { allowRunInReview: true });
    assert.equal(late.state, 'quarantined', 'the opt-in describes a run in review and nothing else');
    assert.equal((await readEvidenceTask(harness, cancelled.evidenceTaskId)).state, 'pending');

    const published = await addRun(harness, subject);
    await dispatchDelivery(harness, published);
    await holdInReview(harness, published);
    await harness.store.transaction(COMPANY_A, (scope) =>
      scope.coordination.publications.publish(
        publicationDocument({
          companyId: COMPANY_A,
          caseId: published.caseId,
          runId: published.runId,
          outcome: 'needs_review',
        }),
      ),
    );
    const afterResult = await recordAnswer(harness, published, { allowRunInReview: true });
    assert.equal(afterResult.state, 'quarantined', 'a run that published its result is finished');
    assert.equal(
      (await readEvidenceTask(harness, published.evidenceTaskId)).state,
      'pending',
      'a late answer cannot open work behind a published result',
    );
  } finally {
    await harness.close();
  }
});

test('the opt-in cannot keep an answer for a send nobody dispatched or already settled', async () => {
  const harness = await freshHarness();
  try {
    // One case, three runs: each send is refused by a different fact about itself.
    const subject = await seedCase(harness);

    // Prepared and never claimed: `prepare` wrote attempt 1 at generation 0, so nothing left.
    const unclaimed = await addRun(harness, subject);
    await holdInReview(harness, unclaimed);
    const untouched = await recordAnswer(harness, unclaimed, { allowRunInReview: true });
    assert.equal(untouched.state, 'quarantined', 'an intent no claim moved is not a message');

    // A refusal the provider wrote down is an immutable fact, so its key is spent.
    const refused = await addRun(harness, subject);
    await dispatchDelivery(harness, refused);
    await harness.prisma.outreachDelivery.updateMany({
      where: { companyId: COMPANY_A, intentId: refused.intentId },
      data: {
        state: 'failed',
        requiresReconciliation: false,
        providerReceiptRef: 'receipt.fixture.refused',
      },
    });
    await holdInReview(harness, refused);
    const refusedAnswer = await recordAnswer(harness, refused, { allowRunInReview: true });
    assert.equal(refusedAnswer.state, 'quarantined', 'a refused send has no reply to wait for');

    // A proved absence settles the other way: nothing left, and nothing is left to reconcile.
    const absent = await addRun(harness, subject);
    await dispatchDelivery(harness, absent);
    await harness.prisma.outreachDelivery.updateMany({
      where: { companyId: COMPANY_A, intentId: absent.intentId },
      data: { state: 'failed', requiresReconciliation: false },
    });
    await holdInReview(harness, absent);
    const absentAnswer = await recordAnswer(harness, absent, { allowRunInReview: true });
    assert.equal(absentAnswer.state, 'quarantined', 'an absent send has no reply to wait for');

    for (const run of [unclaimed, refused, absent]) {
      assert.equal(
        (await readEvidenceTask(harness, run.evidenceTaskId)).state,
        'pending',
        'a quarantined answer opens no work',
      );
    }
  } finally {
    await harness.close();
  }
});
