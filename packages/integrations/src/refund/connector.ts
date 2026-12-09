import {
  type ConnectorContext,
  type ConnectorError,
  type ConnectorExecutionResult,
  type ConnectorGuarantees,
  type ConnectorLookupResult,
  type ConnectorReadResult,
  type ExecuteConnector,
  type Money,
  type OperationLookup,
  type OperationStatus,
  type ReadConnector,
  type OperationLookupConnector,
  digestSchema,
  uuidSchema,
} from '@teekirol/shared-types';

import {
  parseRefundParameters,
  refundParametersDigest,
  type RefundDestination,
  type RefundParameters,
} from './parameters.js';
import type {
  OriginalTransaction,
  RefundDestinationSnapshot,
  RefundOperationStatus,
  RefundProvider,
  RefundRecord,
  RefundSettlement,
  RefundSettlementRead,
  SettlementEstimate,
} from './provider.js';

/**
 * The refund connector: the only way a workflow may read, submit or reconcile a refund.
 *
 * It implements the shared-types `ReadConnector`, `ExecuteConnector` and
 * `OperationLookupConnector` interfaces, so execution (assignment E) dispatches it
 * through the same boundary as every other backend, and `planOperationRetry` /
 * `reconcileOperation` apply unchanged.
 *
 * Two rules are enforced here rather than left to callers:
 *
 * - **The confirmed parameters are bound by digest.** `execute` refuses a submission
 *   whose parameters do not hash to the digest the customer confirmed, so a changed
 *   amount, currency or destination cannot slide between confirmation and dispatch.
 * - **Submission is not settlement.** A successful `execute` reports
 *   `data.state = 'submitted'`: the processor accepted the instruction. Only
 *   `readSettlement` may report `settled`. A reply can therefore say "submitted,
 *   settling" while it is true, and only claim the refund is complete once the processor
 *   says the funds moved.
 */

export type RefundReadRequest = {
  readonly paymentId: string;
};

export type RefundCommitRequest = {
  /** The parameters the customer confirmed, unchanged. */
  readonly parameters: RefundParameters;
  /** `refundParametersDigest(parameters)` as recorded on the confirmation and operation. */
  readonly confirmedParametersDigest: string;
};

/** The authoritative view a workflow reads before proposing a refund. */
export type RefundView = {
  readonly paymentId: string;
  readonly captured: Money;
  readonly capturedAt: string;
  readonly destination: RefundDestinationSnapshot;
  readonly refunded: Money;
  readonly refundable: Money;
  readonly refunds: readonly RefundRecord[];
  readonly settlementEstimate?: SettlementEstimate;
  readonly balanceVersion: number;
  readonly observedAt: string;
};

/**
 * What `execute` establishes: the processor accepted this refund instruction.
 *
 * `state` is the literal `'submitted'` on purpose. There is no code path in which this
 * connector reports a settlement it has not read back from the processor, and the type
 * system makes that mistake impossible for callers.
 */
export type RefundSubmission = {
  readonly refundReference: string;
  readonly paymentId: string;
  readonly amount: Money;
  readonly destination: RefundDestination;
  readonly operationKey: string;
  readonly state: 'submitted';
  readonly processorStatus: string;
  readonly submittedAt: string;
  readonly remainingRefundable: Money;
  readonly settlementEstimate?: SettlementEstimate;
};

export type RefundConnectorOptions = {
  /** Connector id recorded on operations; defaults to the provider id. */
  readonly connectorId?: string;
  /** Clock used for result timestamps. */
  readonly now?: () => string;
};

const MAX_DETAIL = 500;

function detail(input: string): string {
  return input.length <= MAX_DETAIL ? input : `${input.slice(0, MAX_DETAIL - 1)}…`;
}

function error(code: string, text: string, retryable = false): ConnectorError {
  return { code, detail: detail(text), retryable };
}

function rejected(observedAt: string, code: string, text: string): ConnectorExecutionResult<RefundSubmission> {
  return { status: 'rejected', observedAt, error: error(code, text) };
}

function unknownOutcome(
  observedAt: string,
  reason: 'timeout' | 'transport' | 'unparsable_response',
  code: string,
  text: string,
): ConnectorExecutionResult<RefundSubmission> {
  return { status: 'unknown', observedAt, reason, error: error(code, text) };
}

function toMoney(amountMinor: number, currency: string): Money {
  return { amountMinor, currency };
}

