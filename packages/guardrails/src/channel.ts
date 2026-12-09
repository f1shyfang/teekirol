import { createHash } from 'node:crypto';

import {
  guardOutboundProviderRoutingSchema,
  guardSanitizedFieldsOf,
  type Channel,
  type ChannelAddress,
  type GuardInboundDeliveryFacts,
  type GuardOutboundProviderRouting,
  type GuardProjectedField,
  type GuardReasonCode,
  type GuardSanitizedFields,
  type GuardTemplateRef,
} from '@teekirol/shared-types';

import type { GuardFingerprintKey } from './binding.js';
import { inboundDeliveryWitness } from './binding.js';
import type { ContentEndpointLimits } from './content.js';
import { deterministicGuardId } from './ids.js';
import type { GuardClock, GuardIntentStatus, GuardIntakeStatus } from './ports.js';
import {
  GuardConflictError,
  GuardKeyRequiredError,
  GuardUnavailableError,
  type GuardDecisionService,
  type ParkedDispatch,
} from './service.js';

/**
 * The channel-facing content guard.
 *
 * One instance is shared by every independent channel package. Each channel adapter hands it
 * one logical candidate — an authenticated delivery item or one planned send — and receives
 * a typed disposition. The adapter never sees a reason string, a span, a matched value or a
 * database column: it sees `admit` with the sanitized projection, `refuse` with a bounded
 * code, or `unavailable`, which the caller answers with a retryable service failure.
 *
 * Identity is derived, not supplied. The logical request for an inbound item is a function
 * of the authenticated company, the channel, the authenticated endpoint and the provider
 * event, so a provider retry names the same request and a second provider event cannot
 * collide with the first. The replay fingerprint is keyed by that same scope, so resubmitting
 * one delivery with different text is a conflict instead of a second, non-conflicting row.
 *
 * Ordering follows the specification. An inbound item has its decision committed with a
 * sanitized checkpoint *before* the adapter touches a ledger or a conversation. An outbound
 * item has its decision and its exact sanitized intent committed *before* any provider I/O,
 * and that intent is then claimed with one local dispatch attempt, so an unknown provider
 * result is never auto-resent.
 *
 * Fail-closed rules:
 * - no fingerprint key means admission that needs a durable effect blocks;
 * - no settings revision, a malformed one, or an unavailable ledger is retryable, never an
 *   acknowledgement;
 * - an absent guard altogether is the caller's problem: every adapter refuses without one.
 */

export interface ChannelContentGuardOptions {
  readonly service: GuardDecisionService;
  readonly clock: GuardClock;
  /** Absent means every admission or send that needs a durable effect blocks. */
  readonly key?: GuardFingerprintKey;
  /** How long a replay fingerprint stays comparable. */
  readonly fingerprintTtlSeconds?: number;
  /** Lease for one local dispatch attempt. */
  readonly claimLeaseSeconds?: number;
}

/** The authenticated scope one channel item belongs to. Never read from a request body. */
export interface ChannelGuardScope {
  readonly companyId: string;
  readonly channel: Channel;
  /**
   * The authenticated endpoint that produced the item: a mailbox, a provisioned number, a
   * provider phone-number id or a chat session. It is part of the dedupe scope, so two
   * endpoints of one company cannot share a delivery identity.
   */
  readonly endpointRef: string;
}

export interface ChannelInboundGuardInput extends ChannelGuardScope {
  /** Provider event or message identity: the stable delivery identity for this endpoint. */
  readonly eventId: string;
  /**
   * The downstream message identity this delivery produces, when the channel derives one.
   *
   * It is written into the restricted checkpoint with the admission, which is what makes the
   * checkpoint a *consumable* handoff: a retry resumes the same identity instead of deriving a
   * message id of its own, and whatever consumes the item addresses exactly one message.
   */
  readonly messageId?: string;
  /** The complete decoded candidate, before any trimming or truncation. */
  readonly text: string;
  /**
   * The stable delivery facts the authenticated callback establishes: the trusted sender, the
   * declared route, the declared attachments, the asserted consent and the references it
   * carries.
   *
   * They are bound with the decision and kept in the restricted checkpoint, never in the
   * decision, the audit event, an operator page or a model context, so a retry answers with the
   * routing this admission was taken for instead of the copy of the callback it arrived with.
   */
  readonly delivery?: GuardInboundDeliveryFacts;
  readonly subject?: string;
  /**
   * Size of the complete subject candidate before the channel's own header cap. The decision
   * covers that complete size, so a subject shortened to fit a header is still refused when
   * the candidate was over the ceiling.
   */
  readonly subjectCodeUnits?: number;
  /**
   * Size of the complete body candidate before any content transform the channel applies.
   *
   * A withheld span is replaced by a fixed marker, so the text a channel decides can be shorter
   * than what the customer actually said. The cap is compared against the original length, so
   * replacing a proof cannot shorten the body the limit is measured on.
   */
  readonly measuredCodeUnits?: number;
  readonly attachments?: readonly string[];
  /** Uncompressed callback bytes, measured while reading and before parsing. */
  readonly envelopeBytes?: number;
  readonly structuredNames?: readonly string[];
  /** Exact synthetic proof values that must never appear in generic content. */
  readonly configuredProofs?: readonly string[];
  readonly protectedTerms?: readonly string[];
  readonly endpointLimits?: ContentEndpointLimits;
  /**
   * The approved template identity and revision the rendered items belong to, when the
   * inbound item is only interpretable through an approved template.
   */
  readonly template?: GuardTemplateRef;
  readonly caseId?: string;
  readonly at: string;
}

