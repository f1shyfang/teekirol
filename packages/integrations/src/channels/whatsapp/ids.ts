import { sha256Hex } from './sha256.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * A content-derived identifier, so a repeated delivery maps to the same message record.
 *
 * The value is SHA-256 over a namespaced seed, shaped like a version 5 UUID so it
 * satisfies the contract's `uuid` schema. It is deliberately not RFC 4122 name-based
 * SHA-1: nothing outside this repository needs to reproduce it independently, and the
 * only requirement is stability for one delivery key.
 */
export function deterministicUuid(seed: string): string {
  const hex = sha256Hex(seed);
  const variant = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export function isDeterministicUuid(value: string): boolean {
  return UUID_PATTERN.test(value);
}

/** Stable message id for a normalised inbound delivery. */
export function inboundMessageId(deliveryKey: string): string {
  return deterministicUuid(`teekirol.inbound-message:${deliveryKey}`);
}
