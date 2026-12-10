import {
  deterministicGuardId,
  guardRefusalDetail,
  outboundProjectionFields,
  projectClaimedMessage,
} from '@teekirol/guardrails';
import { deliveryKey, type GuardReasonCode, type InboundMessage } from '@teekirol/shared-types';

import {
  CALLBACK_BODY_MAX_BYTES,
  checkCallbackBody,
  resolveCallbackBodyCap,
  type CallbackBodyFailure,
} from '../../http/callback-body.js';
import { measureSmsBody, SMS_MAX_SEGMENTS } from './content.js';
import { consentFromKeyword, interpretSmsConsentKeyword } from './consent.js';
import { normalizeSmsInbound, parseSmsBody } from './normalize.js';
import type { SmsChannelDependencies } from './ports.js';
import { assessOutboundReply, buildOutboundMessage } from './reply.js';
import { authenticateSmsCallback } from './signature.js';
import type {
  SmsCallbackEnvelope,
  SmsCallbackResult,
  SmsEndpoint,
  SmsInboundTurn,
  SmsProviderAdapter,
  SmsProviderMessage,
  SmsProviderReceipt,
  SmsRejection,
  SmsRejectionReason,
  SmsReplyInstruction,
  SmsSendOutcome,
} from './types.js';

/**
 * One inbound SMS, end to end.
 *
 * The order is the security boundary, and each step only runs once the previous one has
 * decided in its favour:
 *
 * 1. **Endpoint** — find the provisioned number the callback arrived on. No endpoint, no
 *    company, no processing.
 * 2. **Authenticate** — verify the provider signature, timestamp and nonce.
 * 3. **Parse** — read the provider payload into provider-neutral deliveries.
 * 4. **Decide** — the platform guard decides and checkpoints the *original* delivery text,
 *    before normalisation trims it or refuses it for length, and before the delivery ledger
 *    and before the conversation layer see anything. A refusal is durable and terminal for
 *    this delivery and never carries the body; an unavailable guard is retryable.
 * 5. **Normalise** — build assignment A's `inbound-message` from the admitted projection,
 *    without a case link and without an actor: the number is contact evidence, not identity.
 * 6. **Deduplicate** — record the delivery; a repeat of a *completed* intake stops here with
 *    no case event and no second reply.
 * 7. **Respond** — hand the accepted turn to the conversation layer, which is idempotent for
 *    the delivery identity it is given.
 * 8. **Complete** — record that the work the intake authorised is durably finished, as one
 *    fenced transition per delivery.
 * 9. **Assess and send** — apply the identity and consent rules, then send through the
 *    transport and report what the provider actually said.
 *
 * A repeat of a *pending* intake resumes at step 7: a restart, a worker crash or an exception
 * downstream of the ledger leaves the checkpoint pending, so the retry finishes the same
 * delivery instead of creating a second one. The canonical message identity and the reply's
 * logical effect id are derived from that delivery, so both attempts name the same message,
 * the same intake completion and the same single dispatch attempt. A downstream fault answers
 * with a retryable result and a bounded reason; nothing from the exception is repeated.
 *
 * The platform guard sits on both sides. The *original* inbound text is decided and
 * checkpointed before the delivery ledger and before the conversation sees it, and the
 * duplicate DTO therefore carries the sanitized text. The reply is decided on the exact text
 * that would be sent — after the conversation rendered it — and measured again with
 * `measureSmsBody` against the smallest of the code ceiling, the tenant limit and this
 * endpoint's own limit, so a mask that lengthens the body cannot exceed the segment count.
 */

export interface SmsChannelWorkflowOptions extends SmsChannelDependencies {
  readonly provider: SmsProviderAdapter;
  /** Segments one reply may use. Never above the six-segment code ceiling. */
  readonly maxReplySegments?: number;
  /** Uncompressed callback bytes accepted for this endpoint. Default 262144. */
  readonly maxCallbackBytes?: number;
}

const DEFAULT_MAX_CALLBACK_BYTES = CALLBACK_BODY_MAX_BYTES;

/** The typed rejection for a callback body the bounded reader would not hand over. */
function callbackBodyRejection(failure: CallbackBodyFailure): SmsRejectionReason {
  return failure === 'body_too_large'
    ? 'oversized_callback'
    : failure === 'unsupported_encoding'
      ? 'unsupported_signature_version'
      : 'malformed_payload';
}

