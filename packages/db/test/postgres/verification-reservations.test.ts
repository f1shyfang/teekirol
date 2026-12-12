/**
 * PostgreSQL suite: durable, numbered attempt reservations.
 *
 * These are database guarantees, so every case runs against a real database: the compare-and-swap
 * that spends a slot, the row locks that serialize two finishers, the conditional finish that
 * succeeds on the last reserved slot without counting it again, the typed constraints on the
 * reservation row, and the reconciliation a terminal transition performs.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { challengeSubmissionRequestId } from '@teekirol/guardrails';
import type { Verification } from '@teekirol/shared-types';

import { COMPANY_A, COMPANY_B, errorCode, freshHarness, type Harness } from '../support/harness.js';
import { bookingConfirmedSnapshot, legacyWebChatOrigin, openedRequestCase } from '../support/fixtures.js';

const START = '2026-03-04T02:15:00.000Z';
const EXPIRES = '2026-03-04T03:15:00.000Z';
interface PolicyBounds {
  readonly attempts: number;
  readonly lifetimeSeconds: number;
}

const POLICY: PolicyBounds = { attempts: 3, lifetimeSeconds: 900 };

interface Seeded {
  readonly caseId: string;
  readonly challenge: Verification;
}

/** Seed one newly opened case with a pending challenge, under its own company. */
async function seedPendingChallenge(
  harness: Harness,
  overrides: Partial<Verification> = {},
  companyId: string = COMPANY_A,
): Promise<Seeded> {
  const opened = { ...openedRequestCase(), companyId };
  const challenge: Verification = {
    ...bookingConfirmedSnapshot().verification!,
    companyId,
    caseId: opened.caseId,
    status: 'pending',
    attempts: { used: 0, limit: 3 },
    startedAt: START,
    expiresAt: EXPIRES,
    completedAt: undefined,
    failureReason: undefined,
    ...overrides,
  };
  await harness.store.transaction(companyId, async (scope) => {
    await scope.cases.insert(opened, legacyWebChatOrigin());
    await scope.verifications.record(challenge);
  });
  return { caseId: opened.caseId, challenge };
}

/** Match the database's own refusal, so a typo cannot pass as a constraint violation. */
function rawFailure(pattern: RegExp): (error: unknown) => boolean {
  return (error: unknown) => pattern.test(error instanceof Error ? error.message : String(error));
}

function reserve(
  harness: Harness,
  challenge: Verification,
  input: { readonly attemptedAt?: string; readonly expectedAttemptsUsed?: number; readonly policy?: PolicyBounds } = {},
  companyId: string = COMPANY_A,
) {
  return harness.store.transaction(companyId, (scope) =>
    scope.verifications.reserveAttempt({
      companyId,
      verificationId: challenge.verificationId,
      attemptedAt: input.attemptedAt ?? START,
      expectedAttemptsUsed: input.expectedAttemptsUsed ?? 0,
      attempts: (input.policy ?? POLICY).attempts,
      lifetimeSeconds: (input.policy ?? POLICY).lifetimeSeconds,
    }),
  );
}

async function storedVerification(harness: Harness, challenge: Verification): Promise<Verification | null> {
  return harness.store.transaction(COMPANY_A, (scope) =>
    scope.verifications.findById(COMPANY_A, challenge.verificationId),
  );
}

/** The append-only challenge evidence for one verification, in slot order. */
async function challengeDecisions(harness: Harness, challenge: Verification) {
  return harness.prisma.guardDecisionRecord.findMany({
    where: { companyId: COMPANY_A, logicalRequestId: challenge.verificationId },
    orderBy: [{ evaluationSequence: 'asc' }, { stage: 'asc' }],
  });
}

test('two callers that both read the same count take exactly one slot', async () => {
  const harness = await freshHarness();
  try {
    const { challenge } = await seedPendingChallenge(harness);
    const outcomes = await Promise.allSettled([reserve(harness, challenge), reserve(harness, challenge)]);
    assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 2);
    const results = outcomes.map((outcome) => {
      assert.equal(outcome.status, 'fulfilled');
      return (outcome as PromiseFulfilledResult<{ kind: string }>).value;
    });
    assert.deepEqual(results.map((result) => result.kind).sort(), ['attempt_conflict', 'reserved']);

    const stored = await storedVerification(harness, challenge);
    assert.equal(stored?.attempts.used, 1, 'one slot was spent, not two');
    const rows = await harness.prisma.verificationAttemptReservation.findMany({
      where: { companyId: COMPANY_A, verificationId: challenge.verificationId },
    });
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.attemptNumber, 1);
    assert.equal(rows[0]?.outcome, 'pending');
  } finally {
    await harness.close();
  }
});

test('a match on the last reserved slot succeeds and the finish never counts it twice', async () => {
  const harness = await freshHarness();
  try {
    const { caseId, challenge } = await seedPendingChallenge(harness, { attempts: { used: 0, limit: 1 } });
    const reserved = await reserve(harness, challenge, { policy: { attempts: 1, lifetimeSeconds: 900 } });
    assert.equal(reserved.kind, 'reserved');
    if (reserved.kind !== 'reserved') return;
    assert.equal(reserved.verification.attempts.used, 1);

    const completed = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.completeAttempt({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        reservationId: reserved.reservation.reservationId,
        outcome: 'matched',
        completedAt: START,
      }),
    );
    assert.equal(completed.kind, 'settled');
    if (completed.kind !== 'settled') return;
    assert.equal(completed.verification.status, 'succeeded');
    assert.equal(completed.verification.attempts.used, 1, 'the slot is counted once');

    // The newly opened request advanced to identity verified exactly as before.
    const serviceCase = await harness.store.readCase(COMPANY_A, caseId);
    assert.equal(serviceCase?.verification.status, 'succeeded');
    assert.equal(serviceCase?.lastConfirmedStep.step, 'identity_verified');
    assert.equal(serviceCase?.lastConfirmedStep.stepId, `identity-verified:${challenge.verificationId}`);

    const row = await harness.prisma.verificationAttemptReservation.findFirst({
      where: { companyId: COMPANY_A, verificationId: challenge.verificationId },
    });
    assert.equal(row?.outcome, 'matched');
    assert.ok(row?.completedAt instanceof Date);
    assert.equal(row?.effectiveLimit, 1);

    // The slot and its evidence committed together: a reserve decision, then the settlement that
    // links to it, both scoped to the case and bounded by the attempt numbers.
    const decisions = await challengeDecisions(harness, challenge);
    assert.deepEqual(
      decisions.map((decision) => [decision.stage, decision.evaluationSequence, decision.outcome, decision.winningRule]),
      [
        ['verification_reserve', 1, 'allow', 'challenge_reserved'],
        ['verification_settle', 1, 'allow', 'allowed'],
      ],
    );
    assert.equal(decisions[0]?.caseId, caseId);
    assert.equal(decisions[0]?.settingsRevision, 0, 'no published revision is recorded as the explicit default');
    assert.deepEqual(decisions[0]?.matchCounts, []);
    assert.deepEqual(decisions[0]?.ruleUnit, { unit: 'attempts', checked: 1, ceiling: 1 });
    assert.equal(decisions[0]?.reasonCodes.join(','), 'challenge_reserved');
    assert.equal(decisions[1]?.previousDecisionId, decisions[0]?.decisionId);
    assert.equal(decisions[1]?.caseId, caseId);
  } finally {
    await harness.close();
  }
});

