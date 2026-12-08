import {
  uuidSchema,
  type DeliveryOutcome,
  type InboundDeliveryRepository,
  type InboundMessage,
} from '@teekirol/shared-types';

import { createNewRequestContinuity, type CaseContinuityPort, type ContinuityDecision } from './continuity.js';
import { readHeaderValue, type RawCallbackRequest } from './http.js';
import type { WhatsAppBusinessNumber, WhatsAppNumberRegistry } from './numbers.js';
import {
  WHATSAPP_SIGNATURE_HEADER,
  verifyCallbackSignature,
  verifySubscriptionHandshake,
  type SubscriptionHandshake,
  type WebhookAuthentication,
} from './signature.js';
import {
  normalizeCallbackPayload,
  type IgnoredProviderEvent,
  type NormalizationProblemReason,
} from './webhook.js';

/**
 * Inbound WhatsApp deliveries: authenticate the callback, normalise it, claim the
 * delivery, then let the identity port say whether it continues an existing case.
 *
 * Order matters and is the point of this service:
 *
 * 1. A callback without a valid provider signature is rejected before any write, any
 *    case event and any reply.
 * 2. A delivery is recorded through `InboundDeliveryRepository.recordDelivery`, whose
 *    unique key is (company, channel, address, deliveryId). A repeat returns `duplicate`
 *    and stops there, so a provider retry cannot create a second case event.
 * 3. Duplicates inside one callback are dropped before the repository is touched, which
 *    is the contract's `unique_channel_delivery` rule.
 * 4. The case link comes only from the continuity port, and only when it cites a
 *    completed verification. The adapter never sets `caseId` itself.
 */

export interface AcceptedInbound {
  readonly message: InboundMessage;
  readonly number: WhatsAppBusinessNumber;
  readonly providerMessageId: string;
  readonly deliveryKey: string;
  readonly continuity: ContinuityDecision;
  /** True when the customer may be continuing a case that has not been verified here. */
  readonly requiresVerification: boolean;
  /** True when the continuity port could not be consulted and no case was linked. */
  readonly continuityFailed: boolean;
}

export interface DuplicateDelivery {
  readonly kind: 'duplicate';
  readonly deliveryKey: string;
  readonly providerMessageId: string;
  readonly messageId: string;
  readonly firstReceivedAt: string;
  /** `batch` when the same callback repeated a delivery, `delivery_repository` when a
   *  previous callback already claimed it. */
  readonly source: 'batch' | 'delivery_repository';
}

export interface RejectedInbound {
  readonly kind: 'rejected';
  readonly reason: NormalizationProblemReason | 'storage_failure';
  readonly detail: string;
  readonly providerMessageId?: string;
  readonly deliveryKey?: string;
}

export type CallbackRejectionReason = 'unauthenticated' | 'invalid_payload' | 'unsupported_method';

export type InboundOutcome =
  | {
      readonly kind: 'callback_rejected';
      readonly reason: CallbackRejectionReason;
      readonly detail: string;
      readonly authentication?: WebhookAuthentication;
    }
  | {
      readonly kind: 'processed';
      readonly authentication: WebhookAuthentication;
      readonly accepted: readonly AcceptedInbound[];
      readonly duplicates: readonly DuplicateDelivery[];
      readonly rejected: readonly RejectedInbound[];
      readonly ignored: readonly IgnoredProviderEvent[];
    };

export interface WhatsAppInboundServiceOptions {
  readonly numbers: WhatsAppNumberRegistry;
  /** B's implementation: unique on company, channel, address and delivery id. */
  readonly deliveries: InboundDeliveryRepository;
  /** C's implementation. Defaults to "every delivery starts a new request". */
  readonly continuity?: CaseContinuityPort;
  /** Provider app secret used to verify the callback signature. */
  readonly appSecret?: string;
  /** Provider subscription token used by the `GET` handshake. */
  readonly verifyToken?: string;
  readonly provider?: string;
}

export class WhatsAppInboundService {
  private readonly numbers: WhatsAppNumberRegistry;
  private readonly deliveries: InboundDeliveryRepository;
  private readonly continuity: CaseContinuityPort;
  private readonly appSecret: string | undefined;
  private readonly verifyToken: string | undefined;
  private readonly provider: string;

  constructor(options: WhatsAppInboundServiceOptions) {
    this.numbers = options.numbers;
    this.deliveries = options.deliveries;
    this.continuity = options.continuity ?? createNewRequestContinuity();
    this.appSecret = options.appSecret;
    this.verifyToken = options.verifyToken;
    this.provider = options.provider ?? 'whatsapp_cloud_api';
  }

  /** The one-off `GET` subscription handshake; it never writes and never reads a case. */
  handshake(request: RawCallbackRequest): SubscriptionHandshake {
    return verifySubscriptionHandshake({ request, expectedVerifyToken: this.verifyToken });
  }

