/**
 * The typed boundary the API calls.
 *
 * These are the only shapes the Nest composition has to know: propose, consent, cancel,
 * status, reply intake, maintenance and operator release. Every result is explicit — a
 * refusal names its reason, and nothing reports success it did not observe.
 */
import type {
  CoordinationCaseProjection,
  CoordinationTask,
  OutreachConsentStatus,
  OutreachConsentTerms,
  OutreachEvidence,
} from '@teekirol/shared-types';

export interface ProposeInquiryInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly actorId: string;
  /** The one-way binding of the case session. Never a session id or a bearer. */
  readonly sessionBinding: string;
  readonly verificationId: string;
  /** The initiating customer request. A repeat resolves to the stored proposal. */
  readonly requestId: string;
  readonly merchantRef: string;
  readonly requestedAt?: string;
}

export type ProposeInquiryResult =
  | {
      readonly kind: 'proposed';
      readonly proposalId: string;
      readonly terms: OutreachConsentTerms;
      readonly consentDigest: string;
      readonly expiresAt: string;
    }
  /**
   * The initiating request already produced a proposal that is now closed: declined by the
   * customer, revoked, or lapsed. The stored proposal is returned as it stands — the same id,
   * the same terms, the same digest — and nothing new is written, so a late retry of an old
   * request cannot re-open a prompt the customer already answered. A genuinely new inquiry
   * has to arrive under a new request id.
   */
  | {
      readonly kind: 'closed';
      readonly proposalId: string;
      readonly status: OutreachConsentStatus;
      readonly terms: OutreachConsentTerms;
      readonly consentDigest: string;
      readonly expiresAt: string;
      readonly reason: string;
    }
  | { readonly kind: 'refused'; readonly reason: string };

export interface ConsentOutreachInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly proposalId: string;
  /** The digest the customer saw and approved. */
  readonly consentDigest: string;
  readonly actorId: string;
  readonly sessionBinding: string;
  readonly verificationId: string;
  readonly consentedAt?: string;
}

export type ConsentOutreachResult =
  | {
      readonly kind: 'consented';
      readonly runId: string;
      readonly tasks: readonly CoordinationTask[];
      readonly expiresAt: string;
      /** True when the grant was already recorded and this call resolved to it. */
      readonly alreadyConsented: boolean;
    }
  | { readonly kind: 'refused'; readonly reason: string };

export interface CancelOutreachInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly proposalId?: string;
  readonly reason: string;
  readonly actorId?: string;
  readonly actorKind?: 'customer' | 'operator' | 'service';
  /** The one-way session binding the customer is acting from, when they act. */
  readonly sessionBinding?: string;
  /** Decline the open proposal instead of revoking a granted consent. */
  readonly decline?: boolean;
  readonly cancelledAt?: string;
}

export type CancelOutreachResult =
  | { readonly kind: 'cancelled'; readonly revoked: boolean; readonly runId?: string }
  | { readonly kind: 'declined'; readonly proposalId: string }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'refused'; readonly reason: string };

export interface OutreachStatusInput {
  readonly companyId: string;
  readonly caseId: string;
}

export type ReplyIntakeResult =
  | { readonly kind: 'recorded'; readonly evidenceId: string; readonly state: OutreachEvidence['state'] }
  | { readonly kind: 'duplicate'; readonly evidenceId?: string }
  | { readonly kind: 'quarantined'; readonly reason: string }
  | { readonly kind: 'unmatched'; readonly reason: string };

export interface MaintenanceReport {
  readonly expiredConsents: number;
  /** Evidence rows deleted past their retention window. */
  readonly purgedEvidence: number;
  readonly dispatched: number;
  readonly reconciled: number;
  readonly overdueRuns: number;
  readonly acceptedPendingEvidence: number;
}

export interface OperatorReleaseInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly operatorId: string;
  readonly releasedAt?: string;
  /**
   * False cancels the inquiry; true resumes it once every gate holds.
   *
   * A resume is a gated decision, not a status write. It is refused — with the reason in the
   * result — while the case holds an effect nobody has accounted for, while a stored conflict or
   * an unread reply is still a person's decision, and while the current policy, the customer's
   * grant and its frozen terms, the directory release, the destination, the case verification or
   * the inquiry's expiry say the inquiry may not continue. It is also refused when the review was
   * not opened for a send outcome: a settled receipt answers a send, and nothing else.
   */
  readonly resume: boolean;
}

/**
 * The outcome of one release.
 *
 * A refused resume carries the coordinator's own reason, so an operator learns what still holds
 * the case instead of learning that a button did nothing. A released run is left under the
 * case's ownership state: while an operator or a handoff owns the case, dispatch, the claim and
 * publication still refuse to work, so a resumed inquiry waits for the handback rather than
 * working through it.
 */
export type OperatorReleaseResult =
  | { readonly kind: 'released'; readonly runId: string; readonly state: 'running' | 'cancelled' }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'not_found' };

/**
 * What one scoped reconciliation of a single case actually did.
 *
 * `reconciled` counts the receipts this call newly recorded for the case. A receipt the stored
 * row already carried is not counted, even when this call repaired the dependent state around
 * it: nothing new was settled, and a caller that reported it would claim work it did not do.
 * Nothing else is reported because nothing else happens: no dispatch, no expiry, no retention
 * sweep, no other case.
 */
export interface CaseReconcileReport {
  readonly reconciled: number;
}

export type { CoordinationCaseProjection };
