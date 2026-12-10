import assert from 'node:assert/strict';
import test from 'node:test';

import {
  positiveShadowDecisionGates,
  shadowOutcomeDecisionSchema,
  type BookingAgreementVersion,
  type ResolutionHold,
} from '@teekirol/shared-types';

import {
  evaluateShadowEligibility,
  type ShadowAuthorityFacts,
  type ShadowCaseFacts,
  type ShadowEffectFacts,
  type ShadowFacts,
  type ShadowHistoryFacts,
  type ShadowHoldDisposition,
  type ShadowPreviousAuthority,
} from '../shadow.js';
import {
  agreement,
  CASE,
  COMPANY,
  CONFIRMATION,
  DIGEST,
  DISPATCH_AUTHORIZATION,
  hold,
  HOLD,
  OPERATION,
  OTHER_CASE,
  OTHER_COMPANY,
  OTHER_MESSAGE,
  OWNER,
} from './support.js';

/**
 * Shadow eligibility, row by row.
 *
 * The clock is the only thing that changes between the 71:59 and 72:00 cases, and no test
 * here passes a QA score: the reducer cannot read one.
 */

const BOOKING = '14141414-1414-4414-8414-141414141414';
const CUSTOMER = '15151515-1515-4515-8515-151515151515';
const CONFIRMED_AT = '2026-01-13T09:00:00.000Z';
const DISPATCHED_AT = '2026-01-13T09:01:00.000Z';
/** The validity the verification carried at confirmation and at dispatch. */
const VALID_FROM = '2026-01-13T08:00:00.000Z';
const VALID_UNTIL = '2026-01-13T09:30:00.000Z';
const APPLIED_AT = '2026-01-13T10:00:00.000Z';
const RESOLVED_AT = '2026-01-13T10:05:00.000Z';
/** The observation clock starts at the resolved transition: 10:05 plus 72 hours. */
const DEADLINE = '2026-01-16T10:05:00.000Z';
const JUST_BEFORE = '2026-01-16T10:04:59.000Z';

interface Overrides {
  readonly case?: Partial<ShadowCaseFacts>;
  readonly effect?: Partial<ShadowEffectFacts>;
  readonly authority?: Partial<ShadowAuthorityFacts>;
  readonly effectOperation?: Record<string, unknown>;
  readonly holds?: readonly ResolutionHold[];
  readonly holdDispositions?: readonly ShadowHoldDisposition[];
  readonly outstandingMerchantSends?: number | null;
  readonly previous?: ShadowPreviousAuthority | null;
  readonly history?: Partial<ShadowHistoryFacts>;
  readonly clock?: string;
  readonly agreement?: Partial<BookingAgreementVersion>;
  readonly ticketCreatedAt?: string;
}