test('a mismatch on the last reserved slot locks the challenge without a second count', async () => {
  const harness = await freshHarness();
  try {
    const { challenge } = await seedPendingChallenge(harness, { attempts: { used: 0, limit: 1 } });
    const reserved = await reserve(harness, challenge, { policy: { attempts: 1, lifetimeSeconds: 900 } });
    assert.equal(reserved.kind, 'reserved');
    if (reserved.kind !== 'reserved') return;

    const completed = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.completeAttempt({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        reservationId: reserved.reservation.reservationId,
        outcome: 'mismatched',
        completedAt: START,
      }),
    );
    assert.equal(completed.kind, 'settled');
    if (completed.kind !== 'settled') return;
    assert.equal(completed.verification.status, 'locked');
    assert.equal(completed.verification.attempts.used, 1);
    assert.equal(completed.verification.failureReason, 'attempts_exhausted');

    const further = await reserve(harness, challenge, { expectedAttemptsUsed: 1, policy: { attempts: 1, lifetimeSeconds: 900 } });
    assert.equal(further.kind, 'blocked');
    if (further.kind !== 'blocked') return;
    assert.equal(further.reason, 'attempts_exhausted');
  } finally {
    await harness.close();
  }
});

test('the same reservation cannot complete twice, and a late result never revives a challenge', async () => {
  const harness = await freshHarness();
  try {
    const { challenge } = await seedPendingChallenge(harness);
    const reserved = await reserve(harness, challenge);
    assert.equal(reserved.kind, 'reserved');
    if (reserved.kind !== 'reserved') return;

    const first = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.completeAttempt({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        reservationId: reserved.reservation.reservationId,
        outcome: 'mismatched',
        completedAt: START,
      }),
    );
    assert.equal(first.kind, 'settled');

    const again = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.completeAttempt({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        reservationId: reserved.reservation.reservationId,
        outcome: 'matched',
        completedAt: START,
      }),
    );
    assert.equal(again.kind, 'stale_reservation');

    const stored = await storedVerification(harness, challenge);
    assert.equal(stored?.status, 'pending');
    assert.equal(stored?.attempts.used, 1);

    // A second slot reserved before the deadline, answered after it: the result is linked to its
    // reservation and refused, and the challenge is not advanced.
    const second = await reserve(harness, challenge, { expectedAttemptsUsed: 1 });
    assert.equal(second.kind, 'reserved');
    if (second.kind !== 'reserved') return;
    const late = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.completeAttempt({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        reservationId: second.reservation.reservationId,
        outcome: 'matched',
        completedAt: EXPIRES,
      }),
    );
    assert.equal(late.kind, 'superseded');
    if (late.kind !== 'superseded') return;
    assert.equal(late.reason, 'verification_expired');
    assert.equal(late.verification.status, 'pending');

    const rows = await harness.prisma.verificationAttemptReservation.findMany({
      where: { companyId: COMPANY_A, verificationId: challenge.verificationId },
      orderBy: { attemptNumber: 'asc' },
    });
    assert.deepEqual(
      rows.map((row) => [row.attemptNumber, row.outcome]),
      [
        [1, 'mismatched'],
        // The late match can no longer be applied, so its slot settles conservatively.
        [2, 'unknown'],
      ],
    );

    // The settlement evidence records the refusal, not a grant, and links to the slot's
    // reservation decision.
    const decisions = await challengeDecisions(harness, challenge);
    assert.deepEqual(
      decisions.map((row) => [row.stage, row.evaluationSequence, row.outcome, row.winningRule]),
      [
        ['verification_reserve', 1, 'allow', 'challenge_reserved'],
        ['verification_settle', 1, 'block', 'challenge_mismatched'],
        ['verification_reserve', 2, 'allow', 'challenge_reserved'],
        ['verification_settle', 2, 'block', 'challenge_expired'],
      ],
    );
    assert.equal(decisions[1]?.previousDecisionId, decisions[0]?.decisionId);
    assert.equal(decisions[3]?.previousDecisionId, decisions[2]?.decisionId);
  } finally {
    await harness.close();
  }
});

