import type { Money } from '@teekirol/shared-types';

import { refundDestinationFingerprint, type RefundDestination } from './parameters.js';
import type {
  OriginalTransaction,
  RefundLookup,
  RefundProvider,
  RefundProviderRead,
  RefundRecord,
  RefundSettlement,
  RefundSettlementRead,
  RefundSubmissionAttempt,
  RefundSubmissionOutcome,
  RefundSubmissionRequest,
  SettlementEstimate,
} from './provider.js';

/**
 * A reusable in-memory payments fake for the refund workflow.
 *
 * It behaves like a processor with a ledger and an idempotency store, and it models the
 * failure that matters for refunds: a request that is applied and then times out. The
 * refundable balance is recomputed inside the same serialised section as the write, which
 * is the property a real adapter has to provide with a transaction or a conditional
 * update — the connector cannot make a stale read safe on its own.
 *
 * This is fixture evidence, not provider evidence. It must not be used to claim a
 * sandbox or production refund is verified.
 */

export type SandboxPaymentSeed = {
  readonly companyId: string;
  readonly paymentId: string;
  /** Amount captured from the customer, in the original currency. */
  readonly captured: Money;
  readonly capturedAt: string;
  /** The authoritative destination the money came from. */
  readonly destination: RefundDestination;
  /** Only present when the modelled processor supplies a payout estimate. */
  readonly settlementEstimate?: SettlementEstimate;
  /** Processor label for a freshly submitted refund; defaults to `pending`. */
  readonly processorStatus?: string;
};

export type SandboxSubmissionFailure =
  /** The refund is written, then the response never arrives. */
  | { readonly kind: 'timeout_after_apply' }
  /** The provider is reached but fails before writing anything; no key is recorded. */
  | { readonly kind: 'timeout_before_apply' }
  /** The connection fails after the request may have been sent. */
  | { readonly kind: 'transport_error' }
  /** The provider applies the refund but answers with a body the adapter cannot read. */
  | { readonly kind: 'unparsable_response' }
  /** The processor refuses the refund outright. */
  | { readonly kind: 'declined'; readonly code: string; readonly detail: string };

export type SandboxRefundProviderOptions = {
  readonly payments: readonly SandboxPaymentSeed[];
  readonly now?: () => string;
  readonly guarantees?: Partial<RefundProvider['guarantees']>;
};

/** Test controls. Nothing here is part of the provider contract a workflow may use. */
export interface SandboxRefundControl {
  /** Arm one failure for the next submission. Consumed by that call. */
  failNextSubmission(failure: SandboxSubmissionFailure): void;
  /** The processor reports the refund as settled. */
  settle(refundReference: string, options?: { readonly settledAt?: string; readonly processorStatus?: string }): RefundRecord;
  /** The processor reports the refund as failed; the money is refundable again. */
  fail(
    refundReference: string,
    failure: { readonly code: string; readonly detail: string },
    options?: { readonly failedAt?: string },
  ): RefundRecord;
  /** The original destination changes, e.g. the instrument is replaced by the issuer. */
  changeDestination(companyId: string, paymentId: string, destination: RefundDestination): void;
  /** A refund applied outside this connector, e.g. by an operator in the processor UI. */
  applyExternalRefund(input: {
    readonly companyId: string;
    readonly paymentId: string;
    readonly amountMinor: number;
    readonly at?: string;
  }): RefundRecord;
  /** Current authoritative balance, for assertions. */
  refundableFor(companyId: string, paymentId: string): Money | undefined;
  /** Every refund the fake has recorded, oldest first. */
  refundsFor(companyId: string, paymentId: string): readonly RefundRecord[];
  /** Every submission that reached the provider, including deduplicated replays. */
  submissionAttempts(): readonly RefundSubmissionAttempt[];
}

export interface SandboxRefundProvider extends RefundProvider {
  readonly control: SandboxRefundControl;
}

type SandboxPayment = {
  readonly companyId: string;
  readonly paymentId: string;
  readonly captured: Money;
  readonly capturedAt: string;
  destination: RefundDestination;
  readonly refunds: RefundRecord[];
  readonly settlementEstimate?: SettlementEstimate;
  readonly processorStatus: string;
  balanceVersion: number;
};

