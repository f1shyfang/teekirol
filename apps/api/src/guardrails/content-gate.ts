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
  type RefusalRecordRequest,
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
 *
 * It is exported so a store that admits a submission inside its own transaction names the same
 * delivery scope as the standalone admission: one checkpoint per scoped delivery, whoever
 * writes it.
 */
export function scopedDeliveryRef(sessionId: string, clientMessageId: string): string {
  return `${sessionId}:${clientMessageId}`;
}

/**
 * The audited logical request of one browser submission's intake.
 *
 * Derived from the tenant and the scoped delivery only, never from the text it decides, so a
 * resubmission names the same request and the scoped admission records the same identity the
 * standalone one does.
 */
export function intakeLogicalRequestId(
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
   * The same admission inside the transaction the caller already owns.
   *
   * A store that writes the admitted message and the decision that admits it in one commit
   * cannot open a second transaction around the decision, so it passes the scope it already
   * holds. It is the same rule as the standalone admission — the same stable identifiers, the
   * same measurement of the complete body, the same proof detection, the same checkpoint replay
   * and case comparison, and the same admitted text — and every refusal it takes is recorded in
   * that same commit. It reads and writes only the guard's own scoped stores, so it never opens
   * a transaction of its own.
   *
   * This is also the owned API's admission discipline. The actual projection is decided before
   * the delivery's keyed binding, so a submission the policy refuses commits one bounded refusal
   * and nothing else: no replay fingerprint, no checkpoint, and no spent admission for content
   * the policy has not refused. A configuration the guard cannot read answers unavailable rather
   * than recording a block, so the caller's transaction rolls back and the delivery stays
   * retryable.
   */
  admitInboundWithin(scope: GuardScope, input: InboundAdmissionInput): Promise<InboundVerdict>;
  /**
   * Persist a typed block for an authenticated submission the untrusted shape refused.
   *
   * Empty text, a wrong-typed field, an unknown field or an unusable delivery id all belong
   * to a known company and session, so each leaves a durable decision before the client is
   * told what to do. Nothing from the rejected submission is recorded.
   */
  refuseInbound(input: InboundRefusalInput): Promise<RefusalRecordVerdict>;
  /**
   * The same typed block inside a transaction the caller already owns.
   *
   * An owned submission whose scope, shape, size or busy state is refused has already been
   * authenticated and resolved, so the refusal belongs to that tenant and conversation — but the
   * caller's admission transaction must not open a second one to record it. It passes the scope it
   * already holds, so the bounded reason it names commits or rolls back with the work it answers
   * for. `unavailable` means the ledger could not record the block: the caller rolls back and
   * answers retryably rather than refusing without an audit.
   */
  refuseInboundWithin(scope: GuardScope, input: InboundRefusalInput): Promise<RefusalRecordVerdict>;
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

/**
 * The exact typed refusal for one authenticated submission.
 *
 * Pure, and built from scope only: the identifier names the reason and the delivery the
 * submission was refused under, so nothing from the rejected content enters the decision. A
 * submission that carries no usable delivery id names the instant it arrived, so the block
 * still has a stable scope.
 */
function refusalRequest(input: InboundRefusalInput): RefusalRecordRequest {
  const scope = input.clientMessageId ?? input.submissionRef ?? input.receivedAt;
  return {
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
  };
}

/**
 * Record one typed refusal, in whichever transaction the caller records it.
 *
 * `record` is the guard's refusal append — its own transaction, or the caller's own for a store
 * that commits the block beside its rows — so both paths leave the same typed block for the
 * same submission.
 */
async function recordRefusalWith(
  record: (request: RefusalRecordRequest) => Promise<GuardEvaluation>,
  input: InboundRefusalInput,
): Promise<RefusalRecordVerdict> {
  try {
    await record(refusalRequest(input));
    return 'recorded';
  } catch {
    return 'unavailable';
  }
}

/**
 * The refusal scope of one admission that never reached content evaluation.
 *
 * An empty submission and a reuse of an already recorded delivery are both authenticated and
 * scoped, so each leaves a typed block; neither carries any part of the rejected text.
 */
function admissionRefusal(
  input: InboundAdmissionInput,
  reason: GuardReasonCode,
): InboundRefusalInput {
  return {
    companyId: input.companyId,
    sessionId: input.sessionId,
    clientMessageId: input.clientMessageId,
    reason,
    receivedAt: input.receivedAt,
    ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
  };
}

/** The part of an intake candidate that is not the submission itself. */
interface IntakeCandidateParts {
  /** The case the admission is taken for: the recorded one on a retry, else the caller's. */
  readonly caseId?: string;
  /** Exact synthetic proof values that must never be admitted or fingerprinted. */
  readonly configuredProofs: readonly string[];
  /** The restricted keyed comparison; absent when the composition holds no key. */
  readonly fingerprint?: {
    readonly key: GuardFingerprintKey;
    readonly expiresAt: string;
  };
}

/**
 * The exact intake candidate and effects for one browser submission.
 *
 * Pure: every identifier comes from the delivery scope the session authenticated, the complete
 * body is measured before the admitted projection is trimmed, and the proof values travel with
 * the candidate that detects them. The standalone admission and the scoped one therefore decide
 * the same request, under the same keyed comparison and the same checkpoint.
 */
function intakeCandidate(
  input: InboundAdmissionInput,
  parts: IntakeCandidateParts,
): ContentRecordRequest {
  // The contract message this admission covers, derived from the conversation the session
  // resolved to. It is written on the decision itself as well as on the checkpoint, so the case
  // attachment that follows can prove the cited admission is the one for this exact message
  // rather than one for another delivery in the same conversation.
  const messageId = webChatMessageId({
    companyId: input.companyId,
    address: input.address,
    clientMessageId: input.clientMessageId,
  });
  const fingerprint = parts.fingerprint;
  return {
    companyId: input.companyId,
    logicalRequestId: intakeLogicalRequestId(
      input.companyId,
      input.sessionId,
      input.clientMessageId,
    ),
    stage: 'intake',
    direction: 'inbound',
    channel: 'web_chat',
    actor: { kind: 'customer' },
    // The decision covers the exact admitted projection; the complete submission is only
    // measured, so a padded body is refused on its real length.
    text: input.text.trim(),
    measuredCodeUnits: input.text.length,
    ...(parts.configuredProofs.length === 0
      ? {}
      : { configuredProofs: parts.configuredProofs }),
    ...(parts.caseId === undefined ? {} : { caseId: parts.caseId }),
    messageId,
    effects: {
      ...(fingerprint === undefined
        ? {}
        : {
            fingerprint: {
              scope: opaque('web_chat:intake:', [
                input.companyId,
                input.sessionId,
                input.clientMessageId,
              ]),
              key: fingerprint.key,
              expiresAt: fingerprint.expiresAt,
            },
          }),
      inbox: {
        channel: 'web_chat',
        deliveryRef: scopedDeliveryRef(input.sessionId, input.clientMessageId),
        messageId,
      },
    },
  };
}

/** What the admission already recorded for this delivery says about the case. */
type RecordedCaseCheck =
  | { readonly kind: 'clear'; readonly caseId?: string }
  /** The conversation would adopt a different case than the one it recorded. */
  | { readonly kind: 'conflict' }
  /** The recorded checkpoint names no readable decision: nothing may be admitted on it. */
  | { readonly kind: 'unreadable' };

/**
 * Compare the case this attempt names with the one the delivery recorded.
 *
 * Pure: it reads nothing and records nothing. A conversation acquires its case after its first
 * submission was admitted, so the case is not part of the admission scope — the scope is the
 * stored admission for this tenant, conversation and delivery, and the case the message became
 * is recorded as the explicit attachment beside it. The recorded case therefore decides what a
 * resubmission is compared against: the conversation may grow the case it has, it may never
 * swap in another, and an unchanged resubmission compares equal to the admission it already has.
 */
function recordedCase(
  stored: { readonly decisionId: string } | null,
  recorded: { readonly caseId?: string } | null,
  attemptedCaseId: string | undefined,
): RecordedCaseCheck {
  if (stored === null) {
    return attemptedCaseId === undefined
      ? { kind: 'clear' }
      : { kind: 'clear', caseId: attemptedCaseId };
  }
  // A checkpoint that names no readable decision is an integrity fault, not a fresh start.
  if (recorded === null) return { kind: 'unreadable' };
  if (
    attemptedCaseId !== undefined &&
    recorded.caseId !== undefined &&
    attemptedCaseId !== recorded.caseId
  ) {
    return { kind: 'conflict' };
  }
  // The recorded case, never the one this attempt has since learned about.
  return recorded.caseId === undefined
    ? { kind: 'clear' }
    : { kind: 'clear', caseId: recorded.caseId };
}

/**
 * The verdict one intake evaluation yields.
 *
 * Only the recorded decision may admit: a block, or an evaluation that stored no admitted
 * projection, is refused with the fixed copy for its winning reason, and an admitted one hands
 * back the exact sanitized text the decision covers — never the caller's own copy.
 */
function admissionVerdict(evaluation: GuardEvaluation): InboundVerdict {
  const fields = evaluation.fields;
  if (evaluation.decision.outcome === 'block' || fields === undefined) {
    return {
      kind: 'refused',
      reason: refusalFor(
        evaluation.decision.winningRule ?? evaluation.decision.reasonCodes[0] ?? 'allowed',
      ),
    };
  }
  return {
    kind: 'admit',
    // The recorded fields are the exact sanitized text the decision covers.
    text: fields.text,
    decisionId: evaluation.decision.decisionId,
    ...(evaluation.checkpointId === undefined ? {} : { checkpointId: evaluation.checkpointId }),
    redacted: evaluation.decision.outcome === 'redact',
    replayed: evaluation.replayed,
  };
}

/**
 * The three things a standalone admission and a scoped one do differently.
 *
 * `recorded` reads the admission already stored for this delivery, `refuse` appends a typed
 * block, `candidate` builds the request for the case it resolved to, and `evaluate` decides it.
 * Each is bound to the transaction its caller holds — the guard's own, or the caller's.
 */
interface AdmissionSeams {
  readonly recorded: () => Promise<RecordedCaseCheck>;
  readonly refuse: (reason: GuardReasonCode) => Promise<RefusalRecordVerdict>;
  readonly candidate: (caseId: string | undefined) => ContentRecordRequest;
  readonly evaluate: (request: ContentRecordRequest) => Promise<GuardEvaluation>;
}

/**
 * The checked intake decision, whichever transaction it runs in.
 *
 * One rule for both callers: an authenticated empty submission and a reuse of an already
 * recorded delivery each leave a typed block, the recorded case decides what a retry is
 * compared against, and only the recorded decision may admit text. The seams supply the
 * transaction; nothing here opens one.
 */
async function admitChecked(
  input: InboundAdmissionInput,
  seams: AdmissionSeams,
): Promise<InboundVerdict> {
  // A session with no company cannot be scoped; refuse before evaluating anything.
  if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
    return { kind: 'refused', reason: refusalFor('guard_scope_missing') };
  }
  // A whitespace-only submission has nothing to admit and must not create a checkpoint. It is
  // still an authenticated, scoped refusal, so it leaves a durable decision.
  if (input.text.trim().length === 0) {
    const recorded = await seams.refuse('empty_text');
    if (recorded === 'unavailable') return { kind: 'unavailable' };
    return { kind: 'refused', reason: refusalFor('empty_text') };
  }
  let recorded: RecordedCaseCheck;
  try {
    recorded = await seams.recorded();
  } catch {
    return { kind: 'unavailable' };
  }
  // A checkpoint whose decision cannot be read authorizes nothing.
  if (recorded.kind === 'unreadable') return { kind: 'unavailable' };
  if (recorded.kind === 'conflict') {
    const refused = await seams.refuse('replay_conflict');
    if (refused === 'unavailable') return { kind: 'unavailable' };
    return { kind: 'refused', reason: refusalFor('replay_conflict') };
  }
  try {
    return admissionVerdict(await seams.evaluate(seams.candidate(recorded.caseId)));
  } catch (error) {
    return gateFailure(error);
  }
}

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
  const recordRefusal = (input: InboundRefusalInput): Promise<RefusalRecordVerdict> =>
    recordRefusalWith((request) => options.service.recordRefusal(request), input);

  /**
   * The same block inside a transaction the caller already owns.
   *
   * A store that commits the admitted message beside the block cannot open a second transaction
   * around it, so the refusal is appended in the scope it already holds.
   */
  const recordRefusalWithin = (
    scope: GuardScope,
    input: InboundRefusalInput,
  ): Promise<RefusalRecordVerdict> =>
    recordRefusalWith((request) => options.service.recordRefusalWithin(scope, request), input);

  /** The intake candidate for one submission, under this composition's key and proofs. */
  const candidateFor =
    (input: InboundAdmissionInput) =>
    (caseId: string | undefined): ContentRecordRequest =>
      intakeCandidate(input, {
        ...(caseId === undefined ? {} : { caseId }),
        configuredProofs: proofs,
        ...(options.key === undefined
          ? {}
          : { fingerprint: { key: options.key, expiresAt: expiry(input.receivedAt) } }),
      });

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
      return admitChecked(input, {
        recorded: async () => {
          const stored = await options.service.readCheckpoint(
            input.companyId,
            'web_chat',
            scopedDeliveryRef(input.sessionId, input.clientMessageId),
          );
          return recordedCase(
            stored,
            stored === null
              ? null
              : await options.service.readDecision(input.companyId, stored.decisionId),
            input.caseId,
          );
        },
        refuse: (reason) => recordRefusal(admissionRefusal(input, reason)),
        candidate: candidateFor(input),
        evaluate: (request) => options.service.evaluateContent(request),
      });
    },

    async admitInboundWithin(scope, input) {
      // The same admission in the caller's transaction: the recorded delivery is read through
      // the caller's scope, so the comparison and the decision that follows see one snapshot and
      // no second transaction is opened.
      return admitChecked(input, {
        recorded: async () => {
          const stored = await scope.inbox.find(
            input.companyId,
            'web_chat',
            scopedDeliveryRef(input.sessionId, input.clientMessageId),
          );
          return recordedCase(
            stored,
            stored === null
              ? null
              : await scope.decisions.findById(input.companyId, stored.decisionId),
            input.caseId,
          );
        },
        refuse: (reason) => recordRefusalWithin(scope, admissionRefusal(input, reason)),
        candidate: candidateFor(input),
        // The owned API's own intake discipline: the actual projection is decided before this
        // delivery's keyed binding is computed, so a submission the policy blocks leaves one
        // bounded refusal instead of a claimed fingerprint or a spent admission. An unreadable
        // configuration is a retryable guard fault here, so the caller's transaction rolls back
        // and the delivery is not consumed.
        evaluate: (request) =>
          options.service.evaluateContentWithin(scope, request, 'api_owned_intake'),
      });
    },

    async refuseInbound(input) {
      return recordRefusal(input);
    },

    async refuseInboundWithin(scope, input) {
      return recordRefusalWithin(scope, input);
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
