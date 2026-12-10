import type {
  CoordinationCaseProjection,
  OutreachConsent,
  OutreachDelivery,
  OutreachEvidence,
  OutreachPublicationOutcome,
} from '@teekirol/shared-types';
import type { ChatSession } from '@teekirol/integrations';

/**
 * The verified customer context a coordination endpoint acts on.
 *
 * Every field is derived by the chat gateway from its own resume/authorise path: the case
 * and the actor come from the scoped verification, never from the request body, and the
 * browser's bearer token is represented only by a one-way binding. The binding cannot be
 * replayed as a credential and cannot be turned back into the cookie value; the raw session
 * id and the bearer token are never persisted with a consent.
 */
export interface VerifiedCaseContext {
  readonly companyId: string;
  readonly caseId: string;
  readonly actorId: string;
  readonly verificationId: string;
  readonly verifiedAt: string;
  /** `sb:<hex>` over the session id. Never the session id, never reversible. */
  readonly sessionBinding: string;
}

/** Resolves the verified context for one case and permission, or `null`. */
export interface CoordinationCustomerPort {
  resolve(input: {
    readonly session: ChatSession;
    readonly caseId: string;
    readonly permission: 'read' | 'write';
    readonly now: string;
  }): Promise<VerifiedCaseContext | null>;
}

/**
 * The operator's read of one case's coordination, under the existing role model.
 *
 * It names a merchant, a state and the next step. It carries no task, routing, provider or
 * reply-handle identifier, and nothing here is an approval: an operator's claim on the case
 * grants no consent and no disclosure.
 */
export interface CoordinationOperatorView {
  readonly state: CoordinationCaseProjection['caseState'];
  readonly source: string;
  readonly merchantDisplayName: string | null;
  readonly question: string | null;
  readonly consentStatus: OutreachConsent['status'] | null;
  readonly consentExpiresAt: string | null;
  readonly consentedAt: string | null;
  readonly pendingEffect: boolean;
  readonly deliveryState: OutreachDelivery['state'] | null;
  readonly publication: OutreachPublicationOutcome | null;
  readonly answer: OutreachEvidence['answer'] | null;
  readonly evidenceState: OutreachEvidence['state'] | null;
  readonly nextStep: string;
  readonly canCancel: boolean;
  readonly canReconcile: boolean;
  /**
   * True only when this inquiry holds work an operator may deliberately re-open.
   *
   * This is the inquiry's own eligibility, read from the records and from the coordinator's
   * resume gate when it exposes one: a run a person stopped, no send this case left still in
   * flight, a review a settled receipt can answer, no published result. Whether the operator
   * reading the case may take that decision — write authority and current ownership — is the
   * caller's question, so the console's case detail narrows this further.
   */
  readonly canResume: boolean;
  /**
   * Why the resume is not offered, in plain words, or null when it is offered or there is
   * nothing to explain. Outside operator review the field stays null: an answered, cancelled
   * or waiting inquiry has no control to justify.
   */
  readonly resumeBlockedReason: string | null;
  /** Release is refused while a send this case left may still be effective. */
  readonly releaseBlockedReason: string | null;
}

/**
 * What one explicit operator reconciliation reports.
 *
 * `reconciled` is the coordinator's own count of the effects its pass settled — the receipts
 * it recorded, and the ones it confirmed were already recorded — so a settlement background
 * maintenance or a concurrent check won is never credited to this operator's click.
 *
 * `outstandingBefore` and `outstandingAfter` are this case's own state around the pass, read
 * from its coordination records. They are context for the notice, not the settlement count:
 * a case that went from one outstanding send to none with `reconciled` at zero was settled by
 * something else, and reads that way.
 */
export interface CoordinationReconciliation {
  readonly caseId: string;
  /** Sends this case left potentially effective when the operator asked. */
  readonly outstandingBefore: number;
  /** Sends it still holds potentially effective after the coordinator's pass. */
  readonly outstandingAfter: number;
  /** Effects the coordinator's pass reported settling for this case, and only those. */
  readonly reconciled: number;
}

/** What one reconciliation answers with: the case's view flattened, plus its own pass. */
export interface CoordinationReconciledView extends CoordinationOperatorView {
  readonly reconciliation: CoordinationReconciliation;
}

/**
 * What one explicit operator resume did.
 *
 * `refused` carries the reason a person can act on, taken from the coordinator's own answer
 * when it was the transition that refused, so an operator who sees the refusal learns what
 * still holds the case rather than that a button did not work.
 */
export type CoordinationResumeResult =
  | { readonly kind: 'resumed'; readonly view: CoordinationOperatorView }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'refused'; readonly detail: string };

/** Injection tokens the composition root binds. */
export const COORDINATION_SERVICE = Symbol('COORDINATION_SERVICE');
export const COORDINATION_CUSTOMER_PORT = Symbol('COORDINATION_CUSTOMER_PORT');
export const COORDINATION_CALLBACK_HANDLER = Symbol('COORDINATION_CALLBACK_HANDLER');
export const COORDINATION_CLOCK = Symbol('COORDINATION_CLOCK');
export const COORDINATION_SESSION_STORE = Symbol('COORDINATION_SESSION_STORE');
