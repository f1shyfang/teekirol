import assert from 'node:assert/strict';
import test from 'node:test';

import { parametersDigest, policyDecisionSchema, type ActionProposal } from '@teekirol/shared-types';

import {
  evaluatePolicyDecision,
  PolicyIntegrityError,
  resolveEscalationDestination,
  type CompanyPolicyDocument,
} from '../index.js';
import { COMPANY_ID, EVALUATED_AT, refundPolicyDocument, refundProposal } from './fixtures.js';

/**
 * Policy evaluation: thresholds, enabled actions, exact-parameter authorizations,
 * fail-closed review and escalation routing. Every expectation is expressed against the
 * shared policy-decision contract, which each decision is validated against by the
 * evaluator itself.
 */

function evaluate(overrides: {
  readonly proposal?: ActionProposal;
  readonly documents?: readonly CompanyPolicyDocument[];
  readonly now?: string;
  readonly region?: string;
}) {
  return evaluatePolicyDecision({
    proposal: overrides.proposal ?? refundProposal(),
    documents: overrides.documents ?? [refundPolicyDocument()],
    now: overrides.now ?? EVALUATED_AT,
    ...(overrides.region === undefined ? {} : { region: overrides.region }),
  });
}

test('a refund above the threshold requires approval from the configured role', () => {
  const decision = evaluate({});

  assert.equal(decision.outcome, 'require_approval');
  assert.equal(decision.reason.code, 'approval_required');
  assert.deepEqual(decision.approvalRequirement, {
    approverRole: 'refund_approver',
    threshold: { amountMinor: 25000, currency: 'AUD' },
  });
  assert.equal(decision.policy.policyId, 'refunds');
  assert.equal(decision.policy.version, '5.0.1');
  assert.equal(decision.parametersDigest, refundProposal().parametersDigest);
  assert.equal(decision.conflicts, undefined);
  assert.doesNotThrow(() => policyDecisionSchema.parse(decision));
});

test('a refund at or below the threshold is allowed', () => {
  const atThreshold = evaluate({ proposal: refundProposal({ amountMinor: 25000 }) });
  assert.equal(atThreshold.outcome, 'allow');
  assert.equal(atThreshold.reason.code, 'policy_allowed');
  assert.equal(atThreshold.approvalRequirement, undefined);

  const below = evaluate({ proposal: refundProposal({ amountMinor: 1500 }) });
  assert.equal(below.outcome, 'allow');
});

test('a refund above the hard ceiling is denied, not sent for approval', () => {
  const decision = evaluate({ proposal: refundProposal({ amountMinor: 250000 }) });

  assert.equal(decision.outcome, 'deny');
  assert.equal(decision.reason.code, 'limit_exceeded');
  assert.match(decision.reason.detail, /AUD 2500\.00 exceeds the maximum of AUD 1000\.00/);
});

test('an action the company has not enabled fails closed to review', () => {
  const document = refundPolicyDocument();
  const withoutEnablement: CompanyPolicyDocument = {
    ...document,
    versions: [
      {
        ...document.versions[0],
        rules: document.versions[0].rules.filter((rule) => rule.kind !== 'action_enablement'),
      },
    ],
  };

  const decision = evaluate({ documents: [withoutEnablement] });
  assert.equal(decision.outcome, 'review');
  assert.equal(decision.reason.code, 'missing_rule');
  assert.equal(decision.conflicts?.length, 1);
  assert.equal(decision.conflicts?.[0].ruleId, 'refunds:enablement_missing');
});

test('an explicitly disabled action is denied', () => {
  const document = refundPolicyDocument();
  const disabled: CompanyPolicyDocument = {
    ...document,
    versions: [
      {
        ...document.versions[0],
        rules: document.versions[0].rules.map((rule) =>
          rule.kind === 'action_enablement' ? { ...rule, enabled: false } : rule,
        ),
      },
    ],
  };

  const decision = evaluate({ documents: [disabled] });
  assert.equal(decision.outcome, 'deny');
  assert.equal(decision.reason.code, 'policy_denied');
});

test('no policy document at all requires review instead of a silent allow', () => {
  const decision = evaluate({ documents: [] });

  assert.equal(decision.outcome, 'review');
  assert.equal(decision.reason.code, 'missing_rule');
  assert.equal(decision.policy.version, '0.0.0');
  assert.match(decision.policy.policyId, /unconfigured:refund\.issue/);
  assert.equal(decision.conflicts?.length, 1);
});

test('a policy version that has not started yet requires review', () => {
  const decision = evaluate({
    documents: [refundPolicyDocument({ effectiveFrom: '2026-04-01T00:00:00.000Z' })],
  });

  assert.equal(decision.outcome, 'review');
  assert.equal(decision.reason.code, 'missing_rule');
  assert.equal(decision.conflicts?.[0].ruleId, 'refunds:no_effective_version');
});

