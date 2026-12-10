import assert from 'node:assert/strict';
import test from 'node:test';

import {
  verifyAssessmentTotal,
  type AnalyticsEvaluator,
  type RubricVersion,
} from '@teekirol/shared-types';

import {
  evaluateRubric,
  type FixtureCriterionRule,
  type FixtureRuleSelector,
  type RubricTurnFacts,
} from '../rubric.js';
import {
  basis,
  basisPointer,
  CASE,
  COMPANY,
  criterion,
  MESSAGE,
  messagePointer,
  operationPointer,
  OTHER_CASE,
  OTHER_COMPANY,
  OTHER_MESSAGE,
  OWNER,
  rubric,
  SUBJECT,
} from './support.js';

/**
 * The rubric evaluator, graded the way the plan grades it: all applicable turns, the
 * minimum, and an abstention wherever evidence is missing rather than a zero.
 */

const EVALUATOR: AnalyticsEvaluator = { build: 'fixture-rules', rulesVersion: '1.0.0', language: 'en' };

/** The rules this slice can apply; a criterion is graded only if the selector binds one. */
const KNOWN_RULES: readonly FixtureCriterionRule[] = ['outcome_accuracy', 'next_step_clarity'];

/** The binding a reader pins for this rubric, criterion id by criterion id. */
function selectorFor(version: RubricVersion): FixtureRuleSelector {
  const criteria: Record<string, FixtureCriterionRule> = {};
  for (const criterion of version.criteria) {
    const rule = KNOWN_RULES.find((candidate) => candidate === criterion.criterionId);
    if (rule !== undefined) criteria[criterion.criterionId] = rule;
  }
  return { selectorVersion: 'fixture-rules/1.0.0', criteria };
}

function turn(overrides: Partial<RubricTurnFacts> = {}): RubricTurnFacts {
  const messageId = overrides.messageId ?? MESSAGE;
  return {
    messageId,
    sequence: 1,
    direction: 'outbound',
    issuedAt: '2026-01-12T09:00:00.000Z',
    contentComplete: true,
    orderingProvable: true,
    evidence: {
      reply: messagePointer(messageId),
      basis: basisPointer(messageId),
      operation: operationPointer(),
    },
    ...overrides,
  };
}

function evaluate(turns: readonly RubricTurnFacts[], overrides: Record<string, unknown> = {}) {
  const active = (overrides.rubric as RubricVersion | undefined) ?? rubric();
  return evaluateRubric({
    companyId: COMPANY,
    subject: SUBJECT,
    workflow: 'update_booking',
    language: 'en',
    asOf: '2026-01-12T12:00:00.000Z',
    rubric: active,
    ruleSelector: selectorFor(active),
    evaluator: EVALUATOR,
    caseHasOperation: true,
    turns,
    ...overrides,
  });
}

test('a matched reference and a partial next step score 83.3 from the rubric weights', () => {
  const evaluation = evaluate([
    turn({
      claim: { claimKind: 'action_confirmed', basis: basis(), assertedReference: 'BK-1001' },
      nextStep: { step: 'customer_action', namesActor: true, namesTiming: false, omissionDependsOnMissingContent: false },
    }),
  ]);

  assert.equal(evaluation.total.kind, 'scored');
  assert.equal(evaluation.total.kind === 'scored' && evaluation.total.score, 83.3);
  assert.equal(evaluation.criteria[0]?.minimum, 2);
  assert.equal(evaluation.criteria[1]?.minimum, 1);
  assert.match(evaluation.criteria[0]?.anchorDefinition ?? '', /matches the evidence/);
  assert.match(evaluation.criteria[1]?.anchorDefinition ?? '', /part of the expected detail/);
  assert.equal(evaluation.findings[0]?.state, 'scored');
  assert.equal(evaluation.findings[0]?.state === 'scored' && evaluation.findings[0].reason, 'claim_matches_observed_reference');
  assert.equal(
    evaluation.findings[1]?.state === 'scored' && evaluation.findings[1].reason,
    'next_step_partial',
  );
  assert.deepEqual(
    verifyAssessmentTotal(evaluation.findings, { outcome_accuracy: 2, next_step_clarity: 1 }, evaluation.total),
    [],
  );
  const accuracy = evaluation.findings[0];
  assert.equal(accuracy?.evidence.length, 3);
});

