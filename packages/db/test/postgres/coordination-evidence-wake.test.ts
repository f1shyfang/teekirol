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
  input: { answer?: 'yes' | 'no'; expiresAt?: string } = {},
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
    }),
  );
  if (outcome.kind === 'duplicate') throw new Error('the fixture reused a dedupe key');
  if (outcome.kind === 'conflict') return outcome.evidence;
  return outcome.evidence;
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
