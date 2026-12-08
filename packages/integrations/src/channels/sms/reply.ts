import { outboundMessageSchema, type ChannelAddress, type Consent, type OutboundMessage } from '@teekirol/shared-types';

import { measureSmsBody, SMS_MAX_SEGMENTS } from './content.js';
import { evaluateSmsConsent } from './consent.js';
import { isSmsAddress } from './types.js';
import type {
  SmsConsentPurpose,
  SmsEndpoint,
  SmsIdentityAssurance,
  SmsOutboundBlock,
  SmsReplyInstruction,
} from './types.js';

/**
 * Whether a reply may be sent, and how it is built.
 *
 * The channel is the last place a customer-facing claim can be stopped, so it enforces two
 * rules the rest of the system must not be trusted to have applied:
 *
 * 1. **A phone number is not authority.** A claim that reports a customer's account — an
 *    answer from a record, a confirmed action, an operation still pending — needs an
 *    established identity (challenge verified, operator SSO or service attested). A reply
 *    authorised only by `contact_evidence` cannot disclose it.
 * 2. **Consent is explicit for anything beyond the conversation.** See `consent.ts`.
 *
 * A refusal returns a block, never a weaker message: the caller records the block and the
 * customer gets nothing rather than something that overstates what is known.
 */

const ESTABLISHED_ASSURANCE: ReadonlySet<SmsIdentityAssurance> = new Set([
  'challenge_verified',
  'operator_sso',
  'service_attested',
]);

/**
 * Mirrors `isIdentityEstablished` in `@teekirol/shared-types` for the assurance values on
 * the wire. `test/reply.test.ts` asserts the two agree for every level, so this copy
 * cannot drift from assignment A's definition.
 */
export function isEstablishedAssurance(assurance: SmsIdentityAssurance): boolean {
  return ESTABLISHED_ASSURANCE.has(assurance);
}

/** Claim kinds that report something about the customer's account or an operation. */
const ACCOUNT_SPECIFIC_CLAIMS: ReadonlySet<string> = new Set(['answer_from_record', 'action_confirmed', 'pending_update']);

export interface SmsReplyAssessment {
  readonly instruction: Extract<SmsReplyInstruction, { kind: 'reply' }>;
  readonly endpoint: SmsEndpoint;
  readonly conversationAddress: string;
  readonly inboundConsent?: Consent;
  readonly maxSegments?: number;
}

export type SmsReplyDecision =
  | {
      readonly allowed: true;
      readonly purpose: SmsConsentPurpose;
      readonly recipient: string;
      readonly basis: 'customer_initiated' | 'recorded_consent';
      readonly segments: number;
    }
  | { readonly allowed: false; readonly block: SmsOutboundBlock };

export function assessOutboundReply(input: SmsReplyAssessment): SmsReplyDecision {
  const { instruction, endpoint, conversationAddress } = input;
  const recipient = instruction.recipient ?? conversationAddress;

  if (recipient === endpoint.address) {
    return {
      allowed: false,
      block: {
        reason: 'recipient_is_endpoint',
        detail: 'the reply is addressed to our own number, which would deliver it straight back as a new inbound message',
      },
    };
  }

  if (!isSmsAddress(recipient)) {
    return {
      allowed: false,
      block: {
        reason: 'recipient_not_sms_address',
        detail: `${JSON.stringify(recipient)} is not an E.164 number this channel can send to`,
      },
    };
  }

  const text = instruction.content.text.trim();
  if (text.length === 0) {
    return { allowed: false, block: { reason: 'empty_body', detail: 'the reply has no text; nothing would be sent' } };
  }

  const limit = input.maxSegments ?? SMS_MAX_SEGMENTS;
  const measurement = measureSmsBody(text, limit);
  if (!measurement.fits) {
    return {
      allowed: false,
      block: {
        reason: 'body_too_long',
        detail: `the reply needs ${measurement.segments} ${measurement.encoding} segments, above the ${limit} this channel sends`,
        segments: measurement.segments,
        limit,
      },
    };
  }

  if (ACCOUNT_SPECIFIC_CLAIMS.has(instruction.resolutionClaim.kind)) {
    if (!isEstablishedAssurance(instruction.identity.assurance)) {
      return {
        allowed: false,
        block: {
          reason: 'identity_insufficient',
          detail: `a ${instruction.resolutionClaim.kind} reply needs an established identity; this conversation is ${instruction.identity.assurance}`,
          claimKind: instruction.resolutionClaim.kind,
        },
      };
    }
    if (instruction.identity.verificationId === undefined) {
      return {
        allowed: false,
        block: {
          reason: 'identity_insufficient',
          detail: 'an established identity must name the scoped verification that authorised this reply',
          claimKind: instruction.resolutionClaim.kind,
        },
      };
    }
  }

  const consent = evaluateSmsConsent({
    purpose: instruction.purpose,
    consent: instruction.consent,
    inboundConsent: input.inboundConsent,
    recipient,
    conversationAddress,
  });
  if (!consent.allowed) {
    if (consent.reason === 'consent_withheld') {
      return { allowed: false, block: { reason: 'consent_withheld', detail: consent.detail ?? 'consent is withheld' } };
    }
    if (consent.reason === 'recipient_outside_conversation') {
      return {
        allowed: false,
        block: { reason: 'recipient_outside_conversation', detail: consent.detail ?? 'the recipient is outside the conversation' },
      };
    }
    return {
      allowed: false,
      block: { reason: 'consent_required', detail: consent.detail ?? 'consent is required', purpose: instruction.purpose },
    };
  }

  return {
    allowed: true,
    purpose: instruction.purpose,
    recipient,
    basis: consent.basis === 'recorded_consent' ? 'recorded_consent' : 'customer_initiated',
    segments: measurement.segments,
  };
}

export interface SmsOutboundBuildInput {
  readonly messageId: string;
  readonly caseId: string;
  readonly endpoint: SmsEndpoint;
  readonly to: ChannelAddress;
  readonly createdAt: string;
  readonly content: { readonly kind: 'text' | 'template' | 'readback'; readonly text: string; readonly templateId?: string };
  readonly resolutionClaim: OutboundMessage['resolutionClaim'];
  readonly status: 'queued' | 'sent' | 'failed';
  readonly inReplyToMessageId?: string;
}

/**
 * Builds the reply through assignment A's contract, so the channel cannot emit a document
 * the other services would reject. A confirmation without the backend reference, or a
 * validation error anywhere else, throws here instead of reaching a customer.
 */
export function buildOutboundMessage(input: SmsOutboundBuildInput): OutboundMessage {
  return outboundMessageSchema.parse({
    contractVersion: '1.0',
    messageId: input.messageId,
    companyId: input.endpoint.companyId,
    caseId: input.caseId,
    inReplyToMessageId: input.inReplyToMessageId,
    to: input.to,
    createdAt: input.createdAt,
    status: input.status,
    content: {
      kind: input.content.kind,
      text: input.content.text,
      templateId: input.content.templateId,
    },
    resolutionClaim: input.resolutionClaim,
  });
}