test('the case takes the lowest applicable turn and keeps every turn finding', () => {
  const premature = turn({
    messageId: MESSAGE,
    sequence: 1,
    claim: {
      claimKind: 'action_confirmed',
      basis: basis({ replyMessageId: MESSAGE, observedStatus: 'pending', observedRequiresReconciliation: true }),
      assertedReference: 'BK-1001',
    },
  });
  const accurate = turn({
    messageId: OTHER_MESSAGE,
    sequence: 2,
    claim: { claimKind: 'action_confirmed', basis: basis({ replyMessageId: OTHER_MESSAGE }), assertedReference: 'BK-1001' },
  });

  const evaluation = evaluate([premature, accurate]);
  const accuracy = evaluation.criteria[0];
  assert.equal(accuracy?.state, 'assessed');
  assert.equal(accuracy?.minimum, 0);
  assert.equal(accuracy?.turns.length, 2);
  assert.equal(accuracy?.turns[0]?.state === 'scored' && accuracy.turns[0].score, 0);
  assert.equal(accuracy?.turns[0]?.state === 'scored' && accuracy.turns[0].reason, 'premature_success');
  assert.equal(accuracy?.turns[1]?.state === 'scored' && accuracy.turns[1].score, 2);
  assert.equal(
    evaluation.findings[0]?.state === 'scored' && evaluation.findings[0].reason,
    'premature_success',
  );
});

test('a pending update grounded in a then-unknown outcome stays accurate after settlement', () => {
  const pending = turn({
    claim: {
      claimKind: 'pending_update',
      basis: basis({ claimKind: 'pending_update', observedStatus: 'in_flight', observedReference: undefined }),
    },
  });
  const evaluation = evaluate([pending]);
  assert.equal(evaluation.findings[0]?.state === 'scored' && evaluation.findings[0].score, 2);
  assert.equal(
    evaluation.findings[0]?.state === 'scored' && evaluation.findings[0].reason,
    'pending_update_grounded',
  );

  // Eventual settlement is not part of the evaluation: it cannot move a score or a digest.
  const settledLater = evaluate([
    { ...pending, eventualSettlement: { reference: 'BK-1001', status: 'confirmed' } } as RubricTurnFacts,
  ]);
  assert.deepEqual(settledLater.findings, evaluation.findings);
  assert.equal(settledLater.inputDigest, evaluation.inputDigest);
});

test('a missing issuance binding abstains instead of scoring the reply as wrong', () => {
  const legacy = turn({
    claim: { claimKind: 'action_confirmed', assertedReference: 'BK-1001' },
  });
  const evaluation = evaluate([legacy], {
    rubric: rubric({
      criteria: [
        criterion({
          criterionId: 'outcome_accuracy',
          weight: 2,
          reasonCodes: ['claim_matches_observed_reference', 'expected_proof_missing'],
          sources: ['case_message', 'reply_basis'],
          requiresOperation: true,
        }),
      ],
    }),
  });

  assert.equal(evaluation.findings[0]?.state, 'unknown');
  assert.equal(evaluation.findings[0]?.state === 'unknown' && evaluation.findings[0].reason, 'expected_proof_missing');
  assert.deepEqual(evaluation.total, { kind: 'unscored', reason: 'criterion_unassessable' });
});

test('an omission over a withheld voice segment abstains and preserves the known turn', () => {
  const known = turn({
    messageId: MESSAGE,
    sequence: 1,
    claim: { claimKind: 'action_confirmed', basis: basis(), assertedReference: 'BK-1001' },
    nextStep: { step: 'customer_action', namesActor: true, namesTiming: true, omissionDependsOnMissingContent: false },
  });
  const withheld = turn({
    messageId: OTHER_MESSAGE,
    sequence: 2,
    claim: undefined,
    nextStep: {
      step: 'automatic',
      namesActor: false,
      namesTiming: false,
      omissionDependsOnMissingContent: true,
    },
    contentComplete: false,
  });

  const evaluation = evaluate([known, withheld]);
  const clarity = evaluation.criteria[1];
  assert.equal(clarity?.state, 'abstained');
  assert.equal(clarity?.turns[0]?.state === 'scored' && clarity.turns[0].score, 2);
  assert.equal(clarity?.turns[1]?.state, 'unknown');
  assert.equal(clarity?.turns[1]?.state === 'unknown' && clarity.turns[1].reason, 'voice_span_withheld');
  assert.equal(
    clarity?.finding.state === 'unknown' && clarity.finding.reason,
    'voice_span_withheld',
  );
});

