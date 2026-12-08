import type { Money } from '@teekirol/shared-types';

import { cardReplacementParametersDigest } from './parameters.js';
import type {
  ApprovedAddressReference,
  CardReplacementParameters,
  CardReplacementQuote,
  CardReplacementReason,
  DeliveryEstimate,
  MaskedCardReference,
  PreviousCardDisposition,
  PreviousCardOutcome,
} from './types.js';

/**
 * Turning provider facts into the offer a customer confirms.
 *
 * The composition lives here, not in the adapter, so every issuer adapter prices and
 * words an offer the same way: the fee is copied from the source, the delivery estimate is
 * copied or reported as absent, and the previous-card outcome keeps the issuer's own
 * confirmed wording. There is no fallback estimate and no default previous-card status.
 */

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

/** `AUD 12.00` — two decimal minor units, the only money shape the contracts carry. */
export function formatMoney(money: Money): string {
  const sign = money.amountMinor < 0 ? '-' : '';
  const units = Math.abs(money.amountMinor);
  return `${sign}${money.currency} ${Math.floor(units / 100)}.${String(units % 100).padStart(2, '0')}`;
}

/** `2026-03-09` → `9 March 2026`, without a timezone conversion of a calendar date. */
export function formatCalendarDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return value;
  const [, year, month, day] = match;
  const name = MONTH_NAMES[Number(month) - 1];
  if (!name) return value;
  return `${Number(day)} ${name} ${year}`;
}

export function sameFee(left: Money, right: Money): boolean {
  return left.amountMinor === right.amountMinor && left.currency === right.currency;
}

/** The facts an adapter must supply to price and explain one replacement. */
export interface CardReplacementQuoteSource {
  readonly quoteId: string;
  readonly accountRef: string;
  readonly card: MaskedCardReference;
  readonly address: ApprovedAddressReference;
  readonly reason: CardReplacementReason;
  readonly fee: Money;
  readonly previousCard: PreviousCardDisposition;
  readonly deliveryEstimate: DeliveryEstimate | null;
  readonly observedAt: string;
  readonly expiresAt: string | null;
}

/** The parameters a customer confirms for this source, before any digest is applied. */
export function cardReplacementParametersFor(source: CardReplacementQuoteSource): CardReplacementParameters {
  return {
    accountRef: source.accountRef,
    addressRef: source.address.addressRef,
    cardRef: source.card.cardRef,
    currency: source.fee.currency,
    feeMinor: source.fee.amountMinor,
    maskedPan: source.card.maskedPan,
    reason: source.reason,
  };
}

function previousCardOutcomeWording(disposition: PreviousCardDisposition): string {
  if (!disposition.confirmed) {
    return 'in an unconfirmed state';
  }
  switch (disposition.confirmedStatus) {
    case 'blocked_on_issue':
      return 'blocked as soon as the replacement is ordered';
    case 'cancelled_on_issue':
      return 'cancelled as soon as the replacement is ordered';
    case 'active_until_activation':
      return 'usable until you activate the replacement';
  }
  return 'in a state the issuer did not name';
}

/**
 * The material effects read to the customer before they confirm: the fee, the issuer's
 * answer about the existing card, and the approved destination.
 *
 * Every line is derived from a provider fact. The fee line is present even when the fee is
 * zero, the destination is the approved reference's label, and the previous-card line says
 * the issuer did not confirm rather than inventing an outcome. These three lines are what
 * the quote is bound to; a change to any of them invalidates it.
 */
export function cardReplacementMaterialEffects(source: {
  readonly fee: Money;
  readonly card: MaskedCardReference;
  readonly address: ApprovedAddressReference;
  readonly previousCard: PreviousCardDisposition;
}): readonly string[] {
  return [
    source.fee.amountMinor === 0
      ? 'No replacement fee applies.'
      : `A replacement fee of ${formatMoney(source.fee)} applies.`,
    source.previousCard.confirmed
      ? `The issuer reports that card ending ${source.card.last4} is ${previousCardOutcomeWording(
          source.previousCard,
        )}.`
      : `The issuer has not confirmed what happens to card ending ${source.card.last4}.`,
    `The replacement is sent to your approved destination: ${source.address.label} (${source.address.countryCode}).`,
  ];
}

/**
 * The delivery line. It is informational: an issuer may move a window without the customer
 * having to confirm again, so the execution re-reads it and reports the current answer.
 */
export function cardReplacementEstimateEffect(estimate: DeliveryEstimate | null): string {
  return estimate === null
    ? 'The issuer has not given a delivery estimate.'
    : `Estimated delivery between ${formatCalendarDate(estimate.earliestDate)} and ${formatCalendarDate(
        estimate.latestDate,
      )}.`;
}

/** Material effects plus the delivery line: everything read out before confirmation. */
export function cardReplacementEffects(source: {
  readonly fee: Money;
  readonly card: MaskedCardReference;
  readonly address: ApprovedAddressReference;
  readonly previousCard: PreviousCardDisposition;
  readonly deliveryEstimate: DeliveryEstimate | null;
}): readonly string[] {
  return [...cardReplacementMaterialEffects(source), cardReplacementEstimateEffect(source.deliveryEstimate)];
}

/** The outcome above, attached to the mask of the card it describes. */
export function attachPreviousCardOutcome(
  outcome: PreviousCardOutcome,
  card: MaskedCardReference,
): PreviousCardDisposition {
  return { ...outcome, card: { cardRef: card.cardRef, maskedPan: card.maskedPan, last4: card.last4 } };
}

/** Build the quote and its parameter digest from provider facts. */
export function composeCardReplacementQuote(source: CardReplacementQuoteSource): CardReplacementQuote {
  const parameters = cardReplacementParametersFor(source);
  const materialEffects = cardReplacementMaterialEffects(source);

  return {
    quoteId: source.quoteId,
    parameters,
    parametersDigest: cardReplacementParametersDigest(parameters),
    fee: source.fee,
    effects: [...materialEffects, cardReplacementEstimateEffect(source.deliveryEstimate)],
    materialEffects,
    previousCard: source.previousCard,
    deliveryEstimate: source.deliveryEstimate,
    observedAt: source.observedAt,
    expiresAt: source.expiresAt,
  };
}

/** True when the quote carries a validity the current time has passed. */
export function isQuoteExpired(quote: Pick<CardReplacementQuote, 'expiresAt'>, now: string): boolean {
  if (quote.expiresAt === null) return false;
  return Date.parse(quote.expiresAt) <= Date.parse(now);
}
