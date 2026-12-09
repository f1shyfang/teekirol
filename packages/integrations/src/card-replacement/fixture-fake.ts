import type { ConnectorContext, ConnectorError, Money } from '@teekirol/shared-types';
import { findVerificationSecrets, operationKeySchema } from '@teekirol/shared-types';

import type {
  CardReplacementConnector,
  CardReplacementConnectorGuarantees,
  CardReplacementExecuteContext,
  CardReplacementExecutionResult,
  CardReplacementLookupResult,
  CardReplacementReadResult,
} from './connector.js';
import { CARD_REPLACEMENT_FIXTURE } from './fixtures.js';
import type { CardReplacementFixture, CardReplacementFixtureScope } from './fixtures.js';
import {
  cardReplacementParametersDigest,
  diffCardReplacementParameters,
  parseCardReplacementParameters,
} from './parameters.js';
import {
  attachPreviousCardOutcome,
  cardReplacementMaterialEffects,
  composeCardReplacementQuote,
  formatMoney,
  isQuoteExpired,
  sameFee,
} from './quote.js';
import { CARD_REPLACEMENT_REASONS } from './types.js';
import type {
  AddressApprovalStatus,
  ApprovedAddressReference,
  CardStatus,
  CardReplacementExecuteRequest,
  CardReplacementQuote,
  CardReplacementReadModel,
  CardReplacementReadRequest,
  CardReplacementReason,
  CardReplacementReceipt,
  DeliveryEstimate,
  MaskedCardReference,
  PreviousCardOutcome,
} from './types.js';

/**
 * A scoped, in-memory issuer that serves the fixture in `fixtures.ts`.
 *
 * It exists so the concierge can be built and tested before a card issuer is selected. It
 * enforces the same things a real adapter must enforce — a company and case scope, an
 * account, an approved destination, a masked selection, the quote the customer confirmed
 * and the operation key — and it can be told to fail the way a real issuer fails.
 *
 * This fake is fixture evidence. It is not provider evidence: no card issuer has been
 * selected, so `guarantees` below is the fixture's own claim and must be re-established
 * against a provider sandbox before any release gate that mentions a real issuer.
 */

/** How the fake may fail a write. Queued per account, consumed in order. */
export type CardReplacementExecuteFault =
  /** The issuer refuses the order outright. Nothing is written. */
  | { readonly kind: 'issuer_rejection'; readonly code: string; readonly detail: string }
  /** The order is placed, then the response is lost. Lookup reports the order. */
  | { readonly kind: 'timeout_after_apply'; readonly detail?: string }
  /** The response is lost before the order exists. Lookup reports nothing. */
  | { readonly kind: 'timeout_before_apply'; readonly detail?: string }
  /** The connection drops. Treated as unknown, because dispatch may have happened. */
  | { readonly kind: 'transport_failure'; readonly detail?: string };

/** How the fake may fail a lookup. Queued per account. */
export type CardReplacementLookupFault = { readonly kind: 'lookup_unavailable'; readonly detail?: string };

/** One order the fake placed, kept so a test can prove at most one write happened. */
export interface RecordedCardReplacementOrder {
  readonly accountRef: string;
  readonly operationKey: string;
  readonly orderReference: string;
  readonly cardRef: string;
  readonly addressRef: string;
  readonly reason: CardReplacementReason;
  readonly fee: Money;
  readonly orderedAt: string;
  readonly receipt: CardReplacementReceipt;
}

export interface FixtureCardReplacementOptions {
  readonly fixture?: CardReplacementFixture;
  readonly connectorId?: string;
  /** The provider's claimed behaviour. Defaults to idempotent with lookup support. */
  readonly guarantees?: CardReplacementConnectorGuarantees;
  /** Clock used for `observedAt` and quote expiry; injectable for deterministic tests. */
  readonly clock?: () => string;
}

/**
 * The port plus scenario controls.
 *
 * The controls are test and acceptance-suite affordances: they stand in for an issuer
 * changing its fee, withdrawing an address, refusing an order or losing a response. A
 * production adapter has no equivalent methods.
 */
