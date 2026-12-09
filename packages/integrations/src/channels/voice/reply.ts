import type { GuardReasonCode, OutboundMessage } from '@teekirol/shared-types';

import { isTerminalCallState } from './session.js';
import type {
  SpeechOutputPort,
  VoiceAudioReference,
  VoiceCallSession,
  VoiceCaseAuthority,
  VoiceGatewayPort,
  VoiceLanguageVariant,
  VoiceNeutralPrompt,
} from './types.js';
import { VoiceChannelScopeError } from './types.js';

/**
 * Speaking a customer reply on the call that produced it.
 *
 * A reply is spoken only while the call is still up. Once the call is persisted as
 * ended, the channel refuses to speak and reports `call_ended`; composing the same
 * reply for another channel is the composition root's decision, and an SMS copy needs
 * the explicit consent captured on the call (see `authorizeSmsConfirmation`).
 *
 * Nothing here invents a customer-visible outcome: the text spoken is the text of the
 * outbound message, and its `resolutionClaim` is carried on the receipt untouched.
 */

export type VoiceReplyReceipt =
  | {
      readonly status: 'spoken';
      readonly companyId: string;
      readonly callId: string;
      readonly messageId: string;
      readonly spokenAt: string;
      readonly audio: VoiceAudioReference;
      readonly resolutionClaim: OutboundMessage['resolutionClaim']['kind'];
    }
  | { readonly status: 'call_ended'; readonly callId: string; readonly messageId: string; readonly endedAt: string | null }
  | { readonly status: 'unknown_call'; readonly callId: string; readonly messageId: string }
  /** The platform refused the exact reply, so nothing was synthesised or spoken. */
  | {
      readonly status: 'withheld';
      readonly callId: string;
      readonly messageId: string;
      readonly code: GuardReasonCode;
      readonly decisionId?: string;
    }
  /** No durable commit: do not speak, and let the caller retry the reply. */
  | { readonly status: 'guard_unavailable'; readonly callId: string; readonly messageId: string }
  | { readonly status: 'synthesis_failed'; readonly callId: string; readonly messageId: string; readonly detail: string }
  | { readonly status: 'speak_failed'; readonly callId: string; readonly messageId: string; readonly detail: string };

/**
 * The outcome of speaking one fixed pre-case prompt.
 *
 * It is the same set of dispositions a reply reports, without a message identity: the prompt is
 * the channel's own fixed instruction, so nothing on this path carries a case, a claim or a
 * record reference for the caller to name.
 */
export type VoiceNeutralPromptReceipt =
  | {
      readonly status: 'spoken';
      readonly companyId: string;
      readonly callId: string;
      readonly prompt: VoiceNeutralPrompt;
      readonly spokenAt: string;
      readonly audio: VoiceAudioReference;
    }
  | { readonly status: 'call_ended'; readonly callId: string; readonly prompt: VoiceNeutralPrompt; readonly endedAt: string | null }
  | { readonly status: 'unknown_call'; readonly callId: string; readonly prompt: VoiceNeutralPrompt }
  /**
   * The call already carries a verified case, so it is spoken through the case-bearing reply
   * rather than a pre-case prompt.
   */
  | { readonly status: 'case_linked'; readonly callId: string; readonly prompt: VoiceNeutralPrompt }
  /** The platform refused the exact prompt, so nothing was synthesised or spoken. */
  | {
      readonly status: 'withheld';
      readonly callId: string;
      readonly prompt: VoiceNeutralPrompt;
      readonly code: GuardReasonCode;
      readonly decisionId?: string;
    }
  /** No durable commit: do not speak, and let the caller retry. */
  | { readonly status: 'guard_unavailable'; readonly callId: string; readonly prompt: VoiceNeutralPrompt }
  | {
      readonly status: 'synthesis_failed';
      readonly callId: string;
      readonly prompt: VoiceNeutralPrompt;
      readonly detail: string;
    }
  | { readonly status: 'speak_failed'; readonly callId: string; readonly prompt: VoiceNeutralPrompt; readonly detail: string };

