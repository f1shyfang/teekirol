import { createHash } from 'node:crypto';

import type {
  Channel,
  ChannelAddress,
  GuardReasonCode,
  GuardSanitizedFields,
} from '@teekirol/shared-types';

import type { GuardFingerprintKey } from './binding.js';
import type { ContentEndpointLimits } from './content.js';
import { deterministicGuardId } from './ids.js';
import type { GuardClock } from './ports.js';
import {
  GuardConflictError,
  GuardKeyRequiredError,
  GuardUnavailableError,
  type GuardDecisionService,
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
  /** The complete decoded candidate, before any trimming or truncation. */
  readonly text: string;
  readonly subject?: string;
  /**
   * Size of the complete subject candidate before the channel's own header cap. The decision
   * covers that complete size, so a subject shortened to fit a header is still refused when
   * the candidate was over the ceiling.
   */
  readonly subjectCodeUnits?: number;
  readonly attachments?: readonly string[];
  /** Uncompressed callback bytes, measured while reading and before parsing. */
  readonly envelopeBytes?: number;
  readonly structuredNames?: readonly string[];
  /** Exact synthetic proof values that must never appear in generic content. */
  readonly configuredProofs?: readonly string[];
  readonly protectedTerms?: readonly string[];
  readonly endpointLimits?: ContentEndpointLimits;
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
      readonly redacted: boolean;
      readonly replayed: boolean;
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
  readonly caseId?: string;
  readonly at: string;
}

export type ChannelOutboundVerdict =
  | {
      readonly kind: 'authorized';
      readonly text: string;
      readonly subject?: string;
      readonly decisionId: string;
      readonly intentId: string;
      readonly claimToken: string;
      readonly redacted: boolean;
      readonly replayed: boolean;
    }
  | { readonly kind: 'withhold'; readonly code: GuardReasonCode; readonly decisionId?: string }
  /** The intent exists but this attempt did not win the dispatch claim: do not send. */
  | { readonly kind: 'in_flight'; readonly decisionId: string; readonly intentId: string }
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
  readonly at: string;
}

export type ChannelRefusalVerdict =
  | { readonly kind: 'recorded'; readonly decisionId: string }
  | { readonly kind: 'unavailable' };

export interface ChannelContentGuard {
  /** Decide one authenticated inbound item and checkpoint it before any downstream work. */
  admitInbound(input: ChannelInboundGuardInput): Promise<ChannelInboundVerdict>;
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

function admitted(verdict: {
  readonly decision: { readonly outcome: string; readonly decisionId: string };
  readonly fields: GuardSanitizedFields;
  readonly checkpointId?: string;
  readonly replayed: boolean;
}): ChannelInboundVerdict {
  return {
    kind: 'admit',
    text: verdict.fields.text,
    ...(verdict.fields.subject === undefined ? {} : { subject: verdict.fields.subject }),
    decisionId: verdict.decision.decisionId,
    ...(verdict.checkpointId === undefined ? {} : { checkpointId: verdict.checkpointId }),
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
          ...(input.subject === undefined ? {} : { subject: input.subject }),
          ...(input.subjectCodeUnits === undefined ? {} : { subjectCodeUnits: input.subjectCodeUnits }),
          ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
          ...(input.envelopeBytes === undefined ? {} : { envelopeBytes: input.envelopeBytes }),
          ...(input.structuredNames === undefined ? {} : { structuredNames: input.structuredNames }),
          ...(input.configuredProofs === undefined ? {} : { configuredProofs: input.configuredProofs }),
          ...(input.protectedTerms === undefined ? {} : { protectedTerms: input.protectedTerms }),
          ...(input.endpointLimits === undefined ? {} : { endpointLimits: input.endpointLimits }),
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
            inbox: { channel: input.channel, deliveryRef: opaque('evt_', parts) },
          },
        });
        if (evaluation.decision.outcome === 'block' || evaluation.fields === undefined) {
          return {
            kind: 'refuse',
            code: evaluation.decision.winningRule ?? evaluation.decision.reasonCodes[0] ?? 'allowed',
            decisionId: evaluation.decision.decisionId,
          };
        }
        return admitted({ ...evaluation, fields: evaluation.fields });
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
        return admitted({ ...evaluation, fields: evaluation.fields });
      } catch (error) {
        return failure(error);
      }
    },

    async authorizeOutbound(input) {
      if (typeof input.companyId !== 'string' || input.companyId.length === 0) {
        return { kind: 'withhold', code: 'guard_scope_missing' };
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
            outbox: { channel: input.recipient.channel, recipient: input.recipient },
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
          return {
            kind: 'authorized',
            text: evaluation.fields.text,
            ...(evaluation.fields.subject === undefined ? {} : { subject: evaluation.fields.subject }),
            decisionId: evaluation.decision.decisionId,
            intentId: lease.intent.intentId,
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
      const parts = [...scopeOf(input), input.subjectRef, input.reason];
      try {
        const evaluation = await options.service.recordRefusal({
          companyId: input.companyId,
          logicalRequestId: deterministicGuardId('channel-refusal', parts),
          stage: input.direction === 'inbound' ? 'intake' : 'effect_claim',
          direction: input.direction,
          channel: input.channel,
          actor: { kind: input.direction === 'inbound' ? 'customer' : 'automation' },
          reason: input.reason,
          ...(input.caseId === undefined ? {} : { caseId: input.caseId }),
          occurredAt: input.at,
        });
        return { kind: 'recorded', decisionId: evaluation.decision.decisionId };
      } catch {
        return { kind: 'unavailable' };
      }
    },
  };
}