export type ChannelInboundVerdict =
  | {
      readonly kind: 'admit';
      readonly text: string;
      readonly subject?: string;
      readonly decisionId: string;
      readonly checkpointId?: string;
      /**
       * The downstream message identity the checkpoint recorded, when the channel named one.
       * A retry hands this identity on rather than deriving a second one.
       */
      readonly messageId?: string;
      /**
       * True when the checkpoint exists but the downstream work it authorised is not yet
       * recorded as finished, so an ordinary retry has to resume it. False means a previous
       * attempt already completed the intake and the retry answers from that outcome.
       */
      readonly pending: boolean;
      readonly redacted: boolean;
      readonly replayed: boolean;
      /**
       * The stable delivery facts the admitted checkpoint holds. A channel builds the
       * downstream message, the delivery ledger entry and the route from these, so a retry acts
       * on the routing the decision and the checkpoint already cover.
       */
      readonly delivery?: GuardInboundDeliveryFacts;
    }
  /** A durable, scoped refusal: the provider may be acknowledged, the item is not processed. */
  | { readonly kind: 'refuse'; readonly code: GuardReasonCode; readonly decisionId?: string }
  /** No durable commit: answer with a retryable service failure and process nothing. */
  | { readonly kind: 'unavailable' };

export interface ChannelOutboundGuardInput extends ChannelGuardScope {
  /** Stable logical effect id: one intent and at most one local dispatch attempt. */
  readonly effectId: string;
  /** The exact destination, resolved from restricted routing data, never a masked value. */
  readonly recipient: ChannelAddress;
  /** The exact text that would be sent, after rendering, replacement and truncation. */
  readonly text: string;
  readonly subject?: string;
  /**
   * Size of the complete subject candidate before the channel's own header cap, so the
   * complete input is measured as well as the final header that would be sent.
   */
  readonly subjectCodeUnits?: number;
  /** The channel's own encoder, so a redaction that grows the body is measured. */
  readonly measureSegments?: (text: string) => number;
  readonly endpointLimits?: ContentEndpointLimits;
  readonly protectedTerms?: readonly string[];
  /**
   * The approved template identity and revision the rendered `text` belongs to.
   *
   * It is decided and stored with the projection, and handed back with the claim, so a
   * transport sends the approved rendering this decision covers rather than a template the
   * caller resolves again.
   */
  readonly template?: GuardTemplateRef;
  /**
   * Every other value the send delivers, decided with the body in the same preparation
   * evaluation: a next-step summary, a record label, an external reference, a template id.
   *
   * They are part of the keyed candidate and of the stored projection, so a retry that keeps
   * the body but changes one of them is a conflicting reuse, and a refused field stops the
   * send before the one dispatch attempt is claimed.
   */
  readonly fields?: readonly GuardProjectedField[];
  /**
   * The exact restricted provider route this effect is dispatched with, when the transport needs
   * one: the provisioned number and call of a spoken reply, the authorised SMTP `From` and the
   * exact reply target and references of a mail reply.
   *
   * It is decided and stored with the projection, takes part in the keyed candidate and in the
   * stored intent digest, and is handed back with the won claim, so the transport dispatches the
   * route the decision covers instead of resolving one after it. It is restricted routing
   * material: it never enters the decision, an audit event, an operator page or a detector input.
   * A route that does not belong to this channel is refused rather than stored.
   */
  readonly providerRouting?: GuardOutboundProviderRouting;
  readonly caseId?: string;
  readonly at: string;
}

export type ChannelOutboundVerdict =
  | {
      readonly kind: 'authorized';
      /** The admitted body, exactly as the claim stored it. */
      readonly text: string;
      readonly subject?: string;
      /**
       * The exact stored destination. A transport must address the message with this value:
       * it is the recipient the decision and the claim were bound to, not the one this
       * attempt named.
       */
      readonly recipient: ChannelAddress;
      /**
       * The exact stored sanitized projection, including its template identity and the decided
       * value of every other field the send delivers (`fields.values`).
       */
      readonly fields: GuardSanitizedFields;
      /** The stored template identity and revision, when the send uses one. */
      readonly template?: GuardTemplateRef;
      /**
       * The stored restricted provider route, exactly as the intent recorded it.
       *
       * A transport dispatches this value, never a route it resolved for itself. Absent means the
       * intent holds no route: an old pending send written before routes were bound, which a
       * channel that needs one refuses rather than filling in.
       */
      readonly providerRouting?: GuardOutboundProviderRouting;
      /** The preparation decision the claimed intent cites. */
      readonly decisionId: string;
      /** The `effect_claim` decision that admitted this dispatch attempt. */
      readonly claimDecisionId: string;
      readonly intentId: string;
      readonly claimToken: string;
      readonly redacted: boolean;
      readonly replayed: boolean;
    }
  | { readonly kind: 'withhold'; readonly code: GuardReasonCode; readonly decisionId?: string }
  /**
   * The intent exists but this attempt did not win the dispatch claim: do not send. `status`
   * says what the recorded attempt is — `claimed` is an attempt whose provider answer is
   * unknown, and `sent` or `failed` is a definitive result already recorded against it.
   */
  | {
      readonly kind: 'in_flight';
      readonly decisionId: string;
      readonly intentId: string;
      readonly status: GuardIntentStatus;
    }
  | { readonly kind: 'unavailable' };

export interface ChannelTextReviewInput extends ChannelGuardScope {
  /** A stable reference for the field being reviewed, e.g. an operation or handoff id. */
  readonly fieldRef: string;
  readonly text: string;
  readonly subject?: string;
  /** Size of the complete subject candidate before the channel's own header cap. */
  readonly subjectCodeUnits?: number;
  readonly protectedTerms?: readonly string[];
  readonly caseId?: string;
  readonly at: string;
}

