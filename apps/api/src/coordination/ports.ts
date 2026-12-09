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
  /** Release is refused while a send may be in flight or is unreconciled. */
  readonly releaseBlockedReason: string | null;
}

/** Injection tokens the composition root binds. */
export const COORDINATION_SERVICE = Symbol('COORDINATION_SERVICE');
export const COORDINATION_CUSTOMER_PORT = Symbol('COORDINATION_CUSTOMER_PORT');
export const COORDINATION_CALLBACK_HANDLER = Symbol('COORDINATION_CALLBACK_HANDLER');
export const COORDINATION_CLOCK = Symbol('COORDINATION_CLOCK');
export const COORDINATION_SESSION_STORE = Symbol('COORDINATION_SESSION_STORE');