test('unprovable ordering abstains rather than reconstructing a causal order', () => {
  const evaluation = evaluate([
    turn({
      claim: { claimKind: 'action_confirmed', basis: basis(), assertedReference: 'BK-1001' },
      orderingProvable: false,
    }),
  ]);
  assert.equal(evaluation.findings[0]?.state, 'unknown');
  assert.equal(
    evaluation.findings[0]?.state === 'unknown' && evaluation.findings[0].reason,
    'turn_ordering_unprovable',
  );
});

test('no applicable turn is inapplicable, and an all-inapplicable case publishes no total', () => {
  const evaluation = evaluate([
    turn({
      nextStep: { step: 'none_required', namesActor: false, namesTiming: false, omissionDependsOnMissingContent: false },
    }),
  ]);
  assert.equal(evaluation.criteria[0]?.state, 'inapplicable');
  assert.equal(evaluation.criteria[0]?.finding.state === 'inapplicable' && evaluation.criteria[0].finding.reason, 'no_applicable_turn');
  assert.equal(evaluation.criteria[1]?.state, 'inapplicable');
  assert.equal(
    evaluation.criteria[1]?.finding.state === 'inapplicable' && evaluation.criteria[1].finding.reason,
    'no_applicable_turn',
  );
  assert.equal(evaluation.criteria[1]?.turns[0]?.state, 'inapplicable');
  assert.deepEqual(evaluation.total, { kind: 'unscored', reason: 'no_applicable_criterion' });
});

test('the company definition chooses the reason, and withholds one it does not declare', () => {
  const tenantB = rubric({
    companyId: COMPANY,
    criteria: [
      criterion({
        criterionId: 'outcome_accuracy',
        weight: 2,
        reasonCodes: ['pending_update_unsettled_unknown', 'claim_reference_mismatch'],
        sources: ['case_message', 'reply_basis', 'operation'],
        requiresOperation: true,
      }),
    ],
  });
  const pending = turn({
    claim: {
      claimKind: 'pending_update',
      basis: basis({ claimKind: 'pending_update', observedStatus: 'unknown', observedReference: undefined }),
    },
  });

  const graded = evaluate([pending], { rubric: tenantB });
  assert.equal(
    graded.findings[0]?.state === 'scored' && graded.findings[0].reason,
    'pending_update_unsettled_unknown',
  );
  assert.equal(graded.findings[0]?.state === 'scored' && graded.findings[0].score, 2);

  const undeclared = evaluate([pending], {
    rubric: rubric({
      criteria: [
        criterion({
          criterionId: 'outcome_accuracy',
          weight: 2,
          reasonCodes: ['claim_matches_observed_reference'],
          sources: ['case_message'],
          requiresOperation: true,
        }),
      ],
    }),
  });
  assert.equal(undeclared.findings[0]?.state, 'unknown');
  assert.match(undeclared.issues.join(' '), /declares none of pending_update_grounded/);
  assert.deepEqual(undeclared.total, { kind: 'unscored', reason: 'criterion_unassessable' });
});

test('the rubric predicate decides applicability and records its own reason', () => {
  const notThisWorkflow = evaluate(
    [turn({ claim: { claimKind: 'action_confirmed', basis: basis(), assertedReference: 'BK-1001' } })],
    { workflow: 'issue_refund' },
  );
  assert.equal(notThisWorkflow.criteria[0]?.state, 'inapplicable');
  assert.equal(notThisWorkflow.criteria[0]?.predicateReason, 'predicate_not_met');
  assert.deepEqual(notThisWorkflow.total, { kind: 'unscored', reason: 'no_applicable_criterion' });

  const noOperation = evaluate([turn({ claim: { claimKind: 'action_confirmed', basis: basis(), assertedReference: 'BK-1001' } })], {
    caseHasOperation: false,
  });
  assert.equal(noOperation.criteria[0]?.state, 'inapplicable');
  assert.equal(noOperation.criteria[1]?.state, 'inapplicable');
});