/** Map the provider's operation state onto the shared operation status. */
function toOperationStatus(status: RefundOperationStatus): OperationStatus {
  switch (status) {
    case 'accepted':
    case 'settled':
      return 'confirmed';
    case 'in_flight':
      return 'in_flight';
    case 'rejected':
      return 'rejected';
    case 'failed':
      return 'failed';
  }
}

function toSubmission(
  refund: RefundRecord,
  transaction: OriginalTransaction,
): RefundSubmission {
  return {
    refundReference: refund.refundReference,
    paymentId: refund.paymentId,
    amount: refund.amount,
    destination: refund.destination,
    operationKey: refund.operationKey,
    state: 'submitted',
    processorStatus: refund.processorStatus,
    submittedAt: refund.submittedAt,
    remainingRefundable: toMoney(
      Math.max(0, transaction.refundable.amountMinor - refund.amount.amountMinor),
      transaction.refundable.currency,
    ),
    ...(transaction.settlementEstimate ? { settlementEstimate: transaction.settlementEstimate } : {}),
  };
}

export class RefundConnector
  implements
    ReadConnector<RefundReadRequest, RefundView>,
    ExecuteConnector<RefundCommitRequest, RefundSubmission>,
    OperationLookupConnector
{
  readonly connectorId: string;
  readonly guarantees: ConnectorGuarantees;

  private readonly now: () => string;

  constructor(
    private readonly provider: RefundProvider,
    options: RefundConnectorOptions = {},
  ) {
    this.connectorId = options.connectorId ?? provider.providerId;
    this.guarantees = {
      connectorId: this.connectorId,
      idempotentWrite: provider.guarantees.idempotentWrite,
      lookupSupported: provider.guarantees.lookupSupported,
    };
    this.now = options.now ?? (() => new Date().toISOString());
  }

  /**
   * Read the original transaction, its authoritative destination and the remaining
   * refundable balance. Call this again before every commit: the balance and the
   * destination are re-checked by the provider at submission, but the customer is only
   * told what this read established.
   */
  async read(
    request: RefundReadRequest,
    context: ConnectorContext,
  ): Promise<ConnectorReadResult<RefundView>> {
    const paymentId = uuidSchema.safeParse(request.paymentId);
    if (!paymentId.success) {
      return {
        status: 'failed',
        observedAt: this.now(),
        error: error('invalid_request', 'paymentId must be a uuid'),
      };
    }

    const read = await this.provider.readOriginalTransaction({
      companyId: context.companyId,
      paymentId: paymentId.data,
    });

    if (read.kind === 'not_found') {
      return {
        status: 'failed',
        observedAt: this.now(),
        error: error('payment_not_found', `no payment ${paymentId.data} for this company`),
      };
    }
    if (read.kind === 'failed') {
      return { status: 'failed', observedAt: this.now(), error: read.error };
    }

    const transaction = read.value;
    return {
      status: 'ok',
      observedAt: transaction.observedAt,
      data: {
        paymentId: transaction.paymentId,
        captured: transaction.captured,
        capturedAt: transaction.capturedAt,
        destination: transaction.destination,
        refunded: transaction.refunded,
        refundable: transaction.refundable,
        refunds: transaction.refunds,
        balanceVersion: transaction.balanceVersion,
        observedAt: transaction.observedAt,
        ...(transaction.settlementEstimate ? { settlementEstimate: transaction.settlementEstimate } : {}),
      },
    };
  }

  /**
   * Submit one refund. The operation key comes from the execution layer and is reused
   * for every retry, so a repeat after a timeout returns the same refund instead of
   * paying the customer twice.
   */
  async execute(
    request: RefundCommitRequest,
    context: ConnectorContext & { readonly operationKey: string },
  ): Promise<ConnectorExecutionResult<RefundSubmission>> {
    const observedAt = this.now();

    const parsed = parseRefundParameters(request.parameters as unknown);
    if (!parsed.ok) return rejected(observedAt, 'validation_failed', parsed.error.detail);

    const digest = digestSchema.safeParse(request.confirmedParametersDigest);
    if (!digest.success) {
      return rejected(observedAt, 'invalid_request', 'a refund submission must carry the confirmed parameters digest');
    }
    const parametersDigestOfRequest = refundParametersDigest(parsed.parameters);
    if (parametersDigestOfRequest !== digest.data) {
      return rejected(
        observedAt,
        'parameters_mismatch',
        'the refund parameters do not match the confirmed digest; confirm the amount, currency and destination again',
      );
    }

    const parameters = parsed.parameters;
    const outcome = await this.provider.submitRefund({
      companyId: context.companyId,
      operationKey: context.operationKey,
      paymentId: parameters.paymentId,
      amount: toMoney(parameters.amountMinor, parameters.currency),
      destination: parameters.destination,
      reason: parameters.reason,
      requestedAt: observedAt,
    });

    switch (outcome.kind) {
      case 'accepted': {
        const refund = outcome.refund;
        if (
          refund.paymentId !== parameters.paymentId ||
          refund.amount.amountMinor !== parameters.amountMinor ||
          refund.amount.currency !== parameters.currency
        ) {
          return unknownOutcome(
            observedAt,
            'unparsable_response',
            'submission_mismatch',
            'the provider accepted a refund that does not match the confirmed parameters; reconcile before replying',
          );
        }
        const read = await this.provider.readOriginalTransaction({
          companyId: context.companyId,
          paymentId: parameters.paymentId,
        });
        if (read.kind !== 'ok') {
          return unknownOutcome(
            observedAt,
            'unparsable_response',
            'transaction_unreadable',
            'the refund was accepted but the balance could not be read back; reconcile before replying',
          );
        }
        return {
          status: 'confirmed',
          externalReference: refund.refundReference,
          observedAt,
          data: toSubmission(refund, read.value),
        };
      }
      case 'rejected':
        return rejected(observedAt, outcome.error.code, outcome.error.detail);
      case 'failed':
        return {
          status: 'failed',
          observedAt,
          error: {
            code: outcome.error.code,
            detail: detail(outcome.error.detail),
            retryable: outcome.error.retryable,
          },
        };
      case 'unknown':
        return unknownOutcome(
          observedAt,
          outcome.reason,
          outcome.reason === 'unparsable_response' ? 'unparsable_response' : 'no_outcome',
          outcome.reason === 'timeout'
            ? 'the provider did not answer before the deadline; the refund may have been accepted'
            : outcome.reason === 'transport'
              ? 'the connection to the provider failed; the refund may have been accepted'
              : 'the provider response could not be parsed; the refund may have been accepted',
        );
    }
  }

  /**
   * Resolve an operation key. This is the only sanctioned way to settle an unknown
   * outcome: a found submission means the write happened, `not_found` means the provider
   * has no record, and `in_flight` means wait rather than guess.
   */
  async lookupByOperationKey(
    operationKey: string,
    context: ConnectorContext,
  ): Promise<ConnectorLookupResult> {
    const lookup = await this.provider.lookupByOperationKey({
      companyId: context.companyId,
      operationKey,
    });

    switch (lookup.kind) {
      case 'not_found':
        return { status: 'not_found', observedAt: lookup.observedAt };
      case 'unavailable':
        return { status: 'unavailable', error: lookup.error, observedAt: lookup.observedAt };
      case 'found': {
        const status = toOperationStatus(lookup.status);
        const value: OperationLookup = {
          found: true,
          operationKey: lookup.operationKey,
          status,
          ...(lookup.refundReference ? { externalReference: lookup.refundReference } : {}),
        };
        return { status: 'found', lookup: value, observedAt: lookup.observedAt };
      }
    }
  }

  /**
   * Read the processor's settlement state for a submitted refund.
   *
   * This is a separate call from `lookupByOperationKey` on purpose: lookup answers "did
   * my submission land?", settlement answers "has the money moved?". A verified
   * resolution for a refund needs the second answer, not the first.
   */
  async readSettlement(
    refundReference: string,
    context: ConnectorContext,
  ): Promise<ConnectorReadResult<RefundSettlement>> {
    const read: RefundSettlementRead = await this.provider.readRefundSettlement({
      companyId: context.companyId,
      refundReference,
    });

    switch (read.kind) {
      case 'not_found':
        return {
          status: 'failed',
          observedAt: read.observedAt,
          error: error('refund_not_found', `the provider has no refund ${refundReference}`),
        };
      case 'failed':
        return { status: 'failed', observedAt: this.now(), error: read.error };
      case 'ok': {
        const settlement = read.settlement;
        return {
          status: 'ok',
          observedAt: settlement.observedAt,
          data: settlement,
        };
      }
    }
  }
}