export class SmsChannelWorkflow {
  constructor(private readonly options: SmsChannelWorkflowOptions) {}

  async handleCallback(envelope: SmsCallbackEnvelope): Promise<SmsCallbackResult> {
    const { clock, endpoints, provider } = this.options;
    const now = clock.now();

    const endpoint = await endpoints.findByEndpointId(envelope.endpointId);
    if (endpoint === null) {
      return reject('unknown_endpoint', 'no SMS endpoint is provisioned for this callback');
    }

    // Bound the envelope before authenticating or parsing it: the size is decided on the
    // original bytes and the encoding before any decode or document is built. The limit is the
    // smallest of the code ceiling and this endpoint's own; a number recorded is a size, never
    // the bytes.
    // An endpoint may accept less than the platform envelope, never more.
    const maxCallbackBytes = resolveCallbackBodyCap(this.options.maxCallbackBytes ?? DEFAULT_MAX_CALLBACK_BYTES);
    const bodyCheck = checkCallbackBody({
      text: envelope.rawBody,
      headers: envelope.headers,
      maxBytes: maxCallbackBytes,
    });
    if (bodyCheck.kind === 'rejected') {
      return reject(
        callbackBodyRejection(bodyCheck.failure),
        bodyCheck.failure === 'body_too_large'
          ? `the callback body is ${bodyCheck.byteLength ?? 0} bytes, above the ${maxCallbackBytes} this endpoint accepts`
          : 'the callback body could not be read as this endpoint accepts',
      );
    }
    const bodyBytes = bodyCheck.byteLength;

    const authentication = await authenticateSmsCallback({
      envelope,
      scheme: provider.signature,
      providerId: provider.providerId,
      secretId: endpoint.secretId,
      secrets: this.options.secrets,
      hmac: this.options.hmac,
      replay: this.options.replay,
      now,
    });
    if (authentication.kind === 'unauthenticated') {
      return reject(authentication.reason, authentication.detail);
    }

    const body = parseSmsBody(envelope.rawBody);
    if (!body.ok) {
      return reject('malformed_payload', 'the callback body is not JSON');
    }

    const delivery = provider.parseDelivery(body.value);
    if (delivery.kind === 'unsupported') {
      // An authenticated item this endpoint cannot read is still a measured callback. The
      // envelope bound is settled first, under its own typed code, so a tenant cap that the code
      // ceiling allows cannot be bypassed by a payload the adapter refuses for its shape.
      const refused = await this.enforceEnvelope(
        endpoint,
        'unsupported',
        bodyBytes,
        envelope.receivedAt,
      );
      if (refused !== null) return refused;
      return reject('unsupported_payload', delivery.reason);
    }
    if (delivery.kind === 'receipt') {
      // A receipt carries no customer content, so no content decision is fabricated for it. It
      // is still an authenticated callback with a measured envelope, so the tenant cap applies
      // here too: past it, the receipt is a typed, scoped refusal instead of delivery state the
      // platform accepted. Under it, the receipt keeps its own semantics.
      const refused = await this.enforceEnvelope(
        endpoint,
        delivery.providerMessageId,
        bodyBytes,
        envelope.receivedAt,
      );
      if (refused !== null) return refused;
      return this.recordReceipt(endpoint, delivery);
    }

    // The platform guard decides the *original* delivery text, before normalisation, because
    // normalisation trims and refuses an over-long body: a candidate decided only after that
    // would leave the trimmed-off bytes unaudited and would let an over-long message be
    // rejected as unreadable instead of refused on the record. An attachment is declared as
    // one so the same decision refuses a delivery whose bytes this channel cannot screen.
    const guard = this.options.guard;
    if (guard === undefined) {
      // The callback is authenticated, but nothing here can decide it. That is not a refusal the
      // platform recorded — there is no scoped decision and no checkpoint — so the provider is
      // asked to retry rather than being told the message was terminally stopped.
      return { kind: 'guard_unavailable' };
    }
    // The consent this delivery declares is read from the complete provider text, which is the
    // text the decision covers, so the declaration is bound with the delivery instead of being
    // interpreted again from whatever a later attempt presents. Only the status is bound: the
    // capture instant a keyword carries is this callback's own arrival time, which changes
    // between attempts and is therefore not identity.
    const declaredConsent = consentFromKeyword(
      interpretSmsConsentKeyword(delivery.text),
      envelope.receivedAt,
    );
    const verdict = await guard.admitInbound({
      companyId: endpoint.companyId,
      channel: 'sms',
      endpointRef: endpoint.endpointId,
      eventId: delivery.providerMessageId,
      text: delivery.text,
      // The stable delivery facts the callback establishes are decided and checkpointed with the
      // body: the trusted sender, the number this endpoint was addressed on, any attachment the
      // provider declared and the consent the text declares. A retry that keeps the event and the
      // text but changes one of them is a different delivery, not the same one resumed.
      delivery: {
        sender: { channel: 'sms', address: delivery.from },
        route: [delivery.to],
        ...(delivery.contentType === 'attachment'
          ? { attachments: [delivery.contentType] }
          : {}),
        ...(declaredConsent.status === 'not_requested'
          ? {}
          : { consent: { status: declaredConsent.status } }),
      },
      ...(delivery.contentType === 'attachment' ? { attachments: [delivery.contentType] } : {}),
      envelopeBytes: bodyBytes,
      at: envelope.receivedAt,
    });
    if (verdict.kind === 'unavailable') return { kind: 'guard_unavailable' };
    if (verdict.kind === 'refuse') {
      return blockedByGuard(verdict.code, delivery, envelope.receivedAt, verdict.decisionId);
    }

    // The routing and the consent the checkpoint holds, not this attempt's copy of the callback: a
    // retry acts on the sender, the addressed number and the declaration the first attempt was
    // admitted for. An admission that carries no facts is one this build never wrote — the
    // candidate could not have compared equal — so it is answered as a retry rather than being
    // built from the callback in hand.
    const admittedFacts = verdict.delivery;
    const admittedSender = admittedFacts?.sender?.address;
    const admittedRoute = admittedFacts?.route?.[0];
    if (admittedFacts === undefined || admittedSender === undefined || admittedRoute === undefined) {
      return { kind: 'retry', reason: 'intake_unavailable' };
    }
    const admittedConsentStatus = admittedFacts.consent?.status;
    const normalised = normalizeSmsInbound({
      delivery: { ...delivery, from: admittedSender, to: admittedRoute },
      endpoint,
      // Derived from the authenticated scope, never generated per attempt: a resumed callback
      // presents the same canonical message identity it saved before, so a downstream handler
      // keyed on it sees a retry rather than a second message.
      messageId: deterministicGuardId('sms-inbound-message', [
        endpoint.companyId,
        endpoint.endpointId,
        delivery.providerMessageId,
      ]),
      receivedAt: envelope.receivedAt,
      // Exactly the admitted projection, never the raw body.
      admittedText: verdict.text,
      // The declaration the admission recorded, never one interpreted from this attempt's copy.
      ...(admittedConsentStatus === undefined ? {} : { admittedConsentStatus }),
    });
    if (normalised.kind === 'rejected') {
      return normalised.rejection;
    }

    // Only the sanitized projection leaves the adapter, including on the duplicate DTO.
    const inbound = normalised.message;

    const ledgerOutcome = await this.options.ledger.record({
      companyId: endpoint.companyId,
      // The same authenticated identity the intake used: the endpoint the provider id was issued
      // for, so the same id to two of our numbers is two deliveries here as well.
      endpointRef: endpoint.endpointId,
      messageId: inbound.messageId,
      channelAddress: { channel: 'sms', address: inbound.from.address },
      deliveryId: inbound.delivery.deliveryId,
      receivedAt: inbound.delivery.receivedAt,
    });
    if (ledgerOutcome.kind === 'duplicate' && !verdict.pending) {
      // The delivery is recorded and the intake is durably complete: this is a finished turn,
      // so it is answered as a duplicate and nothing is run again.
      return { kind: 'duplicate', inbound, firstReceivedAt: ledgerOutcome.firstReceivedAt };
    }

    // Either this attempt recorded the delivery, or a previous attempt recorded it and left
    // the intake pending — a restart, a worker crash, or an exception downstream. Both resume
    // here from the sanitized checkpoint, and `respond` is called with the same delivery
    // identity, which is the idempotency the conversation port is required to provide.
    const turn: SmsInboundTurn = {
      message: inbound,
      endpoint,
      deliveryKey: deliveryKey(inbound),
      acceptedAt: now,
    };
    let instruction: SmsReplyInstruction;
    try {
      instruction = await this.options.conversation.respond(turn);
    } catch {
      // The downstream step is indeterminate, so no durable outcome is recorded: the provider
      // retries and the retry resumes the same delivery instead of a second one. Nothing from
      // the exception travels.
      return { kind: 'retry', reason: 'conversation_unavailable' };
    }

    if (instruction.kind === 'no_reply') {
      return this.finish(endpoint, delivery, inbound, now, {
        kind: 'no_reply',
        inbound,
        reason: instruction.reason,
      });
    }
    if (instruction.kind === 'handoff') {
      const handoff = await this.handoff(turn, instruction, now);
      // A summary the platform could not decide is not acknowledged: completing the intake here
      // would turn the retry into a duplicate of a handoff that never carried its details.
      if (handoff.kind === 'retry') return handoff;
      return this.finish(endpoint, delivery, inbound, now, handoff);
    }

    const segmentLimit = Math.min(
      SMS_MAX_SEGMENTS,
      this.options.maxReplySegments ?? SMS_MAX_SEGMENTS,
    );
    const decision = assessOutboundReply({
      instruction,
      endpoint,
      conversationAddress: inbound.from.address,
      inboundConsent: inbound.consent,
      maxSegments: segmentLimit,
    });
    if (!decision.allowed) {
      // A consent or address refusal is a scoped decision too, and it must leave a
      // content-free record even though nothing was rendered. A refusal that cannot be
      // recorded is not a refusal the platform can stand behind, so it answers with a
      // retryable fault instead of a terminal acknowledgement.
      const recorded = await guard.recordRefusal({
        companyId: endpoint.companyId,
        channel: 'sms',
        endpointRef: endpoint.endpointId,
        subjectRef: turn.message.messageId,
        reason: decision.block.reason === 'content_refused' ? decision.block.code : 'consent_missing',
        direction: 'outbound',
        caseId: instruction.caseId,
        at: now,
      });
      if (recorded.kind === 'unavailable') {
        // The refusal is not on the record, so the callback is not acknowledged: the retry
        // resumes the same delivery and records the same refusal once.
        return { kind: 'retry', reason: 'refusal_unavailable' };
      }
      return this.finish(endpoint, delivery, inbound, now, {
        kind: 'blocked',
        inbound,
        block: decision.block,
      });
    }

    const reply = await this.sendReply(turn, instruction, decision.recipient, now, segmentLimit);
    // A reply the channel could not even decide to send is retryable and leaves the intake
    // pending, so the retry can still send it. Every decided outcome — sent, failed, unknown or
    // fenced by the one-attempt claim — finishes the intake and is never resent.
    if (reply.kind === 'guard_unavailable') return reply;
    return this.finish(endpoint, delivery, inbound, now, reply);
  }

