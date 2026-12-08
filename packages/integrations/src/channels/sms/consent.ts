import type { Consent } from '@teekirol/shared-types';

import type { SmsConsentPurpose } from './types.js';

/**
 * Consent for the SMS channel.
 *
 * Two rules drive everything here:
 *
 * - **Replying where the customer wrote needs no new consent.** If the customer texts us,
 *   a reply on that same number is the conversation they started.
 * - **Anything else needs consent the customer gave explicitly.** Sending a confirmation
 *   by SMS from another channel, or moving the conversation to SMS, needs a granted
 *   consent with a capture time and an id. Withheld consent blocks every purpose,
 *   including a plain reply: a STOP is a stop.
 *
 * Possession of the phone is not consent and it is not authority. It never establishes who
 * the customer is, so it never unlocks account detail; the identity check lives in
 * `reply.ts` and the trust boundary in `normalize.ts`, which refuses to attribute a
 * message to a case from the sender's number.
 */

export interface SmsConsentDecision {
  readonly allowed: boolean;
  readonly basis: 'customer_initiated' | 'recorded_consent' | 'refused';
  readonly purpose: SmsConsentPurpose;
  readonly consentId?: string;
  readonly reason?: 'consent_required' | 'consent_withheld' | 'recipient_outside_conversation';
  readonly detail?: string;
}

export interface SmsConsentInput {
  readonly purpose: SmsConsentPurpose;
  /** Consent captured in the conversation for this send, if any. */
  readonly consent?: Consent;
  /** Consent carried by the inbound message, such as a STOP keyword. */
  readonly inboundConsent?: Consent;
  readonly recipient: string;
  /** The address the customer wrote from. */
  readonly conversationAddress: string;
}

function isGranted(consent: Consent | undefined): boolean {
  return consent !== undefined && consent.status === 'granted';
}

/** A granted consent is only usable once we know when and from where it was captured. */
function isRecordedConsent(consent: Consent | undefined): boolean {
  return isGranted(consent) && consent?.capturedAt !== undefined && consent?.consentId !== undefined;
}

export function evaluateSmsConsent(input: SmsConsentInput): SmsConsentDecision {
  const { purpose, recipient, conversationAddress } = input;

  if (input.inboundConsent?.status === 'withheld') {
    return {
      allowed: false,
      basis: 'refused',
      purpose,
      reason: 'consent_withheld',
      detail: 'the customer opted out on this number, so no message is sent until they opt in again',
    };
  }

  if (purpose === 'transactional_reply') {
    if (recipient !== conversationAddress) {
      return {
        allowed: false,
        basis: 'refused',
        purpose,
        reason: 'recipient_outside_conversation',
        detail: 'a plain reply may only go to the number that wrote to us; sending elsewhere needs a different purpose and consent',
      };
    }
    return { allowed: true, basis: 'customer_initiated', purpose };
  }

  const consent = input.consent ?? input.inboundConsent;
  if (consent?.status === 'withheld') {
    return {
      allowed: false,
      basis: 'refused',
      purpose,
      reason: 'consent_withheld',
      detail: `the customer withheld consent, so ${purpose} cannot be sent`,
    };
  }
  if (!isRecordedConsent(consent)) {
    return {
      allowed: false,
      basis: 'refused',
      purpose,
      reason: 'consent_required',
      detail: `${purpose} requires consent captured with a time and id before sending; ask for it in the conversation the customer is already in`,
    };
  }
  return { allowed: true, basis: 'recorded_consent', purpose, consentId: consent?.consentId };
}

/** Consent keywords the carrier network and providers deliver as ordinary messages. */
export type SmsConsentKeyword = 'opt_out' | 'opt_in' | 'help' | 'none';

const OPT_OUT_KEYWORDS = new Set(['stop', 'stopall', 'stop all', 'unsubscribe', 'cancel', 'end', 'quit', 'optout', 'opt out']);
const OPT_IN_KEYWORDS = new Set(['start', 'unstop', 'resume', 'optin', 'opt in']);
const HELP_KEYWORDS = new Set(['help', 'info']);

/**
 * Reads a consent keyword from message text.
 *
 * The keyword is recognised, but the durable opt-out record belongs to the conversation
 * and case store: the adapter reports it on the normalised message so the caller can
 * suppress later sends from every channel.
 */
export function interpretSmsConsentKeyword(text: string): SmsConsentKeyword {
  const keyword = text.trim().toLowerCase().replace(/\s+/g, ' ');
  if (OPT_OUT_KEYWORDS.has(keyword)) return 'opt_out';
  if (OPT_IN_KEYWORDS.has(keyword)) return 'opt_in';
  if (HELP_KEYWORDS.has(keyword)) return 'help';
  return 'none';
}

/** The consent document a keyword stands for, or `not_requested` for ordinary text. */
export function consentFromKeyword(keyword: SmsConsentKeyword, receivedAt: string): Consent {
  switch (keyword) {
    case 'opt_out':
      return { status: 'withheld', capturedAt: receivedAt };
    case 'opt_in':
      return { status: 'granted', capturedAt: receivedAt };
    default:
      return { status: 'not_requested' };
  }
}