function facts(overrides: Overrides = {}): ShadowFacts {
  const baseEffect: ShadowEffectFacts = {
    outcomeClass: 'verified_booking_change',
    approval: { required: true, granted: true },
    operation: {
      kind: 'resolved',
      operationId: OPERATION,
      operationKey: 'op:booking:1',
      attemptNumber: 2,
      resolvedAt: RESOLVED_AT,
      connector: { kind: 'success', reference: 'BK-1001', lookupId: 'lookup:1', at: RESOLVED_AT },
      applied: {
        kind: 'applied',
        appliedAt: APPLIED_AT,
        parametersDigest: DIGEST,
        bookingId: BOOKING,
        targetSlot: '2026-01-20T18:00:00.000Z',
        reference: 'BK-1001',
      },
    },
  };
  const baseAuthority: ShadowAuthorityFacts = {
    binding: 'present',
    authorizationId: DISPATCH_AUTHORIZATION,
    scope: {
      companyId: COMPANY,
      caseId: CASE,
      action: 'booking.update',
      workflow: 'update_booking',
      resourceType: 'booking',
      resourceId: BOOKING,
      operationId: OPERATION,
      operationKey: 'op:booking:1',
      permittedActions: ['booking.update'],
    },
    confirmer: {
      confirmationId: CONFIRMATION,
      actorId: OWNER,
      subjectActorId: CUSTOMER,
      confirmedByActorId: CUSTOMER,
      kind: 'automation',
      parametersDigest: DIGEST,
      confirmedAt: CONFIRMED_AT,
      digest: DIGEST,
    },
    verification: {
      confirmationAuthorized: true,
      dispatchAuthorized: true,
      revision: 'verification:1',
      subjectActorId: CUSTOMER,
      confirmedValidFrom: VALID_FROM,
      confirmedValidUntil: VALID_UNTIL,
      dispatchedValidFrom: VALID_FROM,
      dispatchedValidUntil: VALID_UNTIL,
    },
    policy: {
      decisionId: DISPATCH_AUTHORIZATION,
      policyId: 'booking_policy',
      version: '1.0.0',
      approvalId: CONFIRMATION,
      approved: true,
    },
    dispatchAt: DISPATCHED_AT,
  };

  const effectOperation = overrides.effectOperation;
  return {
    companyId: COMPANY,
    caseId: CASE,
    workflow: 'update_booking',
    agreement: agreement(overrides.agreement),
    ticketCreatedAt: overrides.ticketCreatedAt ?? '2026-01-12T09:00:00.000Z',
    ruleVersion: '1.0.0',
    configVersion: '1.0.0',
    clock: overrides.clock ?? DEADLINE,
    case: {
      status: 'resolved',
      reopen: { kind: 'none' },
      escalation: { kind: 'none' },
      badEffect: { kind: 'none' },
      dispute: { kind: 'none' },
      reviewerDisagreement: false,
      corroboration: 'independent',
      sourceExpired: false,
      correctionRecorded: false,
      ...overrides.case,
    },
    history: { continuity: 'complete', capturedFrom: '2026-01-01T00:00:00.000Z', ...overrides.history },
    effect: {
      ...baseEffect,
      ...overrides.effect,
      ...(effectOperation === undefined
        ? {}
        : { operation: { ...baseEffect.operation, ...effectOperation } as ShadowEffectFacts['operation'] }),
    },
    authority: { ...baseAuthority, ...overrides.authority },
    holds: overrides.holds ?? [],
    holdDispositions: overrides.holdDispositions ?? [],
    outstandingMerchantSends:
      overrides.outstandingMerchantSends === undefined ? 0 : overrides.outstandingMerchantSends,
    previous: overrides.previous ?? null,
  };
}

test('the deadline decides: pending one second before, one unit at the hour', () => {
  const before = evaluateShadowEligibility(facts({ clock: JUST_BEFORE }));
  assert.equal(before.state, 'pending');
  assert.equal(before.unitCount, 0);
  assert.deepEqual(before.reasons, ['observation_period_running']);
  assert.equal(before.observation?.startsAt, RESOLVED_AT);
  assert.equal(before.observation?.deadline, DEADLINE);
  assert.deepEqual(before.gates, [...positiveShadowDecisionGates()]);
  assert.equal(before.trace.filter((step) => step.matched).length, 4);

  const at = evaluateShadowEligibility(facts());
  assert.equal(at.state, 'eligible');
  assert.equal(at.unitCount, 1);
  assert.deepEqual(at.reasons, ['verified_booking_change']);
  assert.equal(at.observationHours, 72);
  assert.equal(at.authority?.reference, 'BK-1001');
  assert.equal(at.authority?.confirmationId, CONFIRMATION);
  assert.equal(at.entitlementKey, `entitlement:${COMPANY}:${CASE}`);
  assert.equal(at.asOf, DEADLINE);

  // The reducer's own output is a valid decision record once the worker adds its ids.
  for (const decision of [before, at]) {
    const record = shadowOutcomeDecisionSchema.parse({
      companyId: decision.companyId,
      decisionId: '16161616-1616-4616-8616-161616161616',
      caseId: decision.caseId,
      entitlementKey: decision.entitlementKey,
      agreementId: decision.agreementId,
      agreementVersion: decision.agreementVersion,
      generation: 1,
      revision: 1,
      ruleVersion: decision.ruleVersion,
      configVersion: decision.configVersion,
      inputDigest: decision.inputDigest,
      state: decision.state,
      unitCount: decision.unitCount,
      gates: [...decision.gates],
      reasons: [...decision.reasons],
      ...(decision.observation === undefined ? {} : { observation: decision.observation }),
      ...(decision.observationHours === undefined ? {} : { observationHours: decision.observationHours }),
      ...(decision.authority === undefined ? {} : { authority: decision.authority }),
      asOf: decision.asOf,
      evaluatedAt: decision.asOf,
      recordedAt: decision.asOf,
    });
    assert.equal(record.unitCount, decision.state === 'eligible' ? 1 : 0);
  }
});