test('the expiry instant itself refuses the slot, and a tightened lifetime ends it earlier', async () => {
  const harness = await freshHarness();
  try {
    const { challenge } = await seedPendingChallenge(harness);

    const atExpiry = await reserve(harness, challenge, { attemptedAt: EXPIRES });
    assert.equal(atExpiry.kind, 'blocked');
    if (atExpiry.kind !== 'blocked') return;
    assert.equal(atExpiry.reason, 'verification_expired');

    // The stored row still allows 900 seconds; the tenant's current lifetime is 60.
    const tightened = await reserve(harness, challenge, {
      attemptedAt: '2026-03-04T02:16:00.000Z',
      policy: { attempts: 3, lifetimeSeconds: 60 },
    });
    assert.equal(tightened.kind, 'blocked');
    if (tightened.kind !== 'blocked') return;
    assert.equal(tightened.reason, 'verification_expired');

    const stored = await storedVerification(harness, challenge);
    assert.equal(stored?.attempts.used, 0, 'a refused slot is not counted');
    const rows = await harness.prisma.verificationAttemptReservation.count({
      where: { companyId: COMPANY_A },
    });
    assert.equal(rows, 0);

    // Both refusals are kept. The same position refused under a changed lifetime and at a later
    // instant is a distinct disposition of that position, so it is appended beside the first at
    // the next sequence and linked to it rather than replacing it or failing the write.
    const decisions = await challengeDecisions(harness, challenge);
    assert.deepEqual(
      decisions.map((decision) => [decision.stage, decision.evaluationSequence, decision.outcome, decision.winningRule]),
      [
        ['verification_refuse', 1, 'block', 'challenge_expired'],
        ['verification_refuse', 2, 'block', 'challenge_expired'],
      ],
    );
    assert.equal(new Set(decisions.map((decision) => decision.decisionId)).size, 2);
    // The attempted position, the limit in force and the instant are the evidence each row keeps;
    // neither row carries anything about the submission itself.
    assert.deepEqual(
      decisions.map((decision) => [decision.ruleUnit, decision.occurredAt.toISOString(), decision.matchCounts]),
      [
        [{ unit: 'attempts', checked: 0, ceiling: 3 }, EXPIRES, []],
        [{ unit: 'attempts', checked: 0, ceiling: 3 }, '2026-03-04T02:16:00.000Z', []],
      ],
    );
    assert.equal(decisions[1]?.previousDecisionId, decisions[0]?.decisionId);

    // Repeating the tightened refusal is the same disposition, so it appends nothing and the
    // caller is refused exactly as before.
    const repeated = await reserve(harness, challenge, {
      attemptedAt: '2026-03-04T02:16:00.000Z',
      policy: { attempts: 3, lifetimeSeconds: 60 },
    });
    assert.equal(repeated.kind, 'blocked');
    if (repeated.kind !== 'blocked') return;
    assert.equal(repeated.reason, 'verification_expired');
    assert.equal((await challengeDecisions(harness, challenge)).length, 2);
    assert.equal((await storedVerification(harness, challenge))?.attempts.used, 0);

    // A changed attempt limit at the same position is a third distinct disposition, and it keeps
    // the limit it was refused under. Nothing about the submission is recorded either way.
    const lowerLimit = await reserve(harness, challenge, {
      attemptedAt: '2026-03-04T02:17:00.000Z',
      policy: { attempts: 2, lifetimeSeconds: 60 },
    });
    assert.equal(lowerLimit.kind, 'blocked');
    if (lowerLimit.kind !== 'blocked') return;
    assert.equal(lowerLimit.reason, 'verification_expired');
    const appended = await challengeDecisions(harness, challenge);
    assert.deepEqual(
      appended.map((decision) => [decision.evaluationSequence, decision.ruleUnit]),
      [
        [1, { unit: 'attempts', checked: 0, ceiling: 3 }],
        [2, { unit: 'attempts', checked: 0, ceiling: 3 }],
        [3, { unit: 'attempts', checked: 0, ceiling: 2 }],
      ],
    );
  } finally {
    await harness.close();
  }
});

test('a challenge refused on every call keeps one typed decision per call and takes no slot', async () => {
  const harness = await freshHarness();
  try {
    const { challenge } = await seedPendingChallenge(harness);

    // An expired challenge consumes no attempt, so a customer may submit against it as often as
    // they retry. Eleven separate submissions, each at its own instant, all reach the same typed
    // refusal and none of them is dismissed for want of room in the audit.
    const instants = Array.from({ length: 11 }, (_, index) =>
      new Date(Date.parse(EXPIRES) + index * 1000).toISOString(),
    );
    for (const attemptedAt of instants) {
      const refused = await reserve(harness, challenge, { attemptedAt });
      assert.equal(refused.kind, 'blocked');
      if (refused.kind !== 'blocked') return;
      assert.equal(refused.reason, 'verification_expired');
    }

    // No submission reserved a slot, or spent an attempt, or reached a provider.
    assert.equal(
      await harness.prisma.verificationAttemptReservation.count({ where: { companyId: COMPANY_A } }),
      0,
    );
    assert.equal((await storedVerification(harness, challenge))?.attempts.used, 0);

    // One decision per call, numbered by the refuse stage's own sequence and linked in order.
    const decisions = await challengeDecisions(harness, challenge);
    assert.deepEqual(
      decisions.map((decision) => [
        decision.stage,
        decision.evaluationSequence,
        decision.outcome,
        decision.winningRule,
      ]),
      instants.map((_, index) => ['verification_refuse', index + 1, 'block', 'challenge_expired']),
    );
    assert.deepEqual(
      decisions.map((decision) => decision.ruleUnit),
      instants.map(() => ({ unit: 'attempts', checked: 0, ceiling: 3 })),
    );
    assert.deepEqual(
      decisions.map((decision) => decision.occurredAt.toISOString()),
      instants,
    );
    assert.deepEqual(
      decisions.map((decision) => decision.previousDecisionId),
      [null, ...decisions.slice(1).map((_, index) => decisions[index]?.decisionId)],
    );

    // The same submission again at the same instant is that disposition, so it appends nothing.
    const replayed = await reserve(harness, challenge, { attemptedAt: instants[instants.length - 1]! });
    assert.equal(replayed.kind === 'blocked' ? replayed.reason : null, 'verification_expired');
    assert.equal((await challengeDecisions(harness, challenge)).length, instants.length);
  } finally {
    await harness.close();
  }
});

test('a terminal transition records a waiting slot as unknown and keeps the count', async () => {
  const harness = await freshHarness();
  try {
    const { challenge } = await seedPendingChallenge(harness);
    const reserved = await reserve(harness, challenge);
    assert.equal(reserved.kind, 'reserved');

    // The expiry sweep moves the challenge on; the slot nobody finished is reconciled beside it.
    await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.settle({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        expectedStatus: 'pending',
        status: 'expired',
        failureReason: 'expired',
      }),
    );

    const stored = await storedVerification(harness, challenge);
    assert.equal(stored?.status, 'expired');
    assert.equal(stored?.attempts.used, 1, 'the slot the crash spent stays spent');
    const row = await harness.prisma.verificationAttemptReservation.findFirst({
      where: { companyId: COMPANY_A, verificationId: challenge.verificationId },
    });
    assert.equal(row?.outcome, 'unknown');
  } finally {
    await harness.close();
  }
});

