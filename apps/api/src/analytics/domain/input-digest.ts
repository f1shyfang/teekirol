/**
 * Canonical digest of one reducer's scoped input.
 *
 * The digest is what a published result pins: two evaluations with the same digest saw the
 * same facts, and a fact that changes afterwards produces a different digest instead of
 * silently rewriting the earlier result. Only facts enter it — identifiers, versions,
 * timestamps, statuses and counts — never a derived percentage, so recomputing a share
 * cannot change the digest of the evidence it came from.
 *
 * Two narrowings keep it stable and free of transcript text:
 *
 * - an absent optional field is dropped, so `{}` and `{a: undefined}` are one fact;
 * - a message is represented by its fingerprint, so the digest binds the text without
 *   becoming a second copy of the conversation.
 */
import { parametersDigest, sha256Hex } from '@teekirol/shared-types';

/** `sha256:<hex>` of one message body, used in place of the text inside a digest payload. */
export function textFingerprint(text: string): string {
  return `sha256:${sha256Hex(text)}`;
}

/**
 * The canonical digest of a fact object.
 *
 * Throws on a value the canonical encoding cannot carry, including a non-integer number:
 * a share, a ratio or a score is derived, and admitting one would let a display rounding
 * change a recorded input digest.
 */
export function domainInputDigest(value: unknown): string {
  return parametersDigest(prune(value, '$'));
}

function prune(value: unknown, path: string): unknown {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new TypeError(`${path}: a digest carries integers only, not ${String(value)}`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((entry, index) => {
      const pruned = prune(entry, `${path}[${index}]`);
      if (pruned === undefined) {
        throw new TypeError(`${path}[${index}] is absent; a digest array keeps every position`);
      }
      return pruned;
    });
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const pruned: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = prune(record[key], `${path}.${key}`);
      if (entry !== undefined) pruned[key] = entry;
    }
    return pruned;
  }
  throw new TypeError(`${path}: ${typeof value} has no canonical encoding`);
}
