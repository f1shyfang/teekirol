import { parametersDigest } from '@teekirol/shared-types';

import type { CardReplacementParameters, CardReplacementReason } from './types.js';
import { CARD_REPLACEMENT_REASONS } from './types.js';

/**
 * Validation and digest binding for the confirmed parameters of a card replacement.
 *
 * The parameters are what the customer confirms, so they are parsed from `unknown` — a
 * proposal payload, a connector request or a fixture — rather than trusted. A digest over
 * the parsed object is the only thing a quote, a confirmation, a policy decision, an
 * approval and an operation share.
 */

export const CARD_REPLACEMENT_PARAMETER_KEYS = [
  'accountRef',
  'addressRef',
  'cardRef',
  'currency',
  'feeMinor',
  'maskedPan',
  'reason',
] as const;

/**
 * A display mask: at least eight mask characters followed by the last four digits.
 * `•••• •••• •••• 4242` and `**** **** **** 4242` are masks; a 16 digit number is not.
 */
export const MASKED_PAN_PATTERN = /^[\u2022*\u00b7xX ]{8,}\d{4}$/;

/** A run of digits long enough to be a full card number never belongs in a record. */
export const FULL_PAN_PATTERN = /\d{12,}/;

export function isMaskedPan(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 40 &&
    MASKED_PAN_PATTERN.test(value) &&
    !FULL_PAN_PATTERN.test(value)
  );
}

/** The last four digits of a mask, so a caller can compare selections without the number. */
export function maskLast4(maskedPan: string): string {
  return maskedPan.slice(-4);
}

export interface CardReplacementParametersFailure {
  readonly ok: false;
  readonly code:
    | 'not_an_object'
    | 'unknown_parameter'
    | 'invalid_field'
    | 'unmasked_card_reference';
  readonly detail: string;
}

export type CardReplacementParametersResult =
  | { readonly ok: true; readonly parameters: CardReplacementParameters }
  | CardReplacementParametersFailure;

function isReference(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 1 && value.length <= 200;
}

function isReason(value: unknown): value is CardReplacementReason {
  return typeof value === 'string' && CARD_REPLACEMENT_REASONS.includes(value as CardReplacementReason);
}

/**
 * Parse card replacement parameters strictly. Unknown keys are refused rather than
 * ignored, so a parameter added by a caller cannot silently escape the digest binding.
 */
export function parseCardReplacementParameters(value: unknown): CardReplacementParametersResult {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, code: 'not_an_object', detail: 'card replacement parameters must be an object' };
  }

  const record = value as Record<string, unknown>;
  const unknownKeys = Object.keys(record).filter(
    (key) => !(CARD_REPLACEMENT_PARAMETER_KEYS as readonly string[]).includes(key),
  );
  if (unknownKeys.length > 0) {
    return {
      ok: false,
      code: 'unknown_parameter',
      detail: `unexpected card replacement parameter(s): ${unknownKeys.sort().join(', ')}`,
    };
  }

  const { accountRef, addressRef, cardRef, currency, feeMinor, maskedPan, reason } = record;

  if (!isReference(accountRef) || !isReference(addressRef) || !isReference(cardRef)) {
    return {
      ok: false,
      code: 'invalid_field',
      detail: 'accountRef, addressRef and cardRef must be references of 1 to 200 characters',
    };
  }
  if (!isMaskedPan(maskedPan)) {
    return {
      ok: false,
      code: 'unmasked_card_reference',
      detail: 'maskedPan must be a display mask such as •••• •••• •••• 4242, never a full card number',
    };
  }
  if (!isReason(reason)) {
    return {
      ok: false,
      code: 'invalid_field',
      detail: `reason must be one of ${CARD_REPLACEMENT_REASONS.join(', ')}`,
    };
  }
  if (typeof feeMinor !== 'number' || !Number.isInteger(feeMinor) || feeMinor < 0) {
    return { ok: false, code: 'invalid_field', detail: 'feeMinor must be a non-negative integer of minor units' };
  }
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) {
    return { ok: false, code: 'invalid_field', detail: 'currency must be a three letter ISO 4217 code' };
  }

  return { ok: true, parameters: { accountRef, addressRef, cardRef, currency, feeMinor, maskedPan, reason } };
}

/** `sha256:` digest of the canonical encoding of these parameters. */
export function cardReplacementParametersDigest(parameters: CardReplacementParameters): string {
  return parametersDigest(parameters);
}

/** The parameter names whose values differ, sorted. Empty when the two are identical. */
export function diffCardReplacementParameters(
  expected: CardReplacementParameters,
  actual: CardReplacementParameters,
): readonly string[] {
  return CARD_REPLACEMENT_PARAMETER_KEYS.filter((key) => expected[key] !== actual[key]).sort();
}

/** True when both parameter objects encode to the same digest. */
export function sameCardReplacementParameters(
  left: CardReplacementParameters,
  right: CardReplacementParameters,
): boolean {
  return cardReplacementParametersDigest(left) === cardReplacementParametersDigest(right);
}