type RecordedOutcome =
  | { readonly kind: 'accepted'; readonly refundReference: string }
  | { readonly kind: 'rejected'; readonly code: string; readonly detail: string }
  | { readonly kind: 'failed'; readonly code: string; readonly detail: string; readonly retryable: boolean };

function key(companyId: string, id: string): string {
  return `${companyId}:${id}`;
}

function zero(currency: string): Money {
  return { amountMinor: 0, currency };
}

/**
 * Build a sandbox refund provider.
 *
 * The default guarantees mirror the `payments-sandbox` entry in the shared operation
 * fixture: the fake deduplicates a repeated operation key while its process lives, but it
 * does not promise durable idempotency, so `idempotentWrite` is declared `false` and an
 * operation with an unknown outcome must be reconciled through lookup instead of retried
 * blindly.
 */
export function createSandboxRefundProvider(options: SandboxRefundProviderOptions): SandboxRefundProvider {
  const now = options.now ?? (() => new Date().toISOString());
  const guarantees = {
    idempotentWrite: options.guarantees?.idempotentWrite ?? false,
    lookupSupported: options.guarantees?.lookupSupported ?? true,
  };

  const payments = new Map<string, SandboxPayment>();
  for (const seed of options.payments) {
    const paymentKey = key(seed.companyId, seed.paymentId);
    if (payments.has(paymentKey)) throw new Error(`sandbox payment ${seed.paymentId} is seeded twice`);
    payments.set(paymentKey, {
      companyId: seed.companyId,
      paymentId: seed.paymentId,
      captured: seed.captured,
      capturedAt: seed.capturedAt,
      destination: seed.destination,
      refunds: [],
      settlementEstimate: seed.settlementEstimate,
      processorStatus: seed.processorStatus ?? 'pending',
      balanceVersion: 1,
    });
  }

  const outcomes = new Map<string, RecordedOutcome>();
  const attempts: RefundSubmissionAttempt[] = [];
  let pendingFailure: SandboxSubmissionFailure | undefined;
  let referenceSequence = 100000;
  let sequence = 0;

  /** Serialises provider work like a database transaction holding a row lock. */
  let tail: Promise<unknown> = Promise.resolve();
  function serialise<T>(work: () => T): Promise<T> {
    const run = tail.then(work, work);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function findPayment(companyId: string, paymentId: string): SandboxPayment | undefined {
    return payments.get(key(companyId, paymentId));
  }

  function refunded(payment: SandboxPayment): Money {
    return payment.refunds
      .filter((refund) => refund.state !== 'failed')
      .reduce((total, refund) => ({
        amountMinor: total.amountMinor + refund.amount.amountMinor,
        currency: total.currency,
      }), zero(payment.captured.currency));
  }

  function refundable(payment: SandboxPayment): Money {
    return {
      amountMinor: payment.captured.amountMinor - refunded(payment).amountMinor,
      currency: payment.captured.currency,
    };
  }

  function findRefund(
    companyId: string,
    refundReference: string,
  ): { readonly payment: SandboxPayment; readonly refund: RefundRecord } | undefined {
    for (const payment of payments.values()) {
      if (payment.companyId !== companyId) continue;
      const refund = payment.refunds.find((candidate) => candidate.refundReference === refundReference);
      if (refund) return { payment, refund };
    }
    return undefined;
  }

  function findRefundAnyCompany(
    refundReference: string,
  ): { readonly payment: SandboxPayment; readonly refund: RefundRecord } | undefined {
    for (const payment of payments.values()) {
      const refund = payment.refunds.find((candidate) => candidate.refundReference === refundReference);
      if (refund) return { payment, refund };
    }
    return undefined;
  }

  function transaction(payment: SandboxPayment): OriginalTransaction {
    return {
      paymentId: payment.paymentId,
      captured: payment.captured,
      capturedAt: payment.capturedAt,
      destination: { ...payment.destination, fingerprint: refundDestinationFingerprint(payment.destination) },
      refunded: refunded(payment),
      refundable: refundable(payment),
      refunds: [...payment.refunds],
      balanceVersion: payment.balanceVersion,
      observedAt: now(),
      ...(payment.settlementEstimate ? { settlementEstimate: payment.settlementEstimate } : {}),
    };
  }

  function settlement(refund: RefundRecord): RefundSettlement {
    return {
      refundReference: refund.refundReference,
      paymentId: refund.paymentId,
      amount: refund.amount,
      destination: refund.destination,
      state: refund.state,
      processorStatus: refund.processorStatus,
      submittedAt: refund.submittedAt,
      observedAt: now(),
      ...(refund.settledAt ? { settledAt: refund.settledAt } : {}),
      ...(refund.failedAt ? { failedAt: refund.failedAt } : {}),
      ...(refund.failure ? { failure: refund.failure } : {}),
    };
  }

  function replaceRefund(
    payment: SandboxPayment,
    refundReference: string,
    update: Partial<RefundRecord>,
  ): RefundRecord {
    const index = payment.refunds.findIndex((candidate) => candidate.refundReference === refundReference);
    if (index < 0) throw new Error(`sandbox payment ${payment.paymentId} has no refund ${refundReference}`);
    const next: RefundRecord = { ...payment.refunds[index], ...update };
    payment.refunds[index] = next;
    payment.balanceVersion += 1;
    return next;
  }

  function reject(
    input: RefundSubmissionRequest,
    code: string,
    text: string,
  ): RefundSubmissionOutcome {
    outcomes.set(key(input.companyId, input.operationKey), { kind: 'rejected', code, detail: text });
    return { kind: 'rejected', error: { code, detail: text } };
  }

  function submitLocked(input: RefundSubmissionRequest): RefundSubmissionOutcome {
    attempts.push({
      operationKey: input.operationKey,
      paymentId: input.paymentId,
      amount: input.amount,
      attemptedAt: input.requestedAt,
    });

    const recorded = outcomes.get(key(input.companyId, input.operationKey));
    if (recorded) {
      switch (recorded.kind) {
        case 'accepted': {
          const found = findRefund(input.companyId, recorded.refundReference);
          if (!found) throw new Error(`sandbox recorded refund ${recorded.refundReference} but lost it`);
          return { kind: 'accepted', refund: found.refund };
        }
        case 'rejected':
          return { kind: 'rejected', error: { code: recorded.code, detail: recorded.detail } };
        case 'failed':
          return {
            kind: 'failed',
            error: { code: recorded.code, detail: recorded.detail, retryable: recorded.retryable },
          };
      }
    }

    const payment = findPayment(input.companyId, input.paymentId);
    if (!payment) {
      return reject(input, 'unknown_transaction', 'the payment is not known to this provider');
    }
    if (input.amount.currency !== payment.captured.currency) {
      return reject(
        input,
        'currency_mismatch',
        `the original transaction is in ${payment.captured.currency}, not ${input.amount.currency}`,
      );
    }
    if (refundDestinationFingerprint(input.destination) !== refundDestinationFingerprint(payment.destination)) {
      return reject(
        input,
        'destination_mismatch',
        'the requested destination is not the destination of the original transaction',
      );
    }
    if (input.amount.amountMinor < 1) {
      return reject(input, 'invalid_amount', 'a refund must be greater than zero');
    }
    const remaining = refundable(payment);
    if (input.amount.amountMinor > remaining.amountMinor) {
      return reject(
        input,
        'insufficient_refundable_balance',
        `${input.amount.amountMinor} exceeds the ${remaining.amountMinor} still refundable on this transaction`,
      );
    }

    const failure = pendingFailure;
    pendingFailure = undefined;

    if (failure?.kind === 'timeout_before_apply') return { kind: 'unknown', reason: 'timeout' };
    if (failure?.kind === 'declined') return reject(input, failure.code, failure.detail);

    referenceSequence += 1;
    const refundReference = `RF-${referenceSequence}`;
    const refund: RefundRecord = {
      refundReference,
      operationKey: input.operationKey,
      paymentId: payment.paymentId,
      amount: input.amount,
      destination: input.destination,
      state: 'submitted',
      processorStatus: payment.processorStatus,
      submittedAt: input.requestedAt,
    };
    payment.refunds.push(refund);
    payment.balanceVersion += 1;
    outcomes.set(key(input.companyId, input.operationKey), { kind: 'accepted', refundReference });

    if (failure?.kind === 'timeout_after_apply') return { kind: 'unknown', reason: 'timeout' };
    if (failure?.kind === 'unparsable_response') return { kind: 'unknown', reason: 'unparsable_response' };
    if (failure?.kind === 'transport_error') return { kind: 'unknown', reason: 'transport' };
    return { kind: 'accepted', refund };
  }

  const control: SandboxRefundControl = {
    failNextSubmission(failure) {
      pendingFailure = failure;
    },
    settle(refundReference, settleOptions = {}) {
      const found = findRefundAnyCompany(refundReference);
      if (!found) throw new Error(`sandbox refund ${refundReference} does not exist`);
      return replaceRefund(found.payment, refundReference, {
        state: 'settled',
        processorStatus: settleOptions.processorStatus ?? 'settled',
        settledAt: settleOptions.settledAt ?? now(),
      });
    },
    fail(refundReference, failure, failOptions = {}) {
      const found = findRefundAnyCompany(refundReference);
      if (!found) throw new Error(`sandbox refund ${refundReference} does not exist`);
      return replaceRefund(found.payment, refundReference, {
        state: 'failed',
        processorStatus: 'failed',
        failure,
        failedAt: failOptions.failedAt ?? now(),
      });
    },
    changeDestination(companyId, paymentId, destination) {
      const payment = findPayment(companyId, paymentId);
      if (!payment) throw new Error(`sandbox payment ${paymentId} does not exist`);
      payment.destination = destination;
      payment.balanceVersion += 1;
    },
    applyExternalRefund(input) {
      const payment = findPayment(input.companyId, input.paymentId);
      if (!payment) throw new Error(`sandbox payment ${input.paymentId} does not exist`);
      const remaining = refundable(payment);
      if (input.amountMinor < 1 || input.amountMinor > remaining.amountMinor) {
        throw new Error(`sandbox cannot refund ${input.amountMinor} of ${remaining.amountMinor}`);
      }
      sequence += 1;
      referenceSequence += 1;
      const refund: RefundRecord = {
        refundReference: `RF-${referenceSequence}`,
        operationKey: `external-${sequence}`,
        paymentId: payment.paymentId,
        amount: { amountMinor: input.amountMinor, currency: payment.captured.currency },
        destination: payment.destination,
        state: 'settled',
        processorStatus: 'settled',
        submittedAt: input.at ?? now(),
        settledAt: input.at ?? now(),
      };
      payment.refunds.push(refund);
      payment.balanceVersion += 1;
      return refund;
    },
    refundableFor(companyId, paymentId) {
      const payment = findPayment(companyId, paymentId);
      return payment ? refundable(payment) : undefined;
    },
    refundsFor(companyId, paymentId) {
      const payment = findPayment(companyId, paymentId);
      return payment ? [...payment.refunds] : [];
    },
    submissionAttempts() {
      return [...attempts];
    },
  };

  return {
    providerId: 'payments-sandbox',
    guarantees,
    control,
    readOriginalTransaction(input): Promise<RefundProviderRead<OriginalTransaction>> {
      const payment = findPayment(input.companyId, input.paymentId);
      if (!payment) return Promise.resolve({ kind: 'not_found' });
      return Promise.resolve({ kind: 'ok', value: transaction(payment) });
    },
    submitRefund(input): Promise<RefundSubmissionOutcome> {
      return serialise(() => submitLocked(input));
    },
    lookupByOperationKey(input): Promise<RefundLookup> {
      const observedAt = now();
      const recorded = outcomes.get(key(input.companyId, input.operationKey));
      if (!recorded) return Promise.resolve({ kind: 'not_found', observedAt });
      switch (recorded.kind) {
        case 'accepted': {
          const found = findRefund(input.companyId, recorded.refundReference);
          if (!found) return Promise.resolve({ kind: 'not_found', observedAt });
          return Promise.resolve({
            kind: 'found',
            operationKey: input.operationKey,
            status: found.refund.state === 'settled' ? 'settled' : found.refund.state === 'failed' ? 'failed' : 'accepted',
            refundReference: found.refund.refundReference,
            observedAt,
          });
        }
        case 'rejected':
          return Promise.resolve({ kind: 'found', operationKey: input.operationKey, status: 'rejected', observedAt });
        case 'failed':
          return Promise.resolve({ kind: 'found', operationKey: input.operationKey, status: 'failed', observedAt });
      }
    },
    readRefundSettlement(input): Promise<RefundSettlementRead> {
      const found = findRefund(input.companyId, input.refundReference);
      if (!found) return Promise.resolve({ kind: 'not_found', observedAt: now() });
      return Promise.resolve({ kind: 'ok', settlement: settlement(found.refund) });
    },
  };
}
