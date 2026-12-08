import {
  consentSchema,
  timestampSchema,
  type InboundMessage,
} from '@teekirol/shared-types';

import { hasUnsafeHeaderCharacters, parseMessageIds } from './headers.js';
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
    return invalid('address_not_email', `sender ${JSON.stringify(envelope.sender)} is not an email address`);
  }
  const recipientAddress = normaliseEmailAddress(envelope.recipient);
  if (recipientAddress === null) {
    return invalid('address_not_email', `recipient ${JSON.stringify(envelope.recipient)} is not an email address`);
  }

  if (!timestampSchema.safeParse(envelope.receivedAt).success) {
    return invalid('field_out_of_range', `receivedAt ${JSON.stringify(envelope.receivedAt)} is not RFC 3339`);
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
  const { envelope, mailbox, providerId, identity, senderAddress, receivedAt } = input;
  const body = normaliseBody(envelope.text);
  const replyTarget = envelope.inReplyTo !== undefined && envelope.inReplyTo.trim().length > 0
    ? envelope.inReplyTo.trim()
    : undefined;
  const references = parseMessageIds((envelope.references ?? []).join(' '));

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
    threading: {
      ...(replyTarget !== undefined ? { inReplyTo: replyTarget } : {}),
      references: references.valid,
      rejected: references.rejected,
    },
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