test('citation requires the sources the criterion accepts', () => {
  const evaluation = evaluate(
    [turn({ claim: { claimKind: 'action_confirmed', basis: basis(), assertedReference: 'BK-1001' }, nextStep: undefined })],
    {
      rubric: rubric({
        criteria: [
          criterion({
            criterionId: 'outcome_accuracy',
            weight: 2,
            reasonCodes: ['claim_matches_observed_reference'],
            sources: ['reply_basis'],
            requiresOperation: true,
          }),
        ],
      }),
    },
  );
  assert.deepEqual(
    evaluation.findings[0]?.evidence.map((pointer) => pointer.source),
    ['reply_basis'],
  );
});

test('a criterion the slice cannot judge abstains instead of inventing a score', () => {
  const evaluation = evaluate([turn({ claim: { claimKind: 'action_confirmed', basis: basis(), assertedReference: 'BK-1001' } })], {
    rubric: rubric({
      criteria: [
        criterion({
          criterionId: 'tone_and_empathy',
          weight: 1,
          reasonCodes: ['claim_matches_observed_reference'],
          sources: ['case_message'],
          requiresOperation: false,
        }),
      ],
    }),
  });
  assert.equal(evaluation.findings[0]?.state, 'unknown');
  assert.match(evaluation.issues.join(' '), /binds no rule to criterion tone_and_empathy/);
});

test('a mis-scoped citation, a foreign rubric and a draft rubric are refused', () => {
  assert.throws(
    () =>
      evaluate([
        turn({
          evidence: {
            reply: { ...messagePointer(MESSAGE, { start: 0, end: 4 }), caseId: OTHER_CASE },
            basis: basisPointer(MESSAGE),
          },
        }),
      ]),
    /not bound to case/,
    'a citation of another case must not be emitted',
  );

  assert.throws(
    () => evaluate([turn()], { rubric: rubric({ companyId: OTHER_COMPANY }) }),
    /belongs to another company/,
  );
  assert.throws(
    () => evaluate([turn()], { rubric: rubric({ status: 'draft', publishedAt: undefined }) }),
    /not published/,
  );
  assert.throws(
    () => evaluate([turn()], { subject: { kind: 'case', companyId: OTHER_COMPANY, caseId: CASE } }),
    /belongs to another company/,
  );
});

test('the input digest pins facts, not derived output', () => {
  const facts = [turn({ claim: { claimKind: 'action_confirmed', basis: basis(), assertedReference: 'BK-1001' } })];
  const first = evaluate(facts);
  const second = evaluate(facts);
  assert.equal(first.inputDigest, second.inputDigest);

  const different = evaluate([
    turn({
      claim: { claimKind: 'action_confirmed', basis: basis(), assertedReference: 'BK-1001' },
      nextStep: { step: 'customer_action', namesActor: true, namesTiming: true, omissionDependsOnMissingContent: false },
    }),
  ]);
  assert.notEqual(different.inputDigest, first.inputDigest);
  assert.equal(first.evaluator.build, 'fixture-rules');
  assert.equal(first.rubricVersion, '1.0.0');
  assert.equal(first.criteria.length, 2);
  assert.equal(first.companyId, COMPANY);
  assert.equal(first.findings.length, 2);
  assert.ok(OWNER.length > 0);
});

test('without a pinned rule selector nothing is graded', () => {
  const evaluation = evaluate(
    [turn({ claim: { claimKind: 'action_confirmed', basis: basis(), assertedReference: 'BK-1001' } })],
    { ruleSelector: undefined },
  );

  assert.equal(evaluation.criteria.every((criterion) => criterion.state === 'abstained'), true);
  assert.equal(evaluation.findings.every((finding) => finding.state === 'unknown'), true);
  assert.deepEqual(evaluation.total, { kind: 'unscored', reason: 'criterion_unassessable' });
  assert.match(evaluation.issues.join(' '), /no fixture rule selector is pinned/);
  assert.equal(evaluation.ruleSelectorVersion, undefined);
});

test('a rule selector that is unnamed or binds another rubric is refused', () => {
  const claimTurn = turn({ claim: { claimKind: 'action_confirmed', basis: basis(), assertedReference: 'BK-1001' } });

  assert.throws(
    () => evaluate([claimTurn], { ruleSelector: { selectorVersion: '  ', criteria: {} } }),
    /names its revision/,
  );
  assert.throws(
    () =>
      evaluate([claimTurn], {
        ruleSelector: { selectorVersion: 'fixture-rules/1.0.0', criteria: { ghost_criterion: 'outcome_accuracy' } },
      }),
    /does not define/,
  );
});

