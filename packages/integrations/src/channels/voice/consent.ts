import type { SmsConfirmationAuthorization, VoiceCallSession, VoiceConsentInput, VoiceSmsConsentRecord } from './types.js';
import { VoiceConsentError, isE164 } from './types.js';

/**
 * Explicit SMS consent.
 *
 * Calling a company is not consent to be texted, and caller ID is not an address the
 * customer agreed to use. An SMS confirmation is therefore allowed only when the
 * conversation captured a grant with its evidence, the consent id and the destination
 * the customer agreed to. Everything else — a withheld answer, an unasked question, a
 * consent object the provider reported on the call — refuses the send, and the refusal
 * is returned rather than thrown so the caller can decide what to say next.
 */

export const SMS_CONSENT_EVIDENCE = {
  granted: 'explicit_verbal_confirmation',
  withheld: 'customer_declined',
  notRequested: 'not_asked',
} as const;

/**
 * Validates an explicit consent capture before it is persisted.
 *
 * Throws `VoiceConsentError` when the evidence cannot support the recorded status, so
 * a "granted" consent can never be stored without the confirmation that produced it.
 */
export function validateConsentCapture(input: VoiceConsentInput): VoiceSmsConsentRecord {
  if (input.status === 'granted') {
    if (input.evidence !== SMS_CONSENT_EVIDENCE.granted) {
      throw new VoiceConsentError(
        'granted_without_explicit_evidence',
        'an SMS consent can only be granted with explicit verbal confirmation',
      );
    }
    if (input.consentId.trim().length === 0) {
      throw new VoiceConsentError('granted_without_consent_id', 'a granted consent needs its consent id');
    }
    if (input.to === undefined || input.to.trim().length === 0) {
      throw new VoiceConsentError(
        'granted_without_destination',
        'a granted consent needs the number the customer agreed to be texted on',
      );
    }
    if (!isE164(input.to)) {
      throw new VoiceConsentError('invalid_destination', `${input.to} is not an E.164 number`);
    }
    return {
      status: 'granted',
      consentId: input.consentId,
      capturedAt: input.capturedAt,
      evidence: SMS_CONSENT_EVIDENCE.granted,
      to: input.to,
    };
  }

  if (input.status === 'withheld') {
    if (input.evidence === SMS_CONSENT_EVIDENCE.granted) {
      throw new VoiceConsentError(
        'withheld_with_confirmation_evidence',
        'a withheld consent cannot carry confirmation evidence',
      );
    }
    return {
      status: 'withheld',
      consentId: input.consentId,
      capturedAt: input.capturedAt,
      evidence: SMS_CONSENT_EVIDENCE.withheld,
    };
  }

  if (input.evidence !== SMS_CONSENT_EVIDENCE.notRequested) {
    throw new VoiceConsentError(
      'not_requested_with_evidence',
      'consent that was never requested cannot carry customer evidence',
    );
  }
  return {
    status: 'not_requested',
    consentId: input.consentId,
    capturedAt: input.capturedAt,
    evidence: SMS_CONSENT_EVIDENCE.notRequested,
  };
}

/**
 * Whether an SMS confirmation may be sent for this call, and to which number.
 *
 * The destination comes from the consent record, never from `callerNumber`: a shared
 * handset means the caller id and the person who agreed may differ.
 */
export function authorizeSmsConfirmation(session: VoiceCallSession | null): SmsConfirmationAuthorization {
  if (session === null) return { allowed: false, reason: 'no_call_session' };
  const consent = session.smsConsent;
  if (consent === null) return { allowed: false, reason: 'consent_not_requested' };
  if (consent.status === 'withheld') return { allowed: false, reason: 'consent_withheld' };
  if (consent.status === 'not_requested') return { allowed: false, reason: 'consent_not_requested' };
  if (consent.evidence !== SMS_CONSENT_EVIDENCE.granted) {
    return { allowed: false, reason: 'consent_evidence_missing' };
  }
  if (consent.to === undefined || consent.to.trim().length === 0) {
    return { allowed: false, reason: 'destination_missing' };
  }
  if (!isE164(consent.to)) return { allowed: false, reason: 'destination_invalid' };
  return {
    allowed: true,
    companyId: session.companyId,
    callId: session.callId,
    to: consent.to,
    consentId: consent.consentId,
    capturedAt: consent.capturedAt,
  };
}
