import {
  consentSchema,
  timestampSchema,
  type InboundMessage,
} from '@teekirol/shared-types';

import {
  hasUnsafeHeaderCharacters,
  isMailboxScopedMessageId,
  isMessageId,
  parseMessageIds,
} from './headers.js';
import { normaliseEmailAddress, type DeliveryIdentity } from './identifiers.js';
import type {
  EmailInboundEnvelope,
  EmailInboundRejectionCode,
  EmailMailbox,
  InboundThreadHints,
} from './ports.js';

/**
 * Normalisation of an authenticated callback into the shared `InboundMessage` contract.
 *
 * Two things this module deliberately does not do:
 * - it does not set `caseId`. A case is associated with a channel only after the identity
 *   flow has verified the person and which request they mean, so the adapter reports the
 *   message unattached and the case layer links it (see the README).
 * - it does not interpret consent from prose. Consent arrives as a structured record or it
 *   is `not_requested`.
 */

/** Shared contract limit for message bodies. */
const MAX_BODY_LENGTH = 8000;
const MAX_PROVIDER_ID_LENGTH = 200;
const MAX_PROVIDER_MESSAGE_ID_LENGTH = 998;

export type EnvelopeValidation =
  | { readonly kind: 'valid'; readonly senderAddress: string; readonly recipientAddress: string; readonly receivedAt: string }
  | { readonly kind: 'invalid'; readonly code: EmailInboundRejectionCode; readonly detail: string };

/**
 * Checks the envelope fields the shared contract and the header rules depend on. Nothing
 * is coerced: an unparseable address or timestamp is rejected rather than repaired.
 */
export function validateEnvelope(envelope: EmailInboundEnvelope): EnvelopeValidation {
  if (envelope.providerMessageId.trim().length === 0) {
    return invalid('missing_field', 'provider message id is empty');
  }
  if (envelope.providerMessageId.length > MAX_PROVIDER_MESSAGE_ID_LENGTH) {
    return invalid('field_out_of_range', `provider message id is longer than ${MAX_PROVIDER_MESSAGE_ID_LENGTH}`);
  }
  if (hasUnsafeHeaderCharacters(envelope.providerMessageId)) {
    return invalid('unsafe_header', 'provider message id contains control characters');
  }
  for (const candidate of [envelope.inReplyTo, ...(envelope.references ?? [])]) {
    if (candidate !== undefined && hasUnsafeHeaderCharacters(candidate)) {
      return invalid('unsafe_header', 'a threading header contains control characters');
    }
  }

  const senderAddress = normaliseEmailAddress(envelope.sender);
  if (senderAddress === null) {
    // The value is not echoed: a refusal must not carry an address.
    return invalid('address_not_email', 'the sender is not an email address');
  }
  const recipientAddress = normaliseEmailAddress(envelope.recipient);
  if (recipientAddress === null) {
    return invalid('address_not_email', 'the recipient is not an email address');
  }

  if (!timestampSchema.safeParse(envelope.receivedAt).success) {
    return invalid('field_out_of_range', 'the received timestamp is not RFC 3339');
  }
  if (envelope.deliveryAttempt !== undefined && (!Number.isInteger(envelope.deliveryAttempt) || envelope.deliveryAttempt < 1)) {
    return invalid('field_out_of_range', 'deliveryAttempt must be a positive integer');
  }
  if (envelope.consent !== undefined && !consentSchema.safeParse(envelope.consent).success) {
    return invalid('field_out_of_range', 'consent record does not match the shared contract');
  }
  if (envelope.text.trim().length === 0) {
    return invalid('missing_field', 'message has no text body; the provider port must extract text');
  }

  return { kind: 'valid', senderAddress, recipientAddress, receivedAt: envelope.receivedAt };
}

export interface NormalisedInbound {
  readonly message: InboundMessage;
  readonly mailboxId: string;
  readonly threading: InboundThreadHints;
  /** True when the body exceeded the shared contract limit and was cut. */
  readonly truncated: boolean;
}

export interface NormaliseInboundInput {
  readonly envelope: EmailInboundEnvelope;
  readonly mailbox: EmailMailbox;
  readonly providerId: string;
  readonly identity: DeliveryIdentity;
  readonly senderAddress: string;
  readonly receivedAt: string;
  /**
   * The threading hints this delivery may report, already checked and scoped to the mailbox.
   *
   * The adapter computes them before the intake decision, so the same hints are bound with the
   * admission and a retry reports the ones the first attempt was admitted for.
   */
  readonly threading: InboundThreadHints;
}

