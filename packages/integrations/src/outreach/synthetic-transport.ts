import type {
  OutreachTransportPort,
  OutreachSendRequest,
  OutreachSendReceipt,
  OutreachLookupResult,
} from '@teekirol/shared-types';
import { sha256Hex } from '@teekirol/shared-types';

import {
  isApprovedOutreachMessage,
  outreachRequestDigest,
  OutreachLedgerKeyReuseError,
  type OutreachLedgerReceipt,
  type OutreachLedgerStore,
} from './ledger.js';

/**
 * The synthetic merchant transport.
 *
 * It has no network path and no credentials: `send` installs one immutable ledger receipt
 * and returns it, and `lookup` answers from the same receipts. That makes the ledger an
 * independent oracle for the rehearsal — the API's database says what it believes
 * happened, the ledger says what the provider actually did.
 *
 * The guarantees are real for this fixture:
 *
 * - `idempotentSend`: the stable send key is the receipt key, so a repeat — from this
 *   process or from a second API process — returns the recorded outcome and cannot apply
 *   a second effect;
 * - `lookupSupported`: a key can be queried after a timeout, across process restarts, by
 *   reading the receipt and writing nothing. A recorded refusal is answered as `rejected` with
 *   its immutable reference — the provider proves nothing left and nothing will — while an
 *   absent file stays `not_found`, because this fixture does not claim its directory accounts
 *   for every send.
 *
 * Failpoints exist only to arrange a crash or a timeout in a test: `unknownAfterEffect`
 * applies the effect and then reports `unknown`, which is exactly the window in which a
 * worker must reconcile rather than resend.
 */
export interface SyntheticOutreachTransportOptions {
  readonly store: OutreachLedgerStore;
  readonly clock: () => Date;
  /** Transport identity recorded on every receipt. */
  readonly transportId?: string;
  /** Deterministic provider receipt; defaults to a stable hash of the company and key. */
  readonly receiptFor?: (input: { readonly companyId: string; readonly sendKey: string }) => string;
  /**
   * Test hook: apply the effect, then answer `unknown`, so the caller has to reconcile the
   * original key. Never enabled by a composition default.
   */
  readonly unknownAfterEffect?: boolean;
  /** Test hook: reject before any effect is recorded. */
  readonly rejectBeforeEffect?: boolean;
}

/** Why a refusal was recorded. Kept as a code so no free-form text reaches the ledger. */
const REJECTION_REASONS = {
  expired: 'the approved terms expired before the send',
  unapprovedMessage: 'the message is not the approved generic question',
  fixture: 'the fixture provider rejected the message',
} as const;

/** The opaque provider receipt. Deterministic, so every process computes the same one. */
function providerReceiptRef(transportId: string, companyId: string, sendKey: string): string {
  return `receipt-${sha256Hex(`${transportId}:${companyId}:${sendKey}`).slice(0, 24)}`;
}

/**
 * The provider conversation a reply must arrive on.
 *
 * Derived from the same immutable terms as the receipt, so a restarted process recognises
 * the thread of a send it did not itself perform, and the value carries no address.
 */
function threadRef(transportId: string, companyId: string, sendKey: string): string {
  return `thread.${transportId}.${sha256Hex(`${companyId}:${sendKey}`).slice(0, 24)}`;
}