test('the reservation row is typed, unique per slot and never rewritten or deleted', async () => {
  const harness = await freshHarness();
  try {
    const { challenge } = await seedPendingChallenge(harness);
    const reserved = await reserve(harness, challenge);
    assert.equal(reserved.kind, 'reserved');
    if (reserved.kind !== 'reserved') return;

    // A slot number above the limit it recorded is refused by the database.
    await assert.rejects(
      () =>
        harness.prisma.$executeRawUnsafe(`
          INSERT INTO "VerificationAttemptReservation" (
            "reservationId", "companyId", "verificationId", "attemptNumber", "reservedAt",
            "effectiveLimit", "effectiveExpiresAt", "outcome"
          ) VALUES (
            gen_random_uuid(), '${COMPANY_A}', '${challenge.verificationId}', 9,
            '${START}', 3, '${EXPIRES}', 'pending'
          )`),
      rawFailure(/VerificationAttempt_number_within_limit/),
    );

    // One row per numbered slot.
    await assert.rejects(
      () =>
        harness.prisma.$executeRawUnsafe(`
          INSERT INTO "VerificationAttemptReservation" (
            "reservationId", "companyId", "verificationId", "attemptNumber", "reservedAt",
            "effectiveLimit", "effectiveExpiresAt", "outcome"
          ) VALUES (
            gen_random_uuid(), '${COMPANY_A}', '${challenge.verificationId}', 1,
            '${START}', 3, '${EXPIRES}', 'pending'
          )`),
      rawFailure(/23505/),
    );

    // A reservation cannot jump to another tenant's verification.
    await assert.rejects(
      () =>
        harness.prisma.$executeRawUnsafe(`
          INSERT INTO "VerificationAttemptReservation" (
            "reservationId", "companyId", "verificationId", "attemptNumber", "reservedAt",
            "effectiveLimit", "effectiveExpiresAt", "outcome"
          ) VALUES (
            gen_random_uuid(), '${COMPANY_B}', '${challenge.verificationId}', 1,
            '${START}', 3, '${EXPIRES}', 'pending'
          )`),
      rawFailure(/23503/),
    );

    // Deleting a spent slot is refused.
    await assert.rejects(
      () =>
        harness.prisma.$executeRawUnsafe(
          `DELETE FROM "VerificationAttemptReservation" WHERE "reservationId" = '${reserved.reservation.reservationId}'`,
        ),
      rawFailure(/never deleted/),
    );

    // Once it carries an outcome it is immutable: a late result cannot rewrite the verdict.
    await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.completeAttempt({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        reservationId: reserved.reservation.reservationId,
        outcome: 'mismatched',
        completedAt: START,
      }),
    );
    await assert.rejects(
      () =>
        harness.prisma.$executeRawUnsafe(
          `UPDATE "VerificationAttemptReservation" SET "outcome" = 'matched' WHERE "reservationId" = '${reserved.reservation.reservationId}'`,
        ),
      rawFailure(/is immutable/),
    );

    const row = await harness.prisma.verificationAttemptReservation.findUnique({
      where: { reservationId: reserved.reservation.reservationId },
    });
    assert.equal(row?.outcome, 'mismatched');
  } finally {
    await harness.close();
  }
});

test('a reservation is scoped to its company', async () => {
  const harness = await freshHarness();
  try {
    const { challenge } = await seedPendingChallenge(harness);
    const reserved = await reserve(harness, challenge);
    assert.equal(reserved.kind, 'reserved');
    if (reserved.kind !== 'reserved') return;

    // The other company cannot even name this verification's reservation.
    await assert.rejects(
      () =>
        harness.store.transaction(COMPANY_B, (scope) =>
          scope.verifications.findReservation(COMPANY_A, challenge.verificationId, reserved.reservation.reservationId),
        ),
      (error: unknown) => errorCode(error) === 'company_scope',
    );
    const found = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.findReservation(COMPANY_A, challenge.verificationId, reserved.reservation.reservationId),
    );
    assert.equal(found?.attemptNumber, 1);
  } finally {
    await harness.close();
  }
});

test('a mismatch on one slot does not lock a sibling slot that is still waiting', async () => {
  const harness = await freshHarness();
  try {
    const { challenge } = await seedPendingChallenge(harness, { attempts: { used: 0, limit: 2 } });
    const first = await reserve(harness, challenge, { policy: { attempts: 2, lifetimeSeconds: 900 } });
    assert.equal(first.kind, 'reserved');
    if (first.kind !== 'reserved') return;
    const second = await reserve(harness, challenge, {
      expectedAttemptsUsed: 1,
      policy: { attempts: 2, lifetimeSeconds: 900 },
    });
    assert.equal(second.kind, 'reserved');
    if (second.kind !== 'reserved') return;

    // The second slot is answered wrongly, which reaches the reserved count while the first slot
    // is still waiting. Reaching the count alone must not retire the challenge.
    const mismatch = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.completeAttempt({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        reservationId: second.reservation.reservationId,
        outcome: 'mismatched',
        completedAt: START,
      }),
    );
    assert.equal(mismatch.kind, 'settled');
    if (mismatch.kind !== 'settled') return;
    assert.equal(mismatch.verification.status, 'pending');
    assert.equal(mismatch.verification.attempts.used, 2);

    // The sibling slot that was already given out can still succeed.
    const match = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.completeAttempt({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        reservationId: first.reservation.reservationId,
        outcome: 'matched',
        completedAt: START,
      }),
    );
    assert.equal(match.kind, 'settled');
    if (match.kind !== 'settled') return;
    assert.equal(match.verification.status, 'succeeded');
    assert.equal(match.verification.attempts.used, 2, 'no slot was counted twice');

    const decisions = await challengeDecisions(harness, challenge);
    assert.deepEqual(
      decisions.map((decision) => [decision.stage, decision.evaluationSequence, decision.winningRule]),
      [
        ['verification_reserve', 1, 'challenge_reserved'],
        ['verification_settle', 1, 'allowed'],
        ['verification_reserve', 2, 'challenge_reserved'],
        ['verification_settle', 2, 'challenge_mismatched'],
      ],
    );
  } finally {
    await harness.close();
  }
});