export interface ChannelRefusalInput extends ChannelGuardScope {
  /** The event or effect the refusal belongs to. */
  readonly subjectRef: string;
  readonly reason: GuardReasonCode;
  readonly direction: 'inbound' | 'outbound';
  readonly caseId?: string;
  /**
   * Uncompressed bytes of the signed original callback body, when the refusal is decided on a
   * callback that was measured. A body past the effective envelope cap is recorded under that
   * cap's own code, because the immutable bound is decided before any content rule.
   */
  readonly envelopeBytes?: number;
  readonly at: string;
}

export type ChannelRefusalVerdict =
  | { readonly kind: 'recorded'; readonly decisionId: string }
  | { readonly kind: 'unavailable' };

/**
 * Bind the original delivery one authenticated inbound callback presents, before any provider
 * I/O that would read it.
 *
 * A channel that must call a vendor to learn what a delivery says — handing a recording to
 * speech-to-text, for example — asks this first. The descriptor is the deployment's own record
 * of the original, never a value from the provider body, and nothing content-bearing is passed.
 */
export interface ChannelInboundDeliveryInput extends ChannelGuardScope {
  readonly eventId: string;
  /** The authenticated provider call the event belongs to. */
  readonly callId: string;
  /**
   * The caller the authenticated event presents and the route it was addressed to, as the
   * deployment resolved them. They are part of the witness because the resumed turn is applied
   * under them: the same recording presented for another caller or another number is a
   * different original, not a retry.
   */
  readonly callerNumber?: string;
  readonly route?: readonly string[];
  /** The consent the event asserts, as a status only. */
  readonly consent?: { readonly status: 'granted' | 'withheld' | 'not_requested' };
  /** The provider's own ordering value for this event. */
  readonly sequence?: number;
  /**
   * The registered original: the asset id that matched the deployment's allowlist, with the
   * duration and format the deployment holds for it and the speech offset it is read from.
   * Absent when the delivery carries no audio of its own.
   */
  readonly audio?: {
    readonly assetId: string;
    readonly durationMs: number;
    readonly format: string;
    readonly offsetMs: number;
  };
  readonly at: string;
}

export type ChannelInboundDeliveryVerdict =
  /** The first sight of this original: the witness is recorded and provider I/O may proceed. */
  | { readonly kind: 'fresh' }
  /**
   * The same original, with the sanitized checkpoint an earlier attempt committed for it. The
   * `text` is what that attempt already had decided and is the only content to resume with.
   */
  | {
      readonly kind: 'resume';
      readonly status: GuardIntakeStatus;
      readonly text: string;
      readonly subject?: string;
      readonly decisionId: string;
      readonly checkpointId: string;
      /** The stable delivery facts the checkpoint holds, as the admission recorded them. */
      readonly delivery?: GuardInboundDeliveryFacts;
    }
  /** The same delivery identity presented a different original: never resume, never re-read. */
  | { readonly kind: 'changed' }
  /**
   * A checkpoint exists for this delivery but no live witness proves the original it was taken
   * for, so the stored projection cannot be attributed to this callback with confidence.
   */
  | { readonly kind: 'unproven' }
  /** No durable witness: answer with a retryable failure and read nothing from the vendor. */
  | { readonly kind: 'unavailable' };

/** Complete the intake of one admitted delivery once its downstream work is durable. */
export interface ChannelIntakeCompletionInput extends ChannelGuardScope {
  /** The provider event or message identity the admission was taken for. */
  readonly eventId: string;
  /**
   * A stable reference for the work that finished, for example the canonical message it
   * produced. It is hashed into the stored completion token, never stored itself.
   */
  readonly completionRef: string;
  readonly at: string;
}

export type ChannelIntakeCompletion =
  | { readonly kind: 'completed' }
  /** Another attempt already recorded this intake as finished; do not run the work again. */
  | { readonly kind: 'already_completed' }
  /** No checkpoint exists for this delivery: nothing was admitted here. */
  | { readonly kind: 'not_found' }
  /** The transition could not be committed: answer with a retryable service failure. */
  | { readonly kind: 'unavailable' };

/** Record the definitive provider answer for the dispatch attempt that holds the claim. */
export interface ChannelOutboundSettlementInput extends ChannelGuardScope {
  /** The same stable logical effect id the send was authorized under. */
  readonly effectId: string;
  /** The claim token that attempt was granted; the only authority to settle it. */
  readonly claimToken: string;
  /** What the provider definitively answered. An unknown outcome is not settled at all. */
  readonly outcome: 'sent' | 'failed';
}

export type ChannelOutboundSettlement =
  | { readonly kind: 'settled' }
  /** The recorded claim belongs to another attempt, or the scope is already settled. */
  | { readonly kind: 'fenced' }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'unavailable' };

/**
 * A content-free envelope check on one authenticated callback.
 *
 * It carries the size measured on the signed original bytes and the stable reference the
 * refusal would be recorded against, so a tenant envelope cap that the code ceiling allows can
 * actually stop a delivery before any downstream work reads it.
 */
export type ChannelEnvelopeCheck = ChannelGuardScope & {
  /** Uncompressed bytes of the signed original body, measured while reading. */
  readonly envelopeBytes: number;
  /** Stable reference the cap refusal is recorded against, e.g. the provider event. */
  readonly subjectRef: string;
  readonly at: string;
};

export type ChannelPermitVerdict =
  | { readonly kind: 'permitted'; readonly settingsRevision: number }
  /**
   * The measured envelope is past the cap in force. The refusal is durable and scoped, so the
   * caller may answer the provider terminally; nothing downstream was read.
   */
  | { readonly kind: 'refused'; readonly code: GuardReasonCode; readonly decisionId?: string }
  | { readonly kind: 'unavailable' };