export interface FixtureCardReplacementConnector extends CardReplacementConnector {
  /** Replace the issuer's current fee for one reason, as an issuer re-pricing would. */
  setFee(accountRef: string, reason: CardReplacementReason, fee: Money): void;
  /** Withdraw or restore an approved destination. */
  setAddressStatus(accountRef: string, addressRef: string, status: AddressApprovalStatus): void;
  /** Change the issuer's state for one card, for example when a card is cancelled. */
  setCardStatus(accountRef: string, cardRef: string, status: CardStatus): void;
  setPreviousCardOutcome(accountRef: string, outcome: PreviousCardOutcome): void;
  /** Set or remove the delivery window the issuer reports. */
  setDeliveryEstimate(accountRef: string, estimate: DeliveryEstimate | null): void;
  enqueueExecuteFault(accountRef: string, fault: CardReplacementExecuteFault): void;
  enqueueLookupFault(accountRef: string, fault: CardReplacementLookupFault): void;
  /** Quotes issued so far, newest last. */
  quotes(accountRef?: string): readonly CardReplacementQuote[];
  /** Orders placed so far, oldest first. Two entries for one operation key is a double write. */
  orders(accountRef?: string): readonly RecordedCardReplacementOrder[];
}

interface ScopeState {
  readonly scope: CardReplacementFixtureScope;
  cards: MaskedCardReference[];
  feeByReason: Record<CardReplacementReason, Money>;
  addressStatus: Record<string, AddressApprovalStatus>;
  previousCardOutcome: PreviousCardOutcome;
  deliveryEstimate: DeliveryEstimate | null;
  readonly quotes: Map<string, CardReplacementQuote>;
  quoteSequence: number;
  readonly orders: RecordedCardReplacementOrder[];
  readonly orderByOperationKey: Map<string, RecordedCardReplacementOrder>;
  orderSequence: number;
  readonly executeFaults: CardReplacementExecuteFault[];
  readonly lookupFaults: CardReplacementLookupFault[];
}

const REJECTION_RETRYABLE = false;

function error(code: string, detail: string, retryable = false): ConnectorError {
  return { code, detail, retryable };
}

function addMinutes(timestamp: string, minutes: number): string {
  return new Date(Date.parse(timestamp) + minutes * 60_000).toISOString();
}

function cardIdentity(card: MaskedCardReference) {
  return { cardRef: card.cardRef, maskedPan: card.maskedPan, last4: card.last4 };
}

class FakeCardReplacementConnector implements FixtureCardReplacementConnector {
  readonly connectorId: string;

  readonly guarantees: CardReplacementConnectorGuarantees;

  private readonly states: ScopeState[];

  private readonly clock: () => string;

  constructor(options: FixtureCardReplacementOptions) {
    const fixture = options.fixture ?? CARD_REPLACEMENT_FIXTURE;
    this.connectorId = options.connectorId ?? fixture.connectorId;
    this.guarantees = options.guarantees ?? { idempotentWrite: true, lookupSupported: true };
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.states = fixture.scopes.map((scope) => ({
      scope,
      cards: scope.cards.map((card) => ({ ...card })),
      feeByReason: { ...scope.feeByReason },
      addressStatus: Object.fromEntries(scope.approvedAddresses.map((address) => [address.addressRef, address.status])),
      previousCardOutcome: scope.previousCardOutcome,
      deliveryEstimate: scope.deliveryEstimate,
      quotes: new Map<string, CardReplacementQuote>(),
      quoteSequence: 0,
      orders: [],
      orderByOperationKey: new Map<string, RecordedCardReplacementOrder>(),
      orderSequence: 0,
      executeFaults: [],
      lookupFaults: [],
    }));
  }

