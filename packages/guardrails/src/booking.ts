import {
  CODE_CEILINGS,
  type ActionKind,
  type AuthoritativeQuote,
  type GuardQuoteBinding,
  type GuardReasonCode,
  type GuardRuleUnit,
} from '@teekirol/shared-types';

import { checkMinorUnits } from './limits.js';

/**
 * The booking mutation gate.
 *
 * A `booking.update` change fee is bounded by an immutable code ceiling (AUD 50.00 per
 * change, inclusive) and by the authoritative quote bound to the proposal. The gate accepts
 * only an integer number of minor units from zero through the effective ceiling, in exactly
 * the ceiling's currency. It never coerces a string, rounds a fraction, converts a currency,
 * nets two amounts together or aggregates changes.
 *
 * A tenant limit of zero is a real ceiling, not "unset": it refuses every non-zero fee. A
 * negative, fractional or non-finite tenant limit is malformed configuration, which blocks
 * instead of silently relaxing the effective ceiling back to the code maximum.
 *
 * `checkedRules` lists only the rules this evaluation actually reached, so evidence never
 * claims a comparison that a short-circuit skipped.
 *
 * The tenant's business limit still applies through the existing policy rules; this gate
 * only adds the platform maximum, so an excessive business limit cannot relax it. Business
 * approvals and refusals remain the policy engine's decision.
 */

export const BOOKING_ACTION: ActionKind = 'booking.update';

export interface BookingProposalShape {
  readonly companyId: string;
  readonly caseId: string;
  readonly proposalId: string;
  readonly action: ActionKind;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly parametersDigest: string;
}

export interface BookingGuardInput {
  readonly proposal: BookingProposalShape;
  readonly quote: AuthoritativeQuote | null;
  /** The tenant's business limit, when one is configured. The code ceiling always wins. */
  readonly tenantLimitMinor?: number;
  readonly now: string;
}

export interface BookingGuardResult {
  readonly outcome: 'allow' | 'block';
  readonly reasonCodes: readonly GuardReasonCode[];
  readonly winningRule: GuardReasonCode;
  readonly checkedRules: readonly GuardReasonCode[];
  readonly ruleUnit?: GuardRuleUnit;
  /** Restricted record to persist with the admitted decision. Absent on block. */
  readonly binding?: GuardQuoteBinding;
}

function readSlot(value: unknown): { date: string; startTime: string } | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.date !== 'string' || typeof record.startTime !== 'string') return null;
  return { date: record.date, startTime: record.startTime };
}

