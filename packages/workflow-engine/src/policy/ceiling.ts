import { CODE_CEILINGS, type ActionProposal } from '@teekirol/shared-types';

/**
 * The absolute platform ceiling for one booking change fee.
 *
 * This is code, not tenant configuration: a company policy may tighten it, and no policy,
 * approval or standing authorization can raise it. It is checked in two independent places —
 * when a proposal is evaluated and again when a dispatch or reclaim is about to write — so a
 * build with no guard port injected still cannot issue an effect above the ceiling.
 *
 * The raw parameter is compared without coercion. A missing, fractional, negative, non-AUD or
 * otherwise unreadable fee is refused rather than read as zero, because "unknown" must never
 * look cheaper than it is.
 */
export function bookingChangeCeilingViolation(proposal: ActionProposal): string | null {
  if (proposal.action !== 'booking.update') return null;
  const parameters = proposal.parameters as Record<string, unknown>;
  const fee = parameters.feeMinor;
  const currency = parameters.currency;
  if (typeof fee !== 'number' || !Number.isInteger(fee)) {
    return 'A booking change fee must be an integer amount in minor units.';
  }
  if (fee < 0) return 'A booking change fee cannot be negative.';
  if (fee > CODE_CEILINGS.bookingChangeFeeMinor) {
    return `A booking change fee above ${CODE_CEILINGS.bookingChangeFeeMinor} minor units cannot be authorized by any policy or approval.`;
  }
  if (currency !== CODE_CEILINGS.bookingCurrency) {
    return `A booking change must be quoted in ${CODE_CEILINGS.bookingCurrency}.`;
  }
  return null;
}
