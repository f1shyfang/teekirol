/**
 * The content guard the coordination boundaries call, and nothing else.
 *
 * The deterministic rules live in `@teekirol/guardrails`. This package deliberately does not
 * depend on them: it names the three points at which coordination content becomes durable and
 * asks the composition for one port that decides each of them inside the transaction the
 * boundary already holds. That keeps the engine free of the guard's types while making the
 * decision impossible to take after the effect it authorizes.
 *
 * Every request here carries the opaque identity of the candidate it decides — a case, a run,
 * an intent, a send key, an inbox event key — and the exact text that would become durable.
 * The identity, never the text, names the decision, so a decision key can never be derived
 * from a body or from a digest of one. No field here is persisted by the guard beyond its own
 * ledger row: the guard reads them, decides and returns.
 */

import type { CoordinationScope } from '@teekirol/shared-types';

/**
 * What a guard can answer.
 *
 * `withhold` is a decision the platform took, recorded in the caller's transaction. `unavailable`
 * is the absence of a decision: no ledger, no key or no settings revision could be read, so the
 * caller must treat the content as undecided and fail closed. It is never an allow.
 */
export type CoordinationContentVerdict =
  | { readonly kind: 'allow'; readonly decisionId: string }
  | {
      readonly kind: 'withhold';
      readonly code: string;
      readonly detail: string;
      readonly decisionId?: string;
    }
  | { readonly kind: 'unavailable'; readonly detail: string };

/**
 * The authenticated merchant reply, at the moment it can become evidence.
 *
 * `text` is the exact body that was authenticated over its raw bytes. It is ephemeral: the
 * guard decides it, the caller drops it, and nothing downstream of this call may keep it. The
 * correlation fields are the ones the intake already matched under the case row lock, so a
 * guard decision is bound to the same send the answer would be recorded against.
 */
export interface CoordinationReplyContentInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly runId: string;
  readonly intentId: string;
  /** The opaque inbox key of this provider event: identity only, never the body. */
  readonly eventKey: string;
  readonly providerAccountRef: string;
  readonly merchantPrincipalRef: string;
  /**
   * The display name of the directory entry `merchantPrincipalRef` was verified against.
   *
   * It is the only merchant name this reply may be attributed to, so it is decided with the body
   * as an exact projection field: a name that the guard would mask refuses the reply rather than
   * entering evidence as text nobody checked.
   */
  readonly merchantDisplayName: string;
  readonly threadRef: string;
  readonly replyHandleDigest: string;
  readonly consentDigest: string;
  /** The exact authenticated body. Never persisted, never logged. */
  readonly text: string;
  /**
   * The measured size of the signed envelope the body arrived in, in bytes.
   *
   * The size is taken from the raw bytes the signature was verified over, not from the decoded
   * text, so it is the amount the provider delivered: a body that expands or shrinks in encoding
   * is still decided on the envelope that actually arrived.
   */
  readonly envelopeBytes: number;
  readonly receivedAt: string;
  readonly now: string;
}

/**
 * The outgoing merchant message, at the final delivery claim.
 *
 * It carries the exact terms the customer consented to — the subject, the question and the
 * template the message renders — after the recipient, the directory release and the consent
 * have been resolved. A guard that would change any of them withholds instead: the customer
 * agreed to those words.
 */
export interface CoordinationSendContentInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly runId: string;
  readonly sendKey: string;
  /** The stored intent, when this attempt re-uses one. */
  readonly intentId?: string;
  /** The attempt number of this claim: identity, so each attempt is decided afresh. */
  readonly attempt: number;
  readonly subject: string;
  readonly question: string;
  readonly templateId: string;
  readonly templateVersion: string;
  readonly questionId: string;
  readonly questionVersion: string;
  readonly channel: 'email';
  readonly merchantPrincipalRef: string;
  readonly destinationRef: string;
  readonly permittedFields: readonly string[];
  readonly consentDigest: string;
  readonly policyVersion: string;
  readonly expiresAt: string;
  readonly now: string;
}

/**
 * One customer-facing result, at the moment it is materialized for the case.
 *
 * The result is shown in the panel before anything is written to the chat, so this is the
 * boundary that decides what a customer may read. `attribution` is the exact source the record
 * names; a result that cannot name one has no evidence and is withheld. `ownedBy` is the
 * ownership the case row held under the lock, so a result materialized after an operator took
 * the case over is not published by automation.
 */
export interface CoordinationPublicationContentInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly runId: string;
  readonly resultId: string;
  readonly outcome: 'answered' | 'inconclusive' | 'needs_review' | 'cancelled';
  readonly evidenceId?: string;
  /** The enumerated answer, when the result carries one. */
  readonly answer?: string;
  /** The merchant attribution the result would show, when it has a source. */
  readonly attribution?: {
    readonly merchantRef: string;
    readonly directoryVersion: string;
    readonly displayName: string;
  };
  /** The reason text the panel and the transcript fall back to. */
  readonly reason: string;
  readonly ownedBy: 'automation' | 'operator';
  readonly automationPaused: boolean;
  readonly now: string;
}

/**
 * The three decisions, each taken inside the transaction of the boundary that needs it.
 *
 * A scope is the coordination transaction the caller already holds (under the case row lock),
 * which is also where the guard's own ledger, settings and checkpoint repositories live. An
 * implementation must not open a second transaction: the decision and the durable effect it
 * admits commit together, or neither does.
 */
export interface CoordinationContentGuardPort {
  guardReplyWithin(
    scope: CoordinationScope,
    input: CoordinationReplyContentInput,
  ): Promise<CoordinationContentVerdict>;
  guardSendWithin(
    scope: CoordinationScope,
    input: CoordinationSendContentInput,
  ): Promise<CoordinationContentVerdict>;
  guardPublicationWithin(
    scope: CoordinationScope,
    input: CoordinationPublicationContentInput,
  ): Promise<CoordinationContentVerdict>;
}

/**
 * The logical request a reply decision is recorded against.
 *
 * The intent and the inbox event key are both opaque, internal identity. Nothing here is
 * derived from the body, so a re-delivery of the same event is the same decision, and a
 * different body for the same event is a conflict rather than a second evaluation.
 */
export function coordinationReplyGuardRequestId(intentId: string, eventKey: string): string {
  return `coordination.reply:${intentId}:${eventKey}`;
}

/** The logical request one send attempt is decided against. Its identity is the send key. */
export function coordinationSendGuardRequestId(sendKey: string): string {
  return `coordination.send:${sendKey}`;
}

/** The logical request one result is decided against. Idempotent per result. */
export function coordinationPublicationGuardRequestId(resultId: string): string {
  return `coordination.publish:${resultId}`;
}

/** The copy for a result whose source evidence could not be attributed. */
export const UNATTRIBUTED_RESULT_REASON =
  'The merchant answer could not be matched to its source, so an adviser will follow up.';

/**
 * The largest signed envelope a reply boundary will hand to a guard, in bytes.
 *
 * It is a second, independent bound next to the normalized body ceiling: a caller that bypasses
 * the route cannot ask a guard to read an unbounded envelope, and the size is measured from the
 * verified bytes rather than from whatever a payload claims.
 */
export const REPLY_ENVELOPE_BYTES_CEILING = 262_144;
