import {
  deliveryKey,
  findVerificationSecrets,
  inboundMessageSchema,
  outboundMessageSchema,
  type InboundMessage,
  type OutboundMessage,
} from '@teekirol/shared-types';

import { deriveDeliveryIdentity, normaliseEmailAddress } from './identifiers.js';
import { isValidProviderId, normaliseInbound, validateEnvelope } from './inbound.js';
import { buildOutboundDispatch, evaluateOutboundGuard } from './outbound.js';
import { utf8ByteLength } from './web-crypto.js';
import type {
  EmailCallbackRequest,
  EmailChannelAdapterDependencies,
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
 */

const DEFAULT_MAX_BODY_BYTES = 262_144;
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
    this.maxBodyBytes = dependencies.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.defaultSubject = dependencies.defaultSubject ?? DEFAULT_SUBJECT;
    this.maxReferences = dependencies.maxReferences ?? 10;
  }

  async receive(request: EmailCallbackRequest): Promise<EmailInboundResult> {
    const bodyBytes = utf8ByteLength(request.rawBody);
    if (bodyBytes > this.maxBodyBytes) {
      return invalid('oversized_body', `callback body is ${bodyBytes} bytes, limit is ${this.maxBodyBytes}`);
    }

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
      return invalid('unknown_mailbox', `no company mailbox is configured for ${validation.recipientAddress}`);
    }
    if (normaliseEmailAddress(mailbox.address) !== validation.recipientAddress) {
      return invalid(
        'unknown_mailbox',
        `mailbox ${mailbox.mailboxId} is configured for ${mailbox.address}, not ${validation.recipientAddress}`,
      );
    }

    const identity = await deriveDeliveryIdentity(envelope.providerMessageId);
    const normalised = normaliseInbound({
      envelope,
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
      return blocked(guard.code, guard.detail);
    }
    if (destination === null) {
      return blocked('invalid_message', `destination ${JSON.stringify(message.to.address)} is not an email address`);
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

    const plan = await buildOutboundDispatch({
      message,
      mailbox: command.from,
      threads: this.deps.threads,
      to: destination,
      ...(command.subject !== undefined ? { subject: command.subject } : {}),
      defaultSubject: this.defaultSubject,
      maxReferences: this.maxReferences,
    });

    const sent = await this.deps.delivery.send(plan.dispatch);
    if (sent.kind === 'sent') {
      await this.deps.threads.recordSentMessage({
        companyId: message.companyId,
        caseId: message.caseId,
        messageId: message.messageId,
        providerMessageId: sent.providerMessageId,
        subject: plan.subject,
        recordedAt: sent.sentAt,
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
      return {
        kind: 'rejected',
        code: sent.code,
        detail: sent.detail,
        sentAt: sent.sentAt,
        threading: plan.threading,
      };
    }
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

function blocked(
  code: Extract<EmailOutboundResult, { kind: 'blocked' }>['code'],
  detail: string,
): EmailOutboundResult {
  return { kind: 'blocked', code, detail };
}

function describeIssues(issues: readonly { path: readonly (string | number)[]; message: string }[]): string {
  return issues.map((issue) => `${issue.path.join('.') || '$'}: ${issue.message}`).join('; ');
}
