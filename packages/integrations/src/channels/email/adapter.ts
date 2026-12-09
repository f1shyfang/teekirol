import { guardRefusalDetail } from '@teekirol/guardrails';
import {
  deliveryKey,
  findVerificationSecrets,
  inboundMessageSchema,
  outboundMessageSchema,
  type GuardReasonCode,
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
    // Bound the envelope while reading, before authentication and before any parse. The
    // recorded numbers are sizes, never the bytes themselves.
    const bodyBytes = utf8ByteLength(request.rawBody);
    if (bodyBytes > this.maxBodyBytes) {
      return invalid(
        'oversized_body',
        `the callback body is ${bodyBytes} bytes, above the ${this.maxBodyBytes} this endpoint accepts`,
      );
    }
    if (!isSupportedEncoding(request.headers)) {
      return invalid('unsupported_encoding', 'the callback uses an encoding or charset this endpoint does not accept');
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
      return blocked(guard.code, guard.detail);
    }
    if (destination === null) {
      // The value is deliberately not echoed: it is an address, and refusals carry no address.
      return blocked('invalid_message', 'the destination is not an email address');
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

    // The final subject — including the reply prefix derived from our own sent message — and
    // the final body are decided before the send record and before the provider call. A
    // mask that grows the subject is measured too, because the guard rechecks what it
    // admits.
    const platform = this.deps.guard;
    if (platform === undefined) return { kind: 'withheld', code: 'guard_scope_missing' };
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
      caseId: message.caseId,
      at: this.now(),
    });
    if (verdict.kind === 'unavailable') return { kind: 'guard_unavailable' };
    if (verdict.kind === 'in_flight') {
      return { kind: 'already_dispatched', decisionId: verdict.decisionId, intentId: verdict.intentId };
    }
    if (verdict.kind === 'withhold') {
      return {
        kind: 'withheld',
        code: verdict.code,
        ...(verdict.decisionId === undefined ? {} : { decisionId: verdict.decisionId }),
      };
    }

    const admittedSubject = verdict.subject ?? plan.subject;
    const dispatch = {
      ...plan.dispatch,
      subject: admittedSubject,
      text: verdict.text,
    };
    const sent = await this.deps.delivery.send(dispatch);
    if (sent.kind === 'sent') {
      await this.deps.threads.recordSentMessage({
        companyId: message.companyId,
        caseId: message.caseId,
        messageId: message.messageId,
        providerMessageId: sent.providerMessageId,
        subject: admittedSubject,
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

/** Refusal copy for the platform codes, exported so a route can answer without echoing input. */
export function emailGuardRefusalDetail(code: GuardReasonCode): string {
  return guardRefusalDetail(code);
}

const ACCEPTED_CONTENT_TYPES = ['application/json', 'text/plain'];
const SUPPORTED_CHARSETS = ['utf-8', 'utf8', 'us-ascii'];

/**
 * Reject a callback whose transport encoding this endpoint does not implement before any
 * parse. Compression would let an authenticated body expand past the size ceiling, and an
 * unknown charset would let two runtimes decode the same bytes differently.
 */
function isSupportedEncoding(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
): boolean {
  const read = (name: string): string => {
    for (const [key, value] of Object.entries(headers)) {
      if (key.toLowerCase() !== name) continue;
      if (typeof value === 'string') return value;
      return Array.isArray(value) ? value.join(',') : '';
    }
    return '';
  };
  const encoding = read('content-encoding').trim().toLowerCase();
  if (encoding.length > 0 && encoding !== 'identity') return false;

  const contentType = read('content-type').trim().toLowerCase();
  if (contentType.length > 0) {
    const [mediaType, ...parameters] = contentType.split(';').map((part) => part.trim());
    if (mediaType !== undefined && !ACCEPTED_CONTENT_TYPES.includes(mediaType)) return false;
    for (const parameter of parameters) {
      if (!parameter.startsWith('charset=')) continue;
      const charset = parameter.slice('charset='.length).replace(/^"|"$/g, '');
      if (!SUPPORTED_CHARSETS.includes(charset)) return false;
    }
  }
  return true;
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