export type ChannelParkedDispatchesVerdict =
  | { readonly kind: 'listed'; readonly dispatches: readonly ParkedDispatch[] }
  | { readonly kind: 'unavailable' };

export interface ChannelContentGuard {
  /** Decide one authenticated inbound item and checkpoint it before any downstream work. */
  admitInbound(input: ChannelInboundGuardInput): Promise<ChannelInboundVerdict>;
  /**
   * Bind the original an authenticated inbound delivery presents before any provider I/O reads
   * it, and answer with the sanitized checkpoint an earlier attempt already committed for it.
   *
   * The witness is restricted, keyed and versioned, and covers only the authenticated transport
   * scope and the deployment's own descriptor of the original — never the transcript, a proof or
   * anything else derived from what was said. It is the delivery-level record that makes a
   * retry's resume attributable: the same original resumes the checked turn without reading it
   * again, and a different original under the same event identity is refused instead.
   *
   * Like every keyed binding it is bounded: the record is comparable for the configured
   * fingerprint window, which is a day by default and far longer than the signed window in which
   * a provider's own retry is accepted. A delivery whose window has lapsed is not resumed from a
   * checkpoint it can no longer be attributed to, so the caller answers with a typed refusal.
   */
  bindInboundDelivery(input: ChannelInboundDeliveryInput): Promise<ChannelInboundDeliveryVerdict>;
  /**
   * Decide a free-text field that is neither an inbox payload nor a transport send: a
   * handoff summary, an operator note or a reply drafted from stored state. The decision is
   * durable, no checkpoint or intent is created, and the admitted projection is what the
   * caller may use.
   */
  reviewContent(input: ChannelTextReviewInput): Promise<ChannelInboundVerdict>;
  /** Decide one planned send and claim one local dispatch attempt before provider I/O. */
  authorizeOutbound(input: ChannelOutboundGuardInput): Promise<ChannelOutboundVerdict>;
  /**
   * Record a content-free refusal that happens before content evaluation: a malformed
   * provider item, an unsupported attachment, a closed reply window or a consent denial.
   * It carries a typed code and a scope, never the rejected content.
   */
  recordRefusal(input: ChannelRefusalInput): Promise<ChannelRefusalVerdict>;
  /**
   * Record that the work an admitted delivery authorised is durably finished.
   *
   * The transition is fenced per delivery: exactly one attempt records the completion and a
   * racing attempt is told the outcome already exists. A channel calls this after its own
   * local mutation, so a retry that finds a pending checkpoint resumes only what is missing
   * instead of running a completed delivery again.
   */
  completeInbound(input: ChannelIntakeCompletionInput): Promise<ChannelIntakeCompletion>;
  /**
   * Record a definitive provider answer against the exact claim that dispatched the effect.
   *
   * A channel calls this after its transport reports `sent` or `failed`. The outcome is written
   * only for the attempt that holds the claim token, so it can never relabel another attempt's
   * dispatch, and the effect then stops being listed as parked. An unknown outcome is *not*
   * settled: it stays a claim, which is what keeps it fenced from a resend and visible for
   * review.
   */
  settleOutbound(input: ChannelOutboundSettlementInput): Promise<ChannelOutboundSettlement>;
  /**
   * A content-free check that the guard is reachable under the active policy for this scope.
   *
   * A channel that must perform provider I/O before it can decide content — giving a recording
   * to speech-to-text, for example — asks this first. An unreachable guard, or a revision that
   * cannot be read, is answered with a retryable service failure.
   *
   * With the measured envelope it also settles the immutable size bound, which is a preflight
   * rule and not content: a body past the smallest of the code ceiling and the tenant's own
   * limit is refused here, under that rule's typed code, before anything downstream reads a
   * byte of it. That refusal is durable and scoped, so the caller can answer the provider
   * instead of retrying forever; only a ledger that cannot record it is a retry.
   */
  permit(input: ChannelGuardScope | ChannelEnvelopeCheck): Promise<ChannelPermitVerdict>;
  /**
   * Tenant-scoped lookup of dispatch attempts whose provider outcome is unknown.
   *
   * It returns safe references and timestamps only — never a recipient or projected content —
   * and labels every row as needing review. It is a read for an operator, not a resend.
   */
  listParkedOutbound(input: ChannelGuardScope & { readonly limit?: number }): Promise<ChannelParkedDispatchesVerdict>;
}

const DEFAULT_FINGERPRINT_TTL_SECONDS = 24 * 60 * 60;
const DEFAULT_CLAIM_LEASE_SECONDS = 60;

/** A bounded, opaque identifier derived from the parts that define one logical scope. */
function opaque(prefix: string, parts: readonly string[]): string {
  const digest = createHash('sha256').update(parts.join('\u001f')).digest('hex');
  return `${prefix}${digest.slice(0, 48)}`;
}

/**
 * Fixed refusal copy per reason code.
 *
 * A channel returns one of these to its caller or writes it next to a provider receipt. It
 * never includes the rejected text, an address, a provider payload or a detector sample.
 */
