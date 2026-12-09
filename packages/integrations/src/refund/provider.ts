import type { ConnectorGuarantees, Money } from '@teekirol/shared-types';

import type { RefundDestination } from './parameters.js';

/**
 * The provider port for refunds.
 *
 * No payments provider has been selected, so this port is the seam a real adapter
 * implements (processor REST API, treasury ledger, or the company's own payments table).
 * The sandbox fake in `sandbox.ts` implements the same port for tests. Everything below
 * that says "must" is a guarantee the workflow relies on and a real adapter has to
 * provide; `RefundProviderGuarantees` states which of them the adapter can honour.
 */

/** A payout estimate the processor supplies. Never synthesised by this connector. */
export type SettlementEstimate = {
  readonly minBusinessDays: number;
  readonly maxBusinessDays: number;
};

/**
 * What the processor reports about one refund.
 *
 * `submitted` means the processor accepted the instruction and the money has not moved
 * yet. `settled` means the processor reports the funds returned. `failed` means the
 * instruction will not settle.
 */
export type RefundState = 'submitted' | 'settled' | 'failed';

export type RefundFailure = {
  readonly code: string;
  readonly detail: string;
};

export type RefundRecord = {
  /** Processor reference for this refund; the `externalReference` on the operation. */
  readonly refundReference: string;
  /** The operation key the refund was submitted under, kept for reconciliation. */
  readonly operationKey: string;
  readonly paymentId: string;
  readonly amount: Money;
  readonly destination: RefundDestination;
  readonly state: RefundState;
  /** The processor's own status label, passed through unchanged. */
  readonly processorStatus: string;
  readonly submittedAt: string;
  readonly settledAt?: string;
  readonly failedAt?: string;
  readonly failure?: RefundFailure;
};

/** A destination together with the fingerprint the connector compares. */
export type RefundDestinationSnapshot = RefundDestination & { readonly fingerprint: string };

/**
 * The authoritative state of the original transaction.
 *
 * `refunded` and `refundable` are the provider's numbers, read under its own consistency
 * rules. The connector never derives them from a conversation or a cached quote.
 */
export type OriginalTransaction = {
  readonly paymentId: string;
  readonly captured: Money;
  readonly capturedAt: string;
  readonly destination: RefundDestinationSnapshot;
  readonly refunded: Money;
  readonly refundable: Money;
  readonly refunds: readonly RefundRecord[];
  readonly settlementEstimate?: SettlementEstimate;
  /** Advances on every write against the payment, so a caller can spot a changed quote. */
  readonly balanceVersion: number;
  readonly observedAt: string;
};

export type RefundSettlement = {
  readonly refundReference: string;
  readonly paymentId: string;
  readonly amount: Money;
  readonly destination: RefundDestination;
  readonly state: RefundState;
  readonly processorStatus: string;
  readonly submittedAt: string;
  readonly settledAt?: string;
  readonly failedAt?: string;
  readonly failure?: RefundFailure;
  readonly observedAt: string;
};

export type RefundProviderError = {
  readonly code: string;
  readonly detail: string;
  /** True only when repeating the same call could succeed without changing the outcome. */
  readonly retryable: boolean;
};

export type RefundProviderRead<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'not_found' }
  | { readonly kind: 'failed'; readonly error: RefundProviderError };

/** Why a submission has no answer. The request may or may not have reached the ledger. */
export type UnknownOutcomeReason = 'timeout' | 'transport' | 'unparsable_response';

/**
 * The result of one submission attempt.
 *
 * `rejected` is a definitive refusal: nothing was written. `failed` is a provider error
 * the adapter is certain wrote nothing. `unknown` means the request may have been
 * applied, so it is resolved by `lookupByOperationKey` and never retried as a success or
 * reported as a failure.
 */
export type RefundSubmissionOutcome =
  | { readonly kind: 'accepted'; readonly refund: RefundRecord }
  | { readonly kind: 'rejected'; readonly error: RefundFailure }
  | { readonly kind: 'failed'; readonly error: RefundProviderError }
  | { readonly kind: 'unknown'; readonly reason: UnknownOutcomeReason };