export function createSyntheticOutreachTransport(options: SyntheticOutreachTransportOptions): OutreachTransportPort {
  const transportId = options.transportId ?? 'synthetic-merchant-email';

  function receiptOf(request: OutreachSendRequest, state: 'accepted' | 'rejected', rejectionReason?: string): OutreachLedgerReceipt {
    return {
      version: 1,
      transportId,
      companyId: request.companyId,
      caseId: request.caseId,
      sendKey: request.sendKey,
      channel: request.channel,
      destinationRef: request.destination.destinationRef,
      // The generic words that left. `send` has already checked them against the approved
      // constants, so the oracle can read exactly what was sent and no case text can reach
      // the ledger.
      subject: request.subject,
      question: request.body,
      messageDigest: outreachRequestDigest(request),
      replyHandleDigest: request.replyHandleDigest,
      threadRef: threadRef(transportId, request.companyId, request.sendKey),
      providerReceiptRef:
        options.receiptFor?.({ companyId: request.companyId, sendKey: request.sendKey }) ??
        providerReceiptRef(transportId, request.companyId, request.sendKey),
      state,
      ...(rejectionReason === undefined ? {} : { rejectionReason }),
      recordedAt: options.clock().toISOString(),
      expiresAt: request.expiresAt,
      effectCount: state === 'accepted' ? 1 : 0,
    };
  }

  return {
    transportId,
    guarantees: { idempotentSend: true, lookupSupported: true },

    async send(request: OutreachSendRequest): Promise<OutreachSendReceipt> {
      const scope = { companyId: request.companyId, sendKey: request.sendKey };
      const digest = outreachRequestDigest(request);

      const recorded = options.store.read(scope);
      if (recorded !== null) return replay(recorded, digest);

      if (!isApprovedOutreachMessage({ subject: request.subject, body: request.body })) {
        // Nothing is recorded: no effect happened, and keeping the refused text would put
        // prose the fixture must never carry into the oracle.
        return { kind: 'rejected', reason: REJECTION_REASONS.unapprovedMessage };
      }
      if (Date.parse(request.expiresAt) <= options.clock().getTime()) {
        return refuse(request, REJECTION_REASONS.expired);
      }
      if (options.rejectBeforeEffect === true) {
        return refuse(request, REJECTION_REASONS.fixture);
      }

      let installed: OutreachLedgerReceipt;
      try {
        installed = options.store.install(receiptOf(request, 'accepted'));
      } catch (error) {
        if (error instanceof OutreachLedgerKeyReuseError) {
          // Another process bound this key to other terms while we were writing. Nothing
          // truthful can be said about *this* request, so the outcome stays unknown.
          return {
            kind: 'unknown',
            detail: 'the stable send key is already recorded for different message terms',
          };
        }
        throw error;
      }
      // `install` returns the immutable record for this key, which is the one a racing
      // process wrote first when this call lost. The outcome comes off that record, so a
      // refusal that won the race is not reported as an acceptance.
      const outcome = replay(installed, digest);
      if (outcome.kind !== 'accepted') return outcome;

      if (options.unknownAfterEffect === true) {
        return { kind: 'unknown', detail: 'the fixture provider applied the effect and then timed out' };
      }
      return outcome;
    },

    async lookup(input: { readonly companyId: string; readonly sendKey: string }): Promise<OutreachLookupResult> {
      // Read only: a lookup must never add a request counter, a tombstone or a touch that
      // could race a concurrent send for the same key.
      const recorded = options.store.read({ companyId: input.companyId, sendKey: input.sendKey });
      // No file is not the same answer as a recorded refusal, and this fixture does not claim
      // that its directory accounts for every send: an absent file stays unresolved, because a
      // writer that has not landed yet or a process that cannot see this directory would look
      // exactly like it.
      if (recorded === null) return { kind: 'not_found' };
      // The record is trusted only as the immutable receipt for this very key: the same company and
      // send key, written by this transport, carrying the reference the provider grants, and
      // holding the one effect state its outcome allows. Anything else — another scope, a record
      // that is not this key's, a blank reference, an unreadable time or a count that contradicts
      // the outcome — is a record this fixture cannot vouch for, so the effect stays uncertain and
      // a person decides rather than the caller asserting something the receipt does not say.
      if (
        recorded.companyId !== input.companyId ||
        recorded.sendKey !== input.sendKey ||
        recorded.transportId !== transportId ||
        recorded.providerReceiptRef.trim() === '' ||
        Number.isNaN(Date.parse(recorded.recordedAt)) ||
        recorded.effectCount !== (recorded.state === 'accepted' ? 1 : 0)
      ) {
        return { kind: 'unknown' };
      }
      // A refusal is the provider's own immutable record for this key: its effect count is
      // zero, so the caller may settle the send as not having left rather than holding the
      // case open for a person. It is reported with the same reference the receipt carries,
      // which is what makes a repeat of this lookup the same fact and not a second one. The time
      // it carries is the provider's own; when the caller observed the answer is the caller's.
      if (recorded.state === 'rejected') {
        return {
          kind: 'rejected',
          providerReceiptRef: recorded.providerReceiptRef,
          rejectedAt: recorded.recordedAt,
        };
      }
      return { kind: 'found', providerReceiptRef: recorded.providerReceiptRef, acceptedAt: recorded.recordedAt };
    },
  };

  /**
   * Answer from the authoritative receipt for a key, whether it was read before the send or
   * handed back by `install` after another process won the write.
   *
   * The same terms replay the recorded outcome; other terms are not this request's outcome
   * and are reported as unknown so the caller reconciles instead of assuming nothing left.
   * A refusal carries the provider's immutable reference and time, so the caller can record
   * the refusal as the settled fact it is instead of retrying a key that can never leave.
   */
  function replay(recorded: OutreachLedgerReceipt, digest: string): OutreachSendReceipt {
    if (recorded.messageDigest !== digest) {
      return {
        kind: 'unknown',
        detail: 'the stable send key is already recorded for different message terms',
      };
    }
    return recorded.state === 'accepted'
      ? { kind: 'accepted', providerReceiptRef: recorded.providerReceiptRef, acceptedAt: recorded.recordedAt }
      : {
          kind: 'rejected',
          reason: recorded.rejectionReason ?? REJECTION_REASONS.fixture,
          providerReceiptRef: recorded.providerReceiptRef,
          rejectedAt: recorded.recordedAt,
        };
  }

  /** Record a refusal, so a repeat of the same key is refused for the same reason. */
  function refuse(request: OutreachSendRequest, reason: string): OutreachSendReceipt {
    let installed: OutreachLedgerReceipt;
    try {
      installed = options.store.install(receiptOf(request, 'rejected', reason));
    } catch (error) {
      if (!(error instanceof OutreachLedgerKeyReuseError)) throw error;
      // The key moved to other terms while this refusal was being recorded, so this
      // request's outcome is not knowable from the ledger.
      return {
        kind: 'unknown',
        detail: 'the stable send key is already recorded for different message terms',
      };
    }
    // Same rule as `send`: the installed record decides. A racing process may have applied
    // the effect for these very terms before this refusal could be written, and then the
    // acceptance — not the refusal this call attempted — is the outcome.
    return replay(installed, outreachRequestDigest(request));
  }
}
