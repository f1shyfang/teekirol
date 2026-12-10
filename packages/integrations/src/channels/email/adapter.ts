import {
  guardRefusalDetail,
  outboundProjectionFields,
  projectClaimedMessage,
} from '@teekirol/guardrails';
import {
  deliveryKey,
  findVerificationSecrets,
  guardEmailProviderRoutingSchema,
  inboundMessageSchema,
  outboundMessageSchema,
  type GuardEmailProviderRouting,
  type GuardReasonCode,
  type InboundMessage,
  type OutboundMessage,
} from '@teekirol/shared-types';

import {
  CALLBACK_BODY_MAX_BYTES,
  checkCallbackBody,
  resolveCallbackBodyCap,
  type CallbackBodyFailure,
} from '../../http/callback-body.js';
import type { InboundIntakeConsumer } from '../intake.js';
import { deriveDeliveryIdentity, normaliseEmailAddress } from './identifiers.js';
import { isValidProviderId, normaliseInbound, retainedThreading, validateEnvelope } from './inbound.js';
import { buildOutboundDispatch, evaluateOutboundGuard } from './outbound.js';
import type {
  EmailCallbackRequest,
  EmailChannelAdapterDependencies,
  EmailDispatch,
  EmailInboundRejectionCode,
  EmailInboundHandler,
  EmailInboundResult,
  EmailMailbox,
  EmailOutboundCommand,
  EmailOutboundResult,
} from './ports.js';

/**
 * The email channel adapter.
 *
 * Inbound: authenticate the callback, parse it through the provider port, resolve the
 * receiving mailbox to a company, derive stable ids, then claim the delivery before
 * anything else is written. A repeat delivery returns `duplicate` and must not produce a
 * case event or a reply.
 *
 * Outbound: validate the shared contract, refuse a channel change without consent, thread
 * the reply only under a message this case already sent, and hand one idempotent dispatch
 * to the provider.
 *
 * The adapter performs no case, identity or policy writes. It reports what happened and
 * leaves the decision to the layers that own it.
 *
 * A delivery is not "done" because this method returned: the admitted message is handed to the
 * injected {@link InboundIntakeConsumer} consumer, whose commit is durable and idempotent for
 * the message identity, and only that commit lets the intake complete. A repeat callback for a
 * delivery whose intake is still pending therefore resumes it — the message is returned from the
 * durable checkpoint rather than answered with a bare duplicate — and a service composed without a
 * consumer leaves the checkpoint pending instead of claiming work it never handed on.
 *
 * Two platform boundaries sit in front of everything above:
 *
 * - **Ingress.** After the callback is authenticated and its receiving mailbox resolves to a
 *   company, the *complete* decoded subject and body — quoted text included — are decided
 *   before any truncation, any delivery ledger write and any normalisation. A refusal is
 *   durable and terminal for that delivery; an unavailable ledger is a retryable failure, so
 *   the provider resends rather than the message disappearing.
 * - **Egress.** The final thread-derived subject and body are decided after threading is
 *   resolved and before the send record or the provider call. Only restricted routing data
 *   (`caseId`, our own Message-IDs) decides threading, and the destination is the normalised
 *   address the consent rules already bound.
 *
 * A body is never echoed back in a refusal, a log line or a detail string.
 */

const DEFAULT_MAX_BODY_BYTES = CALLBACK_BODY_MAX_BYTES;
const DEFAULT_SUBJECT = 'Your teekirol request';

export class EmailChannelAdapter implements EmailInboundHandler {
  private readonly deps: EmailChannelAdapterDependencies;
  private readonly now: () => string;
  private readonly maxBodyBytes: number;
  private readonly defaultSubject: string;
  private readonly maxReferences: number;
  private readonly threadingDomains: readonly string[];
  private readonly consumer: InboundIntakeConsumer | undefined;