test('a lock is refused while a slot the challenge gave out is still waiting', async () => {
  const harness = await freshHarness();
  try {
    const { challenge } = await seedPendingChallenge(harness, { attempts: { used: 0, limit: 1 } });
    const reserved = await reserve(harness, challenge, { policy: { attempts: 1, lifetimeSeconds: 900 } });
    assert.equal(reserved.kind, 'reserved');

    // The transition the runtime would use to retire an exhausted challenge is refused: the
    // slot it already gave out may still answer.
    await assert.rejects(
      () =>
        harness.store.transaction(COMPANY_A, (scope) =>
          scope.verifications.settle({
            companyId: COMPANY_A,
            verificationId: challenge.verificationId,
            expectedStatus: 'pending',
            status: 'locked',
            completedAt: START,
            failureReason: 'attempts_exhausted',
            requireNoPendingReservations: true,
          }),
        ),
      (error: unknown) => errorCode(error) === 'conflict',
    );
    const stored = await storedVerification(harness, challenge);
    assert.equal(stored?.status, 'pending');
    assert.equal(stored?.attempts.used, 1);

    // A further submission is refused without a slot and leaves typed refusal evidence.
    const further = await reserve(harness, challenge, {
      expectedAttemptsUsed: 1,
      policy: { attempts: 1, lifetimeSeconds: 900 },
    });
    assert.equal(further.kind, 'blocked');
    if (further.kind !== 'blocked') return;
    assert.equal(further.reason, 'attempts_exhausted');

    const decisions = await challengeDecisions(harness, challenge);
    assert.deepEqual(
      decisions.map((decision) => [decision.stage, decision.evaluationSequence, decision.outcome, decision.winningRule]),
      [
        ['verification_reserve', 1, 'allow', 'challenge_reserved'],
        ['verification_refuse', 2, 'block', 'challenge_attempts_exhausted'],
      ],
    );
    assert.deepEqual(decisions[1]?.ruleUnit, { unit: 'attempts', checked: 1, ceiling: 1 });
    assert.deepEqual(decisions[1]?.matchCounts, []);
  } finally {
    await harness.close();
  }
});

test('a slot abandoned at a restart is recorded once when it goes idle', async () => {
  const harness = await freshHarness();
  try {
    const { challenge } = await seedPendingChallenge(harness);
    const abandoned = await reserve(harness, challenge);
    assert.equal(abandoned.kind, 'reserved');
    if (abandoned.kind !== 'reserved') return;

    // The next submission arrives more than the idle bound later: the abandoned slot is settled
    // as unknown, stays spent, and the new slot is numbered after it.
    const next = await reserve(harness, challenge, {
      attemptedAt: '2026-03-04T02:16:30.000Z',
      expectedAttemptsUsed: 1,
    });
    assert.equal(next.kind, 'reserved');
    if (next.kind !== 'reserved') return;
    assert.equal(next.reservation.attemptNumber, 2);

    const rows = await harness.prisma.verificationAttemptReservation.findMany({
      where: { companyId: COMPANY_A, verificationId: challenge.verificationId },
      orderBy: { attemptNumber: 'asc' },
    });
    assert.deepEqual(
      rows.map((row) => [row.attemptNumber, row.outcome]),
      [
        [1, 'unknown'],
        [2, 'pending'],
      ],
    );

    // The abandoned slot's evidence is appended exactly once: a second pass finds no waiting row.
    const after = await reserve(harness, challenge, {
      attemptedAt: '2026-03-04T02:18:00.000Z',
      expectedAttemptsUsed: 2,
    });
    assert.equal(after.kind, 'reserved');

    const decisions = await challengeDecisions(harness, challenge);
    const settledFirst = decisions.filter(
      (decision) => decision.stage === 'verification_settle' && decision.evaluationSequence === 1,
    );
    assert.equal(settledFirst.length, 1, 'one settlement decision for the abandoned slot');
    assert.equal(settledFirst[0]?.winningRule, 'challenge_unknown');
    assert.equal(settledFirst[0]?.previousDecisionId, decisions[0]?.decisionId);
  } finally {
    await harness.close();
  }
});

test('the stored challenge evidence must use the bounded attempt unit', async () => {
  const harness = await freshHarness();
  try {
    // The repository always writes `attempts`; the database refuses any other unit for these
    // stages, so the projection and the constraint cannot drift apart.
    await assert.rejects(
      () =>
        harness.prisma.$executeRawUnsafe(`
          INSERT INTO "GuardDecisionRecord" (
            "decisionId", "companyId", "logicalRequestId", "evaluationSequence", "stage",
            "direction", "action", "channel", "actorKind", "actorId", "caseId", "messageId",
            "proposalId", "operationId", "previousDecisionId", "settingsRevision",
            "rulesetRelease", "detectorRelease", "businessDecisionId", "outcome", "winningRule",
            "reasonCodes", "checkedRules", "matchCounts", "ruleUnit", "occurredAt"
          ) VALUES (
            gen_random_uuid(), '${COMPANY_A}', gen_random_uuid(), 1, 'verification_reserve',
            NULL, NULL, NULL, 'service', NULL, NULL, NULL,
            NULL, NULL, NULL, 0,
            'guard.rules.1', NULL, NULL, 'allow', 'challenge_reserved',
            ARRAY['challenge_reserved']::"GuardReasonCode"[], ARRAY['challenge_reserved']::"GuardReasonCode"[],
            '[]'::jsonb, '{"unit":"bytes","checked":1,"ceiling":3}'::jsonb, '${START}'
          )`),
      rawFailure(/GuardDecision_challenge_attempt_unit/),
    );
  } finally {
    await harness.close();
  }
});

