import assert from 'node:assert/strict';
import test from 'node:test';

import { guardDecisionSchema } from '@teekirol/shared-types';

import {
  CHALLENGE_REFUSE_STAGE,
  CHALLENGE_RESERVE_STAGE,
  CHALLENGE_SETTLE_STAGE,
  challengeDecisionId,
  challengeRefusalDecision,
  challengeReserveDecision,
  challengeResultDecision,
} from '../src/index.js';

const COMPANY = '3f2a1b0c-9d8e-4f70-a6b5-c4d3e2f10001';
const VERIFICATION = '3f2a1b0c-9d8e-4f70-a6b5-c4d3e2f10002';
const CASE = '3f2a1b0c-9d8e-4f70-a6b5-c4d3e2f10003';
const AT = '2026-03-04T02:15:00.000Z';

function scope(attemptNumber: number, effectiveLimit = 3) {
  return {
    companyId: COMPANY,
    verificationId: VERIFICATION,
    caseId: CASE,
    attemptNumber,
    effectiveLimit,
    settingsRevision: 0,
    occurredAt: AT,
  };
}

function refusalScope(sequence: number, attemptsUsed: number, effectiveLimit = 3) {
  return {
    companyId: COMPANY,
    verificationId: VERIFICATION,
    caseId: CASE,
    sequence,
    attemptsUsed,
    effectiveLimit,
    settingsRevision: 0,
    occurredAt: AT,
  };
}

test('a reservation and its result form one linked pair per numbered slot', () => {
  const reserve = challengeReserveDecision(scope(1));
  const settle = challengeResultDecision(scope(1), 'mismatched', reserve.decisionId);

  assert.equal(reserve.stage, CHALLENGE_RESERVE_STAGE);
  assert.equal(settle.stage, CHALLENGE_SETTLE_STAGE);
  assert.equal(reserve.evaluationSequence, 1);
  assert.equal(settle.evaluationSequence, 1);
  assert.equal(reserve.logicalRequestId, VERIFICATION);
  assert.equal(settle.previousDecisionId, reserve.decisionId);
  assert.equal(reserve.caseId, CASE);

  assert.equal(reserve.outcome, 'allow');
  assert.equal(reserve.winningRule, 'challenge_reserved');
  assert.equal(settle.outcome, 'block');
  assert.equal(settle.winningRule, 'challenge_mismatched');

  // Both are legal ledger documents, as stored and as read back.
  assert.doesNotThrow(() => guardDecisionSchema.parse(reserve));
  assert.doesNotThrow(() => guardDecisionSchema.parse(settle));
});

test('the decision identity is derived from the opaque scope and the slot only', () => {
  const first = challengeReserveDecision(scope(2));
  const again = challengeReserveDecision({ ...scope(2), occurredAt: '2026-03-04T02:16:00.000Z' });
  assert.equal(first.decisionId, again.decisionId);
  assert.notEqual(first.decisionId, challengeReserveDecision(scope(1)).decisionId);
  assert.equal(
    challengeDecisionId(COMPANY, VERIFICATION, CHALLENGE_RESERVE_STAGE, 2),
    first.decisionId,
  );

  // The result identity is separate from the reservation identity at the same slot.
  assert.notEqual(
    challengeDecisionId(COMPANY, VERIFICATION, CHALLENGE_SETTLE_STAGE, 2),
    first.decisionId,
  );
});

test('a matched result is the only settlement that admits, and a refusal is numbered beside it', () => {
  const matched = challengeResultDecision(scope(1), 'matched');
  assert.equal(matched.outcome, 'allow');
  assert.equal(matched.winningRule, 'allowed');

  for (const result of ['mismatched', 'unknown', 'expired', 'not_pending'] as const) {
    assert.equal(challengeResultDecision(scope(1), result).outcome, 'block');
  }

  const refusal = challengeRefusalDecision(refusalScope(2, 1), 'attempts_exhausted');
  assert.equal(refusal.stage, CHALLENGE_REFUSE_STAGE);
  assert.equal(refusal.evaluationSequence, 2);
  assert.equal(refusal.outcome, 'block');
  assert.equal(refusal.winningRule, 'challenge_attempts_exhausted');
  assert.equal(refusal.previousDecisionId, undefined);
  assert.deepEqual(refusal.ruleUnit, { unit: 'attempts', checked: 1, ceiling: 3 });

  // The ledger sequence is the event order, and the spent count is separate from it: a later
  // distinct disposition of the same position continues the sequence and still says the
  // challenge had spent one attempt.
  const later = challengeRefusalDecision(refusalScope(3, 1), 'verification_expired', refusal.decisionId);
  assert.equal(later.evaluationSequence, 3);
  assert.equal(later.previousDecisionId, refusal.decisionId);
  assert.deepEqual(later.ruleUnit, { unit: 'attempts', checked: 1, ceiling: 3 });
});

test('a decision carries only bounded attempt counts, never proof material', () => {
  const decision = challengeResultDecision(scope(3, 3), 'unknown');
  assert.deepEqual(decision.ruleUnit, { unit: 'attempts', checked: 3, ceiling: 3 });
  assert.deepEqual(decision.matchCounts, []);
  assert.deepEqual(decision.reasonCodes, ['challenge_unknown']);

  const serialised = JSON.stringify(decision);
  assert.ok(!serialised.includes('handle'));
  assert.ok(!serialised.includes('response'));

  // A sequence must be a real slot number, and a count must be a bounded non-negative integer.
  assert.throws(() => challengeResultDecision({ ...scope(0) }, 'matched'), TypeError);
  assert.throws(() => challengeRefusalDecision(refusalScope(1, -1, 3), 'attempts_exhausted'), TypeError);
  assert.throws(() => challengeRefusalDecision(refusalScope(0, 1), 'attempts_exhausted'), TypeError);
});