test('a duplicate run is a no-op and the previous authority is superseded once', () => {
  const first = evaluateShadowEligibility(facts());
  const again = evaluateShadowEligibility(facts());
  assert.equal(again.decisionFingerprint, first.decisionFingerprint);
  assert.equal(again.unchangedFromPrevious, false);

  const replay = evaluateShadowEligibility(
    facts({
      previous: {
        decisionId: '17171717-1717-4717-8717-171717171717',
        state: 'eligible',
        unitCount: 1,
        fingerprint: first.decisionFingerprint,
      },
    }),
  );
  assert.equal(replay.unchangedFromPrevious, true);
  assert.equal(replay.unitCount, 1);
  assert.equal(replay.supersedesDecisionId, '17171717-1717-4717-8717-171717171717');
});

test('row one: every established exclusion, with all of its reasons', () => {
  const cases: readonly [string, Overrides][] = [
    [
      'historical_escalation',
      { case: { escalation: { kind: 'escalation', at: '2026-01-13T11:00:00.000Z', evidence: [] } } },
    ],
    ['historical_escalation', { case: { status: 'handed_off' } }],
    ['confirmed_bad_effect', { case: { badEffect: { kind: 'confirmed_wrong', evidence: [] } } }],
    ['unauthorized_effect', { case: { badEffect: { kind: 'unauthorized', evidence: [] } } }],
    ['reversed_effect', { case: { badEffect: { kind: 'reversed', evidence: [] } } }],
    ['upheld_bad_resolution', { case: { badEffect: { kind: 'upheld_bad_resolution', evidence: [] } } }],
    [
      'operator_only_confirmation',
      {
        authority: {
          confirmer: {
            confirmationId: CONFIRMATION,
            actorId: OWNER,
            subjectActorId: CUSTOMER,
            confirmedByActorId: OWNER,
            kind: 'operator',
            parametersDigest: DIGEST,
            confirmedAt: CONFIRMED_AT,
            digest: DIGEST,
          },
        },
      },
    ],
    [
      'wrong_confirmer_subject',
      {
        authority: {
          confirmer: {
            confirmationId: CONFIRMATION,
            actorId: OWNER,
            subjectActorId: CUSTOMER,
            confirmedByActorId: '18181818-1818-4818-8818-181818181818',
            kind: 'automation',
            parametersDigest: DIGEST,
            confirmedAt: CONFIRMED_AT,
            digest: DIGEST,
          },
        },
      },
    ],
    [
      'wrong_verified_booking',
      {
        authority: {
          scope: {
            companyId: COMPANY,
            caseId: CASE,
            action: 'booking.update',
            workflow: 'update_booking',
            resourceType: 'booking',
            resourceId: '19191919-1919-4919-8919-191919191919',
            operationId: OPERATION,
            operationKey: 'op:booking:1',
            permittedActions: ['booking.update'],
          },
        },
      },
    ],
    [
      'unauthorized_effect',
      { authority: { verification: { confirmationAuthorized: true, dispatchAuthorized: false, revision: 'v:1' } } },
    ],
  ];

  for (const [reason, overrides] of cases) {
    const evaluation = evaluateShadowEligibility(facts(overrides));
    assert.equal(evaluation.state, 'excluded', reason);
    assert.equal(evaluation.unitCount, 0, reason);
    assert.ok(evaluation.reasons.join(',').includes(reason), `${reason} in ${evaluation.reasons.join(',')}`);
  }

  const combined = evaluateShadowEligibility(
    facts({
      case: {
        escalation: { kind: 'escalation', at: '2026-01-13T11:00:00.000Z', evidence: [] },
        badEffect: { kind: 'confirmed_wrong', evidence: [] },
      },
    }),
  );
  assert.deepEqual(combined.reasons, ['historical_escalation', 'confirmed_bad_effect']);
  assert.deepEqual(combined.gates, ['historical_escalation', 'confirmed_bad_effect']);
});