test('a reservation written before the evidence stages settles once, without a fabricated link', async () => {
  const harness = await freshHarness();
  try {
    const { challenge } = await seedPendingChallenge(harness);

    // A slot taken by a build that predates the challenge stages: the reservation row exists and
    // the count was spent, but there is no reserve decision beside it.
    await harness.prisma.$executeRawUnsafe(`
      INSERT INTO "VerificationAttemptReservation" (
        "reservationId", "companyId", "verificationId", "attemptNumber", "reservedAt",
        "effectiveLimit", "effectiveExpiresAt", "outcome"
      ) VALUES (
        gen_random_uuid(), '${COMPANY_A}', '${challenge.verificationId}', 1, '${START}',
        3, '${EXPIRES}', 'pending'
      )`);
    await harness.prisma.$executeRawUnsafe(`
      UPDATE "VerificationRecord" SET "attemptsUsed" = 1
      WHERE "companyId" = '${COMPANY_A}' AND "verificationId" = '${challenge.verificationId}'`);
    const legacy = await harness.prisma.verificationAttemptReservation.findFirst({
      where: { companyId: COMPANY_A, verificationId: challenge.verificationId },
    });
    assert.ok(legacy);

    const completed = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.completeAttempt({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        reservationId: legacy.reservationId,
        outcome: 'matched',
        completedAt: START,
      }),
    );
    assert.equal(completed.kind, 'settled');
    if (completed.kind !== 'settled') return;
    assert.equal(completed.verification.status, 'succeeded');

    // One settlement decision, appended once, and no previous-decision link that was never taken.
    const decisions = await challengeDecisions(harness, challenge);
    assert.equal(decisions.length, 1);
    assert.equal(decisions[0]?.stage, 'verification_settle');
    assert.equal(decisions[0]?.evaluationSequence, 1);
    assert.equal(decisions[0]?.previousDecisionId, null);
    assert.equal(decisions[0]?.winningRule, 'allowed');

    // A repeated finish is stale and appends nothing.
    const again = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.completeAttempt({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        reservationId: legacy.reservationId,
        outcome: 'mismatched',
        completedAt: START,
      }),
    );
    assert.equal(again.kind, 'stale_reservation');
    assert.equal((await challengeDecisions(harness, challenge)).length, 1);
  } finally {
    await harness.close();
  }
});

/** The deadline the issued lifetime gives this fixture challenge, from its own issue instant. */
const DEADLINE = '2026-03-04T02:30:00.000Z';
/** One second before that deadline: the result is genuinely in time when it is known. */
const IN_TIME = '2026-03-04T02:29:59.000Z';