test('two versions starting at the same instant are a conflict and require review', () => {
  const document = refundPolicyDocument();
  const overlapping: CompanyPolicyDocument = {
    ...document,
    versions: [
      document.versions[0],
      { ...document.versions[0], version: '5.0.2' },
    ],
  };

  const decision = evaluate({ documents: [overlapping] });
  assert.equal(decision.outcome, 'review');
  assert.equal(decision.reason.code, 'missing_rule');
  assert.deepEqual(
    decision.conflicts?.map((conflict) => conflict.ruleId),
    ['refunds:5.0.1', 'refunds:5.0.2'],
  );
});

function refundExceptionsDocument(): CompanyPolicyDocument {
  return {
    format: 1,
    companyId: COMPANY_ID,
    policyId: 'refund-exceptions',
    scope: { actions: ['refund.issue'] },
    versions: [
      {
        version: '1.0.0',
        effectiveFrom: '2026-02-01T00:00:00.000Z',
        rules: [
          {
            kind: 'action_enablement',
            ruleId: 'enable-refund-exceptions',
            action: 'refund.issue',
            description: 'Refund exceptions are enabled.',
            enabled: true,
          },
          {
            kind: 'deny',
            ruleId: 'deny-gift-card-refunds',
            action: 'refund.issue',
            description: 'Gift card refunds are refused.',
            conditions: { parameters: { reason: 'service_not_delivered' } },
          },
        ],
        escalations: [],
      },
    ],
  };
}

test('a deny rule dominates the approval threshold', () => {
  const decision = evaluate({ documents: [refundPolicyDocument(), refundExceptionsDocument()] });

  assert.equal(decision.outcome, 'deny');
  assert.equal(decision.reason.code, 'policy_denied');
  assert.equal(decision.policy.policyId, 'refund-exceptions');
});

test('a deny rule and a standing authorization for the same parameters require review', () => {
  const refunds = refundPolicyDocument();
  const withAuthorization: CompanyPolicyDocument = {
    ...refunds,
    versions: [
      {
        ...refunds.versions[0],
        rules: [
          ...refunds.versions[0].rules,
          {
            kind: 'parameter_authorization',
            ruleId: 'authorize-4242-480',
            action: 'refund.issue',
            description: 'The refund to the card ending 4242 was agreed at AUD 480.00.',
            parameters: { amountMinor: 48000, destination: { maskedInstrument: 'visa-4242' } },
            authorizedBy: 'refunds-team',
          },
        ],
      },
    ],
  };

  const decision = evaluate({ documents: [withAuthorization, refundExceptionsDocument()] });
  assert.equal(decision.outcome, 'review');
  assert.equal(decision.reason.code, 'conflicting_rules');
  assert.deepEqual(
    decision.conflicts?.map((conflict) => conflict.ruleId),
    ['authorize-4242-480', 'deny-gift-card-refunds'],
  );
});

test('an exact-parameter authorization allows only the parameters it names', () => {
  const document = refundPolicyDocument();
  const withAuthorization: CompanyPolicyDocument = {
    ...document,
    versions: [
      {
        ...document.versions[0],
        rules: [
          ...document.versions[0].rules,
          {
            kind: 'parameter_authorization',
            ruleId: 'authorize-4242-480',
            action: 'refund.issue',
            description: 'The refund to the card ending 4242 was agreed at AUD 480.00.',
            parameters: { amountMinor: 48000, destination: { maskedInstrument: 'visa-4242' } },
            authorizedBy: 'refunds-team',
          },
        ],
      },
    ],
  };

  const authorized = evaluate({ documents: [withAuthorization] });
  assert.equal(authorized.outcome, 'allow');

  // The same amount to a different destination is not covered by the authorization,
  // so the threshold applies again.
  const otherDestination = evaluate({
    documents: [withAuthorization],
    proposal: refundProposal({ maskedInstrument: 'visa-9999' }),
  });
  assert.equal(otherDestination.outcome, 'require_approval');

  // So is a different amount to the authorized destination.
  const otherAmount = evaluate({
    documents: [withAuthorization],
    proposal: refundProposal({ amountMinor: 96000 }),
  });
  assert.equal(otherAmount.outcome, 'require_approval');
});

test('an expired standing authorization no longer applies', () => {
  const document = refundPolicyDocument();
  const withExpiredAuthorization: CompanyPolicyDocument = {
    ...document,
    versions: [
      {
        ...document.versions[0],
        rules: [
          ...document.versions[0].rules,
          {
            kind: 'parameter_authorization',
            ruleId: 'authorize-4242-480',
            action: 'refund.issue',
            description: 'The refund to the card ending 4242 was agreed at AUD 480.00.',
            parameters: { amountMinor: 48000, destination: { maskedInstrument: 'visa-4242' } },
            authorizedBy: 'refunds-team',
            expiresAt: '2026-03-01T00:00:00.000Z',
          },
        ],
      },
    ],
  };

  const decision = evaluate({ documents: [withExpiredAuthorization] });
  assert.equal(decision.outcome, 'require_approval');
});