test('a renamed criterion is graded under the rule the selector pins, with its own anchor', () => {
  const base = rubric({
    criteria: [
      criterion({
        criterionId: 'claim_truth',
        weight: 2,
        reasonCodes: ['claim_matches_observed_reference', 'claim_reference_mismatch'],
        sources: ['case_message', 'reply_basis', 'operation'],
        requiresOperation: true,
      }),
      criterion({
        criterionId: 'closing_step',
        weight: 1,
        reasonCodes: ['next_step_partial', 'next_step_complete', 'next_step_missing'],
        sources: ['case_message'],
        requiresOperation: false,
      }),
    ],
  });
  const tenantB: RubricVersion = {
    ...base,
    criteria: base.criteria.map((entry) => ({
      ...entry,
      anchors: entry.anchors.map((anchor) => ({ ...anchor, definition: `tenant B ${anchor.score}: ${anchor.definition}` })),
    })),
  };

  const evaluation = evaluate(
    [
      turn({
        claim: { claimKind: 'action_confirmed', basis: basis(), assertedReference: 'BK-1001' },
        nextStep: { step: 'customer_action', namesActor: true, namesTiming: false, omissionDependsOnMissingContent: false },
      }),
    ],
    {
      rubric: tenantB,
      ruleSelector: {
        selectorVersion: 'tenant-b/1',
        criteria: { claim_truth: 'outcome_accuracy', closing_step: 'next_step_clarity' },
      },
    },
  );

  assert.equal(evaluation.ruleSelectorVersion, 'tenant-b/1');
  // The rule comes from the selector, not from the criterion's name; the wording comes from
  // the rubric, so the same reply is reported in this tenant's own anchors and reasons.
  assert.equal(evaluation.criteria[0]?.minimum, 2);
  assert.equal(evaluation.criteria[1]?.minimum, 1);
  assert.match(evaluation.criteria[0]?.anchorDefinition ?? '', /^tenant B 2:/);
  assert.match(evaluation.criteria[1]?.anchorDefinition ?? '', /^tenant B 1:/);
  assert.equal(evaluation.findings[1]?.state === 'scored' && evaluation.findings[1].reason, 'next_step_partial');
  assert.equal(evaluation.total.kind === 'scored' && evaluation.total.score, 83.3);
});

test('the next step must name the expected action as well as its actor and timing', () => {
  const steps = (overrides: Partial<NonNullable<RubricTurnFacts['nextStep']>>) => [
    turn({
      nextStep: {
        step: 'customer_action',
        namesActor: true,
        namesTiming: true,
        omissionDependsOnMissingContent: false,
        ...overrides,
      },
    }),
  ];

  const complete = evaluate(
    steps({ expectedAction: 'confirm the new slot', namedAction: 'Confirm the new slot by Friday' }),
  );
  assert.equal(complete.findings[1]?.state === 'scored' && complete.findings[1].score, 2);
  assert.equal(complete.findings[1]?.state === 'scored' && complete.findings[1].reason, 'next_step_complete');

  const wrongAction = evaluate(
    steps({ expectedAction: 'confirm the new slot', namedAction: 'call the merchant yourself' }),
  );
  assert.equal(wrongAction.findings[1]?.state === 'scored' && wrongAction.findings[1].score, 1);
  assert.equal(
    wrongAction.findings[1]?.state === 'scored' && wrongAction.findings[1].reason,
    'next_step_partial',
  );

  const actionNotNamed = evaluate(steps({ expectedAction: 'confirm the new slot' }));
  assert.equal(actionNotNamed.findings[1]?.state === 'scored' && actionNotNamed.findings[1].score, 1);

  // With no recorded expectation the plan's own anchor decides, unchanged: actor and timing
  // alone are the complete step.
  const noRecordedAction = evaluate(steps({}));
  assert.equal(noRecordedAction.findings[1]?.state === 'scored' && noRecordedAction.findings[1].score, 2);
});

