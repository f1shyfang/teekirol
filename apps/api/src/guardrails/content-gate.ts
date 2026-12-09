import { createHash } from 'node:crypto';

import { webChatMessageId } from '@teekirol/integrations';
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
  type ContentProjectionField,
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
      /**
       * The decided value of every field the preparation covered, keyed by its stable name.
       *
       * The body alone is not the reply: the claim's discriminator, its members and a template
       * id reach the customer too, and they were decided with the body in this same evaluation.
       * They are handed back from the stored projection so the caller reconstructs the claim
       * from the decided values instead of re-deciding, or re-using, its own copy.
       */
      readonly values?: Readonly<Record<string, string>>;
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

/**
 * A stable, opaque scope or identifier from the parts that define one logical candidate.
 *
 * The parts must be scope only: a tenant, a conversation, a field name, a record id, a
 * revision. Neither helper is ever handed candidate text, a length, a match count or a keyed
 * digest of the content, because both produce a value that is served to operators — a scope
 * string or an audited request identifier — and such a value must not let a reader confirm a
 * guess at what was written.
 */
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
  /** The conversation's channel address: part of the contract message id, never a request field. */
  readonly address: string;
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
  /**
   * Every other value the reply delivers, from the shared `outboundProjectionFields`.
   *
   * A reply says more than its body, so the writer hands the complete field list here and the
   * body and the claim are decided, keyed and stored as one candidate: the outbox projection
   * holds the decided value of each of them, and a resubmission that changes one is a linked
   * refusal instead of a second decision taken behind the recorded one. A caller that delivers
   * no such field — a plain text reply — omits it and is decided on its body alone.
   */
  readonly projectionFields?: readonly ContentProjectionField[];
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
  /**
   * The opaque reference a route that has no delivery id names its own submission by.
   *
   * It is routing metadata for the decision's identity only: it is never derived from, compared
   * with or recorded beside the rejected content, and a route that supplies none still leaves a
   * durable decision identified by the instant it arrived.
   */
  readonly submissionRef?: string;
  readonly reason: GuardReasonCode;
  readonly receivedAt: string;
  readonly caseId?: string;
}

export type ResumeInboundVerdict =
  | {
      readonly kind: 'committed';
      readonly text: string;
      readonly decisionId: string;
      readonly checkpointId: string;
      /** The contract message id the decision was recorded for, when it recorded one. */
      readonly messageId?: string;
    }
  /** Nothing was committed for this scope: ask for fresh input. */
  | { readonly kind: 'not_committed' }
  | { readonly kind: 'unavailable' };

/**
 * The server-only read of the content already admitted for one conversation and delivery.
 *
 * Intake depends on this, not on the text a caller hands it. The record it returns was written
 * by the intake decision in the same transaction as that decision, so its text, its decision
 * and its message identity are the ones the platform actually admitted for this tenant and
 * this conversation.
 */
export interface CheckedInboundResolver {
  resumeInbound(input: {
    readonly companyId: string;
    readonly sessionId: string;
    readonly clientMessageId: string;
  }): Promise<ResumeInboundVerdict>;
}

/** The linkage of an admitted pre-case message to the case it was attached to. */
export interface CaseAttachmentInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly messageId: string;
  /** The intake decision that admitted the message before the case existed. */
  readonly intakeDecisionId: string;
  readonly at: string;
  /**
   * The conversation and client delivery the attachment is for, as the intake resolved them.
   *
   * These are the server's own names for the delivery: they come from the session the caller
   * authenticated and the delivery it accepted, not from the submitted message. They are what
   * lets an admission written before message ids were recorded be attached by its exact scoped
   * delivery instead of being stranded.
   */
  readonly delivery?: {
    readonly sessionId: string;
    /** The conversation address the session resolved to. */
    readonly address: string;
    readonly clientMessageId: string;
  };
}

export type CaseAttachmentVerdict =
  /** The linkage is recorded. `replayed` means this exact link already existed. */
  | { readonly kind: 'linked'; readonly decisionId: string; readonly replayed: boolean }
  /** No admitting intake decision covers this case and message, so nothing is linked. */
  | { readonly kind: 'refused'; readonly reason: GateRefusal }
  /** The ledger could not record the link: attach nothing and answer retryably. */
  | { readonly kind: 'unavailable' };