/** What the provider knows about an operation key. */
export type RefundOperationStatus = 'in_flight' | 'accepted' | 'settled' | 'rejected' | 'failed';

export type RefundLookup =
  | {
      readonly kind: 'found';
      readonly operationKey: string;
      readonly status: RefundOperationStatus;
      readonly refundReference?: string;
      readonly observedAt: string;
    }
  | { readonly kind: 'not_found'; readonly observedAt: string }
  | { readonly kind: 'unavailable'; readonly error: RefundProviderError; readonly observedAt: string };

export type RefundSettlementRead =
  | { readonly kind: 'ok'; readonly settlement: RefundSettlement }
  | { readonly kind: 'not_found'; readonly observedAt: string }
  | { readonly kind: 'failed'; readonly error: RefundProviderError };

/** Where one submission attempt was sent. Recorded by the sandbox for evidence. */
export type RefundSubmissionAttempt = {
  readonly operationKey: string;
  readonly paymentId: string;
  readonly amount: Money;
  readonly attemptedAt: string;
};

export type RefundSubmissionRequest = {
  readonly companyId: string;
  /** Idempotency key for this logical write, reused by every retry and channel. */
  readonly operationKey: string;
  readonly paymentId: string;
  readonly amount: Money;
  readonly destination: RefundDestination;
  readonly reason: string;
  readonly requestedAt: string;
};

/**
 * The provider contract for issuing and reading refunds.
 *
 * `submitRefund` must, in a single atomic step (one database transaction, or the
 * processor's own idempotent endpoint), do all of the following:
 *
 * 1. Deduplicate: if `operationKey` was already recorded, return the recorded outcome
 *    unchanged — the same `refundReference` — and do not move money again. A repeated
 *    key after a timeout is how a submission is resolved, not repeated.
 * 2. Reject `unknown_transaction` when the payment does not exist or is not owned by
 *    `companyId`.
 * 3. Reject `currency_mismatch` unless `amount.currency` equals the original
 *    transaction's captured currency.
 * 4. Reject `destination_mismatch` unless `destination` is the payment's current
 *    destination, compared by masked fingerprint.
 * 5. Reject `insufficient_refundable_balance` unless `amount.amountMinor` is at most the
 *    remaining refundable amount, recomputed under the same lock as the write. A balance
 *    that changed since the customer was quoted is caught here, not earlier.
 * 6. Otherwise record the refund as `submitted`, increment the refunded total and return
 *    the record. Submission is not settlement: no refund may be reported as `settled`
 *    until the processor says so through `readRefundSettlement`.
 *
 * Any attempt whose outcome the adapter cannot establish must be reported as `unknown`,
 * never as `rejected`. Lookup must be able to answer for a key whose submission is still
 * in flight (`in_flight`), so a reconciliation cannot mistake a live request for an
 * absent one.
 */
export interface RefundProvider {
  readonly providerId: string;
  /**
   * What the adapter can promise. Declared rather than assumed: `idempotentWrite: false`
   * with `lookupSupported: true` is the conservative default and matches the
   * `payments-sandbox` guarantees recorded in the shared operation fixture.
   */
  readonly guarantees: Pick<ConnectorGuarantees, 'idempotentWrite' | 'lookupSupported'>;
  readOriginalTransaction(input: {
    readonly companyId: string;
    readonly paymentId: string;
  }): Promise<RefundProviderRead<OriginalTransaction>>;
  submitRefund(input: RefundSubmissionRequest): Promise<RefundSubmissionOutcome>;
  lookupByOperationKey(input: {
    readonly companyId: string;
    readonly operationKey: string;
  }): Promise<RefundLookup>;
  readRefundSettlement(input: {
    readonly companyId: string;
    readonly refundReference: string;
  }): Promise<RefundSettlementRead>;
}