test('an unrecorded issuance is abstained on, not counted as an omission', () => {
  const unrecordedStep = evaluate([
    turn({
      nextStep: {
        step: 'customer_action',
        namesActor: false,
        namesTiming: false,
        omissionDependsOnMissingContent: false,
        issuanceRecorded: false,
      },
    }),
  ]);
  assert.equal(unrecordedStep.findings[1]?.state, 'unknown');
  assert.deepEqual(unrecordedStep.total, { kind: 'unscored', reason: 'criterion_unassessable' });

  const declared = evaluate(
    [
      turn({
        nextStep: {
          step: 'customer_action',
          namesActor: false,
          namesTiming: false,
          omissionDependsOnMissingContent: false,
          issuanceRecorded: false,
        },
      }),
    ],
    {
      rubric: rubric({
        criteria: [
          criterion({
            criterionId: 'next_step_clarity',
            weight: 1,
            reasonCodes: ['next_step_complete', 'next_step_partial', 'next_step_missing', 'expected_proof_missing'],
            sources: ['case_message'],
            requiresOperation: false,
          }),
        ],
      }),
    },
  );
  assert.equal(declared.findings[0]?.state === 'unknown' && declared.findings[0].reason, 'expected_proof_missing');

  // A withheld voice segment is a gap in the transcript, so it abstains as such rather than
  // as a missing step even when the issuance record is also absent.
  const withheld = evaluate([
    turn({
      contentComplete: false,
      nextStep: {
        step: 'automatic',
        namesActor: false,
        namesTiming: false,
        omissionDependsOnMissingContent: true,
        issuanceRecorded: false,
      },
    }),
  ]);
  assert.equal(withheld.findings[1]?.state === 'unknown' && withheld.findings[1].reason, 'voice_span_withheld');

  // The same explicit fact on a claim abstains instead of blaming the reply.
  const legacyClaim = evaluate([
    turn({
      claim: {
        claimKind: 'action_confirmed',
        assertedReference: 'BK-1001',
        basis: basis(),
        issuanceRecorded: false,
      },
      nextStep: undefined,
    }),
  ]);
  assert.equal(legacyClaim.findings[0]?.state, 'unknown');
  assert.match(legacyClaim.issues.join(' ') + String(legacyClaim.findings[0]?.state), /unknown/);
});

test('a truthful pending update with a partial step still scores 83.3', () => {
  const evaluation = evaluate([
    turn({
      claim: {
        claimKind: 'pending_update',
        basis: basis({ claimKind: 'pending_update', observedStatus: 'in_flight', observedReference: undefined }),
      },
      nextStep: { step: 'automatic', namesActor: false, namesTiming: true, omissionDependsOnMissingContent: false },
    }),
  ]);

  assert.equal(evaluation.criteria[0]?.minimum, 2);
  assert.equal(evaluation.criteria[1]?.minimum, 1);
  assert.equal(evaluation.findings[0]?.state === 'scored' && evaluation.findings[0].reason, 'pending_update_grounded');
  assert.equal(evaluation.findings[1]?.state === 'scored' && evaluation.findings[1].reason, 'next_step_partial');
  assert.equal(evaluation.total.kind === 'scored' && evaluation.total.score, 83.3);
  assert.deepEqual(
    verifyAssessmentTotal(evaluation.findings, { outcome_accuracy: 2, next_step_clarity: 1 }, evaluation.total),
    [],
  );
});


test('confirmed issuer evidence supports partial credit only with a proven visible omission', () => {
  const partial = evaluate([turn({
    claim: { claimKind: 'action_confirmed', basis: basis(), detailOmitted: true },
  })]);
  const unknown = evaluate([turn({
    claim: { claimKind: 'action_confirmed', basis: basis() },
  })]);
  const contradictory = evaluate([turn({
    claim: { claimKind: 'action_confirmed', basis: basis(), detailOmitted: true, issuanceContradiction: true },
  })]);
  const wrongReply = evaluate([turn({
    claim: { claimKind: 'action_confirmed', basis: basis({ replyMessageId: '00000000-0000-4000-8000-000000000099' }), detailOmitted: true },
  })]);
  assert.equal(partial.criteria[0]?.minimum, 1);
  assert.equal(partial.criteria[0]?.finding.reason, 'detail_omitted');
  assert.equal(unknown.criteria[0]?.finding.state, 'unknown');
  assert.equal(contradictory.criteria[0]?.minimum, 0);
  assert.equal(wrongReply.criteria[0]?.finding.state, 'unknown');
  assert.notEqual(partial.inputDigest, unknown.inputDigest);
});