  async read(
    request: CardReplacementReadRequest,
    context: ConnectorContext,
  ): Promise<CardReplacementReadResult> {
    const observedAt = this.clock();
    const state = this.stateFor(context);
    if (!state) {
      return {
        status: 'failed',
        observedAt,
        error: error(
          'scope_not_authorised',
          'the request is not for a case and company this connector is scoped to',
        ),
      };
    }

    const secrets = findVerificationSecrets(request);
    if (secrets.length > 0) {
      return {
        status: 'failed',
        observedAt,
        error: error('secret_in_parameters', `verification secrets must not be sent (${secrets.join(', ')})`),
      };
    }

    const accountRef = (request as { accountRef?: unknown }).accountRef;
    if (typeof accountRef !== 'string' || accountRef !== state.scope.accountRef) {
      return {
        status: 'failed',
        observedAt,
        error: error(
          'account_not_authorised',
          `this case is authorised for account ${state.scope.accountRef} only`,
        ),
      };
    }

    const model: CardReplacementReadModel = {
      accountRef,
      cards: state.cards,
      approvedAddresses: this.addresses(state),
      quote: null,
    };

    const selection = request.selection;
    if (selection === undefined) {
      return { status: 'ok', data: model, observedAt };
    }
    if (!CARD_REPLACEMENT_REASONS.includes(selection.reason)) {
      return {
        status: 'failed',
        observedAt,
        error: error('invalid_request', `reason must be one of ${CARD_REPLACEMENT_REASONS.join(', ')}`),
      };
    }

    const card = state.cards.find((candidate) => candidate.cardRef === selection.cardRef);
    if (!card) {
      return {
        status: 'failed',
        observedAt,
        error: error('card_not_authorised', 'the selected card does not belong to this account'),
      };
    }
    if (card.status === 'cancelled') {
      return {
        status: 'failed',
        observedAt,
        error: error('card_not_replaceable', `the issuer reports card ending ${card.last4} as cancelled`),
      };
    }
    const address = this.addresses(state).find((candidate) => candidate.addressRef === selection.addressRef);
    if (!address || address.status !== 'approved') {
      return {
        status: 'failed',
        observedAt,
        error: error(
          'address_not_approved',
          `destination ${String(selection.addressRef)} is not an approved address for this account`,
        ),
      };
    }

    state.quoteSequence += 1;
    const quote = composeCardReplacementQuote({
      quoteId: `${state.scope.accountRef}-quote-${state.quoteSequence}`,
      accountRef,
      card,
      address,
      reason: selection.reason,
      fee: state.feeByReason[selection.reason],
      previousCard: attachPreviousCardOutcome(state.previousCardOutcome, card),
      deliveryEstimate: state.deliveryEstimate,
      observedAt,
      expiresAt: addMinutes(observedAt, state.scope.quoteValidityMinutes),
    });
    state.quotes.set(quote.quoteId, quote);

    return { status: 'ok', data: { ...model, quote }, observedAt };
  }