/**
 * The append-only writer for that linkage, usable inside a caller's own transaction.
 *
 * The transcript writer and the message repository share the store's transaction, so the
 * case/message attach and the decision that records it commit or roll back together.
 */
export interface CaseAttachmentLinker {
  linkCase(input: CaseAttachmentInput): Promise<CaseAttachmentVerdict>;
  linkCaseWithin(scope: GuardScope, input: CaseAttachmentInput): Promise<CaseAttachmentVerdict>;
}

export interface WebContentGate extends CheckedInboundResolver, CaseAttachmentLinker {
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
   * unchecked reaches intake. Intake uses it as the only source of admitted content, which is
   * why it also returns the decision and the contract message id that record was written for.
   */
  resumeInbound(input: {
    readonly companyId: string;
    readonly sessionId: string;
    readonly clientMessageId: string;
  }): Promise<ResumeInboundVerdict>;
  /**
   * Record that an admitted pre-case message became this case's message.
   *
   * It is append-only and linked to the intake decision, so the ledger keeps both events: the
   * refusal or allow taken before the case existed, and the attachment that followed it. The
   * disposition is the one already recorded, so attaching never creates an approval.
   */
  linkCase(input: CaseAttachmentInput): Promise<CaseAttachmentVerdict>;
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
   * or roll back together. Field ids are stable per reply and field, never per value: an
   * unchanged value replays its recorded decision, and a value that differs from the recorded
   * one is a linked refusal that withholds the field rather than an identifier derived from the
   * text. No send intent is created, so a field check never grants transport authority of its
   * own.
   */
  reviewFieldWithin(scope: GuardScope, input: ReplyFieldInput): Promise<MaterializedVerdict>;
  /**
   * The same field decision when the caller has no transaction to share.
   *
   * A simulated transcript that keeps its own rows is not inside the guard's store, so the
   * field decision commits on its own. It is still the same slot, the same rules and the same
   * exactness, and it still creates no send intent.
   */
  reviewField(input: ReplyFieldInput): Promise<MaterializedVerdict>;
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
    const scope = input.clientMessageId ?? input.submissionRef ?? input.receivedAt;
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