/** A parsed instant, or `null` when the value is not a finite timestamp. */
function instant(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export type BookingCeilingResolution =
  | { readonly kind: 'ok'; readonly ceiling: number }
  | { readonly kind: 'invalid' };

/**
 * Resolve the effective booking ceiling.
 *
 * Absent means the code maximum. Zero is a valid tenant ceiling. Anything that is not a
 * non-negative integer is malformed configuration and must block rather than fall back to a
 * more permissive value.
 */
export function resolveBookingCeiling(tenantLimitMinor?: number): BookingCeilingResolution {
  const code = CODE_CEILINGS.bookingChangeFeeMinor;
  if (tenantLimitMinor === undefined) return { kind: 'ok', ceiling: code };
  if (!Number.isInteger(tenantLimitMinor) || tenantLimitMinor < 0) return { kind: 'invalid' };
  return { kind: 'ok', ceiling: Math.min(tenantLimitMinor, code) };
}

/**
 * The lenient form kept for callers that only need the number. An invalid tenant limit
 * resolves to the code maximum here; every gate uses `resolveBookingCeiling` so a malformed
 * value blocks instead of loosening.
 */
export function effectiveBookingCeiling(tenantLimitMinor?: number): number {
  const resolved = resolveBookingCeiling(tenantLimitMinor);
  return resolved.kind === 'ok' ? resolved.ceiling : CODE_CEILINGS.bookingChangeFeeMinor;
}

export function evaluateBookingChange(input: BookingGuardInput): BookingGuardResult {
  const { proposal, quote, now } = input;
  const checked: GuardReasonCode[] = [];

  const fail = (
    reason: GuardReasonCode,
    ruleUnit?: GuardRuleUnit,
    extra: readonly GuardReasonCode[] = [],
  ): BookingGuardResult => ({
    outcome: 'block',
    reasonCodes: [...new Set([reason, ...extra])],
    winningRule: reason,
    checkedRules: [...new Set(checked)],
    ...(ruleUnit === undefined ? {} : { ruleUnit }),
  });

  checked.push('action_not_supported');
  if (proposal.action !== BOOKING_ACTION) return fail('action_not_supported');

  checked.push('fee_not_integer', 'fee_negative');
  const fee = proposal.parameters.feeMinor;
  if (typeof fee !== 'number' || !Number.isInteger(fee)) return fail('fee_not_integer');
  if (fee < 0) return fail('fee_negative');

  checked.push('currency_not_supported');
  if (proposal.parameters.currency !== CODE_CEILINGS.bookingCurrency) {
    return fail('currency_not_supported');
  }

  checked.push('quote_missing');
  if (quote === null) return fail('quote_missing');

  checked.push('quote_not_authoritative');
  if (quote.companyId !== proposal.companyId) return fail('quote_not_authoritative');
  if (quote.fee.currency !== CODE_CEILINGS.bookingCurrency) return fail('currency_not_supported');

  checked.push('quote_booking_mismatch');
  const parametersBookingId = proposal.parameters.bookingId;
  if (typeof parametersBookingId !== 'string' || parametersBookingId !== quote.bookingId) {
    return fail('quote_booking_mismatch');
  }

  checked.push('quote_slot_mismatch');
  const targetSlot = readSlot(proposal.parameters.toSlot);
  if (
    targetSlot === null ||
    targetSlot.date !== quote.toSlot.date ||
    targetSlot.startTime !== quote.toSlot.startTime
  ) {
    return fail('quote_slot_mismatch');
  }

  checked.push('quote_unavailable');
  if (!quote.available || !quote.changeable) return fail('quote_unavailable');

  checked.push('quote_expired');
  const nowInstant = instant(now);
  const expiryInstant = instant(quote.expiresAt);
  // A clock or expiry that is not a finite instant cannot establish validity, so the quote is
  // treated as expired rather than as "not yet expired".
  if (nowInstant === null || expiryInstant === null || nowInstant >= expiryInstant) {
    return fail('quote_expired');
  }

  checked.push('quote_fee_mismatch');
  if (!Number.isInteger(quote.fee.amountMinor) || quote.fee.amountMinor < 0) {
    return fail('fee_not_integer');
  }
  // Exact equality: no coercion, rounding, conversion, netting or aggregation.
  if (quote.fee.amountMinor !== fee) return fail('quote_fee_mismatch');

  checked.push('fee_above_ceiling');
  const ceiling = resolveBookingCeiling(input.tenantLimitMinor);
  if (ceiling.kind === 'invalid') return fail('guard_settings_unavailable');
  const check = checkMinorUnits(fee, ceiling.ceiling);
  if (!check.allowed) return fail('fee_above_ceiling', check.unit);

  checked.push('allowed');
  return {
    outcome: 'allow',
    reasonCodes: ['allowed'],
    winningRule: 'allowed',
    checkedRules: [...new Set(checked)],
    ruleUnit: check.unit,
    binding: {
      companyId: proposal.companyId,
      proposalId: proposal.proposalId,
      parametersDigest: proposal.parametersDigest,
      bookingId: quote.bookingId,
      quoteId: quote.quoteId,
      ...(quote.serviceId === undefined ? {} : { serviceId: quote.serviceId }),
      fromSlot: quote.fromSlot,
      toSlot: quote.toSlot,
      feeMinor: fee,
      currency: quote.fee.currency,
      bookingRevision: quote.bookingRevision,
      availabilityRevision: quote.availabilityRevision,
      issuedAt: quote.issuedAt,
      expiresAt: quote.expiresAt,
      recordedAt: now,
    },
  };
}

/**
 * Validate the restricted binding alone at a claim.
 *
 * The durable binding was recorded with the admitted evaluation. Re-checking it against the
 * exact proposal, the current ceiling and the clock catches a changed proposal, a relaxed
 * business limit and a stale binding — including a binding that is at its expiry instant, or
 * one whose timestamps cannot be parsed — without a provider read inside the claim
 * transaction. A fresh provider quote at claim is an adapter-pass addition.
 */
export function checkStoredQuoteBinding(input: {
  readonly binding: GuardQuoteBinding | null;
  readonly proposal: BookingProposalShape;
  readonly now: string;
  readonly tenantLimitMinor?: number;
}): GuardReasonCode | null {
  const { binding, proposal, now } = input;
  if (binding === null) return 'quote_missing';
  if (binding.companyId !== proposal.companyId || binding.proposalId !== proposal.proposalId) {
    return 'quote_not_authoritative';
  }
  if (binding.parametersDigest !== proposal.parametersDigest) return 'quote_not_authoritative';
  if (proposal.action !== BOOKING_ACTION) return 'action_not_supported';
  if (proposal.parameters.currency !== CODE_CEILINGS.bookingCurrency) return 'currency_not_supported';
  const fee = proposal.parameters.feeMinor;
  if (typeof fee !== 'number' || !Number.isInteger(fee)) return 'fee_not_integer';
  if (fee < 0) return 'fee_negative';
  if (binding.feeMinor !== fee) return 'quote_fee_mismatch';
  if (binding.currency !== CODE_CEILINGS.bookingCurrency) return 'currency_not_supported';
  const parametersBookingId = proposal.parameters.bookingId;
  if (typeof parametersBookingId !== 'string' || parametersBookingId !== binding.bookingId) {
    return 'quote_booking_mismatch';
  }
  const targetSlot = readSlot(proposal.parameters.toSlot);
  if (
    targetSlot === null ||
    targetSlot.date !== binding.toSlot.date ||
    targetSlot.startTime !== binding.toSlot.startTime
  ) {
    return 'quote_slot_mismatch';
  }
  const nowInstant = instant(now);
  const expiryInstant = instant(binding.expiresAt);
  if (nowInstant === null || expiryInstant === null || nowInstant >= expiryInstant) {
    return 'quote_expired';
  }
  const ceiling = resolveBookingCeiling(input.tenantLimitMinor);
  if (ceiling.kind === 'invalid') return 'guard_settings_unavailable';
  if (!checkMinorUnits(binding.feeMinor, ceiling.ceiling).allowed) return 'fee_above_ceiling';
  return null;
}

/**
 * Compare a stored binding with a proposal and a freshly read quote at a claim.
 *
 * This is the dispatch-time half of the same rule: a changed fee, slot, booking revision,
 * availability revision or digest invalidates the earlier confirmation without writing
 * anything. Returns the reason to block, or `null` when the binding still holds.
 *
 * The quote id is deliberately *not* compared. A provider may issue a fresh id for the same
 * unchanged terms within the validity window, so the id alone is not a change of meaning; the
 * terms, the current slot and both revisions are. The condition written at the provider uses
 * the id from this fresh read, which is the one that is valid at write time.
 */
export function checkQuoteBinding(input: {
  readonly binding: GuardQuoteBinding | null;
  readonly proposal: BookingProposalShape;
  readonly quote: AuthoritativeQuote | null;
  readonly now: string;
  readonly tenantLimitMinor?: number;
}): GuardReasonCode | null {
  const { binding, proposal, quote, now } = input;
  if (binding === null) return 'quote_missing';
  if (binding.companyId !== proposal.companyId || binding.proposalId !== proposal.proposalId) {
    return 'quote_not_authoritative';
  }
  if (binding.parametersDigest !== proposal.parametersDigest) return 'quote_not_authoritative';
  const parametersFee = proposal.parameters.feeMinor;
  if (typeof parametersFee !== 'number' || !Number.isInteger(parametersFee)) return 'fee_not_integer';
  if (parametersFee !== binding.feeMinor) return 'quote_fee_mismatch';
  if (binding.currency !== CODE_CEILINGS.bookingCurrency) return 'currency_not_supported';

  const ceiling = resolveBookingCeiling(input.tenantLimitMinor);
  if (ceiling.kind === 'invalid') return 'guard_settings_unavailable';
  if (!checkMinorUnits(binding.feeMinor, ceiling.ceiling).allowed) return 'fee_above_ceiling';

  if (quote === null) return 'quote_missing';
  if (quote.companyId !== proposal.companyId) return 'quote_not_authoritative';
  const nowInstant = instant(now);
  const quoteExpiry = instant(quote.expiresAt);
  if (nowInstant === null || quoteExpiry === null || nowInstant >= quoteExpiry) return 'quote_expired';
  if (!quote.available || !quote.changeable) return 'quote_unavailable';
  if (quote.bookingId !== binding.bookingId) return 'quote_not_authoritative';
  if (
    quote.fromSlot.date !== binding.fromSlot.date ||
    quote.fromSlot.startTime !== binding.fromSlot.startTime
  ) {
    // The booking is no longer on the slot the quote was computed from.
    return 'quote_slot_mismatch';
  }
  if (quote.bookingRevision !== binding.bookingRevision) return 'quote_not_authoritative';
  if (quote.availabilityRevision !== binding.availabilityRevision) return 'quote_not_authoritative';
  if (quote.toSlot.date !== binding.toSlot.date || quote.toSlot.startTime !== binding.toSlot.startTime) {
    return 'quote_slot_mismatch';
  }
  if (quote.fee.amountMinor !== binding.feeMinor || quote.fee.currency !== binding.currency) {
    return 'quote_fee_mismatch';
  }
  return null;
}

/**
 * The freshness conditions the provider re-checks atomically with the write.
 *
 * They are not part of what the customer confirmed and are not hashed; they are the equivalent
 * of an `If-Match` header. The quote id comes from the fresh read, so the write is bound to a
 * quote that is valid now, while the terms it protects are the ones the customer confirmed.
 */
export function quoteBindingConditions(quote: AuthoritativeQuote): {
  readonly quoteId: string;
  readonly bookingRevision: number;
  readonly availabilityRevision: number;
} {
  return {
    quoteId: quote.quoteId,
    bookingRevision: quote.bookingRevision,
    availabilityRevision: quote.availabilityRevision,
  };
}
