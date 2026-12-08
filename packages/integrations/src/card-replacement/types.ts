import type { Money } from '@teekirol/shared-types';

/**
 * Provider-neutral vocabulary for the `replace_card` workflow.
 *
 * Nothing in this module refers to a card issuer, a processor or a shipping carrier:
 * an adapter maps its own payloads onto these shapes and a coordinator (J) reads only
 * these shapes. The same vocabulary is what a customer confirms, so it is deliberately
 * narrow enough to be canonical-JSON encodable and digestible by
 * `parametersDigest` from `@teekirol/shared-types`.
 */

/** Why the customer needs a replacement. The issuer's fee can differ per reason. */
export type CardReplacementReason = 'lost' | 'stolen' | 'damaged' | 'expired';

export const CARD_REPLACEMENT_REASONS: readonly CardReplacementReason[] = [
  'lost',
  'stolen',
  'damaged',
  'expired',
];

/** Card state as the issuer reports it. `cancelled` cards cannot be replaced. */
export type CardStatus = 'active' | 'blocked' | 'cancelled' | 'expired';

export type CardBrand = 'visa' | 'mastercard' | 'amex' | 'other';

/**
 * A card identified only by its mask. The full number, CVV and track data never enter a
 * case, a trace or a connector payload: `MASKED_PAN_PATTERN` in `parameters.ts` rejects
 * anything that carries a full number.
 */
export interface MaskedCardIdentity {
  readonly cardRef: string;
  /** Display mask, for example `•••• •••• •••• 4242`. */
  readonly maskedPan: string;
  readonly last4: string;
}

/** One card the customer may choose to replace. */
export interface MaskedCardReference extends MaskedCardIdentity {
  readonly brand: CardBrand;
  readonly expiryMonth: number;
  readonly expiryYear: number;
  readonly status: CardStatus;
}

export type AddressApprovalStatus = 'approved' | 'requires_verification' | 'removed';

/**
 * An approved delivery destination, addressed by reference.
 *
 * The concierge confirms *which* address was approved; it never composes or reads back a
 * free-text street address, and the connector accepts only a destination the issuer has
 * already approved for this account.
 */
export interface ApprovedAddressReference {
  readonly addressRef: string;
  /** Short, non-identifying label the customer recognises, for example `Home address`. */
  readonly label: string;
  readonly countryCode: string;
  readonly status: AddressApprovalStatus;
}

/** What the issuer reports about the existing card when the replacement is ordered. */
export type PreviousCardConfirmedStatus =
  | 'blocked_on_issue'
  | 'cancelled_on_issue'
  | 'active_until_activation';

/**
 * What the issuer reports about the existing card, before it is attached to a selection.
 * `confirmed: false` means the issuer did not say, which is reported to the customer as
 * unknown rather than guessed.
 */
export type PreviousCardOutcome =
  | {
      readonly confirmed: true;
      readonly confirmedStatus: PreviousCardConfirmedStatus;
      /** The issuer's own wording, shortened to fit a customer explanation. */
      readonly summary: string;
    }
  | {
      readonly confirmed: false;
      readonly reason: 'issuer_did_not_report';
    };

/** The outcome above, attached to the card it describes. */
export type PreviousCardDisposition = PreviousCardOutcome & { readonly card: MaskedCardIdentity };

/**
 * A delivery window the issuer actually provided. `null` is used everywhere instead of a
 * missing field so a coordinator has to handle "no estimate" explicitly; nothing in this
 * package derives an estimate from a method or a fee.
 */
export interface DeliveryEstimate {
  /** ISO 8601 calendar date, `YYYY-MM-DD`. */
  readonly earliestDate: string;
  readonly latestDate: string;
}

/**
 * The confirmed parameters of one card replacement.
 *
 * These are the proposal parameters the customer confirms: the masked card selection, the
 * approved destination reference, the reason, and the exact fee. `parametersDigest` over
 * this object is what binds the quote, the confirmation, the policy decision, the approval
 * and the operation together.
 */
export interface CardReplacementParameters {
  readonly accountRef: string;
  readonly cardRef: string;
  readonly maskedPan: string;
  readonly addressRef: string;
  readonly reason: CardReplacementReason;
  readonly feeMinor: number;
  readonly currency: string;
}

/** What the customer selects, before the fee and the mask are attached. */
export interface CardReplacementSelection {
  readonly cardRef: string;
  readonly addressRef: string;
  readonly reason: CardReplacementReason;
}

/**
 * A priced, explained offer bound to exact parameters.
 *
 * `parametersDigest` is `parametersDigest(parameters)`. The fee, the effects and the
 * previous-card wording belong to the quote: if any of them changes, the digest or the
 * quote identity changes and the execution is refused rather than submitted under a stale
 * authorisation.
 */
export interface CardReplacementQuote {
  readonly quoteId: string;
  readonly parameters: CardReplacementParameters;
  readonly parametersDigest: string;
  readonly fee: Money;
  /** Material effects explained to the customer before they confirm. Never empty. */
  readonly effects: readonly string[];
  /**
   * The subset of `effects` the issuer's answer is bound to: the fee, what happens to the
   * existing card, and the approved destination. A change to any of them between quote and
   * execution is refused; the delivery line is informational and is re-read instead.
   */
  readonly materialEffects: readonly string[];
  readonly previousCard: PreviousCardDisposition;
  readonly deliveryEstimate: DeliveryEstimate | null;
  readonly observedAt: string;
  /** Quote validity supplied by the issuer, or `null` when the issuer states none. */
  readonly expiresAt: string | null;
}

/** Scoped read of the cards and approved destinations for one account. */
export interface CardReplacementReadRequest {
  readonly accountRef: string;
  /** When present and valid, the response carries a priced quote for this selection. */
  readonly selection?: CardReplacementSelection;
}

export interface CardReplacementReadModel {
  readonly accountRef: string;
  /** Every card the customer may choose, masks only. */
  readonly cards: readonly MaskedCardReference[];
  readonly approvedAddresses: readonly ApprovedAddressReference[];
  /** `null` when the request carried no complete selection. */
  readonly quote: CardReplacementQuote | null;
}

/** The approved write, carrying the quote it was priced from. */
export interface CardReplacementExecuteRequest {
  readonly quoteId: string;
  readonly parameters: CardReplacementParameters;
  /** The coordinator's digest of `parameters`; must equal the quote's digest. */
  readonly parametersDigest: string;
}

export type CardReplacementOrderStatus = 'ordered' | 'in_production' | 'shipped';

/**
 * What the issuer confirmed about the replacement order.
 *
 * The coordinator reports this, or reports that the outcome is still pending — never a
 * status, an estimate or a previous-card outcome that the issuer did not provide.
 */
export interface CardReplacementReceipt {
  /** The issuer's order reference; the same value is `externalReference` on the result. */
  readonly orderReference: string;
  readonly orderStatus: CardReplacementOrderStatus;
  readonly card: MaskedCardIdentity;
  readonly deliveryAddressRef: string;
  readonly fee: Money;
  readonly previousCard: PreviousCardDisposition;
  readonly deliveryEstimate: DeliveryEstimate | null;
  readonly orderedAt: string;
  /**
   * True when the connector recognised a repeat of the same operation key and returned the
   * original order instead of placing a second one. Best effort: a provider that cannot
   * report this simply omits the signal, and the absence of a second order is proven by
   * lookup instead.
   */
  readonly replayed: boolean;
}
