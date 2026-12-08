import { sha256Hex } from '@teekirol/shared-types';

/**
 * Deterministic identifiers and ordering.
 *
 * Policy evaluation has to be replayable: the same company policy version, the same
 * action parameters and the same evaluation instant must produce the same decision,
 * including its `decisionId`, so a retried or replayed request records one decision
 * instead of a second one. Identifiers are therefore derived from the binding payload
 * rather than generated randomly, using the version 5 UUID layout over SHA-256.
 */
export function deterministicUuid(namespace: string, parts: readonly string[]): string {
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

/** Code-unit string comparison; the single ordering used for rules, policies and conflicts. */
export function compareText(left: string, right: string): number {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/** Shorten text to a contract-safe explanation length without splitting a surrogate pair. */
export function truncateExplanation(text: string, limit = 500): string {
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit - 1);
  const last = cut.charCodeAt(cut.length - 1);
  const safe = last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
  return `${safe}…`;
}

/** Stable ordered iteration over the keys of a record, so digests never depend on insertion order. */
export function sortedEntries(record: Readonly<Record<string, unknown>>): [string, unknown][] {
  return Object.keys(record)
    .sort(compareText)
    .map((key) => [key, record[key]] as [string, unknown]);
}