  /**
   * Record the intake as durably finished and answer with the outcome it produced.
   *
   * The completion is the fenced transition that stops a retry from running the downstream
   * work again, and its reference is the canonical message this delivery produced. A racing
   * attempt that lost the transition is answered with a duplicate: the first completion stands,
   * so a second reply is never sent for the same delivery.
   */
  private async finish(
    endpoint: SmsEndpoint,
    delivery: SmsProviderMessage,
    inbound: InboundMessage,
    now: string,
    result: SmsCallbackResult,
  ): Promise<SmsCallbackResult> {
    const guard = this.options.guard;
    if (guard === undefined) return { kind: 'guard_unavailable' };
    const completion = await guard.completeInbound({
      companyId: endpoint.companyId,
      channel: 'sms',
      endpointRef: endpoint.endpointId,
      eventId: delivery.providerMessageId,
      completionRef: `message:${inbound.messageId}`,
      at: now,
    });
    if (completion.kind === 'unavailable' || completion.kind === 'not_found') {
      return { kind: 'retry', reason: 'intake_unavailable' };
    }
    if (completion.kind === 'already_completed') {
      return { kind: 'duplicate', inbound, firstReceivedAt: inbound.delivery.receivedAt };
    }
    return result;
  }

  /**
   * A free-text handoff summary leaves this channel towards an operator or another system, so
   * it is decided like any other outgoing text.
   *
   * The *complete* supplied summary is the candidate: it is handed to the review untrimmed, so
   * padding is measured as part of what would be handed over and a summary cut to fit nothing
   * in particular cannot hide the part that was cut. Only an admitted summary leaves. A refused
   * summary is withheld and the handoff itself still happens, because the operator needs to know
   * the customer needs a person. A review the platform could not take is different from a
   * refusal: it answers with the existing safe retry, so the delivery stays pending and the
   * retry finishes the same handoff instead of acknowledging one whose details were lost.
   */
  private async handoff(
    turn: SmsInboundTurn,
    instruction: Extract<SmsReplyInstruction, { kind: 'handoff' }>,
    now: string,
  ): Promise<SmsCallbackResult> {
    const guard = this.options.guard;
    // Only a summary with no characters at all has no content to decide. A summary that is
    // nothing but whitespace is measured like any other candidate: it is part of what would be
    // handed over, so it incurs the ceiling rather than taking the fixed no-content status.
    if (guard === undefined || instruction.summary.length === 0) {
      return {
        kind: 'handoff',
        inbound: turn.message,
        reason: instruction.reason,
        summary: 'Handoff requested.',
      };
    }
    const verdict = await guard.reviewContent({
      companyId: turn.endpoint.companyId,
      channel: 'sms',
      endpointRef: turn.endpoint.endpointId,
      fieldRef: `handoff:${turn.message.messageId}`,
      text: instruction.summary,
      at: now,
    });
    if (verdict.kind === 'unavailable') return { kind: 'retry', reason: 'handoff_unavailable' };
    if (verdict.kind !== 'admit') {
      return {
        kind: 'handoff',
        inbound: turn.message,
        reason: instruction.reason,
        summary: 'Handoff requested; details are withheld.',
      };
    }
    const admitted = verdict.text.trim();
    return {
      kind: 'handoff',
      inbound: turn.message,
      reason: instruction.reason,
      summary: admitted.length === 0 ? 'Handoff requested; details are withheld.' : admitted,
    };
  }

