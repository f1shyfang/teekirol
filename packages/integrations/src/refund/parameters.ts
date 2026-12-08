import {
  findVerificationSecrets,
  moneySchema,
  parametersDigest,
  shortTextSchema,
  uuidSchema,
} from '@teekirol/shared-types';

/**
 * The confirmed parameter set of a `refund.issue` action.
 *
 * This is the object a customer or an operator confirms, and the object its
 * `parametersDigest` is computed over. The shape matches the refund proposal published
 * in `@teekirol/shared-types` fixtures (`case-snapshot.refund-awaiting-approval`,
 * `case-snapshot.changed-refund-amount`), and a test recomputes the digest from that
 * fixture so the two cannot drift silently. Adding or renaming a field here is a
 * contract change owned by the shared-types assignment.
 */

/** How a refund can be paid out. Only the original payment method is authoritative. */
export const REFUND_DESTINATION_KINDS = ['original_payment_method', 'bank_account', 'store_credit'] as const;

export type RefundDestinationKind = (typeof REFUND_DESTINATION_KINDS)[number];

/**
 * Where the money goes, described only by masked details. A full card number is never
 * accepted here: the digest, the audit record and the conversation all carry the same
 * masked label, never the PAN.
 */
export type RefundDestination = {
  readonly kind: RefundDestinationKind;
  /** Instrument or account label as the processor reports it, e.g. `visa-4242`. */
  readonly maskedInstrument: string;
};

export type RefundParameters = {
  /** The original transaction being refunded. */
  readonly paymentId: string;
  /** Amount in the currency's minor unit; integers only. */
  readonly amountMinor: number;
  /** ISO 4217 code, upper case. Must equal the original transaction's currency. */
  readonly currency: string;
  readonly destination: RefundDestination;
  /** Machine-readable reason recorded on the refund, e.g. `service_not_delivered`. */
  readonly reason: string;
};

export const REFUND_PARAMETER_KEYS = ['amountMinor', 'currency', 'destination', 'paymentId', 'reason'] as const;

export type RefundParametersParseResult =
  | { readonly ok: true; readonly parameters: RefundParameters }
  | { readonly ok: false; readonly error: { readonly code: 'invalid_parameters'; readonly detail: string } };

const MASKED_INSTRUMENT = /^[A-Za-z0-9*•_. -]{2,64}$/;
const LONG_DIGIT_RUN = /[0-9]{9,}/;

function invalid(detail: string): RefundParametersParseResult {
  return { ok: false, error: { code: 'invalid_parameters', detail } };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseDestination(value: unknown): RefundDestination | string {
  if (!isRecord(value)) return 'destination must be an object';
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || !keys.includes('kind') || !keys.includes('maskedInstrument')) {
    return 'destination accepts exactly kind and maskedInstrument';
  }
  const kind = value.kind;
  if (typeof kind !== 'string' || !(REFUND_DESTINATION_KINDS as readonly string[]).includes(kind)) {
    return `destination.kind must be one of ${REFUND_DESTINATION_KINDS.join(', ')}`;
  }
  const maskedInstrument = value.maskedInstrument;
  if (typeof maskedInstrument !== 'string' || !MASKED_INSTRUMENT.test(maskedInstrument)) {
    return 'destination.maskedInstrument must be 2-64 characters of masked instrument detail';
  }
  if (LONG_DIGIT_RUN.test(maskedInstrument)) {
    return 'destination.maskedInstrument must not carry a full card or account number';
  }
  return { kind: kind as RefundDestinationKind, maskedInstrument };
}

/**
 * Validate a parameter set before it is bound, digested or executed.
 *
 * The check is deliberately strict about the key set: a digest only means anything if
 * both sides hash the same fields, so an unknown key is a rejection rather than a value
 * that is quietly dropped.
 */
export function parseRefundParameters(value: unknown): RefundParametersParseResult {
  if (!isRecord(value)) return invalid('refund parameters must be an object');

  const secrets = findVerificationSecrets(value);
  if (secrets.length > 0) return invalid(`refund parameters must not record secrets (${secrets.join(', ')})`);

  const keys = Object.keys(value).sort();
  const expected = [...REFUND_PARAMETER_KEYS];
  const unexpected = keys.filter((key) => !(expected as readonly string[]).includes(key));
  if (unexpected.length > 0) return invalid(`unexpected refund parameter ${unexpected.join(', ')}`);
  const missing = expected.filter((key) => !keys.includes(key));
  if (missing.length > 0) return invalid(`missing refund parameter ${missing.join(', ')}`);

  const paymentId = uuidSchema.safeParse(value.paymentId);
  if (!paymentId.success) return invalid('paymentId must be a uuid');

  const reason = shortTextSchema.safeParse(value.reason);
  if (!reason.success) return invalid('reason must be 1-200 characters');

  const destination = parseDestination(value.destination);
  if (typeof destination === 'string') return invalid(destination);

  const money = moneySchema.safeParse({ amountMinor: value.amountMinor, currency: value.currency });
  if (!money.success) return invalid('amountMinor must be a non-negative integer and currency an upper-case ISO 4217 code');
  if (money.data.amountMinor < 1) return invalid('a refund of zero or less is not a refund');

  return {
    ok: true,
    parameters: {
      paymentId: paymentId.data,
      amountMinor: money.data.amountMinor,
      currency: money.data.currency,
      destination,
      reason: reason.data,
    },
  };
}

/**
 * The digest of a confirmed refund parameter set.
 *
 * Uses the shared-types canonical encoding, so a confirmation or approval bound to these
 * parameters stays valid only while the amount, currency and destination are unchanged.
 */
export function refundParametersDigest(parameters: RefundParameters): string {
  return parametersDigest(parameters);
}

/**
 * A digest of masked destination detail, safe to log and compare.
 *
 * The fingerprint identifies a destination without carrying the instrument: the
 * connector compares fingerprints rather than trusting a caller-supplied destination.
 */
export function refundDestinationFingerprint(destination: RefundDestination): string {
  return parametersDigest({ kind: destination.kind, maskedInstrument: destination.maskedInstrument });
}

/** True when two destinations point at the same instrument. */
export function sameDestination(left: RefundDestination, right: RefundDestination): boolean {
  return refundDestinationFingerprint(left) === refundDestinationFingerprint(right);
}

/**
 * The default operation key for a refund.
 *
 * Derived only from identifiers that exist before dispatch, so every channel and every
 * retry of the same confirmed proposal computes the same key and the provider sees one
 * logical write. Attempt numbers, timestamps and channel names must never be mixed in.
 */
export function refundOperationKey(input: { readonly caseId: string; readonly proposalId: string }): string {
  const shortCase = input.caseId.slice(0, 8);
  const shortProposal = input.proposalId.slice(0, 8);
  return `refund.issue-${shortCase}-${shortProposal}`;
}