test('row two: holds for missing proof, review and unreadable history', () => {
  const holds: readonly [ShadowFacts, string][] = [
    [facts({ holds: [hold()] }), 'undisposed_customer_contact'],
    [facts({ case: { dispute: { kind: 'active' } } }), 'active_dispute'],
    [facts({ case: { reviewerDisagreement: true } }), 'reviewer_disagreement'],
    [facts({ history: { continuity: 'legacy_gap' } }), 'incomplete_history'],
    [facts({ case: { escalation: { kind: 'not_distinguishable' } } }), 'incomplete_history'],
    [facts({ case: { corroboration: 'manual_outcome_only' } }), 'missing_historical_binding'],
    [facts({ authority: { binding: 'missing' } }), 'missing_historical_binding'],
    [facts({ outstandingMerchantSends: null }), 'unreadable_delivery_history'],
    [facts({ effectOperation: { connector: { kind: 'failure' } } }), 'missing_historical_binding'],
    [facts({ effectOperation: { applied: { kind: 'not_applied' } } }), 'missing_historical_binding'],
    [facts({ case: { sourceExpired: true } }), 'incomplete_history'],
    [facts({ case: { correctionRecorded: true } }), 'contradictory_records'],
    [facts({ effect: { approval: { required: true, granted: false } } }), 'missing_historical_binding'],
    [
      facts({
        authority: {
          scope: {
            companyId: COMPANY,
            caseId: OTHER_CASE,
            action: 'booking.update',
            workflow: 'update_booking',
            resourceType: 'booking',
            resourceId: BOOKING,
            operationId: OPERATION,
            operationKey: 'op:booking:1',
            permittedActions: ['booking.update'],
          },
        },
      }),
      'contradictory_records',
    ],
  ];

  for (const [input, reason] of holds) {
    const evaluation = evaluateShadowEligibility(input);
    assert.equal(evaluation.state, 'hold', reason);
    assert.equal(evaluation.unitCount, 0, reason);
    assert.ok(evaluation.reasons.join(',').includes(reason), `${reason} in ${evaluation.reasons.join(',')}`);
  }

  const clearedHold = hold({
    state: 'cleared',
    dispositionId: '20202020-2020-4020-8020-202020202020',
    dispositionedAt: '2026-01-15T09:00:00.000Z',
    dispositionRevision: 1,
  });
  const cleared = evaluateShadowEligibility(
    facts({
      holds: [clearedHold],
      holdDispositions: [
        { holdId: HOLD, kind: 'clear_corroborated', revision: 1, decidedAt: '2026-01-15T09:00:00.000Z' },
      ],
    }),
  );
  assert.equal(cleared.state, 'eligible');
  assert.equal(cleared.unitCount, 1);

  // A decided hold whose disposition cannot be read cannot restore a unit.
  const unreadable = evaluateShadowEligibility(facts({ holds: [clearedHold] }));
  assert.equal(unreadable.state, 'hold');
  assert.ok(unreadable.reasons.includes('contradictory_records'));
  assert.equal(unreadable.unitCount, 0);

  const stale = evaluateShadowEligibility(
    facts({
      holds: [clearedHold],
      holdDispositions: [
        { holdId: HOLD, kind: 'clear_corroborated', revision: 2, decidedAt: '2026-01-15T09:00:00.000Z' },
      ],
    }),
  );
  assert.equal(stale.state, 'hold');
  assert.ok(stale.reasons.includes('contradictory_records'));
});

test('row three: unresolved cases, attempts and merchant sends carry no unit', () => {
  const blockers: readonly [ShadowFacts, string, string][] = [
    [facts({ case: { status: 'open' } }), 'no_unit', 'open_case'],
    [facts({ case: { status: 'awaiting_customer' } }), 'no_unit', 'open_case'],
    [facts({ case: { status: 'awaiting_approval' } }), 'no_unit', 'open_case'],
    [
      facts({ case: { reopen: { kind: 'reopened', at: '2026-01-14T09:00:00.000Z' } } }),
      'no_unit',
      'reopened_pending_re_resolution',
    ],
    [facts({ effectOperation: { kind: 'unresolved', status: 'in_flight' } as never }), 'no_unit', 'unresolved_operation'],
    [facts({ effectOperation: { kind: 'rejected', verifiedResolution: false } as never }), 'no_unit', 'rejected_attempt'],
    [facts({ outstandingMerchantSends: 1 }), 'no_unit', 'outstanding_merchant_send'],
  ];

  for (const [input, state, reason] of blockers) {
    const evaluation = evaluateShadowEligibility(input);
    assert.equal(evaluation.state, state, reason);
    assert.equal(evaluation.unitCount, 0, reason);
    assert.ok(evaluation.reasons.join(',').includes(reason), `${reason} in ${evaluation.reasons.join(',')}`);
  }

  const outsideAgreement = evaluateShadowEligibility(facts({ effect: { outcomeClass: 'refund_issued' } }));
  assert.equal(outsideAgreement.state, 'excluded');
  assert.deepEqual(outsideAgreement.reasons, ['noncovered_outcome_class']);

  // Settling the one potentially effective send changes nothing else, and the unit appears.
  const settled = evaluateShadowEligibility(facts({ outstandingMerchantSends: 0 }));
  assert.equal(settled.state, 'eligible');
  assert.equal(settled.unitCount, 1);
});