  async execute(
    request: CardReplacementExecuteRequest,
    context: CardReplacementExecuteContext,
  ): Promise<CardReplacementExecutionResult> {
    const observedAt = this.clock();
    const state = this.stateFor(context);
    if (!state) {
      return {
        status: 'rejected',
        observedAt,
        error: error(
          'scope_not_authorised',
          'the request is not for a case and company this connector is scoped to',
          REJECTION_RETRYABLE,
        ),
      };
    }
    const reject = (code: string, detail: string) => ({
      status: 'rejected' as const,
      observedAt,
      error: error(code, detail, REJECTION_RETRYABLE),
    });

    if (!operationKeySchema.safeParse(context.operationKey).success) {
      return reject('invalid_request', 'the operation key is not a valid idempotency key');
    }

    const secrets = findVerificationSecrets(request);
    if (secrets.length > 0) {
      return reject('secret_in_parameters', `verification secrets must not be sent (${secrets.join(', ')})`);
    }

    const parsed = parseCardReplacementParameters(
      (request as { parameters?: unknown }).parameters,
    );
    if (!parsed.ok) {
      return reject(
        parsed.code === 'unmasked_card_reference' ? 'unmasked_card_reference' : 'invalid_request',
        parsed.detail,
      );
    }
    const parameters = parsed.parameters;

    if (parameters.accountRef !== state.scope.accountRef) {
      return reject(
        'account_not_authorised',
        `this case is authorised for account ${state.scope.accountRef} only`,
      );
    }

    const digest = cardReplacementParametersDigest(parameters);
    if (digest !== request.parametersDigest) {
      return reject(
        'parameters_digest_mismatch',
        'the supplied digest does not match the parameters it is meant to bind',
      );
    }

    const quote = state.quotes.get(request.quoteId);
    if (!quote) {
      return reject('unknown_quote', `quote ${String(request.quoteId)} was not issued for this scope`);
    }
    const replay = state.orderByOperationKey.get(context.operationKey);
    if (replay && this.guarantees.idempotentWrite) {
      return {
        status: 'confirmed',
        observedAt,
        externalReference: replay.orderReference,
        data: { ...replay.receipt, replayed: true },
      };
    }

    if (isQuoteExpired(quote, observedAt)) {
      return reject('quote_expired', `quote ${quote.quoteId} expired at ${String(quote.expiresAt)}`);
    }

    const card = state.cards.find((candidate) => candidate.cardRef === parameters.cardRef);
    if (!card) {
      return reject('card_not_authorised', 'the selected card does not belong to this account');
    }
    if (card.maskedPan !== parameters.maskedPan) {
      return reject(
        'card_selection_mismatch',
        `the customer was shown ${parameters.maskedPan} but ${card.maskedPan} was selected`,
      );
    }
    if (card.status === 'cancelled') {
      return reject('card_not_replaceable', `the issuer reports card ending ${card.last4} as cancelled`);
    }
    const address = this.addresses(state).find((candidate) => candidate.addressRef === parameters.addressRef);
    if (!address || address.status !== 'approved') {
      return reject(
        'address_not_approved',
        `destination ${parameters.addressRef} is not an approved address for this account`,
      );
    }

    if (quote.parametersDigest !== request.parametersDigest) {
      return reject(
        'quote_parameters_mismatch',
        'the executed parameters differ from the parameters the quote was priced for',
      );
    }

    const currentFee = state.feeByReason[parameters.reason];
    const currentParameters = {
      ...quote.parameters,
      addressRef: address.addressRef,
      cardRef: card.cardRef,
      maskedPan: card.maskedPan,
      feeMinor: currentFee.amountMinor,
      currency: currentFee.currency,
    };
    const changed = diffCardReplacementParameters(currentParameters, parameters);
    if (changed.length > 0 || !sameFee(currentFee, quote.fee)) {
      return reject(
        'quote_superseded',
        `the issuer's offer changed since the quote (${changed.join(', ') || 'fee'}: quoted ${formatMoney(
          quote.fee,
        )}, now ${formatMoney(currentFee)})`,
      );
    }

    const currentMaterialEffects = cardReplacementMaterialEffects({
      fee: currentFee,
      card,
      address,
      previousCard: attachPreviousCardOutcome(state.previousCardOutcome, card),
    });
    if (currentMaterialEffects.join('\n') !== quote.materialEffects.join('\n')) {
      return reject(
        'quote_superseded',
        'the issuer changed what happens to the existing card or the destination since the quote',
      );
    }

    const fault = state.executeFaults.shift();
    if (fault && fault.kind === 'issuer_rejection') {
      return reject(fault.code, fault.detail);
    }
    if (fault && fault.kind === 'timeout_before_apply') {
      return {
        status: 'unknown',
        observedAt,
        reason: 'timeout',
        error: error(
          'gateway_timeout',
          fault.detail ?? 'the issuer did not respond before the deadline and no order was recorded',
        ),
      };
    }
    if (fault && fault.kind === 'transport_failure') {
      return {
        status: 'unknown',
        observedAt,
        reason: 'transport',
        error: error('transport_failure', fault.detail ?? 'the connection failed after dispatch'),
      };
    }

    const receipt = this.recordOrder(state, {
      operationKey: context.operationKey,
      card,
      address,
      parameters,
      orderedAt: observedAt,
      replayed: false,
    });

    if (fault && fault.kind === 'timeout_after_apply') {
      return {
        status: 'unknown',
        observedAt,
        reason: 'timeout',
        error: error(
          'gateway_timeout',
          fault.detail ?? 'the order was placed but the issuer did not return a response',
        ),
      };
    }

    return {
      status: 'confirmed',
      observedAt,
      externalReference: receipt.orderReference,
      data: receipt,
    };
  }

  async lookupByOperationKey(
    operationKey: string,
    context: ConnectorContext,
  ): Promise<CardReplacementLookupResult> {
    const observedAt = this.clock();
    const state = this.stateFor(context);
    const unavailable = (code: string, detail: string) => ({
      status: 'unavailable' as const,
      observedAt,
      error: error(code, detail),
    });

    if (!state) {
      return unavailable('scope_not_authorised', 'the request is not for a case and company this connector is scoped to');
    }
    if (!operationKeySchema.safeParse(operationKey).success) {
      return unavailable('invalid_request', 'the operation key is not a valid idempotency key');
    }
    if (!this.guarantees.lookupSupported) {
      return unavailable(
        'lookup_not_supported',
        'this provider cannot report the outcome of an operation key; leave the operation pending for review',
      );
    }

    const fault = state.lookupFaults.shift();
    if (fault) {
      return unavailable('lookup_unavailable', fault.detail ?? 'the issuer status endpoint is unavailable');
    }

    const order = state.orderByOperationKey.get(operationKey);
    if (!order) {
      return { status: 'not_found', observedAt };
    }
    return {
      status: 'found',
      observedAt,
      lookup: {
        found: true,
        operationKey,
        status: 'confirmed',
        externalReference: order.orderReference,
      },
    };
  }