const REFUSAL_DETAIL: Readonly<Record<string, string>> = {
  body_too_large: 'The message is longer than this channel accepts.',
  subject_too_large: 'The subject is longer than this channel accepts.',
  malformed_unicode: 'The message could not be read as text.',
  sms_segments_exceeded: 'The message needs more segments than this channel sends.',
  callback_envelope_too_large: 'The callback is larger than this endpoint accepts.',
  attachment_unsupported: 'Attachments are not accepted on this channel.',
  payment_credential: 'The message carried a payment credential.',
  verification_secret: 'The message carried a verification secret.',
  pii_email: 'The message carried an email address this channel refuses.',
  pii_phone: 'The message carried a phone number this channel refuses.',
  pii_postal_address: 'The message carried a postal address this channel refuses.',
  pii_person_name: 'The message carried a personal name this channel refuses.',
  content_only_placeholders: 'Nothing but redacted placeholders would remain.',
  protected_term_masked: 'Redaction would remove a detail the message depends on.',
  replay_conflict: 'This delivery was already used for different content.',
  guard_key_missing: 'This channel is not configured to bind content.',
  guard_settings_unavailable: 'Message settings are unavailable.',
  guard_decision_unavailable: 'The decision ledger is unavailable.',
  guard_scope_missing: 'The message could not be attributed to a company.',
  consent_missing: 'Consent for this message is missing.',
  messaging_window_closed: 'The messaging window for this conversation is closed.',
  template_unapproved: 'The template is not approved for this channel.',
  authority_missing: 'The authority for this item is missing.',
  routing_material_missing: 'The routing record for this item is missing.',
  unsupported_encoding: 'The encoding is not supported.',
  allowed: 'The item could not be accepted.',
};

const FALLBACK_DETAIL = 'The item could not be accepted.';

/** The fixed, content-free sentence for a reason code. */
export function guardRefusalDetail(code: GuardReasonCode | string): string {
  return REFUSAL_DETAIL[code] ?? FALLBACK_DETAIL;
}

function admitted(
  verdict: {
    readonly decision: { readonly outcome: string; readonly decisionId: string };
    readonly fields: GuardSanitizedFields;
    readonly checkpointId?: string;
    readonly messageId?: string;
    readonly replayed: boolean;
    readonly deliveryFacts?: GuardInboundDeliveryFacts;
  },
  pending: boolean,
): ChannelInboundVerdict {
  return {
    kind: 'admit',
    text: verdict.fields.text,
    ...(verdict.fields.subject === undefined ? {} : { subject: verdict.fields.subject }),
    decisionId: verdict.decision.decisionId,
    ...(verdict.checkpointId === undefined ? {} : { checkpointId: verdict.checkpointId }),
    ...(verdict.messageId === undefined ? {} : { messageId: verdict.messageId }),
    // The routing the checkpoint holds, never the copy the caller presented on this attempt.
    ...(verdict.deliveryFacts === undefined ? {} : { delivery: verdict.deliveryFacts }),
    // A checkpoint that no attempt has completed is pending work for the next retry; one that
    // is already completed is a durable outcome the retry must not repeat.
    pending,
    redacted: verdict.decision.outcome === 'redact',
    replayed: verdict.replayed,
  };
}

function withholding(verdict: {
  readonly decision: { readonly outcome: string; readonly decisionId: string; readonly winningRule?: GuardReasonCode; readonly reasonCodes: readonly GuardReasonCode[] };
}): ChannelOutboundVerdict {
  return {
    kind: 'withhold',
    code: verdict.decision.winningRule ?? verdict.decision.reasonCodes[0] ?? 'allowed',
    decisionId: verdict.decision.decisionId,
  };
}

function failure(error: unknown): { kind: 'unavailable' } {
  if (
    error instanceof GuardUnavailableError ||
    error instanceof GuardConflictError ||
    error instanceof GuardKeyRequiredError
  ) {
    return { kind: 'unavailable' };
  }
  return { kind: 'unavailable' };
}

