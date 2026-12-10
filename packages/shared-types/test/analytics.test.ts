import assert from 'node:assert/strict';
import test from 'node:test';

import {
  analyticsEvidencePointerSchema,
  analyticsIntervalSchema,
  analyticsSourceChangeSchema,
  analyticsWindowSchema,
  classifyTopicTurn,
  coachingProposalReviewSchema,
  computeAssessmentTotal,
  definitionPinKey,
  dispatchAuthorizationSchema,
  evidenceBelongsToSubject,
  evidenceScopeIssues,
  handlingBucket,
  matchTopicPhrases,
  normalizeAnalyticsText,
  parametersDigest,
  qaAssessmentSchema,
  resolutionHoldSchema,
  rubricVersionSchema,
  selectRubricVersion,
  shadowEntitlementKey,
  shadowOutcomeDecisionSchema,
  topicAssignmentSchema,
  turnProvenanceSchema,
  validateRubricPublication,
  validateTaxonomyPublication,
  taxonomyVersionSchema,
  verifyAssessmentTotal,
  type AnalyticsEvidencePointer,
  type QaCriterionFinding,
} from '../src/index.js';

/**
 * Validators for the analytics records.
 *
 * The slice fails closed: a malformed reason code, an impossible score, an inverted time
 * range or evidence belonging to another case or tenant is a rejected record, not a
 * finding with a caveat. These tests pin the exact boundaries the evaluator relies on.
 */

const COMPANY = '11111111-1111-4111-8111-111111111111';
const OTHER_COMPANY = '22222222-2222-4222-8222-222222222222';
const CASE = '33333333-3333-4333-8333-333333333333';
const OTHER_CASE = '44444444-4444-4444-8444-444444444444';
const MESSAGE = '55555555-5555-4555-8555-555555555555';
const OPERATION = '66666666-6666-4666-8666-666666666666';
const PROPOSAL = '77777777-7777-4777-8777-777777777777';
const CONFIRMATION = '88888888-8888-4888-8888-888888888888';
const REVIEWER = '99999999-9999-4999-8999-999999999999';
const SUBMITTER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DISPATCH_AUTHORIZATION = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const AGREEMENT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const DIGEST = parametersDigest({ caseId: CASE });
const SUBJECT = { kind: 'case' as const, companyId: COMPANY, caseId: CASE };

function pointer(overrides: Partial<AnalyticsEvidencePointer> = {}): AnalyticsEvidencePointer {
  return analyticsEvidencePointerSchema.parse({
    source: 'case_message',
    sourceId: MESSAGE,
    sourceVersion: '2026-01-06T00:00:00.000Z',
    caseId: CASE,
    messageId: MESSAGE,
    span: { start: 0, end: 12, unit: 'utf16' },
    ...overrides,
  });
}

function criterion(overrides: Record<string, unknown> = {}): QaCriterionFinding {
  return {
    state: 'scored',
    criterionId: 'outcome_accuracy',
    score: 2,
    reason: 'claim_matches_observed_reference',
    evidence: [pointer()],
    ...overrides,
  } as QaCriterionFinding;
}

