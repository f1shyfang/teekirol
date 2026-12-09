import type { TrustedOutreachCallback } from '@teekirol/shared-types';

import { classifyMerchantAnswer } from './answers.js';

/**
 * The trusted callback boundary for the next pass.
 *
 * The HTTP handler in Nest owns the parts this package must not: it verifies the raw
 * request bytes against the provider's signature, checks freshness and size, derives the
 * company from the configured provider account, and verifies the merchant identity. Only
 * then does it build this envelope. What crosses into the coordinator is already narrow:
 *
 * - `rawPayloadDigest` is a sha256 of the bytes that were verified, not the bytes;
 * - `replyHandle` is the opaque token from the reply address;
 * - `merchantPrincipalRef` is the sandbox-authenticated merchant, not a From header;
 * - `answerText` is the extracted answer, and is classified and then discarded;
 *
 * A body that is not one of the allowed answers is not a rejection: it becomes the opaque
 * `unsupported` marker, so the coordinator can record the review instead of dropping an
 * authenticated reply on the floor. The prose, the link and the instruction stay here.
 */
export interface VerifiedProviderCallback {
  /** Derived from the configured provider account, never from the payload. */
  readonly companyId: string;
  readonly providerAccountRef: string;
  readonly providerEventId: string;
  readonly receivedAt: string;
  /** When this server accepted the bytes, from its own clock, not from the payload. */
  readonly serverReceivedAt: string;
  /** sha256 of the verified raw bytes, with the `sha256:` prefix. */
  readonly rawPayloadDigest: string;
  readonly replyHandle: string;
  readonly merchantPrincipalRef: string;
  readonly threadRef: string;
  /** The extracted reply body. Classified below and never stored. */
  readonly answerText: string;
}

/**
 * `trusted` carries the narrow envelope; `unsupported` is a malformed envelope that cannot
 * be normalised at all. A well-formed reply that is not one of the allowed answers is still
 * `trusted` — with the opaque marker — so intake can record the review instead of losing it.
 */
export type TrustedCallbackResult =
  | { readonly kind: 'trusted'; readonly callback: TrustedOutreachCallback }
  | { readonly kind: 'unsupported'; readonly reason: string };

const DIGEST = /^sha256:[a-f0-9]{64}$/;
const REFERENCE = /^[A-Za-z0-9_.:-]{3,120}$/;
const HANDLE = /^[A-Za-z0-9_-]{8,200}$/;
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Build the narrow coordinator input from a callback whose transport-level checks passed.
 *
 * This function verifies shape only. It does not and cannot verify a signature: that
 * happens before it is called, in the HTTP layer that owns the provider secret.
 */
export function buildTrustedOutreachCallback(input: VerifiedProviderCallback): TrustedCallbackResult {
  if (!DIGEST.test(input.rawPayloadDigest)) {
    return { kind: 'unsupported', reason: 'the verified payload digest is malformed' };
  }
  if (!TIMESTAMP.test(input.receivedAt) || Number.isNaN(Date.parse(input.receivedAt))) {
    return { kind: 'unsupported', reason: 'the receipt time is not an RFC 3339 timestamp' };
  }
  if (!TIMESTAMP.test(input.serverReceivedAt) || Number.isNaN(Date.parse(input.serverReceivedAt))) {
    return { kind: 'unsupported', reason: 'the server receipt time is not an RFC 3339 timestamp' };
  }
  for (const [label, value] of [
    ['provider account', input.providerAccountRef],
    ['provider event', input.providerEventId],
    ['merchant principal', input.merchantPrincipalRef],
    ['thread', input.threadRef],
  ] as const) {
    if (!REFERENCE.test(value)) return { kind: 'unsupported', reason: `the ${label} reference is malformed` };
  }
  if (!HANDLE.test(input.replyHandle)) {
    return { kind: 'unsupported', reason: 'the reply handle is malformed' };
  }

  // A body that is not an answer is not a contract failure: it is an authenticated reply
  // the coordinator must record as review work. Only this marker crosses, and the
  // classification text stays with the body it describes.
  const answer = classifyMerchantAnswer(input.answerText);

  return {
    kind: 'trusted',
    callback: {
      companyId: input.companyId,
      providerAccountRef: input.providerAccountRef,
      providerEventId: input.providerEventId,
      receivedAt: input.receivedAt,
      serverReceivedAt: input.serverReceivedAt,
      payloadDigest: input.rawPayloadDigest,
      replyHandle: input.replyHandle,
      merchantPrincipalRef: input.merchantPrincipalRef,
      threadRef: input.threadRef,
      answer: answer.kind === 'answer' ? { kind: 'answer', answer: answer.answer } : { kind: 'unsupported' },
    },
  };
}