/** The verified case pair the persisted session carries, or none when no link was written. */
export function voiceCaseAuthority(session: VoiceCallSession): VoiceCaseAuthority | null {
  if (session.caseId === null || session.verificationId === null) return null;
  return { caseId: session.caseId, verificationId: session.verificationId };
}

/**
 * Whether two authorities are the same verified pair.
 *
 * Absence only equals absence: a call that gained or lost its link between the decision and the
 * provider call is not authorized under the pair this attempt holds.
 */
export function sameVoiceCaseAuthority(
  left: VoiceCaseAuthority | null,
  right: VoiceCaseAuthority | null,
): boolean {
  if (left === null || right === null) return left === right;
  return left.caseId === right.caseId && left.verificationId === right.verificationId;
}

/**
 * Refuses a reply that does not belong to this call.
 *
 * A voice reply is spoken into one session, for one company and to one caller. A
 * message for another channel, another company or another number would put one
 * customer's content into another customer's call, so it is an error rather than a
 * skipped reply.
 */
export function assertVoiceReplyScope(outbound: OutboundMessage, session: VoiceCallSession): void {
  if (outbound.to.channel !== 'voice') {
    throw new VoiceChannelScopeError(
      `outbound message ${outbound.messageId} is addressed to ${outbound.to.channel}, not voice`,
    );
  }
  if (outbound.companyId !== session.companyId) {
    throw new VoiceChannelScopeError(
      `outbound message ${outbound.messageId} belongs to another company than call ${session.callId}`,
    );
  }
  if (outbound.to.address !== session.callerNumber) {
    throw new VoiceChannelScopeError(
      `outbound message ${outbound.messageId} is addressed to ${outbound.to.address}, not the caller on ${session.callId}`,
    );
  }
}

export interface SpeakOutboundMessageInput {
  readonly outbound: OutboundMessage;
  readonly session: VoiceCallSession;
  readonly speechOutput: SpeechOutputPort;
  readonly gateway: VoiceGatewayPort;
  readonly language: VoiceLanguageVariant;
  /** Optional voice selection for the speech vendor. */
  readonly voiceId?: string;
  readonly format?: 'audio/mpeg' | 'audio/wav';
}

/**
 * Synthesises the reply and plays it into the live call.
 *
 * The order is deliberate: the call state is checked first, so a reply after a drop
 * never reaches the speech vendor or the transport, and never produces a record that
 * claims the customer heard something.
 */
export async function speakOutboundMessage(input: SpeakOutboundMessageInput): Promise<VoiceReplyReceipt> {
  const { outbound, session } = input;
  assertVoiceReplyScope(outbound, session);

  if (isTerminalCallState(session.state)) {
    return {
      status: 'call_ended',
      callId: session.callId,
      messageId: outbound.messageId,
      endedAt: session.disconnect?.at ?? session.updatedAt,
    };
  }

  const synthesis = await input.speechOutput.synthesize({
    companyId: session.companyId,
    callId: session.callId,
    text: outbound.content.text,
    language: input.language,
    format: input.format ?? 'audio/mpeg',
    ...(input.voiceId === undefined ? {} : { voiceId: input.voiceId }),
  });
  if (synthesis.status !== 'ok') {
    return {
      status: 'synthesis_failed',
      callId: session.callId,
      messageId: outbound.messageId,
      detail: synthesis.detail,
    };
  }

  const spoken = await input.gateway.speak({
    companyId: session.companyId,
    callId: session.callId,
    audio: synthesis.audio,
    text: outbound.content.text,
  });

  switch (spoken.status) {
    case 'spoken':
      return {
        status: 'spoken',
        companyId: session.companyId,
        callId: session.callId,
        messageId: outbound.messageId,
        spokenAt: spoken.spokenAt,
        audio: synthesis.audio,
        resolutionClaim: outbound.resolutionClaim.kind,
      };
    case 'call_ended':
      return {
        status: 'call_ended',
        callId: session.callId,
        messageId: outbound.messageId,
        endedAt: spoken.endedAt,
      };
    case 'failed':
      return {
        status: 'speak_failed',
        callId: session.callId,
        messageId: outbound.messageId,
        detail: spoken.detail,
      };
  }
}