/** The domains this mailbox threads: its own, plus the ones the deployment sends its own mail from. */
export function threadingDomains(mailbox: EmailMailbox, configured: readonly string[] = []): readonly string[] {
  const own = mailbox.address.slice(mailbox.address.lastIndexOf('@') + 1).trim().toLowerCase();
  const domains = [own, ...configured.map((domain) => domain.trim().toLowerCase())];
  return [...new Set(domains.filter((domain) => domain.length > 0))];
}

/**
 * The threading hints one authenticated envelope may report, checked and mailbox-scoped.
 *
 * Only a well-formed Message-ID from a domain this mailbox threads is retained, and only the
 * count of everything that was dropped is reported: an opaque caller string is never carried
 * into a handoff, where it would look like an identifier this conversation issued. The reply
 * target is checked exactly like a reference — it used to be passed through as trimmed text.
 */
export function retainedThreading(
  envelope: EmailInboundEnvelope,
  mailbox: EmailMailbox,
  configuredDomains: readonly string[] = [],
  limit = 10,
): InboundThreadHints {
  const domains = threadingDomains(mailbox, configuredDomains);
  const replyCandidate = envelope.inReplyTo?.trim();
  const replyTarget =
    replyCandidate !== undefined && isMailboxScopedMessageId(replyCandidate, domains)
      ? replyCandidate
      : undefined;
  const parsed = parseMessageIds((envelope.references ?? []).join(' '), 32);
  const retained: string[] = [];
  for (const candidate of parsed.valid) {
    if (retained.length >= limit) break;
    if (!isMailboxScopedMessageId(candidate, domains)) continue;
    if (!retained.includes(candidate)) retained.push(candidate);
  }
  // The dropped count is a bounded number: structurally invalid values, and well-formed
  // identifiers that belong to a domain this mailbox does not thread.
  const outOfScope = parsed.valid.filter((candidate) => !isMailboxScopedMessageId(candidate, domains)).length;
  const replyDropped = replyCandidate !== undefined && replyTarget === undefined ? 1 : 0;
  return {
    ...(replyTarget === undefined ? {} : { inReplyTo: replyTarget }),
    references: retained,
    rejectedCount: Math.min(parsed.rejected.length + outOfScope + replyDropped, 32),
  };
}

/** True when a value is a well-formed Message-ID, for callers that only need the shape. */
export function isThreadingIdentifier(value: string): boolean {
  return isMessageId(value);
}

/** Collapses provider formatting without changing the customer's words. */
function normaliseBody(text: string): { text: string; truncated: boolean } {
  const collapsed = text.replace(/\r\n?/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (collapsed.length <= MAX_BODY_LENGTH) return { text: collapsed, truncated: false };
  return { text: collapsed.slice(0, MAX_BODY_LENGTH), truncated: true };
}

/**
 * Builds the shared `InboundMessage` for one authenticated, deduplicated callback.
 *
 * `delivery.authenticated` is true because the adapter only normalises after the
 * authenticator has accepted the callback. `delivery.attempts` carries the provider retry
 * counter, which stays at 1 for a provider that does not send one.
 */
export function normaliseInbound(input: NormaliseInboundInput): NormalisedInbound {
  const { envelope, mailbox, providerId, identity, senderAddress, receivedAt, threading } = input;
  const body = normaliseBody(envelope.text);

  return {
    message: {
      contractVersion: '1.0',
      messageId: identity.messageId,
      companyId: mailbox.companyId,
      delivery: {
        channel: 'email',
        deliveryId: identity.deliveryId,
        receivedAt,
        provider: providerId,
        authenticated: true,
        attempts: Math.max(1, envelope.deliveryAttempt ?? 1),
      },
      from: { channel: 'email', address: senderAddress },
      contentType: 'text',
      text: body.text,
      consent: envelope.consent ?? { status: 'not_requested' },
    },
    mailboxId: mailbox.mailboxId,
    threading,
    truncated: body.truncated,
  };
}

/** True when the provider id can be recorded on a delivery (`shortText`. 1..200). */
export function isValidProviderId(providerId: string): boolean {
  return providerId.trim().length > 0 && providerId.length <= MAX_PROVIDER_ID_LENGTH;
}

function invalid(code: EmailInboundRejectionCode, detail: string): EnvelopeValidation {
  return { kind: 'invalid', code, detail };
}
