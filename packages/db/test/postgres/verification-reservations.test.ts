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

import type { Verification } from '@teekirol/shared-types';

import { COMPANY_A, COMPANY_B, errorCode, freshHarness, type Harness } from '../support/harness.js';
import { bookingConfirmedSnapshot, openedRequestCase } from '../support/fixtures.js';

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
    await scope.cases.insert(opened);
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
