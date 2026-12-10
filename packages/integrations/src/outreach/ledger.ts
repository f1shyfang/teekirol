/**
 * The synthetic merchant ledger: one immutable receipt per company and send key.
 *
 * This is the independent outcome oracle for the fixture channel: it is written by the
 * synthetic transport, read back by the transport's lookup, and read by tests and the
 * rehearsal straight off the disk. It is deliberately *not* application state — a restarted
 * API process reads the same receipt and therefore the same answer to "did send key K
 * leave?".
 *
 * A receipt is per `(companyId, sendKey)` and is never rewritten. Two API processes that
 * claim the same logical send therefore install one receipt between them, and a process
 * that crashes after the write leaves a record the next process can look up. Because the
 * record is immutable, a racing reader cannot observe a half-written document, and a
 * racing writer cannot replace a receipt that already exists.
 *
 * What a receipt holds is deliberately minimal: directory references, the fixed approved
 * question, digests and opaque references. It never holds a customer identifier, an
 * arbitrary email address, the raw reply handle, a transcript or a credential.
 */

import type { OutreachSendRequest } from '@teekirol/shared-types';
import { canonicalJson, OUTREACH_MESSAGE_SUBJECT, OUTREACH_QUESTION, sha256Hex } from '@teekirol/shared-types';

/** The only receipt layout this package reads or writes. */
export const OUTREACH_LEDGER_VERSION = 1;

/**
 * One logical send as the synthetic provider recorded it.
 *
 * `effectCount` is 1 for an accepted send and 0 for a recorded refusal, so "at most one
 * effect per key" is a property of the record rather than of a counter that a crash could
 * lose.
 */
export interface OutreachLedgerReceipt {
  readonly version: typeof OUTREACH_LEDGER_VERSION;
  readonly transportId: string;
  readonly companyId: string;
  readonly caseId: string;
  /** The stable provider key. Never reused for different message terms. */
  readonly sendKey: string;
  readonly channel: 'email';
  /** The directory reference, never the address it resolves to. */
  readonly destinationRef: string;
  /** The approved generic subject that was sent. */
  readonly subject: string;
  /** The approved generic question that was sent. */
  readonly question: string;
  /** sha256 over the immutable request terms; a reuse with other terms is a conflict. */
  readonly messageDigest: string;
  readonly replyHandleDigest: string;
  /** The provider conversation reference a reply must match. */
  readonly threadRef: string;
  /** Opaque provider receipt, stable across restarts and racing processes. */
  readonly providerReceiptRef: string;
  readonly state: 'accepted' | 'rejected';
  /** Why a refusal was recorded. Absent on an accepted receipt. */
  readonly rejectionReason?: string;
  /** When the fixture provider applied, or refused, the effect. */
  readonly recordedAt: string;
  /** The approved terms' expiry, kept so a restart can still explain the send. */
  readonly expiresAt: string;
  /** 1 when an effect was applied, 0 for a refusal. At most one per key. */
  readonly effectCount: number;
}

/**
 * Durable storage for the receipts.
 *
 * Synchronous on purpose: the outcome has to be on disk before `send` answers, and a
 * lookup must be able to answer from a file another process wrote a moment ago.
 *
 * - `read` only reads. It never creates, increments or repairs anything, so a lookup
 *   cannot clobber a send that is being installed concurrently.
 * - `install` writes the receipt if the key is unused and otherwise returns the receipt
 *   already on disk. It is safe to call from several processes at once: exactly one
 *   install wins and every caller observes the same receipt.
 * - `list` is the oracle's read-only view of everything recorded.
 */
export interface OutreachLedgerStore {
  read(input: { readonly companyId: string; readonly sendKey: string }): OutreachLedgerReceipt | null;
  install(receipt: OutreachLedgerReceipt): OutreachLedgerReceipt;
  list(): readonly OutreachLedgerReceipt[];
}

/**
 * The key is already bound to a different message.
 *
 * Reusing a stable provider key for other terms is refused rather than resolved: the
 * effect that may already have happened belongs to the first digest, so neither outcome is
 * truthful for the second request.
 */
export class OutreachLedgerKeyReuseError extends Error {
  constructor(
    readonly sendKey: string,
    readonly recordedDigest: string,
    readonly attemptedDigest: string,
  ) {
    super(
      `outreach ledger: send key ${sendKey} is already recorded for ${recordedDigest}; ` +
        `refusing a receipt for ${attemptedDigest}`,
    );
    this.name = 'OutreachLedgerKeyReuseError';
  }
}

/**
 * The immutable request digest.
 *
 * It covers every term that must stay fixed under one key. `destination.address` is
 * excluded on purpose: the directory resolves the address at dispatch, the consent binds
 * `destinationRef`, and keeping the address out means no arbitrary mailbox can reach the
 * ledger — not even as digest input.
 */
export function outreachRequestDigest(request: OutreachSendRequest): string {
  return `sha256:${sha256Hex(
    canonicalJson({
      companyId: request.companyId,
      caseId: request.caseId,
      sendKey: request.sendKey,
      channel: request.channel,
      destinationRef: request.destination.destinationRef,
      subject: request.subject,
      body: request.body,
      replyHandleDigest: request.replyHandleDigest,
      expiresAt: request.expiresAt,
    }),
  )}`;
}

/**
 * Whether this is the one message the fixture provider will deliver.
 *
 * The approved subject and question are constants, so the send boundary refuses any other
 * text before an effect is applied. That keeps free-form prose out of the ledger and out
 * of the fixture provider entirely.
 */
export function isApprovedOutreachMessage(message: {
  readonly subject: string;
  readonly body: string;
}): boolean {
  return message.subject === OUTREACH_MESSAGE_SUBJECT && message.body === OUTREACH_QUESTION.text;
}