  /**
   * Settle the measured envelope of an authenticated callback that carries no message content.
   *
   * A receipt and an unsupported payload are both scoped to the endpoint the callback arrived on,
   * and both are measured on the signed original bytes like any other callback. The binding sets
   * the size bound first: past the smallest of the code ceiling and this endpoint's tenant limit,
   * the item is a durable, typed refusal with the provider's own event id and nothing else. Under
   * it, the path keeps its ordinary semantics.
   *
   * A refusal that cannot be recorded, or an unreachable guard, is not a refusal: it answers with
   * the retryable fault so the provider resends the same callback.
   */
  private async enforceEnvelope(
    endpoint: SmsEndpoint,
    subjectRef: string,
    envelopeBytes: number,
    at: string,
  ): Promise<SmsCallbackResult | null> {
    const guard = this.options.guard;
    if (guard === undefined) return { kind: 'guard_unavailable' };
    const verdict = await guard.permit({
      companyId: endpoint.companyId,
      channel: 'sms',
      endpointRef: endpoint.endpointId,
      envelopeBytes,
      subjectRef,
      at,
    });
    if (verdict.kind === 'unavailable') return { kind: 'guard_unavailable' };
    if (verdict.kind === 'permitted') return null;
    return {
      kind: 'guard_blocked',
      delivery: { channel: 'sms', deliveryId: subjectRef, receivedAt: at },
      code: verdict.code,
      ...(verdict.decisionId === undefined ? {} : { decisionId: verdict.decisionId }),
    };
  }

