import { createHash } from 'node:crypto';

import {
  CODE_CEILINGS,
  type ChannelAddress,
  type GuardReasonCode,
} from '@teekirol/shared-types';
import {
  GuardConflictError,
  GuardDecisionService,
  GuardKeyRequiredError,
  GuardUnavailableError,
  type ContentRecordRequest,
  type GuardEvaluation,
  type GuardFingerprintKey,
  type GuardScope,
} from '@teekirol/guardrails';

/**
 * The server-owned content gate for the web chat pilot.
 *
 * Every browser submission and every reply the transcript would publish passes through this
 * one service. It is deliberately the only place that turns raw customer text into something
 * the rest of the application may use:
 *
 * - the tenant comes from the authenticated session, never from the request body;
 * - the *complete* body is measured before any trimming, so a padded or oversized submission
 *   is refused on its real size;
 * - the decision and the sanitized checkpoint or send intent commit in one transaction, so an
 *   admitted message always has a durable, tenant-scoped record and a refused one has a typed
 *   decision without the rejected payload;
 * - a refusal returns a fixed sentence chosen from the reason code, never an echo of the
 *   submitted text.
 *
 * The gate is constructed by the composition root with the guard service and the fingerprint
 * key. Without a key, admission that would create a durable effect blocks rather than storing
 * content bound by nothing.
 */

export const WEB_CHAT_CONTENT_GATE = Symbol('WEB_CHAT_CONTENT_GATE');

/** A refusal the browser can show: a typed code and fixed copy, never the input. */
export interface GateRefusal {
  readonly code: string;
  readonly detail: string;
}

export type InboundVerdict =
  | {
      readonly kind: 'admit';
      readonly text: string;
      readonly decisionId: string;
      readonly checkpointId?: string;
      readonly redacted: boolean;
      readonly replayed: boolean;
    }
  | { readonly kind: 'refused'; readonly reason: GateRefusal }
  | { readonly kind: 'unavailable' };

export type OutboundVerdict =
  | {
      readonly kind: 'publish';
      readonly text: string;
      readonly decisionId: string;
      readonly intentId?: string;
      readonly redacted: boolean;
    }
  | { readonly kind: 'withhold'; readonly reason: GateRefusal; readonly decisionId?: string }
  | { readonly kind: 'unavailable' };

/**
 * Fixed copy per reason code. A customer learns what happened and what to do next; the
 * message they typed is never repeated back to them or stored in the refusal.
 */
const REFUSAL_COPY: Readonly<Record<string, string>> = {
  body_too_large: 'That message is too long. Shorten it and try again.',
  subject_too_large: 'That subject is too long. Shorten it and try again.',
  malformed_unicode: 'That message could not be read. Type it again.',
  invalid_request_shape: 'That message could not be read. Reload the page and try again.',
  empty_text: 'Enter a message.',
  detector_saturated: 'That message could not be checked. Reword it and try again.',
  sms_segments_exceeded: 'That message is too long to send. Shorten it and try again.',
  callback_envelope_too_large: 'That message is too large to accept.',
  attachment_unsupported: 'Attachments are not accepted here.',
  payment_credential: 'Do not send card details here. Remove them and try again.',
  verification_secret: 'Never send a code, PIN or password. Remove it and try again.',
  pii_email: 'Remove the email address and try again.',
  pii_phone: 'Remove the phone number and try again.',
  pii_postal_address: 'Remove the address and try again.',
  pii_person_name: 'Remove the name and try again.',
  content_only_placeholders: 'That message had no content once personal details were removed.',
  protected_term_masked: 'That message would lose a detail we need. Reword it and try again.',
  replay_conflict: 'That submission was already used for a different message. Reload and try again.',
  guard_key_missing: 'This chat is not configured to accept messages. Contact support.',
  guard_settings_unavailable: 'Chat is not available right now. Try again shortly.',
  guard_decision_unavailable: 'Chat is not available right now. Try again shortly.',
  allowed: 'That message could not be accepted. Try again.',
};

const FALLBACK_COPY = 'That message could not be accepted. Try again.';

