import {
  guardRefusalDetail,
  outboundProjectionFields,
  projectClaimedMessage,
} from '@teekirol/guardrails';
import {
  deliveryKey,
  findVerificationSecrets,
  inboundMessageSchema,
  outboundMessageSchema,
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
import { deriveDeliveryIdentity, normaliseEmailAddress } from './identifiers.js';
import { isValidProviderId, normaliseInbound, validateEnvelope } from './inbound.js';
import { buildOutboundDispatch, evaluateOutboundGuard } from './outbound.js';
import type {
  EmailCallbackRequest,
  EmailChannelAdapterDependencies,
  EmailInboundRejectionCode,
  EmailInboundHandler,
  EmailInboundResult,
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

  constructor(dependencies: EmailChannelAdapterDependencies) {
    this.deps = dependencies;
    this.now = dependencies.now ?? (() => new Date().toISOString());
    // An endpoint may accept less than the platform envelope, never more.
    this.maxBodyBytes = resolveCallbackBodyCap(dependencies.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES);
    this.defaultSubject = dependencies.defaultSubject ?? DEFAULT_SUBJECT;
    this.maxReferences = dependencies.maxReferences ?? 10;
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

    // The company is known now, so this delivery can be decided and checkpointed. The
    // complete subject and body are decided here: before quoting is collapsed, before the
    // contract ceiling truncates anything and before the delivery ledger records acceptance.
    const guard = this.deps.guard;
    if (guard === undefined) {
      return {
        kind: 'guard_refused',
        code: 'guard_scope_missing',
      };
    }
    const verdict = await guard.admitInbound({
      companyId: mailbox.companyId,
      channel: 'email',
      endpointRef: mailbox.mailboxId,
      eventId: envelope.providerMessageId,
      text: envelope.text,
      ...(envelope.subject === undefined ? {} : { subject: envelope.subject }),
      ...(envelope.attachments === undefined ? {} : { attachments: envelope.attachments }),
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

    const identity = await deriveDeliveryIdentity(envelope.providerMessageId);
    const normalised = normaliseInbound({
      // The admitted projection is what leaves this adapter, for the body *and* the subject:
      // normalisation and the threading hints it reports are built from the admitted subject,
      // so the subject the decision covered is the only one any later layer can see.
      envelope: { ...envelope, text: verdict.text, subject: verdict.subject ?? '' },
      mailbox,
      providerId,
      identity,
      senderAddress: validation.senderAddress,
      receivedAt: validation.receivedAt,
    });

    const contractCheck = inboundMessageSchema.safeParse(normalised.message);
    if (!contractCheck.success) {
      return invalid('field_out_of_range', describeIssues(contractCheck.error.issues));
    }
    const message: InboundMessage = contractCheck.data;

    const outcome = await this.deps.deliveries.recordDelivery({
      companyId: mailbox.companyId,
      messageId: message.messageId,
      subscription: {
        channel: 'email',
        address: message.from.address,
        deliveryId: message.delivery.deliveryId,
        receivedAt: message.delivery.receivedAt,
      },
    });

    if (outcome.kind === 'duplicate') {
      return {
        kind: 'duplicate',
        deliveryKey: deliveryKey(message),
        messageId: outcome.messageId,
        firstReceivedAt: outcome.firstReceivedAt,
      };
    }

    return {
      kind: 'accepted',
      message,
      mailboxId: normalised.mailboxId,
      threading: normalised.threading,
      truncated: normalised.truncated,
    };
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
    const guard = evaluateOutboundGuard({
      message,
      mailbox: command.from,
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
          endpointRef: command.from.mailboxId,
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
      mailbox: command.from,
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
    // The body, the final subject and every other value the reply delivers are one candidate,
    // decided in a single preparation evaluation and claimed once.
    const verdict = await platform.authorizeOutbound({
      companyId: message.companyId,
      channel: 'email',
      endpointRef: command.from.mailboxId,
      effectId: message.messageId,
      recipient: { channel: 'email', address: destination },
      text: plan.dispatch.text,
      subject: plan.subject,
      // The complete subject candidate, before the header cap and the reply prefix. Without
      // it a subject cut to fit a header would be admitted as the shorter string and its real
      // size would never be decided.
      subjectCodeUnits: plan.subjectCodeUnits,
      ...(projectionFields.length === 0 ? {} : { fields: projectionFields }),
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
    const dispatch = {
      ...plan.dispatch,
      to: verdict.recipient.address,
      subject: admittedSubject,
      text: admitted.message.content.text,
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
        endpointRef: command.from.mailboxId,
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
        endpointRef: command.from.mailboxId,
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