test('a region-scoped rule does not apply without the region', () => {
  const regional: CompanyPolicyDocument = {
    format: 1,
    companyId: COMPANY_ID,
    policyId: 'refunds',
    scope: { actions: ['refund.issue'] },
    versions: [
      {
        version: '1.0.0',
        effectiveFrom: '2026-02-01T00:00:00.000Z',
        rules: [
          {
            kind: 'action_enablement',
            ruleId: 'enable-refund-au',
            action: 'refund.issue',
            description: 'Australian refunds are enabled.',
            enabled: true,
            conditions: { region: 'AU' },
          },
        ],
        escalations: [],
      },
    ],
  };

  assert.equal(evaluate({ documents: [regional] }).outcome, 'review');
  assert.equal(evaluate({ documents: [regional], region: 'AU' }).outcome, 'allow');
  assert.equal(evaluate({ documents: [regional], region: 'NZ' }).outcome, 'review');
});

test('evaluation is deterministic: the same inputs produce the same decision id', () => {
  const first = evaluate({});
  const second = evaluate({});
  assert.deepEqual(first, second);

  // The digest is taken over canonical JSON, so key order in the proposal does not
  // change the decision.
  const reordered: ActionProposal = {
    ...refundProposal(),
    parameters: {
      reason: 'service_not_delivered',
      currency: 'AUD',
      destination: { maskedInstrument: 'visa-4242', kind: 'original_payment_method' },
      amountMinor: 48000,
      paymentId: '99999999-0000-4000-8000-000000000001',
    },
  };
  const third = evaluate({ proposal: reordered });
  assert.equal(third.decisionId, first.decisionId);
  assert.equal(third.parametersDigest, first.parametersDigest);
});

test('a proposal whose digest does not match its parameters is rejected outright', () => {
  const proposal = refundProposal();
  const tampered: ActionProposal = {
    ...proposal,
    parameters: { ...proposal.parameters, amountMinor: 96000 },
  };

  assert.throws(
    () => evaluatePolicyDecision({ proposal: tampered, documents: [refundPolicyDocument()], now: EVALUATED_AT }),
    (error: unknown) => error instanceof PolicyIntegrityError && error.code === 'proposal_digest_mismatch',
  );
});

test('verification secrets in the parameters are rejected outright', () => {
  const proposal = refundProposal();
  const parameters = { ...proposal.parameters, otp: '123456' };
  const withSecret: ActionProposal = {
    ...proposal,
    parameters,
    parametersDigest: parametersDigest(parameters),
  };

  assert.throws(
    () => evaluatePolicyDecision({ proposal: withSecret, documents: [refundPolicyDocument()], now: EVALUATED_AT }),
    (error: unknown) => error instanceof PolicyIntegrityError && error.code === 'forbidden_verification_secrets',
  );
});

test('a policy document from another company is never applied', () => {
  const foreign = refundPolicyDocument({ companyId: '11111111-1111-4111-8111-111111111111' });
  assert.throws(
    () => evaluate({ documents: [foreign] }),
    (error: unknown) => error instanceof PolicyIntegrityError && error.code === 'company_mismatch',
  );
});

test('an approval requirement is routed to the configured approval queue', () => {
  const decision = evaluate({});
  const resolution = resolveEscalationDestination({
    documents: [refundPolicyDocument()],
    decision,
    now: EVALUATED_AT,
  });

  assert.equal(resolution.kind, 'routed');
  if (resolution.kind !== 'routed') return;
  assert.equal(resolution.destination.destinationId, 'refund-approvals');
  assert.equal(resolution.destination.kind, 'approval_queue');
  assert.equal(resolution.destination.approverRole, 'refund_approver');
  assert.equal(resolution.destination.handoffReason, 'approval_required');
});

test('a review is routed to the review queue, and an allowed action is not escalated', () => {
  const review = evaluate({});
  const reviewResolution = resolveEscalationDestination({
    documents: [refundPolicyDocument()],
    decision: { ...review, outcome: 'review', reason: { code: 'missing_rule', detail: 'no rule' }, approvalRequirement: undefined, conflicts: [{ ruleId: 'x', description: 'x' }] },
    now: EVALUATED_AT,
  });
  assert.equal(reviewResolution.kind, 'routed');
  if (reviewResolution.kind === 'routed') {
    assert.equal(reviewResolution.destination.destinationId, 'refund-review');
  }

  const allowed = evaluate({ proposal: refundProposal({ amountMinor: 1500 }) });
  const allowedResolution = resolveEscalationDestination({
    documents: [refundPolicyDocument()],
    decision: allowed,
    now: EVALUATED_AT,
  });
  assert.equal(allowedResolution.kind, 'unrouted');
});

test('a decision with no matching destination is reported as unrouted', () => {
  const document = refundPolicyDocument();
  const withoutEscalations: CompanyPolicyDocument = {
    ...document,
    versions: [{ ...document.versions[0], escalations: [] }],
  };

  const resolution = resolveEscalationDestination({
    documents: [withoutEscalations],
    decision: evaluate({ documents: [withoutEscalations] }),
    now: EVALUATED_AT,
  });
  assert.equal(resolution.kind, 'unrouted');
});
