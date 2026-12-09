import type { ChannelAddress } from '@teekirol/shared-types';

import { systemClock, type Clock } from './clock.js';
import type { WhatsAppBusinessNumber } from './numbers.js';
import { sha256Hex } from './sha256.js';

/**
 * The provider boundary for outbound WhatsApp messages.
 *
 * Nothing in this package performs a network call. The API composition supplies a
 * transport, and until one is configured the channel keeps the disabled transport, which
 * fails every send locally. That keeps development, tests and a half-wired deployment
 * from messaging a real customer.
 */

export interface WhatsAppSendRequest {
  readonly companyId: string;
  readonly caseId: string;
  readonly business: WhatsAppBusinessNumber;
  /** Customer address the reply goes to. */
  readonly to: ChannelAddress;
  readonly content: {
    readonly kind: 'text' | 'template';
    readonly text: string;
    readonly templateId?: string;
  };
  /** The outbound message id; a retry of the same reply carries the same value. */
  readonly correlationId: string;
}

export type WhatsAppSendFailureCode = 'not_configured' | 'provider_error' | 'rate_limited' | 'invalid_request';

export type WhatsAppSendResult =
  | { readonly status: 'sent'; readonly providerMessageId: string; readonly sentAt: string }
  | {
      readonly status: 'failed';
      readonly code: WhatsAppSendFailureCode;
      readonly retryable: boolean;
      readonly detail: string;
    };

export interface WhatsAppTransport {
  readonly provider: string;
  send(request: WhatsAppSendRequest): Promise<WhatsAppSendResult>;
}

/**
 * Fails every send closed. This is the binding a deployment gets when no provider
 * credentials are configured, and it is what the API layer installs by default.
 */
export function createUnconfiguredTransport(
  reason = 'no WhatsApp transport is configured, so outbound replies are disabled',
): WhatsAppTransport {
  return {
    provider: 'unconfigured',
    async send(): Promise<WhatsAppSendResult> {
      return { status: 'failed', code: 'not_configured', retryable: false, detail: reason };
    },
  };
}

export type FixtureTransportResponder = (
  request: WhatsAppSendRequest,
  index: number,
) => WhatsAppSendResult | Promise<WhatsAppSendResult>;

export interface FixtureTransportOptions {
  readonly provider?: string;
  /** Scripted outcome; defaults to `sent` with a deterministic provider message id. */
  readonly respond?: FixtureTransportResponder;
  readonly nextProviderMessageId?: (request: WhatsAppSendRequest, index: number) => string;
  /** Time source for the simulated provider receipt. */
  readonly clock?: Clock;
}

export interface FixtureWhatsAppTransport extends WhatsAppTransport {
  /** Every request the channel asked the provider to send, in order. */
  readonly sent: readonly WhatsAppSendRequest[];
}

/**
 * A transport that records instead of sending, for tests and local runs against fixtures.
 *
 * It is evidence that the adapter built the right request; it is not provider evidence and
 * no fixture result stands in for a real WhatsApp send.
 */
export function createFixtureTransport(options: FixtureTransportOptions = {}): FixtureWhatsAppTransport {
  const sent: WhatsAppSendRequest[] = [];
  const provider = options.provider ?? 'whatsapp_fixture';
  return {
    provider,
    get sent(): readonly WhatsAppSendRequest[] {
      return sent;
    },
    async send(request: WhatsAppSendRequest): Promise<WhatsAppSendResult> {
      const index = sent.length;
      sent.push(request);
      if (options.respond !== undefined) return options.respond(request, index);
      const providerMessageId =
        options.nextProviderMessageId?.(request, index) ??
        `wamid.FIXTURE${sha256Hex(`${request.correlationId}:${index}`).slice(0, 24).toUpperCase()}`;
      const sentAt = (options.clock ?? systemClock()).now();
      return { status: 'sent', providerMessageId, sentAt };
    },
  };
}
