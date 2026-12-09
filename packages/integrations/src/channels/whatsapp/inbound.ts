import type { ChannelContentGuard } from '@teekirol/guardrails';
import {
  uuidSchema,
  type DeliveryOutcome,
  type GuardReasonCode,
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
 *
 * Every authenticated item is decided on its own, before the delivery ledger, before
 * continuity and before any downstream gateway: a batch can carry several customers'
 * messages, and one refusal must not suppress the others. A refused item is reported and
 * acknowledged; an unavailable guard refuses the whole batch with a retryable outcome, so the
 * provider resends and the items already admitted deduplicate.
 *
 * A scoped item that cannot be normalised for a content reason — empty text, an oversized
 * body or an unsupported attachment — is audited against its company even though no message
 * was built. A protocol failure before the business number resolves stays an aggregate
 * rejection, because it belongs to no tenant.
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
  readonly reason: NormalizationProblemReason | 'storage_failure' | 'guard_refused' | 'attachment_unsupported';
  readonly detail: string;
  readonly providerMessageId?: string;
  readonly deliveryKey?: string;
  /** The typed platform reason, when the refusal came from a guard decision. */
  readonly guardCode?: GuardReasonCode;
  readonly decisionId?: string;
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
    }
  /** No durable commit for at least one item: the provider must retry the same callback. */
  | { readonly kind: 'guard_unavailable'; readonly detail: string };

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
  /**
   * The platform content guard. A service without one refuses every item rather than
   * admitting unchecked content.
   */
  readonly guard?: ChannelContentGuard;
}

export class WhatsAppInboundService {
  private readonly numbers: WhatsAppNumberRegistry;
  private readonly deliveries: InboundDeliveryRepository;
  private readonly continuity: CaseContinuityPort;
  private readonly appSecret: string | undefined;
  private readonly verifyToken: string | undefined;
  private readonly provider: string;
  private readonly guard: ChannelContentGuard | undefined;

  constructor(options: WhatsAppInboundServiceOptions) {
    this.numbers = options.numbers;
    this.deliveries = options.deliveries;
    this.continuity = options.continuity ?? createNewRequestContinuity();
    this.appSecret = options.appSecret;
    this.verifyToken = options.verifyToken;
    this.provider = options.provider ?? 'whatsapp_cloud_api';
    this.guard = options.guard;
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

    // A normalisation refusal that carries customer content is audited against the company
    // that owns the number, so a refusal before the message exists is still traceable.
    for (const problem of normalized.problems) {
      const reason = scopedRefusalReason(problem.reason);
      if (reason === null || problem.companyId === undefined || problem.providerMessageId === undefined) {
        continue;
      }
      const recorded = await this.guard?.recordRefusal({
        companyId: problem.companyId,
        channel: 'whatsapp',
        endpointRef: problem.phoneNumberId ?? 'unknown-number',
        subjectRef: problem.providerMessageId,
        reason,
        direction: 'inbound',
        at: request.receivedAt,
      });
      if (recorded === undefined) return { kind: 'guard_unavailable', detail: 'the guard is not configured' };
      if (recorded.kind === 'unavailable') {
        return { kind: 'guard_unavailable', detail: 'the guard could not record the refusal' };
      }
    }

    // An attachment or unsupported message type is dropped without fetching it, and audited
    // for the company when the item is scoped.
    for (const ignoredItem of normalized.ignored) {
      if (ignoredItem.reason !== 'unsupported_message_type') continue;
      if (ignoredItem.companyId === undefined || ignoredItem.providerMessageId === undefined) continue;
      const recorded = await this.guard?.recordRefusal({
        companyId: ignoredItem.companyId,
        channel: 'whatsapp',
        endpointRef: this.provider,
        subjectRef: ignoredItem.providerMessageId,
        reason: 'attachment_unsupported',
        direction: 'inbound',
        at: request.receivedAt,
      });
      if (recorded === undefined || recorded.kind === 'unavailable') {
        return { kind: 'guard_unavailable', detail: 'the guard could not record the attachment refusal' };
      }
    }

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

      // Decide this item before the ledger, before continuity and before any gateway.
      const guard = this.guard;
      if (guard === undefined) {
        rejected.push({
          kind: 'rejected',
          reason: 'guard_refused',
          detail: 'this channel is not configured to accept messages',
          providerMessageId: inbound.providerMessageId,
          deliveryKey: inbound.deliveryKey,
          guardCode: 'guard_scope_missing',
        });
        continue;
      }
      const verdict = await guard.admitInbound({
        companyId: inbound.message.companyId,
        channel: 'whatsapp',
        endpointRef: inbound.number.phoneNumberId,
        eventId: inbound.providerMessageId,
        text: inbound.message.text,
        at: inbound.message.delivery.receivedAt,
      });
      if (verdict.kind === 'unavailable') {
        return { kind: 'guard_unavailable', detail: 'the guard could not decide this callback' };
      }
      if (verdict.kind === 'refuse') {
        rejected.push({
          kind: 'rejected',
          reason: 'guard_refused',
          detail: 'the platform refused this message',
          providerMessageId: inbound.providerMessageId,
          deliveryKey: inbound.deliveryKey,
          guardCode: verdict.code,
          ...(verdict.decisionId === undefined ? {} : { decisionId: verdict.decisionId }),
        });
        continue;
      }
      const admitted = { ...inbound.message, text: verdict.text };

      let outcome: DeliveryOutcome;
      try {
        outcome = await this.deliveries.recordDelivery({
          companyId: admitted.companyId,
          messageId: admitted.messageId,
          subscription: {
            channel: admitted.delivery.channel,
            address: admitted.from.address,
            deliveryId: admitted.delivery.deliveryId,
            receivedAt: admitted.delivery.receivedAt,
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

      const resolved = await this.resolveContinuity(admitted, inbound.number);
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

/**
 * The typed reason a scoped normalisation refusal records.
 *
 * Only content-shaped refusals are audited: an unparsable payload, an unknown number, a bad
 * timestamp or an unusable sender is a protocol failure that belongs to no tenant, and is
 * counted out-of-band instead of manufacturing a company decision.
 */
function scopedRefusalReason(reason: NormalizationProblemReason): GuardReasonCode | null {
  switch (reason) {
    case 'empty_text':
      return 'content_only_placeholders';
    case 'contract_violation':
      return 'body_too_large';
    default:
      return null;
  }
}

export function createWhatsAppInboundService(options: WhatsAppInboundServiceOptions): WhatsAppInboundService {
  return new WhatsAppInboundService(options);
}
