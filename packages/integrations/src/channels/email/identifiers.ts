import { sha256Hex } from './web-crypto.js';

/**
 * Deterministic identifiers for inbound email.
 *
 * A provider retries a delivery with the same message identity, so every derived id must
 * be a pure function of the provider's message identity. Two deliveries of one message
 * therefore produce the same `messageId` and the same `deliveryId`, which is what lets the
 * delivery repository reject the second copy without a read-then-write race.
 */

const EMAIL_PATTERN =
  /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)+[A-Za-z]{2,63}$/;

/** Longest address the shared `channelAddress` contract accepts. */
const MAX_ADDRESS_LENGTH = 320;

/**
 * Extracts the address from a `From`-style value and lowercases it. Display names are
 * dropped; a malformed value yields `null` rather than an approximation.
 */
export function normaliseEmailAddress(raw: string): string | null {
  const trimmed = raw.trim();
  const angled = /<([^<>\s]+)>$/.exec(trimmed);
  const candidate = (angled?.[1] ?? trimmed).trim().replace(/^<|>$/g, '');
  if (candidate.length < 3 || candidate.length > MAX_ADDRESS_LENGTH) return null;
  if (!EMAIL_PATTERN.test(candidate)) return null;
  return candidate.toLowerCase();
}

export interface DeliveryIdentity {
  /** Satisfies the shared `deliveryId` contract; unique per provider message. */
  readonly deliveryId: string;
  /** Deterministic UUID derived from the provider message identity. */
  readonly messageId: string;
  /** Hex digest both ids are derived from. */
  readonly digest: string;
}

const UUID_VARIANTS = ['8', '9', 'a', 'b'];

/**
 * Derives a UUID from a hex digest. The result is shaped like a version 5 UUID but is
 * derived from one sha256 digest instead of a namespace, so it is stable across processes
 * and runtimes without a shared secret.
 */
function uuidFromDigest(digest: string): string {
  const variant = UUID_VARIANTS[Number.parseInt(digest.slice(16, 17), 16) % UUID_VARIANTS.length] ?? '8';
  return [
    digest.slice(0, 8),
    digest.slice(8, 12),
    `5${digest.slice(13, 16)}`,
    `${variant}${digest.slice(17, 20)}`,
    digest.slice(20, 32),
  ].join('-');
}

/**
 * The identity one authenticated callback is derived from.
 *
 * A provider's message id is unique inside the mailbox that received it, not inside the company
 * that owns several mailboxes: the same id delivered to two of that company's addresses is two
 * deliveries. The scope is therefore part of what the ids are derived from, and the provider's
 * own id stays a separate value that is reported as `delivery.provider` for provider semantics.
 */
export interface DeliveryIdentityInput {
  readonly companyId: string;
  readonly mailboxId: string;
  readonly providerMessageId: string;
}

/**
 * Builds the delivery and message ids for one provider message.
 *
 * The readable part of `deliveryId` is the sanitised provider id so an operator can trace
 * a delivery back to the provider; the digest suffix keeps ids unique when sanitisation
 * would otherwise collapse two different provider ids into one.
 */
export async function deriveDeliveryIdentity(input: DeliveryIdentityInput): Promise<DeliveryIdentity> {
  const digest = await sha256Hex(
    ['email', input.companyId, input.mailboxId, input.providerMessageId].join('\u001f'),
  );
  const readable = input.providerMessageId
    .replace(/[^A-Za-z0-9_.:-]+/g, '-')
    .replace(/^[-.:]+|[-.:]+$/g, '')
    .slice(0, 120);
  const deliveryId = `${readable.length > 0 ? `${readable}-` : ''}${digest.slice(0, 16)}`.slice(0, 200);
  return { deliveryId, messageId: uuidFromDigest(digest), digest };
}
