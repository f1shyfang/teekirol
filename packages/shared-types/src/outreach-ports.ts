import type { OutreachAnswer, OutreachDirectoryEntry } from './outreach.js';

/**
 * The ports an outreach adapter implements.
 *
 * They live in the contract package so the coordinator (which calls them) and the
 * fixture channel (which implements them) share one declaration without either package
 * importing the other. Nothing here performs I/O by itself.
 */

/** Where a directory reference points. The address is only ever handed to the transport. */
export interface OutreachDestination {
  readonly destinationRef: string;
  readonly address: string;
}

/**
 * The directory the coordinator resolves against.
 *
 * `resolve` answers for one merchant reference and never browses; `current` reports the
 * release in force, so a stale consent re-gates instead of redirecting.
 */
export interface OutreachDirectoryPort {
  current(input: { readonly companyId: string; readonly directoryId: string }): Promise<{
    readonly directoryId: string;
    readonly version: string;
  } | null>;
  resolve(input: {
    readonly companyId: string;
    readonly directoryId: string;
    readonly directoryVersion: string;
    readonly merchantRef: string;
  }): Promise<OutreachDirectoryEntry | null>;
  destination(input: {
    readonly companyId: string;
    readonly directoryId: string;
    readonly destinationRef: string;
  }): Promise<OutreachDestination | null>;
}

/** What the transport is asked to send. Built from the approved terms, nothing else. */
export interface OutreachSendRequest {
  readonly companyId: string;
  readonly caseId: string;
  /** One stable provider key, reused by every attempt and by the lookup. */
  readonly sendKey: string;
  readonly channel: 'email';
  readonly destination: OutreachDestination;
  readonly subject: string;
  readonly body: string;
  /** The opaque per-contact reply handle. It appears in the reply address only. */
  readonly replyHandle: string;
  readonly replyHandleDigest: string;
  readonly expiresAt: string;
}

export type OutreachSendReceipt =
  | { readonly kind: 'accepted'; readonly providerReceiptRef: string; readonly acceptedAt: string }
  | { readonly kind: 'rejected'; readonly reason: string }
  | { readonly kind: 'unknown'; readonly detail: string };

export type OutreachLookupResult =
  | { readonly kind: 'found'; readonly providerReceiptRef: string; readonly acceptedAt: string }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'unknown' };

/**
 * The only component that performs an external effect.
 *
 * `guarantees` is what the provider really does: `idempotentSend` means a repeat of the
 * same send key cannot deliver twice, and `lookupSupported` means the transport can answer
 * "did key K leave?" after a timeout. Where both are false, an ambiguous outcome goes to
 * manual review instead of being retried.
 *
 * `absenceIsFinal` says whether `not_found` is an answer about the provider's record or only
 * the absence of a row in a ledger that may not hold everything. It is optional and defaults
 * to false, because an empty lookup proves only that the ledger has nothing to show: unless a
 * transport declares that its lookup really accounts for every send, an absent lookup stays
 * unresolved and a person decides, rather than the record asserting that nothing left.
 */
export interface OutreachTransportPort {
  readonly transportId: string;
  readonly guarantees: {
    readonly idempotentSend: boolean;
    readonly lookupSupported: boolean;
    /** True only when a `not_found` lookup is proof that the send never happened. */
    readonly absenceIsFinal?: boolean;
  };
  send(request: OutreachSendRequest): Promise<OutreachSendReceipt>;
  lookup(input: { readonly companyId: string; readonly sendKey: string }): Promise<OutreachLookupResult>;
}

/**
 * What one authenticated reply body was, after normalisation.
 *
 * `answer` is the only shape that may become evidence. `unsupported` is an opaque marker:
 * the body was prose, an instruction, a link or anything else outside the vocabulary, so
 * the reply is review work. The body itself never crosses this boundary in either shape,
 * and an unsupported reply carries no answer rather than an invented one.
 */
export type TrustedOutreachAnswer =
  | { readonly kind: 'answer'; readonly answer: OutreachAnswer }
  | { readonly kind: 'unsupported' };

/**
 * The narrow, trusted inbound input for the HTTP callback handler.
 *
 * The handler verifies the raw provider signature and the sandbox merchant identity, then
 * hands the coordinator exactly these fields. There is no raw body, no message text, no
 * address and no customer-supplied link: `payloadDigest` is over the bytes that were
 * verified and `answer` is already narrowed to the allowed vocabulary or to the opaque
 * unsupported marker that makes the reply a durable review item.
 */
export interface TrustedOutreachCallback {
  readonly companyId: string;
  /** The configured provider account/mailbox the callback authenticated against. */
  readonly providerAccountRef: string;
  readonly providerEventId: string;
  /** The `at` time the payload claims, as signed by the provider. */
  readonly receivedAt: string;
  /** When this server accepted the bytes, from its own clock and not from the payload. */
  readonly serverReceivedAt: string;
  /** sha256 of the verified raw bytes; the bytes are not retained. */
  readonly payloadDigest: string;
  /** The unguessable per-contact reply handle extracted from the reply address. */
  readonly replyHandle: string;
  /** The sandbox-authenticated merchant principal bound to the directory entry. */
  readonly merchantPrincipalRef: string;
  /** Opaque conversation reference, so a reply can be matched to the expected thread. */
  readonly threadRef: string;
  readonly answer: TrustedOutreachAnswer;
}