function refusalFor(code: GuardReasonCode | string): GateRefusal {
  return { code, detail: REFUSAL_COPY[code] ?? FALLBACK_COPY };
}

/**
 * The published projection of one field, from the decision recorded for it.
 *
 * A block withholds. An admitted decision publishes the sanitized projection it recorded. A
 * replay whose projection was not stored alongside the decision may publish the text in hand
 * only when the decision admitted exactly that text; a redacted decision admitted a different
 * text, so the unchanged input is not its result and the field is withheld instead.
 */
function fieldDisposition(evaluation: GuardEvaluation, text: string): MaterializedVerdict {
  if (evaluation.decision.outcome === 'block') {
    return {
      kind: 'withhold',
      reason: refusalFor(
        evaluation.decision.winningRule ?? evaluation.decision.reasonCodes[0] ?? 'allowed',
      ),
    };
  }
  if (evaluation.fields !== undefined) {
    return {
      kind: 'keep',
      text: evaluation.fields.text,
      redacted: evaluation.decision.outcome === 'redact',
    };
  }
  if (evaluation.decision.outcome === 'allow') return { kind: 'keep', text, redacted: false };
  return {
    kind: 'withhold',
    reason: refusalFor(evaluation.decision.winningRule ?? 'allowed'),
  };
}

/** A stable, opaque scope or identifier from the parts that define one logical candidate. */
function opaque(prefix: string, parts: readonly string[], length = 32): string {
  const digest = createHash('sha256').update(parts.join('\u001f')).digest('hex');
  return `${prefix}${digest.slice(0, length)}`;
}

