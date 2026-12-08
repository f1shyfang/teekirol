import type { ChannelAddress } from '@teekirol/shared-types';

import type { WhatsAppBusinessNumber } from './numbers.js';

/**
 * Case continuity for a channel that is not the one the case started on.
 *
 * The adapter never decides which case a WhatsApp conversation belongs to: it asks this
 * port, which is owned by the identity and case-continuity assignment (C). A customer who
 * returns on WhatsApp with the same number may only continue an existing case when the
 * decision cites a completed verification for this channel address. Contact details —
 * a WhatsApp profile or a phone number — are never sufficient on their own, and a shared
 * handset must be challenged like any other.
 */

export type VerificationRequiredReason =
  /** The contact is known but no completed verification covers this channel. */
  | 'unverified'
  /** The address is shared (a family phone, a business handset) and cannot identify one person. */
  | 'shared_contact'
  /** A verification existed but has expired. */
  | 'expired'
  /** A case was claimed but does not exist in this company. */
  | 'unknown_case';

export type ContinuityDecision =
  | {
      readonly kind: 'linked';
      readonly caseId: string;
      readonly senderActorId: string;
      /** The verification that established this person may see and act on the case. */
      readonly verificationId: string;
    }
  | { readonly kind: 'new_request' }
  | {
      readonly kind: 'verification_required';
      readonly claimedCaseId?: string;
      readonly reason: VerificationRequiredReason;
    };

export interface InboundContinuityRequest {
  readonly companyId: string;
  readonly channelAddress: ChannelAddress;
  readonly number: WhatsAppBusinessNumber;
  readonly receivedAt: string;
  readonly text: string;
}

export interface CaseContinuityPort {
  /**
   * Decide whether this inbound delivery continues an existing case.
   *
   * Implementations must return `linked` only when a verification scoped to this channel
   * address has succeeded and has not expired, and must never infer a case from the
   * contact details alone.
   */
  resolveInbound(request: InboundContinuityRequest): Promise<ContinuityDecision>;
}

/**
 * Development default: every delivery starts a new request.
 *
 * It fails closed — no case is ever linked without an identity answer — and is what the
 * channel uses until C's implementation is wired in.
 */
export function createNewRequestContinuity(): CaseContinuityPort {
  return {
    async resolveInbound(): Promise<ContinuityDecision> {
      return { kind: 'new_request' };
    },
  };
}
