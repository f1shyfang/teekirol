import { createHmac } from 'node:crypto';

import { canonicalJson, guardBindingDigestSchema, type Channel, type ChannelAddress, type GuardDirection, type GuardSanitizedFields, type GuardStage } from '@teekirol/shared-types';

/**
 * Keyed content bindings and replay fingerprints.
 *
 * A fingerprint exists only to notice that one logical request was reused with different
 * content. It is keyed, tenant-scoped, expiring and restricted; proof inputs (a verification
 * answer, a document) are never included. The secret is a credential supplied by the
 * composition root: there is no default, none is derived from other configuration, and it is
 * never logged or stored next to the fingerprint.
 */

export interface GuardFingerprintKey {
  /** Which key produced a fingerprint; retained so an old row stays interpretable. */
  readonly keyVersion: string;
  /** The key material. Never record, log or return this value. */
  readonly secret: string;
}

export function assertUsableFingerprintKey(key: GuardFingerprintKey): void {
  if (typeof key.keyVersion !== 'string' || key.keyVersion.length < 1 || key.keyVersion.length > 32) {
    throw new TypeError('the fingerprint key version must be 1 to 32 characters');
  }
  if (typeof key.secret !== 'string' || key.secret.length < 32) {
    throw new TypeError('the fingerprint key must carry at least 32 characters of key material');
  }
}

/** `hmac-sha256:<hex>` over the canonical JSON of `value`. */
export function keyedDigest(value: unknown, key: GuardFingerprintKey): string {
  assertUsableFingerprintKey(key);
  const mac = createHmac('sha256', key.secret).update(canonicalJson(value), 'utf8').digest('hex');
  return guardBindingDigestSchema.parse(`hmac-sha256:${mac}`);
}

/**
 * The keyed binding of one outbound intent.
 *
 * It covers the exact sanitized fields *and* the exact scope they may be sent in: the company,
 * the logical request, the channel and the scoped recipient. A claim recomputes it before any
 * provider I/O, so a stored intent whose recipient or admitted fields were altered after the
 * decision was written cannot be dispatched.
 */
export function outboxBindingDigest(
  input: {
    readonly companyId: string;
    readonly logicalRequestId: string;
    readonly channel: Channel;
    readonly recipient: ChannelAddress;
    readonly decisionId: string;
    readonly fields: GuardSanitizedFields;
  },
  key: GuardFingerprintKey,
): string {
  return keyedDigest(
    {
      scope: 'guard.outbox',
      companyId: input.companyId,
      logicalRequestId: input.logicalRequestId,
      channel: input.channel,
      recipient: { channel: input.recipient.channel, address: input.recipient.address },
      decisionId: input.decisionId,
      fields: input.fields,
    },
    key,
  );
}

export interface ReplayCandidate {
  readonly companyId: string;
  readonly logicalRequestId: string;
  readonly stage: GuardStage;
  readonly direction?: GuardDirection;
  readonly text: string;
  readonly subject?: string;
}

/**
 * The keyed fingerprint of one logical candidate.
 *
 * `scope` separates unrelated surfaces (for example an inbound intake and an outbound
 * send) that may legitimately share a logical id. Proof inputs are absent from the
 * candidate shape, so they cannot enter the fingerprint by accident.
 */
export function replayFingerprint(
  scope: string,
  candidate: ReplayCandidate,
  key: GuardFingerprintKey,
): string {
  return keyedDigest(
    {
      scope,
      companyId: candidate.companyId,
      logicalRequestId: candidate.logicalRequestId,
      stage: candidate.stage,
      direction: candidate.direction ?? '',
      text: candidate.text,
      subject: candidate.subject ?? '',
    },
    key,
  );
}