  constructor(dependencies: EmailChannelAdapterDependencies) {
    this.deps = dependencies;
    this.now = dependencies.now ?? (() => new Date().toISOString());
    // An endpoint may accept less than the platform envelope, never more.
    this.maxBodyBytes = resolveCallbackBodyCap(dependencies.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
    this.defaultSubject = dependencies.defaultSubject ?? DEFAULT_SUBJECT;
    this.maxReferences = dependencies.maxReferences ?? 10;
    this.threadingDomains = dependencies.threadingDomains ?? [];
    this.consumer = dependencies.consumer;
  }

  async receive(request: EmailCallbackRequest): Promise<EmailInboundResult> {
    // Bound the envelope before authentication and before any parse: the size is decided on
    // the original bytes and the transport encoding before the body is read as a document.
    // The recorded numbers are sizes, never the bytes themselves.
    const body = checkCallbackBody({
      text: request.rawBody,
      headers: request.headers,
      maxBytes: this.maxBodyBytes,
    });
    if (body.kind === 'rejected') {
      return invalid(...callbackBodyRejection(body.failure, body.byteLength, this.maxBodyBytes));
    }
    const bodyBytes = body.byteLength;

    const authentication = await this.deps.authenticator.authenticate(request, this.now());
    if (authentication.kind === 'rejected') {
      return { kind: 'unauthenticated', code: authentication.code, detail: authentication.detail };
    }

    const parsed = this.deps.provider.parseCallback(request);
    if (parsed.kind === 'invalid') {
      return { kind: 'invalid', code: parsed.code, detail: parsed.detail };
    }

    const providerId = this.deps.provider.providerId;
    if (!isValidProviderId(providerId)) {
      return invalid('field_out_of_range', 'the provider port reports an unusable provider id');
    }
    const envelope = parsed.envelope;
    if (envelope.provider !== providerId) {
      return invalid(
        'provider_mismatch',
        `callback claims provider ${JSON.stringify(envelope.provider)} but this port is ${JSON.stringify(providerId)}`,
      );
    }

    const validation = validateEnvelope(envelope);
    if (validation.kind === 'invalid') {
      return { kind: 'invalid', code: validation.code, detail: validation.detail };
    }

    const mailbox = await this.deps.mailboxes.resolveMailbox(validation.recipientAddress);
    if (mailbox === null) {
      return invalid('unknown_mailbox', 'no company mailbox is configured for the receiving address');
    }
    if (normaliseEmailAddress(mailbox.address) !== validation.recipientAddress) {
      return invalid(
        'unknown_mailbox',
        'the resolved mailbox is configured for a different address than the callback named',
      );
    }

    // The threading hints this delivery may report are checked against the receiving mailbox's
    // own domains *before* the decision, so the identifiers the handoff sees are the ones the
    // admission was taken for: a well-formed Message-ID this mailbox threads, never opaque
    // caller text and never a reference from a mail system this deployment does not run.
    const threading = retainedThreading(envelope, mailbox, this.threadingDomains, this.maxReferences);

    // The company is known now, so this delivery can be decided and checkpointed. The
    // complete subject and body are decided here: before quoting is collapsed, before the
    // contract ceiling truncates anything and before the delivery ledger records acceptance.
    const guard = this.deps.guard;
    if (guard === undefined) {
      // A service composed without a guard decided nothing and wrote no checkpoint, so there is
      // no durable refusal to acknowledge here: answering as refused would tell the provider to
      // stop retrying a delivery nothing ever committed. It is a retryable failure instead.
      return { kind: 'guard_unavailable' };
    }
    // The identity this delivery produces, derived from the authenticated scope before the
    // decision so it can be written into the checkpoint with the admission. A retry then resumes
    // that same identity instead of deriving a second message.
    const identity = await deriveDeliveryIdentity({
      companyId: mailbox.companyId,
      mailboxId: mailbox.mailboxId,
      providerMessageId: envelope.providerMessageId,
    });
    const verdict = await guard.admitInbound({
      companyId: mailbox.companyId,
      channel: 'email',
      endpointRef: mailbox.mailboxId,
      eventId: envelope.providerMessageId,
      messageId: identity.messageId,
      text: envelope.text,
      ...(envelope.subject === undefined ? {} : { subject: envelope.subject }),
      ...(envelope.attachments === undefined ? {} : { attachments: envelope.attachments }),
      // The stable facts of this delivery: the trusted sender the authenticator accepted, the
      // mailbox it was addressed to, any declared attachment, the consent the envelope asserts
      // and the threading identifiers checked above. A retry that keeps the event and the text but
      // changes one of them describes a different delivery.
      delivery: {
        sender: { channel: 'email', address: validation.senderAddress },
        route: [validation.recipientAddress],
        ...(envelope.attachments === undefined
          ? {}
          : { attachments: [...envelope.attachments] }),
        ...(envelope.consent === undefined
          ? {}
          : {
              consent: {
                status: envelope.consent.status,
                ...(envelope.consent.consentId === undefined
                  ? {}
                  : { consentId: envelope.consent.consentId }),
                ...(envelope.consent.capturedAt === undefined
                  ? {}
                  : { capturedAt: envelope.consent.capturedAt }),
              },
            }),
        // The reply target and the reference chain are bound as the two different facts they
        // are: a delivery that named none of either must not come back as one that named a
        // reference to reply to.
        ...(threading.inReplyTo === undefined ? {} : { inReplyTo: threading.inReplyTo }),
        ...(threading.references.length === 0 ? {} : { references: [...threading.references] }),
      },
      envelopeBytes: bodyBytes,
      at: validation.receivedAt,
    });
    if (verdict.kind === 'unavailable') return { kind: 'guard_unavailable' };
    if (verdict.kind === 'refuse') {
      return {
        kind: 'guard_refused',
        code: verdict.code,
        ...(verdict.decisionId === undefined ? {} : { decisionId: verdict.decisionId }),
      };
    }

    // The admitted facts, not this attempt's copy of the callback: the sender the checkpoint
    // recorded, the consent it asserted and the threading identifiers it was admitted for. An
    // admission that recorded no facts is one this build never wrote, and it cannot prove which
    // delivery it was taken for, so it is answered as a retry instead of being filled in from the
    // callback in hand.
    const admittedFacts = verdict.delivery;
    if (admittedFacts?.sender === undefined) return { kind: 'guard_unavailable' };
    const admittedSender = admittedFacts.sender.address;
    const admittedConsent =
      admittedFacts.consent === undefined
        ? { status: 'not_requested' as const }
        : {
            status: admittedFacts.consent.status,
            ...(admittedFacts.consent.consentId === undefined
              ? {}
              : { consentId: admittedFacts.consent.consentId }),
            ...(admittedFacts.consent.capturedAt === undefined
              ? {}
              : { capturedAt: admittedFacts.consent.capturedAt }),
          };
    // The reply target stays a reply target only if one was admitted, and the chain keeps the
    // order it was admitted in. The dropped count is this attempt's own measurement of what it
    // presented, not routing authority.
    const admittedThreading = {
      ...(admittedFacts.inReplyTo === undefined ? {} : { inReplyTo: admittedFacts.inReplyTo }),
      references: [...(admittedFacts.references ?? [])],
      rejectedCount: threading.rejectedCount,
    };
    const normalised = normaliseInbound({
      // The admitted projection is what leaves this adapter, for the body *and* the subject:
      // normalisation and the threading hints it reports are built from the admitted subject,
      // so the subject the decision covered is the only one any later layer can see.
      envelope: {
        ...envelope,
        text: verdict.text,
        subject: verdict.subject ?? '',
        consent: admittedConsent,
      },
      mailbox,
      providerId,
      // The identity the checkpoint recorded: a resumed attempt cannot fork this delivery into a
      // second downstream message by deriving another one.
      identity: { ...identity, messageId: verdict.messageId ?? identity.messageId },
      senderAddress: admittedSender,
      receivedAt: validation.receivedAt,
      threading: admittedThreading,
    });

    const contractCheck = inboundMessageSchema.safeParse(normalised.message);
    if (!contractCheck.success) {
      return invalid('field_out_of_range', describeIssues(contractCheck.error.issues));
    }
    const message: InboundMessage = contractCheck.data;

    const outcome = await this.deps.deliveries.recordDelivery({
      companyId: mailbox.companyId,
      // The mailbox the callback authenticated as: a provider message id is unique for the
      // mailbox that issued it, so the same id delivered to two of our mailboxes is two
      // deliveries, exactly as the guard's intake scope already treats them.
      endpointRef: mailbox.mailboxId,
      messageId: message.messageId,
      subscription: {
        channel: 'email',
        address: message.from.address,
        deliveryId: message.delivery.deliveryId,
        receivedAt: message.delivery.receivedAt,
      },
    });

    const resumed = outcome.kind === 'duplicate' || (verdict.replayed && verdict.pending);
    if (outcome.kind === 'duplicate' && !verdict.pending) {
      // The delivery is recorded and its intake is durably complete, so the message is already in
      // the consumer's store: this is a finished item, not work to run again.
      return {
        kind: 'duplicate',
        deliveryKey: deliveryKey(message),
        messageId: outcome.messageId,
        firstReceivedAt: outcome.firstReceivedAt,
      };
    }

    // Either this attempt recorded the delivery, or a previous attempt recorded it and left the
    // intake pending. Both hand the admitted message to the durable consumer, and only that commit
    // lets the intake complete.
    const consumption = await this.consumeIntake(message);
    if (consumption === 'failed') {
      // The item is not durable downstream, so nothing is acknowledged: the checkpoint stays
      // pending and the provider retries the same callback.
      return { kind: 'guard_unavailable' };
    }
    if (consumption === 'consumed') {
      const completion = await guard.completeInbound({
        companyId: mailbox.companyId,
        channel: 'email',
        endpointRef: mailbox.mailboxId,
        eventId: envelope.providerMessageId,
        completionRef: `message:${message.messageId}`,
        at: message.delivery.receivedAt,
      });
      if (completion.kind === 'unavailable' || completion.kind === 'not_found') {
        // The message is durable but its intake is not recorded as finished, so the provider
        // retries: the retry reopens the pending checkpoint and consumes the same identity once.
        return { kind: 'guard_unavailable' };
      }
      if (completion.kind === 'already_completed') {
        // Another attempt finished this delivery first. It reported the message, so this one is a
        // duplicate of the same delivery and cannot hand the item out twice.
        return {
          kind: 'duplicate',
          deliveryKey: deliveryKey(message),
          messageId: message.messageId,
          firstReceivedAt:
            outcome.kind === 'duplicate' ? outcome.firstReceivedAt : message.delivery.receivedAt,
        };
      }
    }

    return {
      kind: 'accepted',
      message,
      mailboxId: normalised.mailboxId,
      threading: normalised.threading,
      truncated: normalised.truncated,
      ...(resumed ? { resumed: true } : {}),
      // No consumer committed the message, so nothing downstream holds it: the intake stays
      // pending and the route must not report it as accepted.
      ...(consumption === 'unconsumed' ? { pendingConsumer: true } : {}),
    };
  }

  /**
   * Hand the admitted message to the durable downstream consumer.
   *
   * `consumed` means the consumer holds the message, including when it answered that this exact
   * identity was already stored — the resumed attempt after a crash between the commit and the
   * intake completion. A throw is a downstream fault, so the intake stays pending and the route
   * answers with a retry. Without a consumer nothing is recorded as finished, and every retry
   * returns the same admitted message from the checkpoint.
   */
  private async consumeIntake(
    message: InboundMessage,
  ): Promise<'consumed' | 'unconsumed' | 'failed'> {
    const consumer = this.consumer;
    if (consumer === undefined) return 'unconsumed';
    try {
      await consumer.commitInbound(message);
    } catch {
      return 'failed';
    }
    return 'consumed';
  }

  /**
   * The directory's own record of the mailbox a send leaves through.
   *
   * The command carries an `EmailMailbox`, which is a claim about identity, not authority. This
   * resolves the presented address through the deployment's mailbox registry and answers with the
   * record it holds, or `null` when the address is not configured, when the presented mailbox
   * identity belongs to another mailbox, or when it belongs to another company. The resolved
   * record is what the consent rules and the guard see, so a send is bound to a mailbox this
   * deployment actually owns.
   *
   * Addresses are compared by resolution rather than by string, so an alias the registry maps to
   * a configured mailbox keeps sending from that mailbox and no caller-supplied spelling becomes
   * the sender.
   */
  private async authorisedSendingMailbox(from: EmailMailbox): Promise<EmailMailbox | null> {
    const resolved = await this.deps.mailboxes.resolveMailbox(from.address);
    if (resolved === null) return null;
    if (resolved.mailboxId !== from.mailboxId) return null;
    if (resolved.companyId !== from.companyId) return null;
    if (normaliseEmailAddress(resolved.address) === null) return null;
    return resolved;
  }

  async send(command: EmailOutboundCommand): Promise<EmailOutboundResult> {
    const contractCheck = outboundMessageSchema.safeParse(command.message);
    if (!contractCheck.success) {
      return blocked('invalid_message', `outbound message does not match the contract: ${describeIssues(contractCheck.error.issues)}`);
    }
    const message: OutboundMessage = contractCheck.data;

    const secrets = findVerificationSecrets(message);
    if (secrets.length > 0) {
      return blocked('invalid_message', `verification secrets must not be sent over email (${secrets.join(', ')})`);
    }

    const destination = normaliseEmailAddress(message.to.address);

    // The sending mailbox is resolved through this deployment's own directory before anything is
    // decided and before any provider I/O. The object a caller hands in is a claim about which
    // mailbox is sending the reply; the directory is the authority for it, so an unregistered
    // mailbox, or one whose identity was presented for another mailbox or another company, cannot
    // send. The address the directory holds is what the decision binds and what the transport
    // then uses, so an alias that resolves to a configured mailbox keeps sending from that
    // mailbox rather than from a string the caller composed.
    const sendingMailbox = await this.authorisedSendingMailbox(command.from);
    if (sendingMailbox === null) {
      return blocked('mailbox_not_authorised', 'the sending mailbox is not configured for this company');
    }
    const guard = evaluateOutboundGuard({
      message,
      mailbox: sendingMailbox,
      caseOriginChannel: command.caseOriginChannel,
      ...(command.consent !== undefined ? { consent: command.consent } : {}),
      to: destination ?? '',
    });
      if (!guard.allowed) {
      // A consent refusal of an authenticated, otherwise legitimate send is a business policy
      // outcome, so it leaves a typed, scoped block before this terminal return: the customer's
      // case can show that the platform refused the send and why, without the address or the
      // body. The remaining codes here are integrity faults about the message or the mailbox
      // (wrong channel, another company, a changed destination) rather than a policy decision,
      // so they are answered without manufacturing a decision.
      if (guard.code === 'consent_required') {
        const platform = this.deps.guard;
        if (platform === undefined) return { kind: 'guard_unavailable' };
        const recorded = await platform.recordRefusal({
          companyId: message.companyId,
          channel: 'email',
          endpointRef: sendingMailbox.mailboxId,
          subjectRef: message.messageId,
          reason: 'consent_missing',
          direction: 'outbound',
          caseId: message.caseId,
          at: this.now(),
        });
        // A refusal that cannot be recorded is not a refusal the platform can stand behind, so
        // the send answers with a retryable fault instead of a terminal acknowledgement.
        if (recorded.kind === 'unavailable') return { kind: 'guard_unavailable' };
      }
      return blocked(guard.code, guard.detail);
    }
    if (destination === null) {
      // The value is deliberately not echoed: it is an address, and refusals carry no address.
      return blocked('invalid_message', 'the destination is not an email address');
    }

    const plan = await buildOutboundDispatch({
      message,
      mailbox: sendingMailbox,
      threads: this.deps.threads,
      to: destination,
      ...(command.subject !== undefined ? { subject: command.subject } : {}),
      defaultSubject: this.defaultSubject,
      maxReferences: this.maxReferences,
    });

    // The final subject — including the reply prefix derived from our own sent message — and
    // the final body are decided before the send record and before the provider call. A
    // mask that grows the subject is measured too, because the guard rechecks what it
    // admits. Every other value the reply delivers is part of the same candidate.
    const projectionFields = outboundProjectionFields(message);
    const platform = this.deps.guard;
    if (platform === undefined) return { kind: 'withheld', code: 'guard_scope_missing' };
    // The producer routing this reply is dispatched with, resolved from the directory-authorised
    // mailbox and from the threading this case's own sent messages produced: the exact SMTP
    // `From`, the exact reply target and the reference chain in the order the transport renders
    // them. It is decided and stored with the intent, so an attempt cannot send from another
    // mailbox or into another thread behind an admitted body.
    const fromAddress = normaliseEmailAddress(sendingMailbox.address);
    if (fromAddress === null) {
      return blocked('invalid_message', 'the sending mailbox address is not an email address');
    }
    const providerRouting: GuardEmailProviderRouting = {
      channel: 'email',
      from: fromAddress,
      ...(plan.threading.mode === 'reply'
        ? { inReplyTo: plan.threading.inReplyTo, references: [...plan.threading.references] }
        : {}),
    };
    // The body, the final subject, every other value the reply delivers and the route it leaves
    // through are one candidate, decided in a single preparation evaluation and claimed once.
    const verdict = await platform.authorizeOutbound({
      companyId: message.companyId,
      channel: 'email',
      endpointRef: sendingMailbox.mailboxId,
      effectId: message.messageId,
      recipient: { channel: 'email', address: destination },
      text: plan.dispatch.text,
      subject: plan.subject,
      // The complete subject candidate, before the header cap and the reply prefix. Without
      // it a subject cut to fit a header would be admitted as the shorter string and its real
      // size would never be decided.
      subjectCodeUnits: plan.subjectCodeUnits,
      ...(projectionFields.length === 0 ? {} : { fields: projectionFields }),
      providerRouting,
      caseId: message.caseId,
      at: this.now(),
    });
    // A refusal comes before the sent ledger, so a retry that carries *different* legitimate
    // parameters is a linked refusal even when this case already sent the message id. The
    // ledger then only answers a retry the guard proved equal.
    if (verdict.kind === 'withhold') {
      return {
        kind: 'withheld',
        code: verdict.code,
        ...(verdict.decisionId === undefined ? {} : { decisionId: verdict.decisionId }),
      };
    }
    if (verdict.kind === 'unavailable') return { kind: 'guard_unavailable' };
    if (verdict.kind === 'in_flight') {
      // A `sent` intent is a known, unchanged duplicate; anything else is an attempt whose
      // provider answer is unknown, which must never be resent automatically.
      if (verdict.status === 'sent') {
        const recorded = await this.deps.threads.findSentMessage(message.companyId, message.caseId, message.messageId);
        if (recorded !== null) {
          return {
            kind: 'duplicate',
            messageId: message.messageId,
            providerMessageId: recorded.providerMessageId,
            recordedAt: recorded.recordedAt,
          };
        }
      }
      return { kind: 'already_dispatched', decisionId: verdict.decisionId, intentId: verdict.intentId };
    }
    const alreadySent = await this.deps.threads.findSentMessage(message.companyId, message.caseId, message.messageId);
    if (alreadySent !== null) {
      return {
        kind: 'duplicate',
        messageId: message.messageId,
        providerMessageId: alreadySent.providerMessageId,
        recordedAt: alreadySent.recordedAt,
      };
    }

    // The claimed record, not this attempt's own rendering, is what leaves the adapter: the
    // stored destination, the decided subject and body, the stored template identity and the
    // decided field values. A claim that carries no subject cannot send this channel's reply,
    // so it is withheld rather than filled in from the caller's rendering.
    if (verdict.subject === undefined) {
      return {
        kind: 'withheld',
        code: 'authority_missing',
        ...(verdict.decisionId === undefined ? {} : { decisionId: verdict.decisionId }),
      };
    }
    const admitted = projectClaimedMessage(message, {
      recipient: verdict.recipient,
      text: verdict.fields.text,
      ...(verdict.template === undefined ? {} : { template: verdict.template }),
      ...(verdict.fields.values === undefined ? {} : { values: verdict.fields.values }),
    });
    if (admitted.kind === 'refused') {
      return {
        kind: 'withheld',
        code: admitted.code,
        ...(verdict.decisionId === undefined ? {} : { decisionId: verdict.decisionId }),
      };
    }
    const admittedSubject = verdict.subject;
    // The route the claim recorded is what leaves, not the plan this attempt built: an intent with
    // no recorded route (written before routes were bound) or a route this build cannot read is
    // not dispatched, and the sender and threading headers come from the stored value rather than
    // from anything resolved after the decision.
    const claimedRouting = guardEmailProviderRoutingSchema.safeParse(verdict.providerRouting);
    if (!claimedRouting.success) {
      // The recorded route cannot be read, so the reply is withheld and neither the sent ledger
      // nor the provider is touched on the strength of the preparation allow. The refusal is
      // recorded in the scope this attempt already trusts — the company, the authorised mailbox
      // and this effect — and the answer carries the decision that refused it, not the allow the
      // intent was claimed under. A refusal that cannot be recorded is not a refusal the platform
      // can stand behind, so the send answers with a retryable fault instead.
      const recorded = await platform.recordRefusal({
        companyId: message.companyId,
        channel: 'email',
        endpointRef: sendingMailbox.mailboxId,
        subjectRef: message.messageId,
        reason: 'routing_material_missing',
        direction: 'outbound',
        caseId: message.caseId,
        at: this.now(),
      });
      if (recorded.kind === 'unavailable') return { kind: 'guard_unavailable' };
      return {
        kind: 'withheld',
        code: 'routing_material_missing',
        decisionId: recorded.decisionId,
      };
    }
    const routing = claimedRouting.data;
    const dispatch: EmailDispatch = {
      companyId: message.companyId,
      caseId: message.caseId,
      messageId: message.messageId,
      from: routing.from,
      to: verdict.recipient.address,
      subject: admittedSubject,
      text: admitted.message.content.text,
      headers: replyHeaders(routing),
    };
    const sent = await this.deps.delivery.send(dispatch);
    if (sent.kind === 'sent') {
      await this.deps.threads.recordSentMessage({
        companyId: message.companyId,
        caseId: message.caseId,
        messageId: message.messageId,
        providerMessageId: sent.providerMessageId,
        // The subject the decision admitted, never the caller's rendering of it.
        subject: admittedSubject,
        recordedAt: sent.sentAt,
      });
      // A definitive provider answer is settled against the claim that dispatched this reply,
      // so the attempt stops being an unknown outcome for operator review.
      await platform.settleOutbound({
        companyId: message.companyId,
        channel: 'email',
        endpointRef: sendingMailbox.mailboxId,
        effectId: message.messageId,
        claimToken: verdict.claimToken,
        outcome: 'sent',
      });
      return {
        kind: 'sent',
        messageId: message.messageId,
        providerMessageId: sent.providerMessageId,
        sentAt: sent.sentAt,
        threading: plan.threading,
      };
    }
    if (sent.kind === 'rejected') {
      await platform.settleOutbound({
        companyId: message.companyId,
        channel: 'email',
        endpointRef: sendingMailbox.mailboxId,
        effectId: message.messageId,
        claimToken: verdict.claimToken,
        outcome: 'failed',
      });
      return {
        kind: 'rejected',
        code: sent.code,
        detail: sent.detail,
        sentAt: sent.sentAt,
        threading: plan.threading,
      };
    }
    // An ambiguous provider answer is not settled: it stays a parked claim.
    return {
      kind: 'unknown',
      reason: sent.reason,
      detail: sent.detail,
      sentAt: sent.sentAt,
      threading: plan.threading,
    };
  }
}

function invalid(
  code: Extract<EmailInboundResult, { kind: 'invalid' }>['code'],
  detail: string,
): EmailInboundResult {
  return { kind: 'invalid', code, detail };
}

/**
 * The reply headers the stored route says to send.
 *
 * The values are the ones the intent was bound with, so the transport cannot be given a reply
 * target or a reference chain that was resolved after the decision: a route with no reply target
 * sends no threading headers at all, and a reference chain is rendered in the order it was stored.
 */
function replyHeaders(routing: GuardEmailProviderRouting): Readonly<Record<string, string>> {
  if (routing.inReplyTo === undefined) return {};
  return {
    'In-Reply-To': routing.inReplyTo,
    ...(routing.references === undefined || routing.references.length === 0
      ? {}
      : { References: routing.references.join(' ') }),
  };
}

/** Refusal copy for the platform codes, exported so a route can answer without echoing input. */
export function emailGuardRefusalDetail(code: GuardReasonCode): string {
  return guardRefusalDetail(code);
}

/** The typed adapter refusal for a body the bounded reader would not hand over. */
function callbackBodyRejection(
  failure: CallbackBodyFailure,
  byteLength: number | undefined,
  maxBytes: number,
): [EmailInboundRejectionCode, string] {
  switch (failure) {
    case 'body_too_large':
      return [
        'oversized_body',
        `the callback body is ${byteLength ?? 0} bytes, above the ${maxBytes} this endpoint accepts`,
      ];
    case 'unsupported_encoding':
      return ['unsupported_encoding', 'the callback uses an encoding or charset this endpoint does not accept'];
    case 'malformed_text':
      return ['malformed_body', 'the callback body is not well-formed UTF-8'];
    case 'missing_body':
      return ['malformed_body', 'the callback body is empty'];
  }
}

function blocked(
  code: Extract<EmailOutboundResult, { kind: 'blocked' }>['code'],
  detail: string,
): EmailOutboundResult {
  return { kind: 'blocked', code, detail };
}

function describeIssues(issues: readonly { path: readonly (string | number)[]; message: string }[]): string {
  return issues.map((issue) => `${issue.path.join('.') || '$'}: ${issue.message}`).join('; ');
}
