import type { SmsCallbackResult, SmsRejectionReason } from './types.js';

/**
 * The HTTP acknowledgement for a callback.
 *
 * The statuses are chosen so a provider's retry behaviour does the right thing:
 *
 * - `200` for accepted, duplicated, blocked and receipt deliveries. A duplicate must be
 *   acknowledged, otherwise the provider retries it and the retry is what becomes the
 *   duplicate;
 * - `400` for a body this adapter cannot read, which a retry will not fix;
 * - `401` for a callback that fails authentication, which a retry will not fix either;
 * - `404` for an endpoint this deployment does not own.
 *
 * Nothing is answered with `5xx` except an unexpected fault in the caller's own code, so a
 * provider never re-delivers a message we already recorded.
 */

export interface SmsCallbackAck {
  readonly status: number;
  readonly body: {
    readonly delivery: 'accepted' | 'duplicate' | 'rejected';
    readonly messageId?: string;
    readonly reason?: string;
    readonly detail?: string;
  };
}

const UNAUTHENTICATED: ReadonlySet<SmsRejectionReason> = new Set([
  'missing_signature',
  'unknown_secret',
  'signature_mismatch',
  'stale_timestamp',
  'unsupported_signature_version',
  'replayed_delivery',
]);

const UNREADABLE: ReadonlySet<SmsRejectionReason> = new Set([
  'oversized_callback',
  'malformed_payload',
  'unsupported_payload',
  'endpoint_address_mismatch',
  'invalid_sender_address',
  'empty_message_body',
]);

export function toSmsCallbackAck(result: SmsCallbackResult): SmsCallbackAck {
  switch (result.kind) {
    case 'rejected':
      return {
        status: UNAUTHENTICATED.has(result.reason) ? 401 : UNREADABLE.has(result.reason) ? 400 : 404,
        body: { delivery: 'rejected', reason: result.reason, detail: result.detail },
      };
    case 'duplicate':
      return { status: 200, body: { delivery: 'duplicate', messageId: result.inbound.messageId } };
    case 'guard_blocked':
      // A durable scoped refusal: acknowledged, so the provider stops retrying an item that
      // will never be processed. The answer names nothing from the refused message.
      return { status: 200, body: { delivery: 'accepted' } };
    case 'guard_unavailable':
    case 'retry':
      // No durable outcome, so the provider must retry the same callback. The body names the
      // status only: the bounded reason stays in the result, where a caller can record it
      // without a provider sentence or a refused body reaching the wire.
      return { status: 503, body: { delivery: 'rejected', reason: 'service_unavailable' } };
    case 'receipt_recorded':
      return { status: 200, body: { delivery: 'accepted' } };
    case 'replied':
    case 'reply_failed':
    case 'reply_unknown':
    case 'blocked':
    case 'no_reply':
    case 'handoff':
      return { status: 200, body: { delivery: 'accepted', messageId: result.inbound.messageId } };
  }
}
