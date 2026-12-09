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
 * - **Identity is fixed at the first event.** The caller and the registered number a call was
 *   first recorded under cannot be changed by a later event: a callback naming another caller
 *   or another of our numbers is `scope_mismatch` and the record stays exactly as it was. The
 *   call id alone is not enough to adopt a call, and state written under one number is never
 *   read as if it belonged to another.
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
  if (current.callerNumber !== event.callerNumber || current.numberId !== event.numberId) {
    // A call is identified by the registered number and the caller it was first recorded under as
    // well as by its provider call id. Another caller, or the same call id presented on another of
    // our numbers, is a different scope: the record is returned untouched so the caller can answer
    // the event and the audit shows which state it would have moved.
    return { kind: 'scope_mismatch', session: current };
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