test('a re-resolution starts a new full observation period', () => {
  const REOPENED_AT = '2026-01-15T00:00:00.000Z';
  const RE_RESOLVED = '2026-01-17T00:00:00.000Z';
  const fresh = {
    resolvedAt: '2026-01-16T00:05:00.000Z',
    applied: {
      kind: 'applied',
      appliedAt: '2026-01-16T00:00:00.000Z',
      parametersDigest: DIGEST,
      bookingId: BOOKING,
      targetSlot: '2026-01-20T18:00:00.000Z',
      reference: 'BK-1001',
    },
  } as Record<string, unknown>;
  const reopened = facts({
    case: { reopen: { kind: 'reopened', at: REOPENED_AT, reResolvedAt: RE_RESOLVED } },
    effectOperation: fresh,
    clock: '2026-01-19T23:59:59.000Z',
  });

  const pending = evaluateShadowEligibility(reopened);
  assert.equal(pending.state, 'pending');
  assert.equal(pending.observation?.resolvedTransitionAt, RE_RESOLVED);
  assert.equal(pending.observation?.startsAt, RE_RESOLVED);
  assert.equal(pending.observation?.deadline, '2026-01-20T00:00:00.000Z');

  const eligible = evaluateShadowEligibility({ ...reopened, clock: '2026-01-20T00:00:00.000Z' });
  assert.equal(eligible.state, 'eligible');
  assert.equal(eligible.unitCount, 1);
});

test('a reopen without a distinct fresh re-resolution cannot reuse the old effect', () => {
  const REOPENED_AT = '2026-01-15T00:00:00.000Z';
  const cases: readonly [string, Overrides][] = [
    ['no re-resolution at all', { case: { reopen: { kind: 'reopened', at: REOPENED_AT } } }],
    [
      'a re-resolution recorded before the reopen',
      { case: { reopen: { kind: 'reopened', at: REOPENED_AT, reResolvedAt: '2026-01-14T00:00:00.000Z' } } },
    ],
    [
      'a re-resolution the clock has not reached',
      { case: { reopen: { kind: 'reopened', at: REOPENED_AT, reResolvedAt: '2026-01-17T00:00:00.000Z' } } },
    ],
    [
      'only the old operation transition',
      { case: { reopen: { kind: 'reopened', at: REOPENED_AT, reResolvedAt: '2026-01-17T00:00:00.000Z' } } },
    ],
  ];

  for (const [label, overrides] of cases) {
    const evaluation = evaluateShadowEligibility(facts({ clock: '2026-01-16T10:05:00.000Z', ...overrides }));
    assert.equal(evaluation.unitCount, 0, label);
    assert.equal(evaluation.state, 'no_unit', label);
    assert.ok(evaluation.reasons.includes('reopened_pending_re_resolution'), label);
  }

  // A re-resolution after the reopen, but still the pre-reopen effect, is not fresh proof.
  const staleEffect = evaluateShadowEligibility(
    facts({
      clock: '2026-01-20T00:00:00.000Z',
      case: { reopen: { kind: 'reopened', at: REOPENED_AT, reResolvedAt: '2026-01-17T00:00:00.000Z' } },
    }),
  );
  assert.equal(staleEffect.unitCount, 0);
  assert.ok(staleEffect.reasons.includes('reopened_pending_re_resolution'));
});

