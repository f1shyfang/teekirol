import { CONTRACT_VERSION, assertNoVerificationSecrets, inboundMessageSchema } from '@teekirol/shared-types';
import type { Consent, InboundMessage } from '@teekirol/shared-types';

import { composeTranscriptText, redactTranscriptSegments } from './transcript.js';
import type { VoiceCallReference, VoiceCallbackRequest, VoiceTranscriptSegment } from './types.js';

/**
 * Normalising speech into the shared inbound message contract.
 *
 * The output is an `InboundMessage` from `@teekirol/shared-types` with `channel: 'voice'`
 * and `contentType: 'audio_transcript'`, produced only after the callback was
 * authenticated. It carries no `caseId` and no `senderActorId`: identity is established
 * later, and a phone number never attaches a case on its own.
 */

export interface NormalizeVoiceMessageInput {
  readonly event: {
    readonly eventId: string;
    readonly call: VoiceCallReference;
    readonly consent?: Consent;
  };
  readonly authorization: {
    readonly companyId: string;
    readonly numberId: string;
    readonly toNumber: string;
  };
  readonly request: VoiceCallbackRequest;
  readonly messageId: string;
  readonly provider: string;
  /** Redacted spans. Verification responses must already be replaced. */
  readonly segments: readonly VoiceTranscriptSegment[];
}

export type NormalizedVoiceMessage =
  | {
      readonly kind: 'message';
      readonly message: InboundMessage;
      readonly withheldSpans: number;
      readonly truncated: boolean;
      readonly onlyWithheldSpans: boolean;
    }
  | {
      readonly kind: 'invalid';
      readonly reason: 'transcript_empty' | 'consent_invalid' | 'normalized_message_invalid';
      readonly detail: string;
    };

/**
 * Builds the inbound message for one transcript event.
 *
 * Redaction happens before the message is composed, so no path exists from a
 * verification response into the message, and `assertNoVerificationSecrets` runs again
 * on the finished document as a guard against a future field carrying one.
 */
export function normalizeVoiceTranscript(input: NormalizeVoiceMessageInput): NormalizedVoiceMessage {
  const { event, request } = input;
  const redacted = redactTranscriptSegments(input.segments);
  const composed = composeTranscriptText(redacted.segments);
  if (composed.text.length === 0) {
    return { kind: 'invalid', reason: 'transcript_empty', detail: 'the event carried no speech' };
  }

  const consentProblem = consentIssue(event.consent);
  if (consentProblem !== null) {
    return { kind: 'invalid', reason: 'consent_invalid', detail: consentProblem };
  }

  const candidate = {
    contractVersion: CONTRACT_VERSION,
    messageId: input.messageId,
    companyId: input.authorization.companyId,
    delivery: {
      channel: 'voice' as const,
      deliveryId: event.eventId,
      receivedAt: request.receivedAt,
      provider: input.provider,
      authenticated: true,
      attempts: 1,
    },
    from: { channel: 'voice' as const, address: event.call.fromNumber },
    contentType: 'audio_transcript' as const,
    text: composed.text,
    ...(event.consent === undefined ? {} : { consent: event.consent }),
  };

  const parsed = inboundMessageSchema.safeParse(candidate);
  if (!parsed.success) {
    const detail = parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ');
    return { kind: 'invalid', reason: 'normalized_message_invalid', detail };
  }

  try {
    assertNoVerificationSecrets(parsed.data, 'voice inbound message');
  } catch (error) {
    return {
      kind: 'invalid',
      reason: 'normalized_message_invalid',
      detail: error instanceof Error ? error.message : 'a verification secret reached the message',
    };
  }

  return {
    kind: 'message',
    message: parsed.data,
    withheldSpans: redacted.withheldSpans,
    truncated: composed.truncated,
    onlyWithheldSpans: composed.onlyWithheldSpans,
  };
}

/**
 * Consent the provider reports must still be evidenced.
 *
 * `granted` without a capture time and a consent id is a claim, not a record, and is
 * refused. It is informational in any case: sending an SMS needs the consent captured
 * by this channel (`recordConsent`), not this field.
 */
function consentIssue(consent: Consent | undefined): string | null {
  if (consent === undefined) return null;
  if (consent.status !== 'granted') return null;
  if (consent.capturedAt === undefined) return 'a granted consent needs capturedAt';
  if (consent.consentId === undefined) return 'a granted consent needs consentId';
  return null;
}