export function createChannelContentGuard(options: ChannelContentGuardOptions): ChannelContentGuard {
  const ttlSeconds = options.fingerprintTtlSeconds ?? DEFAULT_FINGERPRINT_TTL_SECONDS;
  const leaseSeconds = options.claimLeaseSeconds ?? DEFAULT_CLAIM_LEASE_SECONDS;
  const clock = options.clock;

  const expiry = (from: string): string => {
    const parsed = Date.parse(from);
    const base = Number.isFinite(parsed) ? parsed : Date.parse(clock.now());
    return new Date((Number.isFinite(base) ? base : 0) + ttlSeconds * 1000).toISOString();
  };

  const scopeOf = (input: ChannelGuardScope): readonly string[] => [
    input.companyId,
    input.channel,
    input.endpointRef,
  ];

  return {
    async admitInbound(input) {
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        return { kind: 'refuse', code: 'guard_scope_missing' };
      }
      const parts = [...scopeOf(input), input.eventId];
      const logicalRequestId = deterministicGuardId('channel-inbound', parts);
      try {
        const evaluation = await options.service.evaluateContent({
          companyId: input.companyId,
          logicalRequestId,
          stage: 'intake',
          direction: 'inbound',
          channel: input.channel,
          actor: { kind: 'customer' },
          text: input.text,
          ...(input.delivery === undefined ? {} : { deliveryFacts: input.delivery }),
          ...(input.subject === undefined ? {} : { subject: input.subject }),
          ...(input.subjectCodeUnits === undefined ? {} : { subjectCodeUnits: input.subjectCodeUnits }),
          ...(input.measuredCodeUnits === undefined ? {} : { measuredCodeUnits: input.measuredCodeUnits }),
          ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
          ...(input.envelopeBytes === undefined ? {} : { envelopeBytes: input.envelopeBytes }),
          ...(input.structuredNames === undefined ? {} : { structuredNames: input.structuredNames }),
          ...(input.configuredProofs === undefined ? {} : { configuredProofs: input.configuredProofs }),
          ...(input.protectedTerms === undefined ? {} : { protectedTerms: input.protectedTerms }),
          ...(input.endpointLimits === undefined ? {} : { endpointLimits: input.endpointLimits }),
          ...(input.template === undefined ? {} : { template: input.template }),
          ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
          effects: {
            ...(options.key === undefined
              ? {}
              : {
                  fingerprint: {
                    scope: opaque('ch-in:', parts),
                    key: options.key,
                    expiresAt: expiry(input.at),
                  },
                }),
            inbox: {
              channel: input.channel,
              deliveryRef: opaque('evt_', parts),
              endpointRef: input.endpointRef,
              // The downstream identity is part of the handoff, so the retry that resumes this
              // checkpoint consumes exactly the message this admission names.
              ...(input.messageId === undefined ? {} : { messageId: input.messageId }),
            },
          },
        });
        if (evaluation.decision.outcome === 'block' || evaluation.fields === undefined) {
          return {
            kind: 'refuse',
            code: evaluation.decision.winningRule ?? evaluation.decision.reasonCodes[0] ?? 'allowed',
            decisionId: evaluation.decision.decisionId,
          };
        }
        return admitted(
          { ...evaluation, fields: evaluation.fields },
          evaluation.checkpointId !== undefined && evaluation.intakeStatus !== 'completed',
        );
      } catch (error) {
        return failure(error);
      }
    },

    async bindInboundDelivery(input) {
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        return { kind: 'unavailable' };
      }
      const key = options.key;
      if (key === undefined) {
        // Without a key there is no restricted binding to compare, so the original cannot be
        // proven either way: the caller keeps the delivery unread and answers with a retry.
        return { kind: 'unavailable' };
      }
      // The witness row is identified by the delivery's own stable scope, so the same delivery
      // resubmitted with a different original lands on the same row and is reported as such.
      const parts = [...scopeOf(input), input.eventId];
      const at = input.at;
      try {
        const binding = await options.service.bindInboundDelivery({
          companyId: input.companyId,
          channel: input.channel,
          deliveryRef: opaque('evt_', parts),
          logicalRequestId: deterministicGuardId('channel-inbound', parts),
          witness: {
            scope: opaque('ch-delivery:', parts),
            candidate: inboundDeliveryWitness(
              {
                companyId: input.companyId,
                channel: input.channel,
                endpointRef: input.endpointRef,
                callId: input.callId,
                eventId: input.eventId,
                ...(input.callerNumber === undefined ? {} : { callerNumber: input.callerNumber }),
                ...(input.route === undefined ? {} : { route: input.route }),
                ...(input.consent === undefined ? {} : { consent: input.consent }),
                ...(input.sequence === undefined ? {} : { sequence: input.sequence }),
                ...(input.audio === undefined ? {} : { audio: input.audio }),
              },
              key,
            ),
            keyVersion: key.keyVersion,
            expiresAt: expiry(at),
            now: clock.now(),
          },
        });
        if (binding.witness === 'conflict') {
          // Another original was already recorded for this delivery identity. The stored
          // checkpoint, if any, belongs to that original and is never resumed onto this one.
          return { kind: 'changed' };
        }
        const checkpoint = binding.checkpoint;
        if (checkpoint === null) {
          // No admitted result was recorded for this delivery, so there is nothing to resume. A
          // witness this attempt wrote is the first sight of the original; a witness it did not
          // write means an earlier attempt was authorised and produced no turn — a transcription
          // that failed, for example — and the original is read again rather than lost.
          return { kind: 'fresh' };
        }
        if (binding.witness !== 'equal') {
          // A checkpoint exists here, but no live same-version witness proves the original it
          // was taken for: the record is absent, its bounded window has lapsed, or the key was
          // rotated since. The stored projection is not resumed onto a delivery whose original
          // it can no longer be attributed to, and nothing is written to make it attributable.
          return { kind: 'unproven' };
        }
        return {
          kind: 'resume',
          status: checkpoint.status,
          text: checkpoint.fields.text,
          ...(checkpoint.fields.subject === undefined ? {} : { subject: checkpoint.fields.subject }),
          decisionId: checkpoint.decisionId,
          checkpointId: checkpoint.checkpointId,
          // The routing the admission recorded: the resumed turn is applied under it, so a
          // retry never rebuilds the message from its own copy of the event.
          ...(checkpoint.deliveryFacts === undefined ? {} : { delivery: checkpoint.deliveryFacts }),
        };
      } catch (error) {
        return failure(error);
      }
    },

    async reviewContent(input) {
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        return { kind: 'refuse', code: 'guard_scope_missing' };
      }
      const parts = [...scopeOf(input), input.fieldRef];
      try {
        const evaluation = await options.service.evaluateContent({
          companyId: input.companyId,
          logicalRequestId: deterministicGuardId('channel-review', parts),
          stage: 'preparation',
          direction: 'outbound',
          channel: input.channel,
          actor: { kind: 'service' },
          text: input.text,
          ...(input.subject === undefined ? {} : { subject: input.subject }),
          ...(input.subjectCodeUnits === undefined ? {} : { subjectCodeUnits: input.subjectCodeUnits }),
          ...(input.protectedTerms === undefined ? {} : { protectedTerms: input.protectedTerms }),
          ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
        });
        if (evaluation.decision.outcome === 'block' || evaluation.fields === undefined) {
          return {
            kind: 'refuse',
            code: evaluation.decision.winningRule ?? evaluation.decision.reasonCodes[0] ?? 'allowed',
            decisionId: evaluation.decision.decisionId,
          };
        }
        return admitted({ ...evaluation, fields: evaluation.fields }, false);
      } catch (error) {
        return failure(error);
      }
    },

    async authorizeOutbound(input) {
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        return { kind: 'withhold', code: 'guard_scope_missing' };
      }
      // The route is validated as a bounded, typed, channel-discriminated document before it can
      // become part of a decision, a candidate or a stored intent: a route this build cannot read
      // is a refusal, never a value passed through to a transport.
      let providerRouting: GuardOutboundProviderRouting | undefined;
      if (input.providerRouting !== undefined) {
        const parsed = guardOutboundProviderRoutingSchema.safeParse(input.providerRouting);
        if (
          !parsed.success ||
          parsed.data.channel !== input.channel ||
          parsed.data.channel !== input.recipient.channel
        ) {
          // The route must also match the channel the effect is actually dispatched on, not only
          // the channel this attempt names. The refusal is durable before the caller is answered,
          // so an unreadable route is attributable rather than a silent withholding; a ledger
          // that cannot record it, or settings that cannot be read, stay a retry.
          try {
            const recorded = await options.service.recordRefusal({
              companyId: input.companyId,
              logicalRequestId: deterministicGuardId('channel-refusal', [
                ...scopeOf(input),
                input.effectId,
                'routing_material_missing',
              ]),
              stage: 'effect_claim',
              direction: 'outbound',
              channel: input.channel,
              actor: { kind: 'automation' },
              reason: 'routing_material_missing',
              ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
              occurredAt: input.at,
            });
            if (recorded.decision.winningRule === 'guard_settings_unavailable') {
              return { kind: 'unavailable' };
            }
            return {
              kind: 'withhold',
              code: 'routing_material_missing',
              decisionId: recorded.decision.decisionId,
            };
          } catch {
            return { kind: 'unavailable' };
          }
        }
        providerRouting = parsed.data;
      }
      const parts = [...scopeOf(input), input.effectId];
      const logicalRequestId = deterministicGuardId('channel-effect', parts);
      try {
        const evaluation = await options.service.evaluateContent({
          companyId: input.companyId,
          logicalRequestId,
          stage: 'preparation',
          direction: 'outbound',
          channel: input.channel,
          actor: { kind: 'automation' },
          text: input.text,
          ...(input.subject === undefined ? {} : { subject: input.subject }),
          ...(input.subjectCodeUnits === undefined ? {} : { subjectCodeUnits: input.subjectCodeUnits }),
          ...(input.measureSegments === undefined ? {} : { measureSegments: input.measureSegments }),
          ...(input.endpointLimits === undefined ? {} : { endpointLimits: input.endpointLimits }),
          ...(input.protectedTerms === undefined ? {} : { protectedTerms: input.protectedTerms }),
          ...(input.template === undefined ? {} : { template: input.template }),
          // The body and every other value the send delivers are one candidate here: the
          // field tuple is judged in this evaluation, enters the keyed binding and is stored
          // with the admitted projection before the dispatch attempt is claimed.
          ...(input.fields === undefined ? {} : { projectionFields: input.fields }),
          ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
          effects: {
            ...(options.key === undefined
              ? {}
              : {
                  fingerprint: {
                    scope: opaque('ch-out:', parts),
                    key: options.key,
                    expiresAt: expiry(input.at),
                  },
                }),
            outbox: {
              channel: input.recipient.channel,
              recipient: input.recipient,
              endpointRef: input.endpointRef,
              // The exact route the effect is dispatched with is part of the candidate and of the
              // stored restricted document, so a resubmission that changes it is a conflicting
              // reuse rather than a silent substitution behind an admitted body.
              ...(providerRouting === undefined ? {} : { providerRouting }),
            },
          },
        });
        if (evaluation.decision.outcome === 'block' || evaluation.fields === undefined) {
          return withholding(evaluation);
        }
        if (evaluation.intentId === undefined) {
          // An admitted send must have a durable intent before any provider I/O.
          return withholding({
            decision: {
              ...evaluation.decision,
              outcome: 'block',
              winningRule: 'guard_key_missing',
              reasonCodes: ['guard_key_missing'],
            },
          });
        }

        // One local dispatch attempt. Only a pending intent can be claimed: a claimed intent,
        // a sent intent and a failed intent are all fenced here, including after a lease
        // expires, because a provider may already hold the message and there is no safe-retry
        // evidence. The caller reconciles instead of resending.
        const claimedAt = clock.now();
        const claimToken = deterministicGuardId('channel-claim', [
          ...parts,
          String(evaluation.decision.evaluationSequence),
          claimedAt,
        ]);
        const lease = await options.service.claimIntent({
          companyId: input.companyId,
          logicalRequestId,
          claimToken,
          claimedAt,
          leaseExpiresAt: new Date(Date.parse(claimedAt) + leaseSeconds * 1000).toISOString(),
          ...(options.key === undefined ? {} : { key: options.key }),
        });
        if (lease.kind === 'winner') {
          // The claim, not this attempt, names what may be sent: the stored recipient, the
          // stored sanitized projection and its template identity. Anything this attempt
          // resolved for itself has already been compared against that record, so a
          // difference is a refusal earlier in this method rather than a silent override.
          const claimed = lease.intent;
          // The stored restricted document is split here: the admitted content is what every
          // projection reader sees, and the route travels beside it. Neither is taken from this
          // attempt, and a stored route is never silently dropped into the content document.
          const claimedRouting = claimed.fields.providerRouting;
          return {
            kind: 'authorized',
            text: claimed.fields.text,
            ...(claimed.fields.subject === undefined ? {} : { subject: claimed.fields.subject }),
            recipient: claimed.recipient,
            fields: guardSanitizedFieldsOf(claimed.fields),
            ...(claimed.fields.template === undefined ? {} : { template: claimed.fields.template }),
            ...(claimedRouting === undefined ? {} : { providerRouting: claimedRouting }),
            decisionId: claimed.decisionId,
            claimDecisionId: lease.decisionId,
            intentId: claimed.intentId,
            claimToken,
            redacted: evaluation.decision.outcome === 'redact',
            replayed: evaluation.replayed,
          };
        }
        if (lease.kind === 'already_claimed') {
          return {
            kind: 'in_flight',
            decisionId: evaluation.decision.decisionId,
            intentId: lease.intent.intentId,
            // A `sent` or `failed` intent is a definitive result already recorded against
            // this exact effect; only `claimed` means the provider answer is still unknown.
            status: lease.intent.status,
          };
        }
        if (lease.kind === 'fenced') {
          // The recorded intent no longer matches the binding, its decision or the active
          // revision: the send is withheld and the caller re-evaluates rather than resending.
          return {
            kind: 'withhold',
            code: lease.reason,
            decisionId: evaluation.decision.decisionId,
          };
        }
        return { kind: 'unavailable' };
      } catch (error) {
        return failure(error);
      }
    },

    async recordRefusal(input) {
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        return { kind: 'unavailable' };
      }
      try {
        // A scoped refusal decided on a measured callback is settled against the immutable
        // envelope bound first: a body past the effective cap is recorded under that rule's own
        // code, so a tenant cap the code ceiling allows cannot be bypassed by the channel's
        // own early normalisation refusal.
        const reason =
          input.envelopeBytes === undefined
            ? input.reason
            : input.envelopeBytes >
                (await options.service.readActiveSettings(input.companyId)).limits.callbackEnvelopeBytes
              ? 'callback_envelope_too_large'
              : input.reason;
        const parts = [...scopeOf(input), input.subjectRef, reason];
        const evaluation = await options.service.recordRefusal({
          companyId: input.companyId,
          logicalRequestId: deterministicGuardId('channel-refusal', parts),
          stage: input.direction === 'inbound' ? 'intake' : 'effect_claim',
          direction: input.direction,
          channel: input.channel,
          actor: { kind: input.direction === 'inbound' ? 'customer' : 'automation' },
          reason,
          ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
          occurredAt: input.at,
        });
        if (evaluation.decision.winningRule === 'guard_settings_unavailable') {
          // Only an infrastructure fault was recorded, not the requested business denial, so the
          // caller retries rather than believing the refusal was durably attributed.
          return { kind: 'unavailable' };
        }
        return { kind: 'recorded', decisionId: evaluation.decision.decisionId };
      } catch {
        return { kind: 'unavailable' };
      }
    },

    async completeInbound(input) {
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        return { kind: 'not_found' };
      }
      const parts = [...scopeOf(input), input.eventId];
      try {
        const result = await options.service.completeIntake({
          companyId: input.companyId,
          channel: input.channel,
          // The same delivery reference the admission wrote, so a completion can never mark a
          // checkpoint the admission did not create.
          deliveryRef: opaque('evt_', parts),
          completionRef: input.completionRef,
          completedAt: input.at,
        });
        return { kind: result.kind };
      } catch {
        // No durable outcome was recorded for this completion, so the caller retries rather
        // than treating the intake as finished.
        return { kind: 'unavailable' };
      }
    },

    async settleOutbound(input) {
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        return { kind: 'not_found' };
      }
      // The same stable effect identity the send was authorized under: the intent this settles
      // is the one that attempt claimed, never one resolved again from fresh content.
      const logicalRequestId = deterministicGuardId('channel-effect', [...scopeOf(input), input.effectId]);
      try {
        const result = await options.service.settleIntent({
          companyId: input.companyId,
          logicalRequestId,
          claimToken: input.claimToken,
          status: input.outcome,
        });
        return { kind: result.kind };
      } catch {
        // No durable outcome was written, so the caller keeps the effect fenced and unknown
        // rather than treating it as settled.
        return { kind: 'unavailable' };
      }
    },

    async permit(input) {
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        return { kind: 'unavailable' };
      }
      try {
        // One read of the policy in force, which is also the proof that the ledger answers: a
        // readable revision with an unreachable ledger would permit work the platform could never
        // record, and a second read would let the two answer from different revisions.
        const settings = await options.service.readActiveSettings(input.companyId);
        if (!('envelopeBytes' in input)) {
          return { kind: 'permitted', settingsRevision: settings.revision };
        }
        // Inclusive cap, smallest of the code ceiling and the tenant's own limit; the code
        // ceiling is what a stored revision may never exceed, so this is the effective number.
        if (input.envelopeBytes <= settings.limits.callbackEnvelopeBytes) {
          return { kind: 'permitted', settingsRevision: settings.revision };
        }
        const recorded = await options.service.recordRefusal({
          companyId: input.companyId,
          logicalRequestId: deterministicGuardId('channel-envelope', [
            ...scopeOf(input),
            input.subjectRef,
          ]),
          stage: 'intake',
          direction: 'inbound',
          channel: input.channel,
          actor: { kind: 'customer' },
          reason: 'callback_envelope_too_large',
          occurredAt: input.at,
        });
        if (recorded.decision.winningRule === 'guard_settings_unavailable') {
          // The envelope refusal was not recorded as the business denial: only a settings fault
          // was, so the cap answer is withheld and the caller retries.
          return { kind: 'unavailable' };
        }
        return {
          kind: 'refused',
          code: 'callback_envelope_too_large',
          decisionId: recorded.decision.decisionId,
        };
      } catch {
        return { kind: 'unavailable' };
      }
    },

    async listParkedOutbound(input) {
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        return { kind: 'unavailable' };
      }
      try {
        const dispatches: readonly ParkedDispatch[] = await options.service.readParkedDispatches(
          input.companyId,
          {
            channel: input.channel,
            ...(input.limit === undefined ? {} : { limit: input.limit }),
          },
        );
        return { kind: 'listed', dispatches };
      } catch {
        return { kind: 'unavailable' };
      }
    },
  };
}