test('a finish that waits for the row lock across the deadline settles the slot as unknown', async () => {
  let now = IN_TIME;
  let released = false;
  let sampledAfterRelease: boolean | undefined;
  const harness = await freshHarness({
    // The trusted clock a fenced finish samples under its locks. It records whether the sample
    // happened after the lock this test holds elsewhere was released.
    clock: () => {
      sampledAfterRelease = released;
      return new Date(now);
    },
  });
  try {
    const { challenge } = await seedPendingChallenge(harness);
    const reserved = await reserve(harness, challenge);
    assert.equal(reserved.kind, 'reserved');
    if (reserved.kind !== 'reserved') return;
    assert.equal(reserved.reservation.effectiveExpiresAt, DEADLINE, 'the issued lifetime ends the slot');

    // Another session holds the verification row, exactly as a concurrent finish or transition
    // would, and keeps it until this test has moved the clock past the deadline.
    let openGate: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    let locked: (() => void) | undefined;
    const acquired = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = harness.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT "verificationId" FROM "VerificationRecord"
        WHERE "companyId" = ${COMPANY_A}::uuid AND "verificationId" = ${challenge.verificationId}::uuid
        FOR UPDATE
      `;
      locked?.();
      await gate;
    });
    await acquired;

    // The result was known in time and the caller's instant says so, but the finish cannot reach
    // its own locks until after the deadline.
    const waiting = harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.completeAttempt({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        reservationId: reserved.reservation.reservationId,
        outcome: 'matched',
        completedAt: IN_TIME,
        fence: { lifetimeSeconds: 900 },
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    now = DEADLINE;
    released = true;
    openGate?.();

    const completed = await waiting;
    await holder;
    assert.equal(completed.kind, 'superseded', 'a wait across the deadline cannot grant');
    if (completed.kind !== 'superseded') return;
    assert.equal(completed.reason, 'verification_expired');
    assert.equal(sampledAfterRelease, true, 'the finish is decided at the instant it holds the locks');

    const verification = await storedVerification(harness, challenge);
    assert.equal(verification?.status, 'pending', 'a late result never revives or expires the challenge');
    assert.equal(verification?.attempts.used, 1, 'the slot stays spent');
    const reservation = await harness.prisma.verificationAttemptReservation.findUnique({
      where: { reservationId: reserved.reservation.reservationId },
    });
    assert.equal(reservation?.outcome, 'unknown', 'the late match is recorded as a typed unknown');
    assert.equal(reservation?.completedAt?.toISOString(), DEADLINE);

    const decisions = await challengeDecisions(harness, challenge);
    assert.deepEqual(
      decisions.map((decision) => [decision.stage, decision.winningRule, decision.occurredAt.toISOString()]),
      [
        ['verification_reserve', 'challenge_reserved', START],
        ['verification_settle', 'challenge_expired', DEADLINE],
      ],
    );
  } finally {
    await harness.close();
  }
});

test('a lifetime tightened during the provider call ends the slot at the shorter deadline', async () => {
  let now = '2026-03-04T02:15:30.000Z';
  const harness = await freshHarness({ clock: () => new Date(now) });
  try {
    const { challenge } = await seedPendingChallenge(harness, { attempts: { used: 0, limit: 1 } });
    const reserved = await reserve(harness, challenge, { policy: { attempts: 1, lifetimeSeconds: 900 } });
    assert.equal(reserved.kind, 'reserved');
    if (reserved.kind !== 'reserved') return;
    assert.equal(reserved.reservation.effectiveExpiresAt, DEADLINE, 'the slot was taken under the old lifetime');

    // Inside the lifetime the slot was taken under, and inside the stored expiry: only the
    // revision the tenant published during the call makes this result late. The deadline is
    // inclusive, so the exact tightening instant is already too late.
    now = '2026-03-04T02:16:00.000Z';
    const completed = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.completeAttempt({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        reservationId: reserved.reservation.reservationId,
        outcome: 'matched',
        completedAt: now,
        fence: { lifetimeSeconds: 60 },
      }),
    );
    assert.equal(completed.kind, 'superseded');
    if (completed.kind !== 'superseded') return;
    assert.equal(completed.reason, 'verification_expired');

    const verification = await storedVerification(harness, challenge);
    assert.equal(verification?.status, 'pending');
    assert.equal(verification?.attempts.used, 1);
    const reservation = await harness.prisma.verificationAttemptReservation.findUnique({
      where: { reservationId: reserved.reservation.reservationId },
    });
    assert.equal(reservation?.outcome, 'unknown');
    const settle = (await challengeDecisions(harness, challenge)).find(
      (decision) => decision.stage === 'verification_settle',
    );
    assert.equal(settle?.winningRule, 'challenge_expired');
  } finally {
    await harness.close();
  }
});

test('the last permitted slot still succeeds when the fenced instant is inside the deadline', async () => {
  // One second before the tightened deadline: the last slot may still be granted.
  const harness = await freshHarness({ clock: () => new Date('2026-03-04T02:15:59.000Z') });
  try {
    const { challenge } = await seedPendingChallenge(harness, { attempts: { used: 0, limit: 1 } });
    const reserved = await reserve(harness, challenge, { policy: { attempts: 1, lifetimeSeconds: 900 } });
    assert.equal(reserved.kind, 'reserved');
    if (reserved.kind !== 'reserved') return;

    const completed = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.completeAttempt({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        reservationId: reserved.reservation.reservationId,
        outcome: 'matched',
        completedAt: '2026-03-04T02:15:59.000Z',
        fence: { lifetimeSeconds: 60 },
      }),
    );
    assert.equal(completed.kind, 'settled');
    if (completed.kind !== 'settled') return;
    assert.equal(completed.verification.status, 'succeeded');
    assert.equal(completed.verification.attempts.used, 1, 'the last slot is counted once');
    assert.equal(completed.verification.completedAt, '2026-03-04T02:15:59.000Z');

    const decisions = await challengeDecisions(harness, challenge);
    assert.deepEqual(
      decisions.map((decision) => [decision.stage, decision.winningRule]),
      [
        ['verification_reserve', 'challenge_reserved'],
        ['verification_settle', 'allowed'],
      ],
    );
  } finally {
    await harness.close();
  }
});

function recordTerminalSubmission(
  harness: Harness,
  challenge: Verification,
  submissionId: string,
  at: string,
  reason: 'verification_expired' | 'attempts_exhausted' | 'verification_not_pending' = 'verification_expired',
) {
  return harness.store.transaction(COMPANY_A, (scope) =>
    scope.verifications.recordTerminalSubmission({
      companyId: COMPANY_A,
      verificationId: challenge.verificationId,
      submissionId,
      reason,
      at,
    }),
  );
}

/** The one decision recorded for one opaque terminal submission, read by its derived scope. */
async function terminalSubmissionRow(harness: Harness, challenge: Verification, submissionId: string) {
  return harness.prisma.guardDecisionRecord.findUnique({
    where: {
      companyId_logicalRequestId_stage_evaluationSequence: {
        companyId: COMPANY_A,
        logicalRequestId: challengeSubmissionRequestId(
          COMPANY_A,
          challenge.verificationId,
          submissionId,
        ),
        stage: 'verification_refuse',
        evaluationSequence: 1,
      },
    },
  });
}

test('two terminal submissions in one tick are two records, and an exact retry appends nothing', async () => {
  const harness = await freshHarness();
  try {
    const { challenge } = await seedPendingChallenge(harness);
    // The challenge is decided: the sweep has already expired it, so no submission can take a
    // slot and none of them reaches anything but the ledger.
    await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.settle({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        expectedStatus: 'pending',
        status: 'expired',
        failureReason: 'expired',
      }),
    );

    // Two submissions arrive at the same instant with distinct opaque references.
    const at = new Date(Date.parse(EXPIRES) + 1000).toISOString();
    const first = await recordTerminalSubmission(harness, challenge, 'submission-alpha', at);
    assert.deepEqual(first, { kind: 'recorded', reason: 'verification_expired', replayed: false });
    const second = await recordTerminalSubmission(harness, challenge, 'submission-beta', at);
    assert.deepEqual(second, { kind: 'recorded', reason: 'verification_expired', replayed: false });

    const alpha = await terminalSubmissionRow(harness, challenge, 'submission-alpha');
    const beta = await terminalSubmissionRow(harness, challenge, 'submission-beta');
    assert.ok(alpha !== null && beta !== null, 'each distinct submission leaves its own row');
    assert.notEqual(alpha.decisionId, beta.decisionId);
    for (const row of [alpha, beta]) {
      assert.equal(row.stage, 'verification_refuse');
      assert.equal(row.evaluationSequence, 1);
      assert.equal(row.outcome, 'block');
      assert.equal(row.winningRule, 'challenge_expired');
      assert.equal(row.previousDecisionId, null);
      assert.deepEqual(row.matchCounts, []);
      assert.deepEqual(row.ruleUnit, { unit: 'attempts', checked: 0, ceiling: 3 });
      assert.equal(row.occurredAt.toISOString(), at, 'both were recorded at the same tick');
      assert.equal(row.caseId, challenge.caseId);
    }

    // No slot was spent and nothing was reserved by either submission.
    assert.equal((await storedVerification(harness, challenge))?.attempts.used, 0);
    assert.equal(
      await harness.prisma.verificationAttemptReservation.count({ where: { companyId: COMPANY_A } }),
      0,
    );

    // The exact same submission again is the disposition already on record: nothing is appended,
    // even when it is offered at a different instant.
    const replayed = await recordTerminalSubmission(
      harness,
      challenge,
      'submission-alpha',
      new Date(Date.parse(at) + 5000).toISOString(),
    );
    assert.deepEqual(replayed, { kind: 'recorded', reason: 'verification_expired', replayed: true });
    const rows = await harness.prisma.guardDecisionRecord.findMany({
      where: {
        companyId: COMPANY_A,
        stage: 'verification_refuse',
        logicalRequestId: {
          in: [
            challengeSubmissionRequestId(COMPANY_A, challenge.verificationId, 'submission-alpha'),
            challengeSubmissionRequestId(COMPANY_A, challenge.verificationId, 'submission-beta'),
          ],
        },
      },
    });
    assert.equal(rows.length, 2, 'the retry appended nothing beside the two submissions');
    assert.equal(
      (await terminalSubmissionRow(harness, challenge, 'submission-alpha'))?.decisionId,
      alpha.decisionId,
      'the retry reads the same decision',
    );
  } finally {
    await harness.close();
  }
});

test('an identical terminal submission retried concurrently reads the one recorded disposition', async () => {
  const harness = await freshHarness();
  try {
    const { challenge } = await seedPendingChallenge(harness);
    await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.settle({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        expectedStatus: 'pending',
        status: 'expired',
        failureReason: 'expired',
      }),
    );

    // The same opaque submission is offered twice at once, at two different instants. The second
    // waits for the challenge's row instead of racing the first to the decision, so it reads the
    // disposition already on record rather than failing on the instant it arrived.
    const firstAt = new Date(Date.parse(EXPIRES) + 1000).toISOString();
    const secondAt = new Date(Date.parse(EXPIRES) + 6000).toISOString();
    const outcomes = await Promise.allSettled([
      recordTerminalSubmission(harness, challenge, 'submission-retry', firstAt),
      recordTerminalSubmission(harness, challenge, 'submission-retry', secondAt),
    ]);
    const results = outcomes.map((outcome) => {
      assert.equal(outcome.status, 'fulfilled');
      return (outcome as PromiseFulfilledResult<{ kind: string; reason: string; replayed: boolean }>).value;
    });
    assert.deepEqual(
      results.map((result) => [result.kind, result.reason]),
      [
        ['recorded', 'verification_expired'],
        ['recorded', 'verification_expired'],
      ],
      'neither retry is refused for arriving at its own instant',
    );
    assert.deepEqual(
      results.map((result) => result.replayed).sort(),
      [false, true],
      'one submission records the disposition and the other replays it',
    );

    const rows = await harness.prisma.guardDecisionRecord.findMany({
      where: { companyId: COMPANY_A, stage: 'verification_refuse' },
    });
    assert.equal(rows.length, 1, 'the concurrent retry appended nothing');
    assert.ok(
      [firstAt, secondAt].includes(rows[0]!.occurredAt.toISOString()),
      'the recorded instant is the arrival the first record committed',
    );
  } finally {
    await harness.close();
  }
});

test('a matched finish records the slot deadline, which the API record and case summary report', async () => {
  const harness = await freshHarness();
  try {
    // The challenge was issued under the 900 second lifetime and stores 03:15, but its slot was
    // taken under the tenant's current 60 seconds, so the grant ends an hour earlier.
    const { caseId, challenge } = await seedPendingChallenge(harness, { attempts: { used: 0, limit: 1 } });
    const reserved = await reserve(harness, challenge, { policy: { attempts: 1, lifetimeSeconds: 60 } });
    assert.equal(reserved.kind, 'reserved');
    if (reserved.kind !== 'reserved') return;
    assert.equal(reserved.reservation.effectiveExpiresAt, '2026-03-04T02:16:00.000Z');

    const completed = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.completeAttempt({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        reservationId: reserved.reservation.reservationId,
        outcome: 'matched',
        completedAt: '2026-03-04T02:15:30.000Z',
      }),
    );
    assert.equal(completed.kind, 'settled');
    if (completed.kind !== 'settled') return;
    assert.equal(completed.verification.status, 'succeeded');
    assert.equal(
      completed.verification.expiresAt,
      '2026-03-04T02:16:00.000Z',
      'the grant carries the earliest deadline that bounded it, not the stored one',
    );
    assert.equal(
      (await storedVerification(harness, challenge))?.expiresAt,
      '2026-03-04T02:16:00.000Z',
      'the durable record keeps that deadline',
    );

    const serviceCase = await harness.store.readCase(COMPANY_A, caseId);
    assert.equal(serviceCase?.verification.status, 'succeeded');
    assert.equal(
      serviceCase?.verification.expiresAt,
      '2026-03-04T02:16:00.000Z',
      'the case summary shows the deadline the grant actually has',
    );
  } finally {
    await harness.close();
  }
});

test('a lifetime tightened during the provider call is the deadline the match is recorded with', async () => {
  const harness = await freshHarness({ clock: () => new Date('2026-03-04T02:15:30.000Z') });
  try {
    const { caseId, challenge } = await seedPendingChallenge(harness, { attempts: { used: 0, limit: 1 } });
    const reserved = await reserve(harness, challenge, { policy: { attempts: 1, lifetimeSeconds: 900 } });
    assert.equal(reserved.kind, 'reserved');
    if (reserved.kind !== 'reserved') return;
    assert.equal(reserved.reservation.effectiveExpiresAt, DEADLINE, 'the slot was taken under the long lifetime');

    // In time for both the stored expiry and the slot's own bound: only the revision the tenant
    // published during the call shortens this grant, and the stored deadline follows it.
    const completed = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.completeAttempt({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        reservationId: reserved.reservation.reservationId,
        outcome: 'matched',
        completedAt: '2026-03-04T02:15:30.000Z',
        fence: { lifetimeSeconds: 60 },
      }),
    );
    assert.equal(completed.kind, 'settled');
    if (completed.kind !== 'settled') return;
    assert.equal(completed.verification.status, 'succeeded');
    assert.equal(completed.verification.expiresAt, '2026-03-04T02:16:00.000Z');

    const serviceCase = await harness.store.readCase(COMPANY_A, caseId);
    assert.equal(serviceCase?.verification.expiresAt, '2026-03-04T02:16:00.000Z');
  } finally {
    await harness.close();
  }
});

test('a stored expiry earlier than the slot deadline is kept, never extended by the match', async () => {
  const harness = await freshHarness();
  try {
    const { challenge } = await seedPendingChallenge(harness, {
      attempts: { used: 0, limit: 1 },
      expiresAt: '2026-03-04T02:20:00.000Z',
    });
    const reserved = await reserve(harness, challenge, { policy: { attempts: 1, lifetimeSeconds: 900 } });
    assert.equal(reserved.kind, 'reserved');
    if (reserved.kind !== 'reserved') return;

    const completed = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.verifications.completeAttempt({
        companyId: COMPANY_A,
        verificationId: challenge.verificationId,
        reservationId: reserved.reservation.reservationId,
        outcome: 'matched',
        completedAt: '2026-03-04T02:15:30.000Z',
      }),
    );
    assert.equal(completed.kind, 'settled');
    if (completed.kind !== 'settled') return;
    assert.equal(
      completed.verification.expiresAt,
      '2026-03-04T02:20:00.000Z',
      'the stored bound stays the deadline when it is the earliest',
    );
  } finally {
    await harness.close();
  }
});
