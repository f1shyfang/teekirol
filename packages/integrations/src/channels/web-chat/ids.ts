import { sha256Hex } from '@teekirol/shared-types';

/**
 * Identifier sources for the web chat adapter.
 *
 * Both are injectable so tests can pin ids and so the adapter does not depend on a
 * Node-only crypto module: the composition root that wires this channel decides where
 * `randomUuid` comes from.
 */
export type RandomUuid = () => string;

/** `crypto.randomUUID()` where the runtime provides it (Node 19+, browsers). */
export const defaultRandomUuid: RandomUuid = () => {
  const source = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof source?.randomUUID !== 'function') {
    throw new Error('web chat: no crypto.randomUUID available; inject a randomUuid source');
  }
  return source.randomUUID();
};

/**
 * A UUID derived from `seed`, in RFC 4122 version 4 layout.
 *
 * The same delivery key always normalises to the same message id, so a delivery that
 * slips past the delivery ledger still cannot create a second case event. This is a
 * derivation for identity, not a security primitive.
 */
export function deterministicUuid(seed: string): string {
  const hex = sha256Hex(seed);
  const variant = ((Number.parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}