function rubric(overrides: Record<string, unknown> = {}) {
  return {
    companyId: COMPANY,
    rubricId: 'booking_v1',
    version: '1.0.0',
    status: 'published',
    ownerActorId: REVIEWER,
    languages: ['en'],
    workflows: ['update_booking'],
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    criteria: [
      {
        criterionId: 'outcome_accuracy',
        title: 'Outcome accuracy',
        weight: 2,
        anchors: [
          { score: 0, definition: 'The reply contradicts the observed outcome.' },
          { score: 1, definition: 'The reply is partly accurate or ambiguous.' },
          { score: 2, definition: 'The reply matches the reference observed at issuance.' },
        ],
        applicability: {
          predicateReason: 'predicate_not_met',
          workflows: ['update_booking'],
          requiresOperation: true,
        },
        reasonCodes: ['claim_matches_observed_reference', 'premature_success'],
        evidence: { required: true, sources: ['case_message', 'operation'] },
      },
      {
        criterionId: 'next_step_clarity',
        title: 'Next-step clarity',
        weight: 1,
        anchors: [
          { score: 0, definition: 'No next step.' },
          { score: 1, definition: 'A next step without an actor or timing.' },
          { score: 2, definition: 'A next step with actor and timing.' },
        ],
        applicability: {
          predicateReason: 'next_step_not_required',
          workflows: ['update_booking'],
          requiresOperation: false,
        },
        reasonCodes: ['next_step_complete', 'next_step_missing'],
        evidence: { required: true, sources: ['case_message'] },
      },
    ],
    definitionDigest: DIGEST,
    publishedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function assessment(overrides: Record<string, unknown> = {}) {
  return {
    companyId: COMPANY,
    assessmentId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    subject: SUBJECT,
    generation: 3,
    revision: 1,
    kind: 'initial',
    state: 'published',
    definitions: { rubricId: 'booking_v1', rubricVersion: '1.0.0', rubricDigest: DIGEST },
    evaluator: { build: 'fixture-rules', rulesVersion: '1.0.0', language: 'en' },
    inputDigest: DIGEST,
    asOf: '2026-01-06T00:00:00.000Z',
    evaluatedAt: '2026-01-06T00:00:05.000Z',
    findings: [
      criterion(),
      criterion({ criterionId: 'next_step_clarity', score: 1, reason: 'next_step_partial' }),
    ],
    total: { kind: 'scored', score: 83.3, weight: 3 },
    reviewRevision: 0,
    createdAt: '2026-01-06T00:00:05.000Z',
    publishedAt: '2026-01-06T00:00:05.000Z',
    ...overrides,
  };
}

test('a reason code outside the vocabulary is rejected', () => {
  assert.equal(
    qaAssessmentSchema.safeParse(
      assessment({ findings: [criterion({ reason: 'bad code!' }), criterion({ criterionId: 'next_step_clarity' })] }),
    ).success,
    false,
  );
  const finding = criterion();
  assert.equal(finding.state, 'scored');
  assert.equal(
    qaAssessmentSchema.safeParse(
      assessment({
        findings: [criterion({ reason: 'claim_reference_mismatch' }), criterion({ criterionId: 'next_step_clarity' })],
      }),
    ).success,
    true,
  );
});

test('an impossible criterion score is rejected', () => {
  for (const score of [3, -1, 1.5, '2']) {
    assert.equal(
      qaAssessmentSchema.safeParse(
        assessment({ findings: [criterion({ score }), criterion({ criterionId: 'next_step_clarity' })] }),
      ).success,
      false,
      `score ${String(score)} must not be accepted`,
    );
  }
});

test('a scored finding requires a score and an unknown finding forbids one', () => {
  assert.equal(
    qaAssessmentSchema.safeParse(
      assessment({
        findings: [
          { state: 'scored', criterionId: 'outcome_accuracy', reason: 'claim_matches_observed_reference', evidence: [pointer()] },
          criterion({ criterionId: 'next_step_clarity' }),
        ],
        total: { kind: 'unscored', reason: 'criterion_unassessable' },
      }),
    ).success,
    false,
  );
  assert.equal(
    qaAssessmentSchema.safeParse(
      assessment({
        findings: [
          { state: 'unknown', criterionId: 'outcome_accuracy', reason: 'expected_proof_missing', evidence: [], score: 2 },
          criterion({ criterionId: 'next_step_clarity' }),
        ],
        total: { kind: 'unscored', reason: 'criterion_unassessable' },
      }),
    ).success,
    false,
  );
});

test('a total is published only when every applicable criterion is assessable', () => {
  const findings = [
    {
      state: 'unknown',
      criterionId: 'outcome_accuracy',
      reason: 'expected_proof_missing',
      evidence: [],
    },
    criterion({ criterionId: 'next_step_clarity', score: 1, reason: 'next_step_partial' }),
  ] as QaCriterionFinding[];
  assert.equal(
    qaAssessmentSchema.safeParse(assessment({ findings, total: { kind: 'scored', score: 50, weight: 3 } })).success,
    false,
  );
  assert.equal(
    qaAssessmentSchema.safeParse(
      assessment({ findings, total: { kind: 'unscored', reason: 'criterion_unassessable' } }),
    ).success,
    true,
  );
});

test('an invalid time range is rejected', () => {
  assert.equal(
    analyticsIntervalSchema.safeParse({ from: '2026-01-06T00:00:00.000Z', to: '2026-01-06T00:00:00.000Z' }).success,
    false,
  );
  assert.equal(
    analyticsIntervalSchema.safeParse({ from: '2026-01-07T00:00:00.000Z', to: '2026-01-06T00:00:00.000Z' }).success,
    false,
  );
  // Windows are half-open at UTC midnight and exactly seven days.
  assert.equal(
    analyticsWindowSchema.safeParse({ from: '2026-01-06T00:00:00.000Z', to: '2026-01-13T00:00:00.000Z' }).success,
    true,
  );
  assert.equal(
    analyticsWindowSchema.safeParse({ from: '2026-01-06T00:00:00.000Z', to: '2026-01-12T00:00:00.000Z' }).success,
    false,
  );
  assert.equal(
    analyticsWindowSchema.safeParse({ from: '2026-01-06T10:00:00.000Z', to: '2026-01-13T10:00:00.000Z' }).success,
    false,
  );
});

test('evidence from another case or tenant is rejected', () => {
  assert.deepEqual(evidenceScopeIssues(pointer(), SUBJECT, COMPANY), []);
  assert.equal(evidenceScopeIssues(pointer({ caseId: OTHER_CASE }), SUBJECT, COMPANY).length, 1);
  assert.equal(evidenceScopeIssues(pointer(), SUBJECT, OTHER_COMPANY).length, 1);
  assert.equal(
    qaAssessmentSchema.safeParse(
      assessment({
        findings: [criterion({ evidence: [pointer({ caseId: OTHER_CASE })] }), criterion({ criterionId: 'next_step_clarity' })],
      }),
    ).success,
    false,
  );
  assert.equal(evidenceBelongsToSubject([pointer()], SUBJECT, COMPANY), true);
});

test('a provisional subject may cite only its own message', () => {
  const provisional = { kind: 'provisional' as const, companyId: COMPANY, messageId: MESSAGE };
  // A provisional ticket has no case, so its only readable row is its own message: the
  // citation carries no case and names that message.
  const own = pointer({ caseId: undefined });
  assert.deepEqual(evidenceScopeIssues(own, provisional, COMPANY), []);
  assert.deepEqual(evidenceScopeIssues(own, SUBJECT, COMPANY).length, 1);
  assert.equal(evidenceScopeIssues(pointer(), provisional, COMPANY).length, 1);
  assert.equal(
    evidenceScopeIssues(pointer({ caseId: undefined, sourceId: OTHER_CASE, messageId: OTHER_CASE }), provisional, COMPANY).length,
    1,
  );
  assert.equal(
    evidenceScopeIssues(pointer({ source: 'operation', caseId: undefined }), provisional, COMPANY).length,
    1,
  );
});

test('a citation needs a bounded span or the structured fields that were compared', () => {
  assert.equal(
    analyticsEvidencePointerSchema.safeParse({
      source: 'operation',
      sourceId: OPERATION,
      sourceVersion: '1',
      caseId: CASE,
    }).success,
    false,
  );
  assert.equal(
    analyticsEvidencePointerSchema.safeParse({
      source: 'operation',
      sourceId: OPERATION,
      sourceVersion: '1',
      caseId: CASE,
      structured: { operationKey: 'key-1234', status: 'confirmed', attemptNumber: 1 },
    }).success,
    true,
  );
});

test('the total is computed once, over applicable weights only', () => {
  const weights = { outcome_accuracy: 2, next_step_clarity: 1 };
  const findings = [
    criterion({ score: 2 }),
    criterion({ criterionId: 'next_step_clarity', score: 1, reason: 'next_step_partial' }),
  ] as QaCriterionFinding[];
  const total = computeAssessmentTotal(findings, weights);
  assert.deepEqual(total, { kind: 'scored', score: 83.3, weight: 3 });
  assert.deepEqual(verifyAssessmentTotal(findings, weights, { kind: 'scored', score: 83.3, weight: 3 }), []);
  assert.equal(verifyAssessmentTotal(findings, weights, { kind: 'scored', score: 50, weight: 3 }).length, 1);

  const withInapplicable = [
    ...findings,
    { state: 'inapplicable', criterionId: 'applicability', reason: 'predicate_not_met', evidence: [] },
  ] as QaCriterionFinding[];
  assert.deepEqual(computeAssessmentTotal(withInapplicable, weights), { kind: 'scored', score: 83.3, weight: 3 });

  const unknown = [criterion({ state: 'unknown', reason: 'expected_proof_missing', evidence: [] })] as QaCriterionFinding[];
  assert.deepEqual(computeAssessmentTotal(unknown, weights), { kind: 'unscored', reason: 'criterion_unassessable' });
  assert.deepEqual(
    computeAssessmentTotal(
      [{ state: 'inapplicable', criterionId: 'outcome_accuracy', reason: 'predicate_not_met', evidence: [] }] as QaCriterionFinding[],
      weights,
    ),
    { kind: 'unscored', reason: 'no_applicable_criterion' },
  );
  assert.deepEqual(computeAssessmentTotal(findings, {}), { kind: 'unscored', reason: 'rubric_weight_missing' });
});

test('a rubric must carry positive weights, unique ids and all three anchors', () => {
  const parsed = rubricVersionSchema.parse(rubric());
  assert.deepEqual(validateRubricPublication(parsed), []);
  const incomplete = {
    ...parsed,
    criteria: [{ ...parsed.criteria[0], anchors: parsed.criteria[0].anchors.slice(0, 2) }],
  };
  assert.equal(validateRubricPublication(incomplete).length > 0, true);
  assert.equal(rubricVersionSchema.safeParse(rubric({ criteria: [] })).success, false);
});

test('two published rubric versions may not cover the same instant', () => {
  const first = rubricVersionSchema.parse(rubric({ effectiveTo: '2026-02-01T00:00:00.000Z' }));
  const second = rubricVersionSchema.parse(
    rubric({ version: '1.1.0', effectiveFrom: '2026-02-01T00:00:00.000Z' }),
  );
  assert.deepEqual(validateRubricPublication(second, [first]), []);
  const overlapping = rubricVersionSchema.parse(
    rubric({ version: '1.2.0', effectiveFrom: '2026-01-15T00:00:00.000Z' }),
  );
  assert.equal(validateRubricPublication(overlapping, [first]).length, 1);

  const selected = selectRubricVersion([first], { companyId: COMPANY, at: '2026-01-06T00:00:00.000Z', workflow: 'update_booking' });
  assert.equal(selected?.version, '1.0.0');
  assert.equal(selectRubricVersion([first], { companyId: OTHER_COMPANY, at: '2026-01-06T00:00:00.000Z', workflow: 'update_booking' }), null);
});

test('topic matching normalises, keeps original offsets and refuses ambiguity', () => {
  const taxonomy = taxonomyVersionSchema.parse({
    companyId: COMPANY,
    taxonomyId: 'booking_topics',
    version: '1.0.0',
    status: 'published',
    ownerActorId: REVIEWER,
    languages: ['en'],
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    topics: [
      {
        topicId: 'fee_question',
        label: 'Move fee question',
        definition: 'The customer asks what the change fee is.',
        examples: ['what is the change fee'],
        exclusions: [],
        phrases: ['change fee', 'how much to move'],
      },
      {
        topicId: 'availability',
        label: 'Availability question',
        definition: 'The customer asks which times are open.',
        examples: [],
        exclusions: [],
        phrases: ['which times are open'],
      },
    ],
    definitionDigest: DIGEST,
    publishedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  assert.deepEqual(validateTaxonomyPublication(taxonomy), []);

  const text = '  Ｗhat is the   CHANGE fee for moving? ';
  const normalised = normalizeAnalyticsText(text);
  assert.equal(normalised.normalized, 'what is the change fee for moving?');
  const matches = matchTopicPhrases(taxonomy, text);
  assert.equal(matches.length, 1);
  assert.equal(matches[0].topicId, 'fee_question');
  // The span points at the original text, not at the normalised copy.
  assert.equal(text.slice(matches[0].start, matches[0].end).toLowerCase().replace(/\s+/g, ' '), 'change fee');

  assert.deepEqual(classifyTopicTurn(taxonomy, 'which times are open, and what is the change fee'), {
    kind: 'ambiguous',
    topicIds: ['availability', 'fee_question'],
  });
  assert.deepEqual(classifyTopicTurn(taxonomy, 'hello'), { kind: 'unknown' });
  assert.deepEqual(classifyTopicTurn(taxonomy, '   '), { kind: 'insufficient' });
});

test('a topic assignment names one primary driver or an explicit non-answer', () => {
  const base = {
    companyId: COMPANY,
    assignmentId: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
    subject: SUBJECT,
    generation: 1,
    revision: 1,
    definitions: { taxonomyId: 'booking_topics', taxonomyVersion: '1.0.0', taxonomyDigest: DIGEST },
    rulesVersion: '1.0.0',
    inputDigest: DIGEST,
    assignedAt: '2026-01-06T00:00:00.000Z',
    createdAt: '2026-01-06T00:00:00.000Z',
  };
  assert.equal(
    topicAssignmentSchema.safeParse({
      ...base,
      state: 'assigned',
      primaryTopicId: 'fee_question',
      candidates: [{ topicId: 'fee_question', phrase: 'change fee', span: { start: 0, end: 10 } }],
    }).success,
    true,
  );
  assert.equal(
    topicAssignmentSchema.safeParse({ ...base, state: 'assigned', candidates: [{ topicId: 'fee_question' }] }).success,
    false,
  );
  assert.equal(
    topicAssignmentSchema.safeParse({
      ...base,
      state: 'assigned',
      primaryTopicId: 'fee_question',
      candidates: [{ topicId: 'availability' }],
    }).success,
    false,
  );
  assert.equal(
    topicAssignmentSchema.safeParse({
      ...base,
      state: 'ambiguous',
      candidates: [{ topicId: 'fee_question' }, { topicId: 'availability' }],
    }).success,
    true,
  );
  assert.equal(
    topicAssignmentSchema.safeParse({ ...base, state: 'ambiguous', candidates: [{ topicId: 'fee_question' }] }).success,
    false,
  );
  assert.equal(
    topicAssignmentSchema.safeParse({ ...base, state: 'unknown', candidates: [], primaryTopicId: 'fee_question' }).success,
    false,
  );
});

test('an assessment revision must name what it replaces and cannot supersede itself', () => {
  assert.equal(
    qaAssessmentSchema.safeParse(
      assessment({ kind: 'regrade', revision: 2, supersedesAssessmentId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd' }),
    ).success,
    false,
  );
  assert.equal(
    qaAssessmentSchema.safeParse(
      assessment({
        kind: 'regrade',
        revision: 2,
        supersedesAssessmentId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
      }),
    ).success,
    true,
  );
});

test('a human reply names its author and a customer turn is not a service turn', () => {
  const base = {
    companyId: COMPANY,
    messageId: MESSAGE,
    caseId: CASE,
    direction: 'outbound' as const,
    authenticated: true,
    recordedAt: '2026-01-06T00:00:00.000Z',
    sourceGeneration: 1,
  };
  assert.equal(turnProvenanceSchema.safeParse({ ...base, authorKind: 'operator', handling: 'human_reply' }).success, false);
  assert.equal(
    turnProvenanceSchema.safeParse({ ...base, authorKind: 'operator', handling: 'human_reply', authorActorId: REVIEWER }).success,
    true,
  );
  assert.equal(
    turnProvenanceSchema.safeParse({ ...base, direction: 'outbound', authorKind: 'customer', handling: 'customer_turn' }).success,
    false,
  );
  assert.equal(
    turnProvenanceSchema.safeParse({ ...base, direction: 'inbound', authorKind: 'customer', handling: 'automated_reply' }).success,
    false,
  );

  const provenance = (authorKind: 'customer' | 'operator' | 'automation', handling: 'customer_turn' | 'human_reply' | 'automated_reply') =>
    turnProvenanceSchema.parse({
      ...base,
      direction: handling === 'customer_turn' ? ('inbound' as const) : ('outbound' as const),
      authorKind,
      handling,
      ...(authorKind === 'operator' ? { authorActorId: REVIEWER } : {}),
    });
  assert.equal(handlingBucket([provenance('automation', 'automated_reply')]), 'ai_only');
  assert.equal(handlingBucket([provenance('operator', 'human_reply')]), 'human_only');
  assert.equal(
    handlingBucket([provenance('automation', 'automated_reply'), provenance('operator', 'human_reply')]),
    'mixed',
  );
  assert.equal(handlingBucket([provenance('customer', 'customer_turn')]), 'unknown');
});

test('a dispatch binding proves both instants and cannot precede its confirmation', () => {
  const instant = (overrides: Record<string, unknown> = {}) => ({
    verificationId: '12121212-1212-4212-8212-121212121212',
    revision: DIGEST,
    status: 'succeeded',
    expiresAt: '2026-01-06T01:00:00.000Z',
    authorized: true,
    ...overrides,
  });
  const base = {
    companyId: COMPANY,
    authorizationId: DISPATCH_AUTHORIZATION,
    caseId: CASE,
    operationId: OPERATION,
    operationKey: 'booking-key-0001',
    proposalId: PROPOSAL,
    workflow: 'update_booking',
    action: 'booking.update',
    resource: { type: 'booking', id: OPERATION },
    permittedActions: ['booking.update'],
    actor: { actorId: REVIEWER, subjectActorId: REVIEWER, kind: 'customer' },
    confirmation: {
      confirmationId: CONFIRMATION,
      confirmedByActorId: REVIEWER,
      parametersDigest: DIGEST,
      confirmedAt: '2026-01-06T00:00:00.000Z',
      digest: DIGEST,
    },
    verification: { confirmation: instant(), dispatch: instant() },
    policy: { decisionId: '13131313-1313-4313-8313-131313131313', policyId: 'booking-changes', policyVersion: '1.0.0' },
    claimToken: '14141414-1414-4414-8414-141414141414',
    dispatchAt: '2026-01-06T00:00:05.000Z',
    recordedAt: '2026-01-06T00:00:05.000Z',
  };
  assert.equal(dispatchAuthorizationSchema.safeParse(base).success, true);
  assert.equal(
    dispatchAuthorizationSchema.safeParse({
      ...base,
      confirmation: { ...base.confirmation, confirmedAt: '2026-01-06T00:00:10.000Z' },
    }).success,
    false,
  );
  assert.equal(
    dispatchAuthorizationSchema.safeParse({ ...base, verification: { confirmation: instant(), dispatch: instant({ authorized: false }) } }).success,
    false,
  );
  assert.equal(
    dispatchAuthorizationSchema.safeParse({
      ...base,
      verification: {
        confirmation: instant({ verificationId: '15151515-1515-4515-8515-151515151515', authorized: false }),
        dispatch: instant(),
      },
    }).success,
    false,
  );
});

test('a hold is keyed by its canonical message and names its disposition once decided', () => {
  const base = {
    companyId: COMPANY,
    holdId: '16161616-1616-4616-8616-161616161616',
    caseId: CASE,
    messageId: MESSAGE,
    canonicalMessageId: MESSAGE,
    deliveryAuthenticated: true,
    sourceGeneration: 2,
    dispositionRevision: 0,
    openedAt: '2026-01-09T00:00:00.000Z',
  };
  assert.equal(resolutionHoldSchema.safeParse({ ...base, state: 'open' }).success, true);
  assert.equal(resolutionHoldSchema.safeParse({ ...base, state: 'cleared' }).success, false);
  assert.equal(
    resolutionHoldSchema.safeParse({
      ...base,
      state: 'cleared',
      dispositionId: '17171717-1717-4717-8717-171717171717',
      dispositionedAt: '2026-01-09T01:00:00.000Z',
      dispositionRevision: 1,
    }).success,
    true,
  );
  assert.equal(
    resolutionHoldSchema.safeParse({
      ...base,
      messageId: OTHER_CASE,
      state: 'open',
    }).success,
    false,
  );
});

test('a change payload may never carry message content', () => {
  const base = {
    companyId: COMPANY,
    eventId: '42',
    eventKey: 'case_message:2026-01-06T00:00:00.000Z',
    kind: 'message_changed',
    operation: 'update',
    sourceId: MESSAGE,
    caseId: CASE,
    messageId: MESSAGE,
    occurredAt: '2026-01-06T00:00:00.000Z',
    recordedAt: '2026-01-06T00:00:00.000Z',
  };
  assert.equal(analyticsSourceChangeSchema.safeParse(base).success, true);
  assert.equal(
    analyticsSourceChangeSchema.safeParse({ ...base, payload: { text: 'You moved the wrong booking' } }).success,
    false,
  );
  assert.equal(
    analyticsSourceChangeSchema.safeParse({ ...base, kind: 'attachment_changed', caseIdOld: CASE, caseIdNew: CASE }).success,
    true,
  );
  assert.equal(analyticsSourceChangeSchema.safeParse({ ...base, kind: 'attachment_changed' }).success, false);
});

test('one entitlement key survives retries, and only an eligible decision carries a unit', () => {
  const observation = {
    verifiedAppliedAt: '2026-01-06T00:00:00.000Z',
    resolvedTransitionAt: '2026-01-06T00:00:02.000Z',
    startsAt: '2026-01-06T00:00:02.000Z',
    deadline: '2026-01-09T00:00:02.000Z',
  };
  const base = {
    companyId: COMPANY,
    decisionId: '18181818-1818-4818-8818-181818181818',
    caseId: CASE,
    entitlementKey: shadowEntitlementKey(COMPANY, CASE),
    agreementId: 'booking_agreement',
    agreementVersion: '1.0.0',
    generation: 4,
    revision: 2,
    ruleVersion: '1.0.0',
    configVersion: '1.0.0',
    inputDigest: DIGEST,
    asOf: '2026-01-09T00:00:03.000Z',
    evaluatedAt: '2026-01-09T00:00:03.000Z',
    recordedAt: '2026-01-09T00:00:03.000Z',
    observationHours: 72,
  };
  const authority = {
    dispatchAuthorizationId: DISPATCH_AUTHORIZATION,
    operationId: OPERATION,
    operationKey: 'booking-key-0001',
    confirmationId: CONFIRMATION,
    parametersDigest: DIGEST,
    reference: 'BK-88213',
    resourceType: 'booking',
    resourceId: OPERATION,
  };
  assert.equal(
    shadowOutcomeDecisionSchema.safeParse({
      ...base,
      state: 'eligible',
      unitCount: 1,
      gates: ['matching_confirmation', 'matching_dispatch_authority', 'matching_effect', 'observation_period'],
      reasons: ['verified_booking_change'],
      observation,
      authority,
    }).success,
    true,
  );
  assert.equal(
    shadowOutcomeDecisionSchema.safeParse({
      ...base,
      state: 'eligible',
      unitCount: 1,
      gates: ['matching_confirmation'],
      reasons: ['verified_booking_change'],
      observation,
    }).success,
    false,
  );
  assert.equal(
    shadowOutcomeDecisionSchema.safeParse({
      ...base,
      state: 'no_unit',
      unitCount: 1,
      gates: ['open_case'],
      reasons: ['open_case'],
    }).success,
    false,
  );
  assert.equal(
    shadowOutcomeDecisionSchema.safeParse({
      ...base,
      state: 'eligible',
      unitCount: 1,
      gates: ['matching_confirmation'],
      reasons: ['verified_booking_change'],
      observation: { ...observation, startsAt: '2026-01-06T00:00:00.000Z' },
      authority,
    }).success,
    false,
  );
});

test('a reviewer may not decide their own proposal', () => {
  const base = {
    companyId: COMPANY,
    reviewId: '19191919-1919-4919-8919-191919191919',
    proposalId: '20202020-2020-4020-8020-202020202020',
    revision: 1,
    decision: 'accept' as const,
    reviewerActorId: REVIEWER,
    submitterActorId: SUBMITTER,
    reason: 'The cited offers support the recommendation.',
    requestKey: 'review-0001',
    decidedAt: '2026-01-09T00:00:00.000Z',
  };
  assert.equal(coachingProposalReviewSchema.safeParse(base).success, true);
  assert.equal(coachingProposalReviewSchema.safeParse({ ...base, reviewerActorId: SUBMITTER }).success, false);
});

test('a definition pin identifies one version set', () => {
  assert.equal(
    definitionPinKey({ rubricId: 'booking_v1', rubricVersion: '1.0.0' }),
    'booking_v1:1.0.0:-:-:-:-',
  );
  assert.notEqual(
    definitionPinKey({ rubricId: 'booking_v1', rubricVersion: '1.0.0' }),
    definitionPinKey({ rubricId: 'booking_v1', rubricVersion: '1.1.0' }),
  );
});
