import type { ChannelAddress, Consent } from '@teekirol/shared-types';

/**
 * Consent for moving a conversation or sending a confirmation to another channel.
 *
 * A customer messaging a WhatsApp number has agreed to be answered on WhatsApp. Anything
 * else — a confirmation by SMS after a chat, a call-back, a message to a different
 * number — needs the customer's explicit permission, captured in the conversation and
 * recorded as a granted `Consent` with an id and a capture time. A withheld or
 * never-requested consent is not permission, and a granted consent without evidence is
 * not permission either.
 */

export type ConsentBasis = 'same_conversation' | 'granted_consent';

export type ConsentRefusalReason =
  | 'consent_not_requested'
  | 'consent_withheld'
  | 'consent_evidence_missing';

export type ConsentDecision =
  | { readonly allowed: true; readonly basis: ConsentBasis }
  | { readonly allowed: false; readonly reason: ConsentRefusalReason; readonly detail: string };

export function sameAddress(left: ChannelAddress, right: ChannelAddress): boolean {
  return left.channel === right.channel && left.address === right.address;
}

/** Decide whether a reply may go to `target` given where the customer just wrote. */
export function evaluateChannelConsent(input: {
  readonly originating: ChannelAddress;
  readonly target: ChannelAddress;
  readonly consent?: Consent;
}): ConsentDecision {
  if (sameAddress(input.originating, input.target)) {
    return { allowed: true, basis: 'same_conversation' };
  }
  const consent = input.consent;
  if (consent === undefined || consent.status === 'not_requested') {
    return {
      allowed: false,
      reason: 'consent_not_requested',
      detail: 'the customer has not been asked for permission to use another address or channel',
    };
  }
  if (consent.status === 'withheld') {
    return {
      allowed: false,
      reason: 'consent_withheld',
      detail: 'the customer declined permission to use another address or channel',
    };
  }
  if (consent.consentId === undefined || consent.capturedAt === undefined) {
    return {
      allowed: false,
      reason: 'consent_evidence_missing',
      detail: 'a granted consent must record its id and when it was captured',
    };
  }
  return { allowed: true, basis: 'granted_consent' };
}
