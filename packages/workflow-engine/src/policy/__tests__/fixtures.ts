import {
  createActionProposal,
  parametersDigest,
  type ActionProposal,
  type AuthenticatedActor,
  type Confirmation,
} from '@teekirol/shared-types';

import type { CompanyPolicyDocument } from '../types.js';

/** Fixtures shared by the policy and approval tests. Identifiers match the v1 contracts. */
export const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
export const OTHER_COMPANY_ID = '11111111-1111-4111-8111-111111111111';
export const CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
export const PAYMENT_ID = '99999999-0000-4000-8000-000000000001';
export const CUSTOMER_ID = 'aaaaaaaa-0000-4000-8000-000000000001';
export const APPROVER_ID = 'aaaaaaaa-0000-4000-8000-000000000003';
export const READ_ONLY_OPERATOR_ID = 'aaaaaaaa-0000-4000-8000-000000000009';
export const PROPOSAL_ID = 'cccccccc-0000-4000-8000-000000000011';
export const PROPOSED_AT = '2026-03-04T02:16:00.000Z';
export const EVALUATED_AT = '2026-03-04T02:18:00.000Z';

export interface RefundProposalOverrides {
  readonly amountMinor?: number;
  readonly maskedInstrument?: string;
  readonly proposalId?: string;
  readonly companyId?: string;
  readonly caseId?: string;
}

/** A confirmed refund proposal for AUD 480.00 back to the card ending 4242. */
export function refundProposal(overrides: RefundProposalOverrides = {}): ActionProposal {
  return createActionProposal({
    proposalId: overrides.proposalId ?? PROPOSAL_ID,
    caseId: overrides.caseId ?? CASE_ID,
    companyId: overrides.companyId ?? COMPANY_ID,
    workflow: 'issue_refund',
    action: 'refund.issue',
    proposedBy: { kind: 'ai' },
    proposedAt: PROPOSED_AT,
    parameters: {
      paymentId: PAYMENT_ID,
      amountMinor: overrides.amountMinor ?? 48000,
      currency: 'AUD',
      destination: {
        kind: 'original_payment_method',
        maskedInstrument: overrides.maskedInstrument ?? 'visa-4242',
      },
      reason: 'service_not_delivered',
    },
    status: 'confirmed',
  });
}

/** A customer confirmation bound to the proposal's current parameter digest. */
export function confirmationFor(proposal: ActionProposal): Confirmation {
  return {
    contractVersion: '1.0',
    confirmationId: 'cccccccc-0000-4000-8000-000000000012',
    proposalId: proposal.proposalId,
    parametersDigest: proposal.parametersDigest,
    confirmedBy: { actorId: CUSTOMER_ID, kind: 'customer' },
    confirmedAt: '2026-03-04T02:17:00.000Z',
    channel: 'voice',
    materialEffects: ['AUD 480.00 is returned to the card ending 4242.'],
  };
}

/** The verified customer actor from the shared fixtures. */
export function customerActor(): AuthenticatedActor {
  return {
    contractVersion: '1.0',
    actorId: CUSTOMER_ID,
    companyId: COMPANY_ID,
    kind: 'customer',
    displayName: 'Sam Rivera',
    authenticatedAt: '2026-03-04T02:15:00.000Z',
    identityAssurance: 'challenge_verified',
    verificationId: 'bbbbbbbb-0000-4000-8000-000000000002',
    authorities: [
      { resourceType: 'payment', resourceId: PAYMENT_ID, permissions: ['read', 'write'] },
      { resourceType: 'case', resourceId: CASE_ID, permissions: ['read', 'write'] },
    ],
  };
}

/** An operator authenticated by SSO with approval authority on the case. */
export function approverActor(overrides: Partial<AuthenticatedActor> = {}): AuthenticatedActor {
  return {
    contractVersion: '1.0',
    actorId: APPROVER_ID,
    companyId: COMPANY_ID,
    kind: 'operator',
    displayName: 'Daniel Okafor',
    authenticatedAt: '2026-03-04T02:15:00.000Z',
    identityAssurance: 'operator_sso',
    authorities: [{ resourceType: 'case', resourceId: CASE_ID, permissions: ['read', 'write', 'approve'] }],
    ...overrides,
  };
}

export interface RefundPolicyOverrides {
  readonly companyId?: string;
  readonly policyId?: string;
  readonly version?: string;
  readonly effectiveFrom?: string;
}

/**
 * A refunds policy with an approver threshold at AUD 250.00, a hard ceiling at
 * AUD 1,000.00, an approval queue and a review queue.
 */
export function refundPolicyDocument(overrides: RefundPolicyOverrides = {}): CompanyPolicyDocument {
  return {
    format: 1,
    companyId: overrides.companyId ?? COMPANY_ID,
    policyId: overrides.policyId ?? 'refunds',
    scope: { actions: ['refund.issue'] },
    versions: [
      {
        version: overrides.version ?? '5.0.1',
        effectiveFrom: overrides.effectiveFrom ?? '2026-02-01T00:00:00.000Z',
        rules: [
          {
            kind: 'action_enablement',
            ruleId: 'enable-refund',
            action: 'refund.issue',
            description: 'The company allows refunds through the concierge.',
            enabled: true,
          },
          {
            kind: 'threshold',
            ruleId: 'refund-threshold',
            action: 'refund.issue',
            description: 'Refunds above AUD 250.00 need a refund approver.',
            field: 'amountMinor',
            threshold: { amountMinor: 25000, currency: 'AUD' },
            approverRole: 'refund_approver',
          },
          {
            kind: 'limit',
            ruleId: 'refund-ceiling',
            action: 'refund.issue',
            description: 'Refunds are capped at AUD 1,000.00.',
            field: 'amountMinor',
            maximum: { amountMinor: 100000, currency: 'AUD' },
          },
        ],
        escalations: [
          {
            destinationId: 'refund-approvals',
            kind: 'approval_queue',
            queueId: 'refund-approvals',
            approverRole: 'refund_approver',
            handoffReason: 'approval_required',
            slaMinutes: 30,
            appliesTo: { actions: ['refund.issue'], reasonCodes: ['approval_required'] },
          },
          {
            destinationId: 'refund-review',
            kind: 'operator_queue',
            queueId: 'concierge-review',
            handoffReason: 'policy_review',
            appliesTo: { actions: ['refund.issue'], reasonCodes: ['missing_rule', 'conflicting_rules'] },
          },
        ],
      },
    ],
  };
}

/** The parameter digest of the fixture refund proposal, for cross-checking bindings. */
export function fixtureRefundDigest(): string {
  return parametersDigest(refundProposal().parameters);
}