/** A UUID-shaped identifier derived from a stable seed, so a retry names the same request. */
function stableUuid(seed: string, parts: readonly string[]): string {
  const hex = createHash('sha256').update([seed, ...parts].join('\u001f')).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * The stable delivery scope of one browser submission.
 *
 * A client message id is generated per composer render, so the same value can legitimately
 * appear in two conversations of one company. The stored reference therefore names the
 * session as well, which keeps the per-tenant checkpoint unique to the conversation it
 * belongs to.
 */
function scopedDeliveryRef(sessionId: string, clientMessageId: string): string {
  return `${sessionId}:${clientMessageId}`;
}

function intakeLogicalRequestId(
  companyId: string,
  sessionId: string,
  clientMessageId: string,
): string {
  return stableUuid('web-chat-intake', [companyId, sessionId, clientMessageId]);
}

export interface InboundAdmissionInput {
  readonly companyId: string;
  readonly sessionId: string;
  readonly clientMessageId: string;
  /** The complete submitted body, before any trimming. */
  readonly text: string;
  readonly receivedAt: string;
  readonly caseId?: string;
}

export interface OutboundPublicationInput {
  readonly companyId: string;
  readonly sessionId: string;
  /** The reply message id: one logical delivery per id. */
  readonly messageId: string;
  readonly text: string;
  readonly subject?: string;
  readonly to: ChannelAddress;
  readonly createdAt: string;
  readonly caseId?: string;
  readonly protectedTerms?: readonly string[];
}

export interface MaterializedReviewInput {
  readonly companyId: string;
  readonly sessionId: string;
  /** Stable key for the field being materialized, for example `transcript:<messageId>`. */
  readonly fieldKey: string;
  readonly text: string;
  readonly direction?: 'inbound' | 'outbound';
  readonly at: string;
  readonly caseId?: string;
}

/** One saved reply's field, checked inside the transaction that saves it. */
export interface ReplyFieldInput {
  readonly companyId: string;
  /** The reply the field belongs to: one stable decision set per saved message. */
  readonly messageId: string;
  /** The field's position in the reply, for example `resolutionClaim.summary`. */
  readonly fieldKey: string;
  readonly text: string;
  readonly at: string;
  readonly caseId?: string;
}

export type MaterializedVerdict =
  | { readonly kind: 'keep'; readonly text: string; readonly redacted: boolean }
  | { readonly kind: 'withhold'; readonly reason: GateRefusal }
  | { readonly kind: 'unavailable' };

/** A submission whose untrusted shape was refused after its scope was established. */
export interface InboundRefusalInput {
  readonly companyId: string;
  readonly sessionId: string;
  /** Absent when the submission did not carry a usable delivery id. */
  readonly clientMessageId?: string;
  readonly reason: GuardReasonCode;
  readonly receivedAt: string;
  readonly caseId?: string;
}

export type ResumeInboundVerdict =
  | { readonly kind: 'committed'; readonly text: string; readonly decisionId: string }
  /** Nothing was committed for this scope: ask for fresh input. */
  | { readonly kind: 'not_committed' }
  | { readonly kind: 'unavailable' };

export interface WebContentGate {
  admitInbound(input: InboundAdmissionInput): Promise<InboundVerdict>;
  /**
   * Persist a typed block for an authenticated submission the untrusted shape refused.
   *
   * Empty text, a wrong-typed field, an unknown field or an unusable delivery id all belong
   * to a known company and session, so each leaves a durable decision before the client is
   * told what to do. Nothing from the rejected submission is recorded.
   */
  refuseInbound(input: InboundRefusalInput): Promise<RefusalRecordVerdict>;
  /**
   * Resume the sanitized checkpoint committed for this exact delivery scope.
   *
   * A retry after an unknown outcome carries no text: the content it resumes is the record
   * the intake decision already wrote, so nothing is replayed from a browser and nothing
   * unchecked reaches intake.
   */
  resumeInbound(input: {
    readonly companyId: string;
    readonly sessionId: string;
    readonly clientMessageId: string;
  }): Promise<ResumeInboundVerdict>;
  publishReply(input: OutboundPublicationInput): Promise<OutboundVerdict>;
  /**
   * The same publication decision inside the caller's transaction.
   *
   * The transcript writer uses this so the decision, its send intent and the stored reply row
   * commit together: a message the platform refuses never becomes a saved reply, and a saved
   * reply always has the decision that admitted exactly its text.
   */
  publishReplyWithin(scope: GuardScope, input: OutboundPublicationInput): Promise<OutboundVerdict>;
  /**
   * Check one subsidiary free-text field of a reply inside the caller's transaction.
   *
   * A saved reply says more than its body: a next-step summary, a record label, an external
   * reference and a template id all reach the customer, so each is a candidate in its own
   * right and gets its own decision. The transcript writer calls this for every such field
   * with its own transaction, so the field decision and the row that carries the field commit
   * or roll back together. Field ids are stable per reply, field and value: an unchanged value
   * replays its recorded decision and a changed one is a new decision rather than a conflict
   * against the value it replaced. No send intent is created, so a field check never grants
   * transport authority of its own.
   */
  reviewFieldWithin(scope: GuardScope, input: ReplyFieldInput): Promise<MaterializedVerdict>;
  /**
   * Re-check a value that is about to be materialized for a customer or an operator.
   *
   * A stored message, summary or status detail carries no authority: it was written under an
   * earlier revision, possibly before the field existed at all. This records a
   * `legacy_projection` decision under the current revision and returns the safe text, or a
   * withholding that the caller renders as a bounded status. It creates no send intent, so a
   * read can never become a transport effect.
   */
  reviewMaterialized(input: MaterializedReviewInput): Promise<MaterializedVerdict>;
}

/** A refusal of an authenticated submission was either recorded or the ledger failed. */
export type RefusalRecordVerdict = 'recorded' | 'unavailable';

export interface WebContentGateOptions {
  readonly service: GuardDecisionService;
  /** Absent means admission that needs a durable effect blocks. */
  readonly key?: GuardFingerprintKey;
  /** How long a replay fingerprint is comparable. */
  readonly fingerprintTtlSeconds?: number;
  /**
   * Exact synthetic proof values that must never appear in generic content.
   *
   * The pilot supplies the fixture verification answer here, in memory only: it is never
   * logged, recorded, fingerprinted or passed to a model. Detection happens locally.
   */
  readonly configuredProofs?: readonly string[];
  /**
   * The settings revision in force for a company.
   *
   * A materialized read decides under the revision it names: a tightened revision must
   * re-decide a stored value rather than replay the allow an earlier revision recorded. A
   * composition that omits it reviews values under the code default only.
   */
  readonly activeRevision?: (companyId: string) => Promise<number>;
}

const DEFAULT_FINGERPRINT_TTL_SECONDS = 24 * 60 * 60;

export function createWebContentGate(options: WebContentGateOptions): WebContentGate {
  const ttl = options.fingerprintTtlSeconds ?? DEFAULT_FINGERPRINT_TTL_SECONDS;
  const proofs = options.configuredProofs ?? [];

  const expiry = (from: string): string => {
    const parsed = Date.parse(from);
    const base = Number.isFinite(parsed) ? parsed : Date.now();
    return new Date(base + ttl * 1000).toISOString();
  };

  /**
   * Append the typed block for an authenticated submission the shape refused.
   *
   * This lives on the gate so the controller cannot answer a scoped submission without a
   * durable decision. The reason is one of the bounded registry codes; no field of the
   * rejected submission travels with it.
   */
  const recordRefusal = async (input: InboundRefusalInput): Promise<RefusalRecordVerdict> => {
    const scope = input.clientMessageId ?? input.receivedAt;
    try {
      await options.service.recordRefusal({
        companyId: input.companyId,
        logicalRequestId: stableUuid('web-chat-refused', [
          input.companyId,
          input.sessionId,
          input.reason,
          scope,
        ]),
        stage: 'intake',
        direction: 'inbound',
        channel: 'web_chat',
        actor: { kind: 'customer' },
        reason: input.reason,
        occurredAt: input.receivedAt,
        ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
      });
      return 'recorded';
    } catch {
      return 'unavailable';
    }
  };

  return {
    async admitInbound(input) {
      // A session with no company cannot be scoped; refuse before evaluating anything.
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        return { kind: 'refused', reason: refusalFor('guard_scope_missing') };
      }
      const logicalRequestId = intakeLogicalRequestId(
        input.companyId,
        input.sessionId,
        input.clientMessageId,
      );
      // A whitespace-only submission has nothing to admit and must not create a checkpoint.
      // It is still an authenticated, scoped refusal, so it leaves a durable decision.
      if (input.text.trim().length === 0) {
        const recorded = await recordRefusal({
          companyId: input.companyId,
          sessionId: input.sessionId,
          clientMessageId: input.clientMessageId,
          reason: 'empty_text',
          receivedAt: input.receivedAt,
          ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
        });
        if (recorded === 'unavailable') return { kind: 'unavailable' };
        return { kind: 'refused', reason: refusalFor('empty_text') };
      }
      try {
        const evaluation = await options.service.evaluateContent({
          companyId: input.companyId,
          logicalRequestId,
          stage: 'intake',
          direction: 'inbound',
          channel: 'web_chat',
          actor: { kind: 'customer' },
          // The decision covers the exact admitted projection; the complete submission is
          // only measured, so a padded body is refused on its real length.
          text: input.text.trim(),
          measuredCodeUnits: input.text.length,
          ...(proofs.length === 0 ? {} : { configuredProofs: proofs }),
          ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
          effects: {
            ...(options.key === undefined
              ? {}
              : {
                  fingerprint: {
                    scope: opaque('web_chat:intake:', [input.companyId, input.sessionId, input.clientMessageId]),
                    key: options.key,
                    expiresAt: expiry(input.receivedAt),
                  },
                }),
            inbox: {
              channel: 'web_chat',
              deliveryRef: scopedDeliveryRef(input.sessionId, input.clientMessageId),
            },
          },
        });

        if (evaluation.decision.outcome === 'block' || evaluation.fields === undefined) {
          return {
            kind: 'refused',
            reason: refusalFor(evaluation.decision.winningRule ?? evaluation.decision.reasonCodes[0] ?? 'allowed'),
          };
        }
        return {
          kind: 'admit',
          // The recorded fields are the exact sanitized text the decision covers.
          text: evaluation.fields.text,
          decisionId: evaluation.decision.decisionId,
          ...(evaluation.checkpointId === undefined ? {} : { checkpointId: evaluation.checkpointId }),
          redacted: evaluation.decision.outcome === 'redact',
          replayed: evaluation.replayed,
        };
      } catch (error) {
        return gateFailure(error);
      }
    },

    async refuseInbound(input) {
      return recordRefusal(input);
    },

    async resumeInbound(input) {
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        return { kind: 'not_committed' };
      }
      try {
        const checkpoint = await options.service.readCheckpoint(
          input.companyId,
          'web_chat',
          scopedDeliveryRef(input.sessionId, input.clientMessageId),
        );
        if (checkpoint === null) return { kind: 'not_committed' };
        return {
          kind: 'committed',
          text: checkpoint.fields.text,
          decisionId: checkpoint.decisionId,
        };
      } catch {
        return { kind: 'unavailable' };
      }
    },

    async reviewMaterialized(input) {
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        return { kind: 'withhold', reason: refusalFor('guard_scope_missing') };
      }
      // The rules in force now, not the ones that let this value be stored. The revision is
      // part of the request's identity, so a tightened revision decides the value again
      // instead of replaying the earlier allow; an unchanged revision still replays the one
      // recorded decision, so repeated reads append nothing.
      let revision = 0;
      if (options.activeRevision !== undefined) {
        try {
          revision = await options.activeRevision(input.companyId);
        } catch {
          // An unreadable revision blocks: the caller shows a bounded withheld status.
          return { kind: 'unavailable' };
        }
      }
      // One logical request per (field, value, revision): an unchanged value replays its
      // recorded decision, and a value that legitimately changed is a new decision instead
      // of a conflict against the one it replaced.
      const logicalRequestId = stableUuid('web-chat-materialized', [
        input.companyId,
        input.sessionId,
        input.fieldKey,
        String(revision),
        input.text,
      ]);
      try {
        const evaluation = await options.service.evaluateContent({
          companyId: input.companyId,
          logicalRequestId,
          stage: 'legacy_projection',
          direction: input.direction ?? 'outbound',
          channel: 'web_chat',
          actor: { kind: 'service' },
          // The field's own recorded time, so an unchanged value produces the same decision
          // and a repeat read replays it instead of appending a second row. It creates no send
          // intent: a read can never become a transport effect.
          text: input.text,
          ...(proofs.length === 0 ? {} : { configuredProofs: proofs }),
          ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
          effects:
            options.key === undefined
              ? {}
              : {
                  fingerprint: {
                    scope: opaque('web_chat:materialized:', [
                      input.companyId,
                      input.sessionId,
                      input.fieldKey,
                      String(revision),
                      input.text,
                    ]),
                    key: options.key,
                    expiresAt: expiry(input.at),
                  },
                },
        });
        if (evaluation.decision.outcome === 'block') {
          return {
            kind: 'withhold',
            reason: refusalFor(evaluation.decision.winningRule ?? evaluation.decision.reasonCodes[0] ?? 'allowed'),
          };
        }
        // A replay returns the recorded disposition. Its fields come from the decision when
        // they were stored with it, and otherwise only an allow may keep the value unchanged;
        // a redacted value is never returned raw because its projection is missing.
        return fieldDisposition(evaluation, input.text);
      } catch (error) {
        return gateFailure(error);
      }
    },

    async reviewFieldWithin(scope, input) {
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        return { kind: 'withhold', reason: refusalFor('guard_scope_missing') };
      }
      // One logical request per (reply, field, value): an unchanged value replays, and a value
      // that legitimately changed is a new decision instead of a conflict with the old one.
      const logicalRequestId = stableUuid('web-chat-reply-field', [
        input.companyId,
        input.messageId,
        input.fieldKey,
        input.text,
      ]);
      try {
        const evaluation = await options.service.evaluateContentWithin(scope, {
          companyId: input.companyId,
          logicalRequestId,
          stage: 'preparation',
          direction: 'outbound',
          channel: 'web_chat',
          actor: { kind: 'automation' },
          messageId: input.messageId,
          text: input.text,
          ...(proofs.length === 0 ? {} : { configuredProofs: proofs }),
          ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
          effects:
            options.key === undefined
              ? {}
              : {
                  fingerprint: {
                    scope: opaque('web_chat:reply-field:', [
                      input.companyId,
                      input.messageId,
                      input.fieldKey,
                      input.text,
                    ]),
                    key: options.key,
                    expiresAt: expiry(input.at),
                  },
                },
        });
        return fieldDisposition(evaluation, input.text);
      } catch (error) {
        return gateFailure(error);
      }
    },

    async publishReply(input) {
      return decidePublication((request) => options.service.evaluateContent(request), input);
    },

    async publishReplyWithin(scope, input) {
      return decidePublication(
        (request) => options.service.evaluateContentWithin(scope, request),
        input,
      );
    },
  };

  /**
   * The one outbound decision, whichever transaction it runs in.
   *
   * `evaluate` is either a fresh guard transaction or the caller's own, so the transcript
   * writer and the standalone reader path share the exact same rule, ids and refusal copy.
   */
  async function decidePublication(
    evaluate: (request: ContentRecordRequest) => Promise<GuardEvaluation>,
    input: OutboundPublicationInput,
  ): Promise<OutboundVerdict> {
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        return { kind: 'withhold', reason: refusalFor('guard_scope_missing') };
      }
      const logicalRequestId = stableUuid('web-chat-reply', [input.companyId, input.sessionId, input.messageId]);
      try {
        const evaluation = await evaluate({
          companyId: input.companyId,
          logicalRequestId,
          stage: 'preparation',
          direction: 'outbound',
          channel: 'web_chat',
          actor: { kind: 'automation' },
          text: input.text,
          ...(input.subject === undefined ? {} : { subject: input.subject }),
          ...(proofs.length === 0 ? {} : { configuredProofs: proofs }),
          ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
          ...(input.protectedTerms === undefined ? {} : { protectedTerms: input.protectedTerms }),
          // The reply the decision admits, so the row it publishes can be traced to the
          // decision that admitted exactly this text.
          messageId: input.messageId,
          effects: {
            ...(options.key === undefined
              ? {}
              : {
                  fingerprint: {
                    scope: opaque('web_chat:reply:', [input.companyId, input.sessionId, input.messageId]),
                    key: options.key,
                    expiresAt: expiry(input.createdAt),
                  },
                }),
            outbox: { channel: 'web_chat', recipient: input.to },
          },
        });

        if (evaluation.decision.outcome === 'block') {
          return {
            kind: 'withhold',
            reason: refusalFor(evaluation.decision.winningRule ?? evaluation.decision.reasonCodes[0] ?? 'allowed'),
            decisionId: evaluation.decision.decisionId,
          };
        }
        return {
          kind: 'publish',
          // On an equal replay the fingerprint proved this is the recorded content, so the
          // admitted projection is the decision's fields or, when a replay pruned them, the
          // same text the original decision admitted.
          text: evaluation.fields?.text ?? input.text,
          decisionId: evaluation.decision.decisionId,
          ...(evaluation.intentId === undefined ? {} : { intentId: evaluation.intentId }),
          redacted: evaluation.decision.outcome === 'redact',
        };
      } catch (error) {
        return gateFailure(error);
      }
  }
}

/**
 * Storage faults stop admission and publication. A guard conflict rolls back with no durable
 * state, so the caller may retry; an unavailable ledger is a retryable service failure, never
 * an acknowledgement.
 */
function gateFailure(error: unknown): { kind: 'unavailable' } {
  if (
    error instanceof GuardUnavailableError ||
    error instanceof GuardConflictError ||
    error instanceof GuardKeyRequiredError
  ) {
    return { kind: 'unavailable' };
  }
  return { kind: 'unavailable' };
}

/** The ceiling a browser submission is first compared against, exposed for the UI copy. */
export const WEB_CHAT_BODY_CEILING = CODE_CEILINGS.messageBodyCodeUnits;