  /**
   * The attachment request for one case link.
   *
   * The scoped delivery is derived here, from the conversation and client delivery intake
   * authenticated — never from the submitted message — so a pre-message-id admission can only
   * be attached through the exact delivery the platform itself wrote.
   */
  const attachmentRequest = (input: CaseAttachmentInput) => ({
    companyId: input.companyId,
    caseId: input.caseId,
    messageId: input.messageId,
    intakeDecisionId: input.intakeDecisionId,
    at: input.at,
    ...(input.delivery === undefined
      ? {}
      : {
          legacyDelivery: {
            channel: 'web_chat' as const,
            deliveryRef: scopedDeliveryRef(input.delivery.sessionId, input.delivery.clientMessageId),
            logicalRequestId: intakeLogicalRequestId(
              input.companyId,
              input.delivery.sessionId,
              input.delivery.clientMessageId,
            ),
            messageId: webChatMessageId({
              companyId: input.companyId,
              address: input.delivery.address,
              clientMessageId: input.delivery.clientMessageId,
            }),
          },
        }),
  });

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
      // A conversation acquires its case after its first submission was admitted. The case is
      // therefore not part of the admission scope: the scope is the stored admission for this
      // tenant, conversation and delivery, and the case the message became is recorded as the
      // explicit attachment beside it. Resolving the recorded scope here — rather than taking
      // the case this attempt happens to know — keeps a resubmission of the same delivery equal
      // after the case exists, without relaxing what any other channel binds.
      let alreadyStored = false;
      let storedCaseId: string | undefined;
      try {
        const stored = await options.service.readCheckpoint(
          input.companyId,
          'web_chat',
          scopedDeliveryRef(input.sessionId, input.clientMessageId),
        );
        if (stored !== null) {
          alreadyStored = true;
          const original = await options.service.readDecision(input.companyId, stored.decisionId);
          // A checkpoint that names no readable decision is an integrity fault: nothing may be
          // admitted on the strength of it.
          if (original === null) return { kind: 'unavailable' };
          storedCaseId = original.caseId;
          if (
            input.caseId !== undefined &&
            storedCaseId !== undefined &&
            input.caseId !== storedCaseId
          ) {
            // The conversation may grow the case it acquired; it may never swap in another.
            const recorded = await recordRefusal({
              companyId: input.companyId,
              sessionId: input.sessionId,
              clientMessageId: input.clientMessageId,
              reason: 'replay_conflict',
              receivedAt: input.receivedAt,
              caseId: input.caseId,
            });
            if (recorded === 'unavailable') return { kind: 'unavailable' };
            return { kind: 'refused', reason: refusalFor('replay_conflict') };
          }
        }
      } catch {
        return { kind: 'unavailable' };
      }
      // The recorded case, never the one this attempt has since learned about: an unchanged
      // resubmission therefore compares equal to the admission it already has.
      const candidateCaseId = alreadyStored ? storedCaseId : input.caseId;
      // The contract message this admission covers, derived from the conversation the session
      // resolved to. It is written on the decision itself as well as on the checkpoint, so the
      // case attachment that follows can prove the cited admission is the one for this exact
      // message rather than one for another delivery in the same conversation.
      const messageId = webChatMessageId({
        companyId: input.companyId,
        address: input.address,
        clientMessageId: input.clientMessageId,
      });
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
          ...(candidateCaseId === undefined ? {} : { caseId: candidateCaseId }),
          messageId,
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
              messageId,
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
          checkpointId: checkpoint.checkpointId,
          ...(checkpoint.messageId === undefined ? {} : { messageId: checkpoint.messageId }),
        };
      } catch {
        return { kind: 'unavailable' };
      }
    },

    async linkCase(input) {
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        return { kind: 'refused', reason: refusalFor('guard_scope_missing') };
      }
      try {
        const linked = await options.service.recordAttachment(attachmentRequest(input));
        return { kind: 'linked', decisionId: linked.decision.decisionId, replayed: !linked.created };
      } catch (error) {
        return attachmentFailure(error);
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
      // One slot per (field, revision), and the audited identifier names only that slot — never
      // the value, its length or any digest of it. Equality for a repeated read is established
      // by the restricted keyed fingerprint recorded beside the decision, so the identifier
      // cannot be used to test a guess at the stored content. A value that has legitimately
      // changed takes the next sequence at this same content-free slot, which keeps its own
      // decision without naming the text.
      const logicalRequestId = stableUuid('web-chat-materialized', [
        input.companyId,
        input.sessionId,
        input.fieldKey,
        String(revision),
      ]);
      const request = {
        companyId: input.companyId,
        logicalRequestId,
        stage: 'legacy_projection' as const,
        direction: input.direction ?? ('outbound' as const),
        channel: 'web_chat' as const,
        actor: { kind: 'service' as const },
        text: input.text,
        ...(proofs.length === 0 ? {} : { configuredProofs: proofs }),
        ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
      };
      try {
        const evaluation =
          options.key === undefined
            ? await options.service.evaluateContent({ ...request, evaluationSequence: 1 })
            : await options.service.evaluateMaterialized({
                ...request,
                fingerprint: {
                  scope: opaque(
                    'web_chat:materialized:',
                    [input.companyId, input.sessionId, input.fieldKey, String(revision)],
                    24,
                  ),
                  key: options.key,
                  expiresAt: expiry(input.at),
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
      return reviewFieldWith(scope, input);
    },

    async reviewField(input) {
      return reviewFieldWith(null, input);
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

    async linkCaseWithin(scope, input) {
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        return { kind: 'refused', reason: refusalFor('guard_scope_missing') };
      }
      try {
        const linked = await options.service.recordAttachmentWithin(scope, attachmentRequest(input));
        return { kind: 'linked', decisionId: linked.decision.decisionId, replayed: !linked.created };
      } catch (error) {
        return attachmentFailure(error);
      }
    },
  };

  /**
   * Decide one subsidiary field of a reply.
   *
   * `scope` is the caller's transaction when the field commits beside the row that carries it,
   * and `null` when the caller has no transaction of its own — a simulated transcript, for
   * example — so the decision takes its own. The rule is identical either way: one slot per
   * reply and field, and no send intent, so a field check never grants transport authority.
   */
  async function reviewFieldWith(
    scope: GuardScope | null,
    input: ReplyFieldInput,
  ): Promise<MaterializedVerdict> {
    if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
      return { kind: 'withhold', reason: refusalFor('guard_scope_missing') };
    }
    // One slot per (reply, field), never per value. The audited identifier must not change
    // with the text it decides: a repeat read is proved equal by the restricted keyed
    // fingerprint, and a changed value takes the next sequence at the same slot.
    const logicalRequestId = stableUuid('web-chat-reply-field', [
      input.companyId,
      input.messageId,
      input.fieldKey,
    ]);
    const request = {
      companyId: input.companyId,
      logicalRequestId,
      stage: 'preparation' as const,
      direction: 'outbound' as const,
      channel: 'web_chat' as const,
      actor: { kind: 'automation' as const },
      messageId: input.messageId,
      text: input.text,
      ...(proofs.length === 0 ? {} : { configuredProofs: proofs }),
      ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
    };
    // The restricted keyed comparison covers the field slot, never the value's text, so a
    // repeat read is proved equal without the audited identifier naming the content.
    const fingerprintScope = opaque(
      'web_chat:reply-field:',
      [input.companyId, input.messageId, input.fieldKey],
      24,
    );
    try {
      let evaluation: GuardEvaluation;
      if (scope === null) {
        evaluation =
          options.key === undefined
            ? await options.service.evaluateContent({ ...request, evaluationSequence: 1 })
            : await options.service.evaluateMaterialized({
                ...request,
                fingerprint: { scope: fingerprintScope, key: options.key, expiresAt: expiry(input.at) },
              });
      } else {
        evaluation =
          options.key === undefined
            ? await options.service.evaluateContentWithin(scope, {
                ...request,
                evaluationSequence: 1,
              })
            : await options.service.evaluateMaterializedWithin(scope, {
                ...request,
                fingerprint: { scope: fingerprintScope, key: options.key, expiresAt: expiry(input.at) },
              });
      }
      return fieldDisposition(evaluation, input.text);
    } catch (error) {
      return gateFailure(error);
    }
  }

  /**
   * The one outbound decision, whichever transaction it runs in.
   *
   * `evaluate` is either a fresh guard transaction or the caller's own, so the transcript
   * writer and the standalone reader path share the exact same rule, ids and refusal copy.
   *
   * The body and every other value the reply delivers are one candidate: the field list is
   * frozen before the decision is taken and handed to the same preparation evaluation that
   * writes the outbox projection, so the decision, its keyed candidate, its send intent and the
   * stored field values cover the whole reply together. Nothing is resolved from the caller's
   * copy afterwards — the body published is the projection the decision stored, and a decision
   * that stored none authorizes nothing.
   */
  async function decidePublication(
    evaluate: (request: ContentRecordRequest) => Promise<GuardEvaluation>,
    input: OutboundPublicationInput,
  ): Promise<OutboundVerdict> {
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        return { kind: 'withhold', reason: refusalFor('guard_scope_missing') };
      }
      // The complete projection, bound once: the decision, the keyed candidate, the send intent
      // and the stored values all describe this one immutable list.
      const projectionFields = input.projectionFields ?? [];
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
          ...(projectionFields.length === 0 ? {} : { projectionFields }),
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
        // Only the stored projection may be published, and only as the send intent the decision
        // committed it to. A replay that stored neither, or only one of them, authorizes no
        // text at all: publishing the raw input instead would send content this decision never
        // read — and text with no outbox to carry it — so the reply is withheld.
        const fields = evaluation.fields;
        const intentId = evaluation.intentId;
        if (fields === undefined || intentId === undefined) {
          return {
            kind: 'withhold',
            reason: refusalFor('authority_missing'),
            decisionId: evaluation.decision.decisionId,
          };
        }
        return {
          kind: 'publish',
          text: fields.text,
          decisionId: evaluation.decision.decisionId,
          intentId,
          ...(fields.values === undefined ? {} : { values: fields.values }),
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

/**
 * A linkage that cannot be recorded leaves the message unattached.
 *
 * The intake decision it continues is read inside the same transaction as the append, so a
 * missing, blocked or mismatched prior decision is an integrity failure rather than a policy
 * refusal: the caller attaches nothing and answers retryably.
 */
function attachmentFailure(error: unknown): CaseAttachmentVerdict {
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