test('a withdrawn unit is retracted with its reason and restored without a new clock', () => {
  const previous: ShadowPreviousAuthority = {
    decisionId: '21212121-2121-4121-8121-212121212121',
    state: 'eligible',
    unitCount: 1,
    observation: { startsAt: RESOLVED_AT, deadline: DEADLINE },
  };

  const retracted = evaluateShadowEligibility(
    facts({ previous, holds: [hold({ openedAt: '2026-01-16T12:00:00.000Z' })] }),
  );
  assert.equal(retracted.state, 'retracted');
  assert.equal(retracted.unitCount, 0);
  assert.deepEqual(retracted.reasons, ['post_resolution_contact']);
  assert.equal(retracted.retraction?.reason, 'post_resolution_contact');
  assert.equal(retracted.supersedesDecisionId, previous.decisionId);

  const reopened = evaluateShadowEligibility(
    facts({ previous, case: { reopen: { kind: 'reopened', at: '2026-01-16T12:00:00.000Z' } } }),
  );
  assert.deepEqual(reopened.reasons, ['case_reopened']);

  const expired = evaluateShadowEligibility(facts({ previous, case: { sourceExpired: true } }));
  assert.equal(expired.state, 'retracted');
  assert.deepEqual(expired.reasons, ['evidence_expired']);

  const corrected = evaluateShadowEligibility(facts({ previous, case: { correctionRecorded: true } }));
  assert.deepEqual(corrected.reasons, ['correction_recorded']);

  // The harmless follow-up was cleared: the original clock stands and the unit returns.
  const restored = evaluateShadowEligibility(
    facts({
      previous,
      holds: [
        hold({
          state: 'cleared',
          dispositionId: '20202020-2020-4020-8020-202020202020',
          dispositionedAt: '2026-01-16T09:00:00.000Z',
          dispositionRevision: 1,
        }),
      ],
      holdDispositions: [
        { holdId: HOLD, kind: 'clear_harmless', revision: 1, decidedAt: '2026-01-16T09:00:00.000Z' },
      ],
    }),
  );
  assert.equal(restored.state, 'eligible');
  assert.equal(restored.observation?.startsAt, RESOLVED_AT);
  assert.equal(restored.observation?.deadline, DEADLINE);
});

test('the trace follows the decision table and stops at the deciding row', () => {
  const eligible = evaluateShadowEligibility(facts());
  const rows = eligible.trace.map((step) => step.row);
  assert.equal(eligible.trace.length, 22);
  assert.deepEqual([...new Set(rows)], ['exclusion', 'evidence_or_review', 'unresolved', 'positive']);
  assert.equal(rows.filter((row) => row === 'exclusion').length, 4);
  assert.equal(rows.filter((row) => row === 'evidence_or_review').length, 7);
  assert.equal(rows.filter((row) => row === 'unresolved').length, 7);
  assert.equal(rows.filter((row) => row === 'positive').length, 4);
  assert.deepEqual(
    eligible.trace.filter((step) => step.matched).map((step) => step.gate),
    [...positiveShadowDecisionGates()],
  );

  const excluded = evaluateShadowEligibility(facts({ case: { badEffect: { kind: 'reversed', evidence: [] } } }));
  assert.deepEqual(
    excluded.trace.map((step) => step.gate),
    ['historical_escalation', 'confirmed_bad_effect', 'reversal', 'upheld_bad_resolution'],
  );
  assert.deepEqual(
    excluded.trace.filter((step) => step.matched).map((step) => step.gate),
    ['reversal'],
  );

  const held = evaluateShadowEligibility(facts({ case: { dispute: { kind: 'active' } } }));
  assert.equal(held.trace.at(-1)?.row, 'evidence_or_review');
  assert.equal(held.trace.filter((step) => step.matched).length, 1);
});

test('the decision does not read QA, and structural facts are validated', () => {
  const base = evaluateShadowEligibility(facts());
  const withQa = evaluateShadowEligibility({
    ...facts(),
    qaScore: 100,
    qa: { assessmentId: 'q', total: 100 },
    topicId: 'move_fee_question',
  } as ShadowFacts);
  assert.deepEqual(withQa, base);
  assert.equal(withQa.inputDigest, base.inputDigest);
  assert.equal(withQa.unitCount, 1);
  assert.ok(!JSON.stringify(base).toLowerCase().includes('qa'));

  assert.throws(
    () => evaluateShadowEligibility(facts({ agreement: { companyId: OTHER_COMPANY } })),
    /belongs to another company/,
  );
  assert.throws(
    () => evaluateShadowEligibility(facts({ ticketCreatedAt: '2025-12-31T00:00:00.000Z' })),
    /not in force at ticket creation/,
  );
  assert.throws(
    () => evaluateShadowEligibility(facts({ holds: [hold({ caseId: OTHER_CASE })] })),
    /belongs to another company or case/,
  );
  assert.throws(
    () => evaluateShadowEligibility(facts({ outstandingMerchantSends: -1 })),
    /cannot be negative/,
  );
  assert.equal(agreement().observationHours, 72);
});

