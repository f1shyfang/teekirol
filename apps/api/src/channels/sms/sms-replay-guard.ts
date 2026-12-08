import type { SmsReplayGuard } from '@teekirol/integrations/dist/channels/sms/index.js';

/**
 * In-process replay guard for signed callbacks.
 *
 * A nonce may be used once inside the signature's validity window, which is what stops a
 * captured callback from being replayed as a fresh delivery. This implementation keeps the
 * used nonces in memory and prunes them once the window has passed.
 *
 * Caveat for J: it is per process. Behind more than one API instance a captured callback
 * could be replayed against a different instance, so a shared store (Redis is already part
 * of the local stack) must implement the same `SmsReplayGuard` port before the pilot runs
 * with more than one replica.
 */

export interface InMemoryReplayGuardOptions {
  /** How long a nonce is remembered. Must cover the provider's signature skew window. */
  readonly ttlSeconds: number;
  readonly now: () => number;
  /** Upper bound on remembered nonces, so a flood cannot grow the process without limit. */
  readonly maxEntries?: number;
}

export function createInMemoryReplayGuard(options: InMemoryReplayGuardOptions): SmsReplayGuard & { readonly size: number } {
  const ttlMs = options.ttlSeconds * 1000;
  const maxEntries = options.maxEntries ?? 100_000;
  const used = new Map<string, number>();

  const prune = (nowMs: number): void => {
    for (const [key, expiry] of used) {
      if (expiry > nowMs) break;
      used.delete(key);
    }
    if (used.size <= maxEntries) return;
    // Oldest first: insertion order is use order, and expiries are monotonic without a
    // clock that moves backwards.
    const excess = used.size - maxEntries;
    let removed = 0;
    for (const key of used.keys()) {
      used.delete(key);
      removed += 1;
      if (removed >= excess) return;
    }
  };

  return {
    get size() {
      return used.size;
    },
    async use(input) {
      const nowMs = options.now();
      prune(nowMs);
      const key = `${input.providerId}:${input.secretId}:${input.nonce}`;
      const existing = used.get(key);
      if (existing !== undefined && existing > nowMs) return 'replayed';
      used.set(key, nowMs + ttlMs);
      prune(nowMs);
      return 'first_use';
    },
  };
}
