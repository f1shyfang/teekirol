import { VoiceChannelScopeError } from './types.js';
import type {
  VoiceCallSession,
  VoiceCallState,
  VoiceDisconnectReason,
  VoiceSessionEvent,
  VoiceSessionTransition,
} from './types.js';

/**
 * Reference session semantics.
 *
 * A call's state is persisted, not kept in memory, so a dropped call is recoverable
 * from the record alone. These rules are the contract a database implementation (B, J)
 * must reproduce with conditional updates:
 *
 * - **Idempotent.** Re-applying an event id leaves the session unchanged and returns
 *   `duplicate`.
 * - **Monotonic.** An event whose `sequence` is not greater than the last applied one
 *   is `out_of_order` and changes nothing.
 * - **Terminal on disconnect.** Once a call is `disconnected`, `completed` or `failed`,
 *   no later event moves it back to `active`, and late speech is ignored. Provider
 *   retries and reordered webhooks therefore cannot resurrect a finished call.
 * - **Append only.** Transcript spans are only ever appended, and only from redacted
 *   segments, so a verification response never reaches the record.
 */

const TERMINAL_STATES: readonly VoiceCallState[] = ['disconnected', 'completed', 'failed'];

export function isTerminalCallState(state: VoiceCallState): boolean {
  return TERMINAL_STATES.includes(state);
}

function stateForEvent(event: VoiceSessionEvent): VoiceCallState {
  switch (event.kind) {
    case 'call_disconnected':
      return event.disconnectReason === 'completed' ? 'completed' : 'disconnected';
    case 'call_failed':
      return 'failed';
    default:
      return 'active';
  }
}

/**
 * The disconnect record for a terminal event.
 *
 * `completed` means the conversation finished and the caller hung up normally; the
 * other reasons mean the call stopped early, which is what tells the case pipeline to
 * treat the last confirmed step as resumable rather than delivered.
 */
export function disconnectForEvent(event: VoiceSessionEvent): {
  readonly at: string;
  readonly reason: VoiceDisconnectReason;
  readonly lastSequence: number;
  readonly lastEventId: string;
} | null {
  if (event.kind === 'call_disconnected') {
    return {
      at: event.occurredAt,
      reason: event.disconnectReason ?? 'caller_hangup',
      lastSequence: event.sequence,
      lastEventId: event.eventId,
    };
  }
  if (event.kind === 'call_failed') {
    return {
      at: event.occurredAt,
      reason: event.disconnectReason ?? 'provider_error',
      lastSequence: event.sequence,
      lastEventId: event.eventId,
    };
  }
  return null;
}

function newSession(event: VoiceSessionEvent): VoiceCallSession {
  return {
    companyId: event.companyId,
    callId: event.callId,
    numberId: event.numberId,
    callerNumber: event.callerNumber,
    toNumber: event.toNumber,
    state: stateForEvent(event),
    startedAt: event.occurredAt,
    updatedAt: event.occurredAt,
    lastSequence: event.sequence,
    lastEventId: event.eventId,
    transcript: event.kind === 'speech_transcript' ? [...(event.segments ?? [])] : [],
    reportedConsent: event.reportedConsent ?? null,
    smsConsent: null,
    disconnect: disconnectForEvent(event),
    caseId: null,
    verificationId: null,
  };
}

/**
 * Applies one lifecycle event to a session, or starts a session when there is none.
 *
 * The returned session is a new value; callers persist it. Nothing here reads the
 * clock, so replaying the same events always produces the same record.
 */
export function applyVoiceSessionEvent(
  current: VoiceCallSession | null,
  event: VoiceSessionEvent,
): VoiceSessionTransition {
  if (current === null) {
    return { kind: 'applied', session: newSession(event) };
  }
  if (current.companyId !== event.companyId || current.callId !== event.callId) {
    throw new VoiceChannelScopeError(
      `session ${current.callId} is not the call this event (${event.callId}) belongs to`,
    );
  }
  if (current.lastEventId === event.eventId) {
    return { kind: 'duplicate', session: current };
  }
  if (isTerminalCallState(current.state)) {
    return { kind: 'ignored_after_disconnect', session: current };
  }
  if (event.sequence <= current.lastSequence) {
    return { kind: 'out_of_order', session: current };
  }

  const appended = event.kind === 'speech_transcript' ? (event.segments ?? []) : [];
  const next: VoiceCallSession = {
    ...current,
    state: stateForEvent(event),
    updatedAt: event.occurredAt,
    lastSequence: event.sequence,
    lastEventId: event.eventId,
    transcript: [...current.transcript, ...appended],
    reportedConsent: event.reportedConsent ?? current.reportedConsent,
    disconnect: disconnectForEvent(event) ?? current.disconnect,
  };
  return { kind: 'applied', session: next };
}