  async acceptCallback(request: RawCallbackRequest): Promise<InboundOutcome> {
    if (request.method !== 'POST') {
      return {
        kind: 'callback_rejected',
        reason: 'unsupported_method',
        detail: 'only POST callbacks carry customer messages',
      };
    }

    const authentication = verifyCallbackSignature({
      rawBody: request.rawBody,
      signatureHeader: readHeaderValue(request.headers, WHATSAPP_SIGNATURE_HEADER),
      appSecret: this.appSecret,
    });
    if (!authentication.authenticated) {
      return {
        kind: 'callback_rejected',
        reason: 'unauthenticated',
        detail: authentication.detail,
        authentication,
      };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(request.rawBody);
    } catch {
      return {
        kind: 'callback_rejected',
        reason: 'invalid_payload',
        detail: 'the callback body is not valid JSON',
        authentication,
      };
    }

    const normalized = normalizeCallbackPayload(payload, {
      registry: this.numbers,
      receivedAt: request.receivedAt,
      authenticated: true,
      provider: this.provider,
    });

    const accepted: AcceptedInbound[] = [];
    const duplicates: DuplicateDelivery[] = [];
    const rejected: RejectedInbound[] = normalized.problems.map((problem) => ({
      kind: 'rejected',
      reason: problem.reason,
      detail: problem.detail,
      providerMessageId: problem.providerMessageId,
    }));

    // Contract rule `unique_channel_delivery`: a duplicate inside one callback is dropped
    // before any delivery is recorded.
    const seenInBatch = new Map<string, string>();

    for (const inbound of normalized.messages) {
      const firstInBatch = seenInBatch.get(inbound.deliveryKey);
      if (firstInBatch !== undefined) {
        duplicates.push({
          kind: 'duplicate',
          deliveryKey: inbound.deliveryKey,
          providerMessageId: inbound.providerMessageId,
          messageId: inbound.message.messageId,
          firstReceivedAt: firstInBatch,
          source: 'batch',
        });
        continue;
      }
      seenInBatch.set(inbound.deliveryKey, inbound.message.delivery.receivedAt);

      let outcome: DeliveryOutcome;
      try {
        outcome = await this.deliveries.recordDelivery({
          companyId: inbound.message.companyId,
          messageId: inbound.message.messageId,
          subscription: {
            channel: inbound.message.delivery.channel,
            address: inbound.message.from.address,
            deliveryId: inbound.message.delivery.deliveryId,
            receivedAt: inbound.message.delivery.receivedAt,
          },
        });
      } catch (error) {
        rejected.push({
          kind: 'rejected',
          reason: 'storage_failure',
          detail: `the delivery could not be recorded: ${(error as Error).message}`,
          providerMessageId: inbound.providerMessageId,
          deliveryKey: inbound.deliveryKey,
        });
        continue;
      }

      if (outcome.kind === 'duplicate') {
        duplicates.push({
          kind: 'duplicate',
          deliveryKey: inbound.deliveryKey,
          providerMessageId: inbound.providerMessageId,
          messageId: inbound.message.messageId,
          firstReceivedAt: outcome.firstReceivedAt,
          source: 'delivery_repository',
        });
        continue;
      }

      const resolved = await this.resolveContinuity(inbound.message, inbound.number);
      accepted.push({
        message: resolved.message,
        number: inbound.number,
        providerMessageId: inbound.providerMessageId,
        deliveryKey: inbound.deliveryKey,
        continuity: resolved.continuity,
        requiresVerification: resolved.continuity.kind === 'verification_required',
        continuityFailed: resolved.failed,
      });
    }

    return { kind: 'processed', authentication, accepted, duplicates, rejected, ignored: normalized.ignored };
  }

  private async resolveContinuity(
    message: InboundMessage,
    number: WhatsAppBusinessNumber,
  ): Promise<{ message: InboundMessage; continuity: ContinuityDecision; failed: boolean }> {
    let decision: ContinuityDecision;
    let failed = false;
    try {
      decision = await this.continuity.resolveInbound({
        companyId: message.companyId,
        channelAddress: message.from,
        number,
        receivedAt: message.delivery.receivedAt,
        text: message.text,
      });
    } catch {
      // A continuity outage must not disclose anything: fall back to a new request, which
      // starts the ordinary identity flow rather than linking a case.
      decision = { kind: 'new_request' };
      failed = true;
    }

    if (decision.kind !== 'linked') {
      return { message, continuity: decision, failed };
    }

    // A link is only usable when it cites a case, an actor and the verification that
    // established them. Anything less is treated as unverified.
    const linkable =
      uuidSchema.safeParse(decision.caseId).success &&
      uuidSchema.safeParse(decision.senderActorId).success &&
      uuidSchema.safeParse(decision.verificationId).success;
    if (!linkable) {
      return {
        message,
        continuity: {
          kind: 'verification_required',
          claimedCaseId: uuidSchema.safeParse(decision.caseId).success ? decision.caseId : undefined,
          reason: 'unverified',
        },
        failed: false,
      };
    }

    return {
      message: {
        ...message,
        caseId: decision.caseId,
        senderActorId: decision.senderActorId,
      },
      continuity: decision,
      failed,
    };
  }
}

export function createWhatsAppInboundService(options: WhatsAppInboundServiceOptions): WhatsAppInboundService {
  return new WhatsAppInboundService(options);
}
