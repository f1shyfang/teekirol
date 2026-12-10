/**
 * Unit checks for the public submission identity a challenge read may describe, without a database.
 *
 * The slot's own columns, its unique index and its trigger are checked against a real PostgreSQL
 * database by the migration suite. What is decided here is the rule this package applies in TypeScript
 * before it reports either identity: a stored public `S` describes its slot only when re-deriving it
 * reproduces the stored scoped reference exactly.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { challengeSubmissionRequestId } from '@teekirol/guardrails';

import { exactSubmissionId } from '../../src/repositories/conversation-proof.js';

const COMPANY = '11111111-1111-4111-8111-111111111111';
const VERIFICATION = '88888888-8888-4888-8888-888888888888';
const SUBMISSION = '14141414-1414-4414-8414-141414141414';
const OTHER_SUBMISSION = '15151515-1515-4515-8515-151515151515';

test('a stored public S is described only while it re-derives the stored scoped reference', () => {
  const ref = challengeSubmissionRequestId(COMPANY, VERIFICATION, SUBMISSION);
  assert.equal(exactSubmissionId(COMPANY, VERIFICATION, SUBMISSION, ref), SUBMISSION);
});

test('a pair that does not derive, or a slot that stored no pair, is described as nothing', () => {
  const ref = challengeSubmissionRequestId(COMPANY, VERIFICATION, SUBMISSION);
  const otherRef = challengeSubmissionRequestId(COMPANY, VERIFICATION, OTHER_SUBMISSION);
  for (const [apiSubmissionId, submissionRef] of [
    // A public identity written beside another submission's reference.
    [SUBMISSION, otherRef],
    // A reference written for another submission than the public identity it names.
    [OTHER_SUBMISSION, ref],
    // The two halves of a pre-upgrade slot: a slot, and no public identity at all.
    [null, ref],
    [SUBMISSION, null],
    [null, null],
  ] as const) {
    assert.equal(exactSubmissionId(COMPANY, VERIFICATION, apiSubmissionId, submissionRef), null);
  }
});

test('the same public S under another tenant or challenge derives another reference, so it is not described', () => {
  const ref = challengeSubmissionRequestId(COMPANY, VERIFICATION, SUBMISSION);
  const otherTenant = '22222222-2222-4222-8222-222222222222';
  const otherVerification = '99999999-9999-4999-8999-999999999999';
  assert.equal(exactSubmissionId(otherTenant, VERIFICATION, SUBMISSION, ref), null);
  assert.equal(exactSubmissionId(COMPANY, otherVerification, SUBMISSION, ref), null);
  // The derivation itself is what decides, so the same tuple from a canonical value still reports.
  assert.equal(
    exactSubmissionId(
      otherTenant,
      otherVerification,
      SUBMISSION,
      challengeSubmissionRequestId(otherTenant, otherVerification, SUBMISSION),
    ),
    SUBMISSION,
  );
});
