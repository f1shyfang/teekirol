import type { ChannelContentGuard } from '@teekirol/guardrails';
import {
  uuidSchema,
  type DeliveryOutcome,
  type GuardReasonCode,
  type InboundDeliveryRepository,
  type InboundMessage,
} from '@teekirol/shared-types';

import { checkCallbackBody, type CallbackBodyFailure } from '../../http/callback-body.js';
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
 * Inbound WhatsApp deliveries: authenticate the callback, normalise it, decide and checkpoint
 * each item, claim the delivery, then let the identity port say whether it continues a case.
 *
 * Order matters and is the point of this service:
 *
 * 1. A callback without a valid provider signature is rejected before any write, any
 *    case event and any reply.
 * 2. The guard decides each authenticated item and commits a sanitized checkpoint with its
 *    disposition before the delivery ledger, before continuity and before any gateway. The
 *    exact scoped replay candidate is compared first, so a provider retry of a callback that
 *    already ran takes the recorded disposition instead of appending a second decision.
 * 3. A delivery is recorded through `InboundDeliveryRepository.recordDelivery`, whose
 *    unique key is (company, channel, address, deliveryId). A repeat returns `duplicate`, so
 *    a provider retry cannot create a second delivery row.
 * 4. The case link comes only from the continuity port, and only when it cites a
 *    completed verification. The adapter never sets `caseId` itself.
 *
 * Completion is fenced per delivery and recorded after the work it authorises, using the
 * canonical message the delivery produced as its stable reference. A checkpoint is therefore
 * either *pending* — an attempt recorded the delivery but has not finished, including after a
 * restart or a downstream exception — or *completed*, which means the retry answers from the
 * durable outcome and never runs the item again. A mixed batch keeps the items a previous
 * attempt completed and finishes only the ones still pending.
 *
 * Every authenticated item is decided on its own: a batch can carry several customers'
 * messages, and one refusal must not suppress the others. A refused item is reported and
 * acknowledged; an unavailable guard refuses the whole batch with a retryable outcome, so the
 * provider resends and the items already admitted deduplicate or resume.
 *
 * A scoped item that cannot be normalised for a content reason — empty text, an oversized
 * body or an unsupported attachment — is audited against its company even though no message
 * was built. A protocol failure before the business number resolves stays an aggregate
 * rejection, because it belongs to no tenant.
 */

/**
 * The one fixed sentence a retryable outcome carries.
 *
 * Every infrastructure fault — an unavailable guard, an unwritable delivery ledger, a
 * continuity exception, a completion that could not be recorded — is answered with this
 * sentence and the same retryable outcome. Nothing from the underlying exception is repeated,
 * because a storage or vendor message can quote the row or the content it failed on.
 */
const RETRY_DETAIL = 'the callback could not be completed; the provider must retry it';

export interface AcceptedInbound {
  readonly message: InboundMessage;
  readonly number: WhatsAppBusinessNumber;
  readonly providerMessageId: string;
  readonly deliveryKey: string;
  readonly continuity: ContinuityDecision;
  /** True when the customer may be continuing a case that has not been verified here. */
  readonly requiresVerification: boolean;
  /** True when this item finished intake work a previous attempt left pending. */
  readonly resumed: boolean;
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
  readonly reason: NormalizationProblemReason | 'guard_refused' | 'attachment_unsupported';
  readonly detail: string;
  readonly providerMessageId?: string;
  readonly deliveryKey?: string;
  /** The typed platform reason, when the refusal came from a guard decision. */
  readonly guardCode?: GuardReasonCode;
  readonly decisionId?: string;
}