  setFee(accountRef: string, reason: CardReplacementReason, fee: Money): void {
    this.stateForAccount(accountRef).feeByReason[reason] = fee;
  }

  setAddressStatus(accountRef: string, addressRef: string, status: AddressApprovalStatus): void {
    this.stateForAccount(accountRef).addressStatus[addressRef] = status;
  }

  setCardStatus(accountRef: string, cardRef: string, status: CardStatus): void {
    const state = this.stateForAccount(accountRef);
    const card = state.cards.find((candidate) => candidate.cardRef === cardRef);
    if (!card) {
      throw new Error(`the fixture has no card ${cardRef} for account ${accountRef}`);
    }
    state.cards = state.cards.map((candidate) => (candidate.cardRef === cardRef ? { ...candidate, status } : candidate));
  }

  setPreviousCardOutcome(accountRef: string, outcome: PreviousCardOutcome): void {
    this.stateForAccount(accountRef).previousCardOutcome = outcome;
  }

  setDeliveryEstimate(accountRef: string, estimate: DeliveryEstimate | null): void {
    this.stateForAccount(accountRef).deliveryEstimate = estimate;
  }

  enqueueExecuteFault(accountRef: string, fault: CardReplacementExecuteFault): void {
    this.stateForAccount(accountRef).executeFaults.push(fault);
  }

  enqueueLookupFault(accountRef: string, fault: CardReplacementLookupFault): void {
    this.stateForAccount(accountRef).lookupFaults.push(fault);
  }

  quotes(accountRef?: string): readonly CardReplacementQuote[] {
    const states = accountRef === undefined ? this.states : [this.stateForAccount(accountRef)];
    return states.flatMap((state) => [...state.quotes.values()]);
  }

  orders(accountRef?: string): readonly RecordedCardReplacementOrder[] {
    const states = accountRef === undefined ? this.states : [this.stateForAccount(accountRef)];
    return states.flatMap((state) => state.orders);
  }

  private recordOrder(
    state: ScopeState,
    input: {
      readonly operationKey: string;
      readonly card: MaskedCardReference;
      readonly address: ApprovedAddressReference;
      readonly parameters: CardReplacementExecuteRequest['parameters'];
      readonly orderedAt: string;
      readonly replayed: boolean;
    },
  ): CardReplacementReceipt {
    state.orderSequence += 1;
    const orderReference = `CR-${1000 + state.orderSequence}`;
    const receipt: CardReplacementReceipt = {
      orderReference,
      orderStatus: 'ordered',
      card: cardIdentity(input.card),
      deliveryAddressRef: input.address.addressRef,
      fee: { amountMinor: input.parameters.feeMinor, currency: input.parameters.currency },
      previousCard: attachPreviousCardOutcome(state.previousCardOutcome, input.card),
      deliveryEstimate: state.deliveryEstimate,
      orderedAt: input.orderedAt,
      replayed: input.replayed,
    };

    const order: RecordedCardReplacementOrder = {
      accountRef: state.scope.accountRef,
      operationKey: input.operationKey,
      orderReference,
      cardRef: input.card.cardRef,
      addressRef: input.address.addressRef,
      reason: input.parameters.reason,
      fee: receipt.fee,
      orderedAt: input.orderedAt,
      receipt,
    };
    state.orders.push(order);
    if (!state.orderByOperationKey.has(input.operationKey)) {
      state.orderByOperationKey.set(input.operationKey, order);
    }
    return receipt;
  }

  private addresses(state: ScopeState): readonly ApprovedAddressReference[] {
    return state.scope.approvedAddresses.map((address) => ({
      ...address,
      status: state.addressStatus[address.addressRef] ?? address.status,
    }));
  }

  private stateFor(context: ConnectorContext): ScopeState | undefined {
    return this.states.find(
      (state) => state.scope.companyId === context.companyId && state.scope.caseId === context.caseId,
    );
  }

  private stateForAccount(accountRef: string): ScopeState {
    const state = this.states.find((candidate) => candidate.scope.accountRef === accountRef);
    if (!state) {
      throw new Error(`the fixture has no scope for account ${accountRef}`);
    }
    return state;
  }
}

/** Build a fixture-backed card replacement connector. */
export function createFixtureCardReplacementConnector(
  options: FixtureCardReplacementOptions = {},
): FixtureCardReplacementConnector {
  return new FakeCardReplacementConnector(options);
}
