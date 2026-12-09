import { sha256Hex } from '@teekirol/shared-types';

/**
 * Deterministic identifiers for guard records.
 *
 * The same logical candidate evaluated at the same stage and sequence must produce the
 * same decision id in every process and after a restart, so a replay records one decision
 * rather than a second one. Version 5 UUID layout over SHA-256, as the policy engine uses.
 */
export function deterministicGuardId(namespace: string, parts: readonly string[]): string {
  const hex = sha256Hex(`${namespace}\u001f${parts.join('\u001f')}`);
  const variant = ((Number.parseInt(hex.slice(16, 17), 16) & 0x3) | 0x8).toString(16);
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`,
    `${variant}${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}