export type CallbackRejectionReason =
  | 'unauthenticated'
  | 'invalid_payload'
  | 'unsupported_method'
  /** The body was larger than the inclusive cap, decided on the original bytes. */
  | 'body_too_large'
  /** The transport encoding or charset is not one this endpoint implements. */
  | 'unsupported_encoding'
  /** The original bytes are not well-formed UTF-8. */
  | 'malformed_text';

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
  | { readonly kind: 'guard_unavailable'; readonly detail: string }
  /**
   * The delivery ledger could not record an admitted item. Nothing is acknowledged: the
   * provider retries the callback and the items already recorded deduplicate.
   */
  | { readonly kind: 'storage_unavailable'; readonly detail: string };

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

    // Bound the original body before the signature is checked or the payload parsed: the cap
    // and the encoding are decided on the bytes as received, so a chunked or oversized body is
    // refused before it is decoded into a document and authenticated.
    const body = checkCallbackBody({ text: request.rawBody, headers: request.headers });
    if (body.kind === 'rejected') {
      return {
        kind: 'callback_rejected',
        reason: rejectionForBody(body.failure),
        detail: 'the callback body could not be read as this endpoint accepts',
      };
    }

    const authentication = verifyCallbackSignature({
      rawBody: body.text,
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
      payload = JSON.parse(body.text);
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
      if (recorded === undefined) return { kind: 'guard_unavailable', detail: RETRY_DETAIL };
      if (recorded.kind === 'unavailable') {
        return { kind: 'guard_unavailable', detail: RETRY_DETAIL };
      }
    }

    // An attachment or unsupported message type is dropped without fetching it, and audited
    // for the company when the item is scoped.
    for (const ignoredItem of normalized.ignored) {
      if (ignoredItem.reason !== 'unsupported_message_type') continue;
      if (ignoredItem.companyId === undefined || ignoredItem.providerMessageId === undefined) continue;
      // The endpoint is the authenticated business number the item arrived on, never a provider
      // name: two numbers of one company keep separate scoped decisions.
      const recorded = await this.guard?.recordRefusal({
        companyId: ignoredItem.companyId,
        channel: 'whatsapp',
        endpointRef: ignoredItem.phoneNumberId ?? 'unknown-number',
        subjectRef: ignoredItem.providerMessageId,
        reason: 'attachment_unsupported',
        direction: 'inbound',
        at: request.receivedAt,
      });
      if (recorded === undefined || recorded.kind === 'unavailable') {
        return { kind: 'guard_unavailable', detail: RETRY_DETAIL };
      }
    }

    // Contract rule `unique_channel_delivery`: a duplicate inside one callback is dropped
    // before any delivery is recorded. The guard still decides the item first, so the exact
    // scoped replay candidate is compared before this shortcut as well as before the delivery
    // ledger: a provider retry of a callback that already ran answers from the recorded
    // dispositions instead of appending a second decision, while an identical item repeated
    // inside one batch keeps its duplicate count.
    //
    // The batch remembers the body it first saw, so a second item carrying the same delivery
    // tuple with *different* content is not mistaken for an equal duplicate: one delivery id
    // cannot describe two different messages, and counting the second as "already processed"
    // would acknowledge content the platform never recorded.
    const seenInBatch = new Map<string, { readonly receivedAt: string; readonly text: string }>();

    for (const inbound of normalized.messages) {
      const firstInBatch = seenInBatch.get(inbound.deliveryKey);
      const repeatedInBatch = firstInBatch !== undefined;
      const repeatedWithDifferentContent = firstInBatch !== undefined && firstInBatch.text !== inbound.message.text;
      const duplicateOfBatch = (firstReceivedAt: string): DuplicateDelivery => ({
        kind: 'duplicate',
        deliveryKey: inbound.deliveryKey,
        providerMessageId: inbound.providerMessageId,
        messageId: inbound.message.messageId,
        firstReceivedAt,
        source: 'batch',
      });

      // Decide this item before the ledger, before continuity and before any gateway.
      const guard = this.guard;
      if (guard === undefined) {
        // The callback was authenticated for a provisioned number, but nothing here can decide
        // it: no scoped decision was written and no checkpoint exists, so there is nothing
        // durable to acknowledge. The whole callback is retryable, exactly as an unreachable
        // decision ledger is, and no item is reported as accepted or refused.
        return { kind: 'guard_unavailable', detail: RETRY_DETAIL };
      }

      // The complete normalised body is the candidate: normalisation copies the provider's text
      // byte for byte, including leading and trailing whitespace, so nothing was trimmed before
      // this decision and only the admitted projection is forwarded or stored below.
      const verdict = await guard.admitInbound({
        companyId: inbound.message.companyId,
        channel: 'whatsapp',
        endpointRef: inbound.number.phoneNumberId,
        eventId: inbound.providerMessageId,
        text: inbound.message.text,
        at: inbound.message.delivery.receivedAt,
      });
      if (verdict.kind === 'unavailable') {
        return { kind: 'guard_unavailable', detail: RETRY_DETAIL };
      }

      if (!repeatedInBatch) {
        seenInBatch.set(inbound.deliveryKey, {
          receivedAt: inbound.message.delivery.receivedAt,
          text: inbound.message.text,
        });
      }

      if (verdict.kind === 'refuse') {
        // A refusal is reported with its own code, including when the same delivery id appears
        // twice in one batch with *different* content: that is a replay conflict, not a
        // duplicate, and dropping it as one would hide the conflicting reuse. An identical
        // repetition of a refused item was already decided once, so it keeps the duplicate
        // count instead of reporting the same refusal twice.
        if (repeatedInBatch && verdict.code !== 'replay_conflict' && !repeatedWithDifferentContent) {
          duplicates.push(duplicateOfBatch(firstInBatch.receivedAt));
          continue;
        }
        rejected.push({
          kind: 'rejected',
          reason: 'guard_refused',
          detail:
            verdict.code === 'replay_conflict' || repeatedWithDifferentContent
              ? 'the same delivery was repeated in this callback with different content'
              : 'the platform refused this message',
          providerMessageId: inbound.providerMessageId,
          deliveryKey: inbound.deliveryKey,
          guardCode: verdict.code,
          ...(verdict.decisionId === undefined ? {} : { decisionId: verdict.decisionId }),
        });
        continue;
      }

      if (repeatedInBatch) {
        // The content decided above is the second item's. Equal content is the provider
        // repeating itself inside one callback; different content is a conflicting reuse of one
        // delivery tuple and is reported as a typed rejection rather than as "already done".
        if (repeatedWithDifferentContent) {
          rejected.push({
            kind: 'rejected',
            reason: 'guard_refused',
            detail: 'the same delivery was repeated in this callback with different content',
            providerMessageId: inbound.providerMessageId,
            deliveryKey: inbound.deliveryKey,
            guardCode: 'replay_conflict',
          });
          continue;
        }
        duplicates.push(duplicateOfBatch(firstInBatch.receivedAt));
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
      } catch {
        // A delivery that could not be recorded is not acknowledged: answering "processed"
        // here would tell the provider to stop retrying a message that was never accepted. The
        // exception text is dropped, because it can quote the row it failed to write.
        return { kind: 'storage_unavailable', detail: RETRY_DETAIL };
      }

      if (outcome.kind === 'duplicate' && !verdict.pending) {
        // The delivery is recorded and the intake is durably complete: this is a finished
        // item, so it is counted and never run again.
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

      // Either this attempt recorded the delivery, or a previous attempt recorded it and left
      // the intake pending. Both continue here: the work below is resumed from the sanitized
      // checkpoint, and the completion below is what makes the next retry stop.
      const resolved = await this.resolveContinuity(admitted, inbound.number);
      if (resolved.kind === 'failed') {
        return { kind: 'storage_unavailable', detail: RETRY_DETAIL };
      }

      // The completion is recorded after the work it authorises, and its reference is the
      // canonical message this delivery produced — a deterministic identity, so a resumed
      // attempt names the same message and records the same completion.
      const completion = await guard.completeInbound({
        companyId: admitted.companyId,
        channel: 'whatsapp',
        endpointRef: inbound.number.phoneNumberId,
        eventId: inbound.providerMessageId,
        completionRef: `message:${resolved.message.messageId}`,
        at: admitted.delivery.receivedAt,
      });
      if (completion.kind === 'unavailable' || completion.kind === 'not_found') {
        // The work may be done but the durable outcome is not recorded, so the provider must
        // retry: the retry reopens the pending checkpoint and finishes it.
        return { kind: 'storage_unavailable', detail: RETRY_DETAIL };
      }
      if (completion.kind === 'already_completed') {
        // A concurrent attempt finished this delivery first. Only the attempt whose completion
        // won reports an accepted message; this one is a duplicate of the same delivery, so a
        // racing retry cannot report the item twice and the caller cannot act on it twice.
        duplicates.push({
          kind: 'duplicate',
          deliveryKey: inbound.deliveryKey,
          providerMessageId: inbound.providerMessageId,
          messageId: resolved.message.messageId,
          firstReceivedAt:
            outcome.kind === 'duplicate' ? outcome.firstReceivedAt : admitted.delivery.receivedAt,
          source: 'delivery_repository',
        });
        continue;
      }

      accepted.push({
        message: resolved.message,
        number: inbound.number,
        providerMessageId: inbound.providerMessageId,
        deliveryKey: inbound.deliveryKey,
        continuity: resolved.continuity,
        requiresVerification: resolved.continuity.kind === 'verification_required',
        resumed: outcome.kind === 'duplicate' || (verdict.replayed && verdict.pending),
      });
    }

    return { kind: 'processed', authentication, accepted, duplicates, rejected, ignored: normalized.ignored };
  }

  /**
   * Ask the continuity port whether this delivery continues a case.
   *
   * A fault is *not* turned into a new request: accepting the item on a guess would link no
   * case and acknowledge work the platform never finished. It is reported as a fixed, safe
   * failure so the caller asks the provider to retry, and the retry reopens the pending
   * checkpoint. Nothing from the exception travels: its text can quote the row it failed on.
   */
  private async resolveContinuity(
    message: InboundMessage,
    number: WhatsAppBusinessNumber,
  ): Promise<
    | { readonly kind: 'resolved'; readonly message: InboundMessage; readonly continuity: ContinuityDecision }
    | { readonly kind: 'failed' }
  > {
    let decision: ContinuityDecision;
    try {
      decision = await this.continuity.resolveInbound({
        companyId: message.companyId,
        channelAddress: message.from,
        number,
        receivedAt: message.delivery.receivedAt,
        text: message.text,
      });
    } catch {
      return { kind: 'failed' };
    }

    if (decision.kind !== 'linked') {
      return { kind: 'resolved', message, continuity: decision };
    }

    // A link is only usable when it cites a case, an actor and the verification that
    // established them. Anything less is treated as unverified.
    const linkable =
      uuidSchema.safeParse(decision.caseId).success &&
      uuidSchema.safeParse(decision.senderActorId).success &&
      uuidSchema.safeParse(decision.verificationId).success;
    if (!linkable) {
      return {
        kind: 'resolved',
        message,
        continuity: {
          kind: 'verification_required',
          claimedCaseId: uuidSchema.safeParse(decision.caseId).success ? decision.caseId : undefined,
          reason: 'unverified',
        },
      };
    }

    return {
      kind: 'resolved',
      message: {
        ...message,
        caseId: decision.caseId,
        senderActorId: decision.senderActorId,
      },
      continuity: decision,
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
/** The protocol-level reason for a body the bounded reader refused. */
function rejectionForBody(failure: CallbackBodyFailure): CallbackRejectionReason {
  switch (failure) {
    case 'body_too_large':
      return 'body_too_large';
    case 'unsupported_encoding':
      return 'unsupported_encoding';
    case 'malformed_text':
      return 'malformed_text';
    case 'missing_body':
      return 'invalid_payload';
  }
}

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