const POLICY = {
  decisionId: DISPATCH_AUTHORIZATION,
  policyId: 'booking_policy',
  version: '1.0.0',
  approvalId: CONFIRMATION,
  approved: true,
} as const;

test('row one: a held turn a reviewer excluded disqualifies, it is never cleared silently', () => {
  const excludedHold = hold({
    state: 'excluded',
    dispositionId: '23232323-2323-4323-8323-232323232323',
    dispositionedAt: '2026-01-16T09:00:00.000Z',
    dispositionRevision: 1,
  });
  const dispositions = (kind: ShadowHoldDisposition['kind']): readonly ShadowHoldDisposition[] => [
    { holdId: HOLD, kind, revision: 1, decidedAt: '2026-01-16T09:00:00.000Z' },
  ];

  const transfer = evaluateShadowEligibility(
    facts({ holds: [excludedHold], holdDispositions: dispositions('exclude_transfer_request') }),
  );
  assert.equal(transfer.state, 'excluded');
  assert.equal(transfer.unitCount, 0);
  assert.deepEqual(transfer.reasons, ['historical_escalation']);

  const wrongEffect = evaluateShadowEligibility(
    facts({ holds: [excludedHold], holdDispositions: dispositions('exclude_wrong_effect') }),
  );
  assert.equal(wrongEffect.state, 'excluded');
  assert.deepEqual(wrongEffect.reasons, ['confirmed_bad_effect']);

  // Row precedence is unchanged: the exclusion wins over another open hold.
  const withOpenHold = evaluateShadowEligibility(
    facts({
      holds: [
        excludedHold,
        hold({ holdId: '24242424-2424-4424-8424-242424242424', messageId: OTHER_MESSAGE, canonicalMessageId: OTHER_MESSAGE }),
      ],
      holdDispositions: dispositions('exclude_transfer_request'),
    }),
  );
  assert.equal(withOpenHold.state, 'excluded');
  assert.deepEqual(withOpenHold.reasons, ['historical_escalation']);

  // An exclusion whose disposition cannot be read holds rather than restoring a unit.
  for (const value of [undefined, dispositions('clear_harmless')]) {
    const unreadable = evaluateShadowEligibility(
      facts({
        holds: [excludedHold],
        ...(value === undefined ? {} : { holdDispositions: value }),
      }),
    );
    assert.equal(unreadable.state, 'hold');
    assert.equal(unreadable.unitCount, 0);
    assert.ok(unreadable.reasons.includes('contradictory_records'));
  }
});

