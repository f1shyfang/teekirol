import type { Money } from '@teekirol/shared-types';

import type {
  ApprovedAddressReference,
  CardReplacementReason,
  CardReplacementSelection,
  DeliveryEstimate,
  MaskedCardReference,
  PreviousCardOutcome,
} from './types.js';

/**
 * A concrete card replacement scenario.
 *
 * This is fixture data, not provider evidence: no card issuer has been selected for the
 * pilot, so every card, address and fee below is invented for the concierge tests. The
 * shape is what an adapter must produce from a real issuer's sandbox once one is chosen,
 * and `fixture-fake.ts` serves it through the same port a real adapter implements.
 */

export interface CardReplacementFixtureScope {
  /** Company and case this scope is authorised for; a request outside it is refused. */
  readonly companyId: string;
  readonly caseId: string;
  /** The issuer's account reference the case is authorised to replace cards for. */
  readonly accountRef: string;
  readonly cards: readonly MaskedCardReference[];
  readonly approvedAddresses: readonly ApprovedAddressReference[];
  /** The issuer's current fee per replacement reason. */
  readonly feeByReason: Readonly<Record<CardReplacementReason, Money>>;
  /** What the issuer reports about the card being replaced. */
  readonly previousCardOutcome: PreviousCardOutcome;
  /** The issuer's delivery window, or `null` when it gives none. */
  readonly deliveryEstimate: DeliveryEstimate | null;
  /** How long a quote stays executable. */
  readonly quoteValidityMinutes: number;
}

export interface CardReplacementFixture {
  readonly contractVersion: string;
  readonly fixtureId: string;
  readonly connectorId: string;
  readonly description: string;
  readonly evidence: 'fixture_only';
  readonly scopes: readonly CardReplacementFixtureScope[];
}

/** Cardholder A: two active cards, one cancelled card, one removed destination. */
const cardholderAScope: CardReplacementFixtureScope = {
  companyId: '4f3d2c1b-0a99-4b88-8776-655443322110',
  caseId: '9c1d2e3f-4051-4a6b-8c0d-1e2f3a4b5c6d',
  accountRef: 'acct_fx_a_1001',
  cards: [
    {
      cardRef: 'card_fx_a_4242',
      maskedPan: '•••• •••• •••• 4242',
      last4: '4242',
      brand: 'visa',
      expiryMonth: 8,
      expiryYear: 2028,
      status: 'active',
    },
    {
      cardRef: 'card_fx_a_1881',
      maskedPan: '•••• •••• •••• 1881',
      last4: '1881',
      brand: 'mastercard',
      expiryMonth: 2,
      expiryYear: 2027,
      status: 'active',
    },
    {
      cardRef: 'card_fx_a_7003',
      maskedPan: '•••• •••• •••• 7003',
      last4: '7003',
      brand: 'visa',
      expiryMonth: 11,
      expiryYear: 2026,
      status: 'cancelled',
    },
  ],
  approvedAddresses: [
    {
      addressRef: 'addr_fx_a_home',
      label: 'Home address',
      countryCode: 'AU',
      status: 'approved',
    },
    {
      addressRef: 'addr_fx_a_work',
      label: 'Work address',
      countryCode: 'AU',
      status: 'removed',
    },
  ],
  feeByReason: {
    lost: { amountMinor: 1200, currency: 'AUD' },
    stolen: { amountMinor: 0, currency: 'AUD' },
    damaged: { amountMinor: 1200, currency: 'AUD' },
    expired: { amountMinor: 0, currency: 'AUD' },
  },
  previousCardOutcome: {
    confirmed: true,
    confirmedStatus: 'blocked_on_issue',
    summary: 'The existing card is blocked as soon as the replacement order is placed.',
  },
  deliveryEstimate: { earliestDate: '2026-03-09', latestDate: '2026-03-12' },
  quoteValidityMinutes: 15,
};

/**
 * Cardholder B in another company: one card, used to prove that a case in one company
 * cannot read or replace another company's card.
 */
const cardholderBScope: CardReplacementFixtureScope = {
  companyId: '0b5c6d7e-8f90-4a1b-9c2d-3e4f5a6b7c8d',
  caseId: '1c6d7e8f-9012-4b3c-8d4e-5f6a7b8c9d0e',
  accountRef: 'acct_fx_b_2002',
  cards: [
    {
      cardRef: 'card_fx_b_9911',
      maskedPan: '•••• •••• •••• 9911',
      last4: '9911',
      brand: 'amex',
      expiryMonth: 4,
      expiryYear: 2029,
      status: 'active',
    },
  ],
  approvedAddresses: [
    {
      addressRef: 'addr_fx_b_home',
      label: 'Home address',
      countryCode: 'AU',
      status: 'approved',
    },
  ],
  feeByReason: {
    lost: { amountMinor: 2500, currency: 'AUD' },
    stolen: { amountMinor: 2500, currency: 'AUD' },
    damaged: { amountMinor: 2500, currency: 'AUD' },
    expired: { amountMinor: 2500, currency: 'AUD' },
  },
  previousCardOutcome: {
    confirmed: false,
    reason: 'issuer_did_not_report',
  },
  deliveryEstimate: null,
  quoteValidityMinutes: 15,
};

export const CARD_REPLACEMENT_FIXTURE: CardReplacementFixture = {
  contractVersion: '1.0',
  fixtureId: 'card-replacement.fixture.v1',
  connectorId: 'card-issuer-fixture',
  description:
    'Two cardholders in separate companies. Cardholder A has two active cards, a cancelled card, an approved and a removed destination, a per-reason fee and a delivery estimate; cardholder B has no delivery estimate and no issuer-confirmed previous-card outcome.',
  evidence: 'fixture_only',
  scopes: [cardholderAScope, cardholderBScope],
};

/** The scenario most tests use: cardholder A, the lost-card fee, the approved home address. */
export const CARD_REPLACEMENT_FIXTURE_SELECTION: CardReplacementSelection & { readonly accountRef: string } = {
  accountRef: cardholderAScope.accountRef,
  cardRef: 'card_fx_a_4242',
  addressRef: 'addr_fx_a_home',
  reason: 'lost',
};

/**
 * The digest of `CARD_REPLACEMENT_FIXTURE_SELECTION` priced at the fixture fee.
 *
 * Pinned because the mask is non-ASCII: this value was produced both by `parametersDigest`
 * in `@teekirol/shared-types` and by `parameters_digest` in `tools/contracts.py`, so a
 * change to either canonical encoder shows up as a failing test instead of a digest that
 * silently stops matching between the TypeScript services and the Python AI service.
 */
export const CARD_REPLACEMENT_FIXTURE_QUOTE_DIGEST =
  'sha256:ae09862e975d3dba5961e589c6dbe9375943b9914896a3d7ac208ab8107ec0fb';