  private async recordReceipt(endpoint: SmsEndpoint, receipt: SmsProviderReceipt): Promise<SmsCallbackResult> {
    // A receipt is a delivery state, not content. The provider's free-text detail is dropped
    // so no provider sentence reaches a record, a log or an operator view.
    const notice = {
      endpoint,
      providerMessageId: receipt.providerMessageId,
      status: receipt.status,
      observedAt: receipt.observedAt,
    };
    await this.options.conversation.recordReceipt?.(notice);
    return { kind: 'receipt_recorded', notice };
  }

  private async sendReply(
    turn: SmsInboundTurn,
    instruction: Extract<SmsReplyInstruction, { kind: 'reply' }>,
    recipient: string,
    now: string,
    segmentLimit: number,
  ): Promise<SmsCallbackResult> {
    const { provider } = this.options;
    const endpoint = turn.endpoint;
    const inbound = turn.message;
    // Derived from the accepted delivery, so a retried callback names the same logical reply
    // and the guard's one dispatch attempt fences a second send.
    const outboundMessageId = deterministicGuardId('sms-outbound-message', [
      endpoint.companyId,
      endpoint.endpointId,
      turn.deliveryKey,
    ]);
    // The *complete* logical reply is the candidate. It is not trimmed before it is decided:
    // padding is part of what would be sent, and only the projection the guard admits leaves
    // this adapter. `assessOutboundReply` has already refused a reply with no text at all.
    const candidate = instruction.content.text;
    // The other values the reply delivers — its resolution claim and any template identity —
    // are candidates of the same decision, not fields the caller supplies afterwards.
    const projectionFields = outboundProjectionFields(
      buildOutboundMessage({
        messageId: outboundMessageId,
        caseId: instruction.caseId,
        endpoint,
        to: { channel: 'sms', address: recipient },
        createdAt: now,
        content: instruction.content,
        resolutionClaim: instruction.resolutionClaim,
        status: 'queued',
        inReplyToMessageId: instruction.inReplyToMessageId ?? inbound.messageId,
      }),
    );

    // The exact text the transport would carry is decided, and its segments are measured on
    // that same text with this channel's own encoder.
    const guard = this.options.guard;
    if (guard === undefined) {
      return {
        kind: 'blocked',
        inbound,
        block: { reason: 'content_refused', detail: guardRefusalDetail('guard_scope_missing'), code: 'guard_scope_missing' },
      };
    }
    const verdict = await guard.authorizeOutbound({
      companyId: endpoint.companyId,
      channel: 'sms',
      endpointRef: endpoint.endpointId,
      effectId: outboundMessageId,
      recipient: { channel: 'sms', address: recipient },
      text: candidate,
      measureSegments: (text) => measureSmsBody(text, segmentLimit).segments,
      endpointLimits: { smsSegments: segmentLimit },
      // The template the endpoint would route this reply through is decided with the body, so
      // a later attempt cannot name a different one.
      ...(instruction.content.templateId === undefined
        ? {}
        : { template: { templateId: instruction.content.templateId } }),
      // The resolution claim this reply asserts is delivered like the body: a next-step
      // summary, a record label or an external reference reaches the customer, so it is part
      // of the same candidate rather than a raw value carried into the send.
      ...(projectionFields.length === 0 ? {} : { fields: projectionFields }),
      caseId: instruction.caseId,
      at: now,
    });
    if (verdict.kind === 'unavailable') return { kind: 'guard_unavailable' };
    if (verdict.kind === 'in_flight') {
      // One local dispatch attempt is already recorded for this effect: never resend an
      // unknown outcome automatically.
      return {
        kind: 'blocked',
        inbound,
        block: { reason: 'dispatch_not_won', detail: 'this reply was already dispatched to the provider' },
      };
    }
    if (verdict.kind === 'withhold') {
      return {
        kind: 'blocked',
        inbound,
        block: { reason: 'content_refused', detail: guardRefusalDetail(verdict.code), code: verdict.code },
      };
    }

    // The claim decides the body, the destination, the template and the resolution claim: this
    // attempt's own candidates were compared against that record before the claim was won, and
    // nothing the caller supplied is used where the record has a value.
    const claimed = projectClaimedMessage(
      buildOutboundMessage({
        messageId: outboundMessageId,
        caseId: instruction.caseId,
        endpoint,
        to: { channel: 'sms', address: recipient },
        createdAt: now,
        content: instruction.content,
        resolutionClaim: instruction.resolutionClaim,
        status: 'queued',
        inReplyToMessageId: instruction.inReplyToMessageId ?? inbound.messageId,
      }),
      {
        recipient: verdict.recipient,
        text: verdict.fields.text,
        ...(verdict.template === undefined ? {} : { template: verdict.template }),
        ...(verdict.fields.values === undefined ? {} : { values: verdict.fields.values }),
      },
    );
    if (claimed.kind === 'refused') {
      return {
        kind: 'blocked',
        inbound,
        block: { reason: 'content_refused', detail: claimed.detail, code: claimed.code },
      };
    }
    const finalText = claimed.message.content.text;
    const claimedRecipient = claimed.message.to.address;
    const claimedTemplateId = claimed.message.content.templateId;
    const measurement = measureSmsBody(finalText, segmentLimit);
    if (!measurement.fits) {
      // The measured text grew past the ceiling between the decision and the send.
      return {
        kind: 'blocked',
        inbound,
        block: {
          reason: 'body_too_long',
          detail: 'the reply no longer fits the segment ceiling this channel sends',
          segments: measurement.segments,
          limit: segmentLimit,
        },
      };
    }

    const request = provider.planSend({
      to: claimedRecipient,
      from: endpoint.address,
      text: finalText,
      idempotencyKey: outboundMessageId,
      ...(claimedTemplateId === undefined ? {} : { templateId: claimedTemplateId }),
      segments: measurement.segments,
    });

    let outcome: SmsSendOutcome;
    try {
      const response = await this.options.transport.send(request, endpoint);
      outcome = provider.interpretSendResponse(response);
    } catch {
      outcome = { kind: 'unknown', reason: 'transport' };
    }

    // A definitive provider answer is written against the exact claim that dispatched this
    // reply, so the attempt is recorded as sent or failed rather than left looking unknown. An
    // unknown answer is never settled: it stays a claim, which is what keeps it out of a resend
    // and visible for operator lookup. The settlement is best-effort in the sense that it never
    // changes what the provider answered — a settlement that cannot be written leaves the same
    // fenced claim behind.
    if (outcome.kind !== 'unknown') {
      await guard.settleOutbound({
        companyId: endpoint.companyId,
        channel: 'sms',
        endpointRef: endpoint.endpointId,
        effectId: outboundMessageId,
        claimToken: verdict.claimToken,
        outcome: outcome.kind === 'sent' ? 'sent' : 'failed',
      });
    }

    const status = outcome.kind === 'sent' ? 'sent' : outcome.kind === 'unknown' ? 'queued' : 'failed';
    // The persisted reply is the projection the claim decided — its body, its template identity
    // and its resolution claim — not the instruction's raw subsidiary fields.
    const outbound = buildOutboundMessage({
      messageId: outboundMessageId,
      caseId: instruction.caseId,
      endpoint,
      to: claimed.message.to,
      createdAt: now,
      content: { ...claimed.message.content, text: finalText },
      resolutionClaim: claimed.message.resolutionClaim,
      status,
      inReplyToMessageId: instruction.inReplyToMessageId ?? inbound.messageId,
    });

    await this.options.conversation.recordOutbound?.(turn, {
      purpose: instruction.purpose,
      outbound: {
        messageId: outboundMessageId,
        status,
        providerMessageId: outcome.kind === 'sent' ? outcome.providerMessageId : undefined,
      },
    });

    switch (outcome.kind) {
      case 'sent':
        return { kind: 'replied', inbound, outbound, providerMessageId: outcome.providerMessageId };
      case 'unknown':
        return { kind: 'reply_unknown', inbound, outbound, reason: outcome.reason };
      case 'rejected':
        return { kind: 'reply_failed', inbound, outbound, failure: { reason: outcome.reason, retryable: false } };
      case 'failed':
        return { kind: 'reply_failed', inbound, outbound, failure: { reason: outcome.reason, retryable: outcome.retryable } };
    }
  }
}

function reject(reason: SmsRejection['reason'], detail: string): SmsRejection {
  return { kind: 'rejected', reason, detail };
}

/**
 * A durable platform refusal, described without the refused message.
 *
 * The delivery identity is the provider's own opaque id, so a caller can record and
 * acknowledge the refusal, and nothing else about the body travels with it.
 */
function blockedByGuard(
  code: GuardReasonCode,
  delivery: SmsProviderMessage,
  receivedAt: string,
  decisionId?: string,
): SmsCallbackResult {
  return {
    kind: 'guard_blocked',
    delivery: { channel: 'sms', deliveryId: delivery.providerMessageId, receivedAt },
    code,
    ...(decisionId === undefined ? {} : { decisionId }),
  };
}