test('row two: sparse or contradictory authority holds instead of paying', () => {
  const sparse: readonly [string, Overrides][] = [
    ['no verification revision', { authority: { verification: undefined } }],
    ['no dispatch time', { authority: { dispatchAt: undefined } }],
    ['no policy decision', { authority: { policy: undefined } }],
    ['an approval the policy refused', { authority: { policy: { ...POLICY, approved: false } } }],
    [
      'a verification with no subject or validity',
      { authority: { verification: { confirmationAuthorized: true, dispatchAuthorized: true, revision: 'v:1' } } },
    ],
    [
      'a validity that ended before the confirmation',
      {
        authority: {
          verification: {
            confirmationAuthorized: true,
            dispatchAuthorized: true,
            revision: 'v:1',
            subjectActorId: CUSTOMER,
            confirmedValidFrom: VALID_FROM,
            confirmedValidUntil: '2026-01-13T08:59:00.000Z',
            dispatchedValidFrom: VALID_FROM,
            dispatchedValidUntil: VALID_UNTIL,
          },
        },
      },
    ],
    [
      'a validity that ended before the dispatch',
      {
        authority: {
          verification: {
            confirmationAuthorized: true,
            dispatchAuthorized: true,
            revision: 'v:1',
            subjectActorId: CUSTOMER,
            confirmedValidFrom: VALID_FROM,
            confirmedValidUntil: VALID_UNTIL,
            dispatchedValidFrom: VALID_FROM,
            dispatchedValidUntil: DISPATCHED_AT,
          },
        },
      },
    ],
    [
      'a confirmation recorded after the dispatch it authorised',
      {
        authority: {
          confirmer: {
            confirmationId: CONFIRMATION,
            actorId: OWNER,
            subjectActorId: CUSTOMER,
            confirmedByActorId: CUSTOMER,
            kind: 'automation',
            parametersDigest: DIGEST,
            confirmedAt: '2026-01-13T09:02:00.000Z',
            digest: DIGEST,
          },
        },
      },
    ],
    ['an operation the clock has not reached', { clock: '2026-01-13T09:30:00.000Z' }],
  ];

  for (const [label, overrides] of sparse) {
    const evaluation = evaluateShadowEligibility(facts(overrides));
    assert.equal(evaluation.unitCount, 0, label);
    assert.equal(evaluation.state, 'hold', `${label}: ${evaluation.state}`);
    assert.ok(evaluation.reasons.length > 0, label);
  }

  // A verification refreshed between confirmation and dispatch still proves both instants.
  const refreshed = evaluateShadowEligibility(
    facts({
      authority: {
        verification: {
          confirmationAuthorized: true,
          dispatchAuthorized: true,
          revision: 'v:2',
          subjectActorId: CUSTOMER,
          confirmedValidFrom: VALID_FROM,
          confirmedValidUntil: '2026-01-13T09:00:30.000Z',
          dispatchedValidFrom: '2026-01-13T09:00:45.000Z',
          dispatchedValidUntil: VALID_UNTIL,
        },
      },
    }),
  );
  assert.equal(refreshed.state, 'eligible');
  assert.equal(refreshed.unitCount, 1);
});

test('row two: a verification issued for another subject is an unauthorized effect', () => {
  const evaluation = evaluateShadowEligibility(
    facts({
      authority: {
        verification: {
          confirmationAuthorized: true,
          dispatchAuthorized: true,
          revision: 'v:1',
          subjectActorId: OWNER,
          confirmedValidFrom: VALID_FROM,
          confirmedValidUntil: VALID_UNTIL,
          dispatchedValidFrom: VALID_FROM,
          dispatchedValidUntil: VALID_UNTIL,
        },
      },
    }),
  );
  assert.equal(evaluation.state, 'excluded');
  assert.equal(evaluation.unitCount, 0);
  assert.deepEqual(evaluation.reasons, ['wrong_confirmer_subject']);
});

test('a valid dispatch keeps its historical proof after the verification expires', () => {
  // The validity intervals end long before the deadline: they are historical proof, not a
  // current credential, so an eligible unit survives while the records are retained.
  assert.ok(Date.parse(VALID_UNTIL) < Date.parse(DEADLINE));
  const evaluation = evaluateShadowEligibility(facts());
  assert.equal(evaluation.state, 'eligible');
  assert.equal(evaluation.unitCount, 1);
  assert.equal(evaluation.observation?.deadline, DEADLINE);
});

test('the disposition and the clock are validated, not trusted', () => {
  assert.throws(
    () => evaluateShadowEligibility(facts({ clock: '2026-01-11T00:00:00.000Z' })),
    /cannot precede the ticket/,
  );
  assert.throws(
    () =>
      evaluateShadowEligibility(
        facts({
          holdDispositions: [
            { holdId: '25252525-2525-4525-8525-252525252525', kind: 'clear_harmless', revision: 1, decidedAt: '2026-01-16T09:00:00.000Z' },
          ],
        }),
      ),
    /names no hold of this case/,
  );
  assert.throws(
    () =>
      evaluateShadowEligibility(
        facts({
          holds: [hold({ state: 'cleared', dispositionId: '23232323-2323-4323-8323-232323232323', dispositionedAt: '2026-01-17T09:00:00.000Z', dispositionRevision: 1 })],
          holdDispositions: [
            { holdId: HOLD, kind: 'clear_corroborated', revision: 1, decidedAt: '2026-01-17T09:00:00.000Z' },
          ],
        }),
      ),
    /cannot be recorded after the as-of instant/,
  );
});
