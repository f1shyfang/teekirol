import type { GuardUnit } from '@teekirol/shared-types';

/**
 * Bounded size arithmetic.
 *
 * Every cap is an inclusive maximum. A candidate is compared before any lossy truncation
 * and again on the final text after substitution or template expansion, so a redaction
 * that lengthens the text cannot slip past the limit. The effective maximum is the
 * smallest of the code ceiling, an endpoint's own limit and a tenant's tighter limit;
 * absence inherits the code value.
 */

/** Largest counter reported on a decision; keeps the recorded number bounded. */
export const MAX_REPORTED_UNITS = 1_000_000;

export interface LimitSelection {
  /** Immutable code ceiling. */
  readonly code: number;
  /** Endpoint or provider limit, when it is stricter. */
  readonly endpoint?: number;
  /** Tenant limit from a published settings revision. */
  readonly tenant?: number;
}

export interface LimitCheck {
  readonly allowed: boolean;
  readonly unit: { readonly unit: GuardUnit; readonly checked: number; readonly ceiling: number };
}

function assertPositiveInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`${label} must be a positive integer`);
  }
}

function assertNonNegativeInteger(value: number, label: string): void {
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError(`${label} must be a non-negative integer`);
  }
}

/** The smallest positive limit that applies. */
export function effectiveCeiling(selection: LimitSelection): number {
  assertPositiveInteger(selection.code, 'the code ceiling');
  let ceiling = selection.code;
  for (const candidate of [selection.endpoint, selection.tenant]) {
    if (candidate === undefined) continue;
    assertPositiveInteger(candidate, 'a configured limit');
    if (candidate < ceiling) ceiling = candidate;
  }
  return ceiling;
}

/** Report a counter without letting an unbounded input enlarge the decision. */
export function boundedCount(value: number): number {
  if (!Number.isFinite(value)) return MAX_REPORTED_UNITS;
  return Math.min(Math.max(0, Math.trunc(value)), MAX_REPORTED_UNITS);
}

/** True when every surrogate is paired, so the text has one UTF-8 encoding. */
export function isWellFormedUnicode(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xdc00 && unit <= 0xdfff) return false;
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = index + 1 < text.length ? text.charCodeAt(index + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return false;
      index += 1;
    }
  }
  return true;
}

/** UTF-16 code units, which is `String#length` and the stricter of the runtime checks. */
export function utf16Length(text: string): number {
  return text.length;
}

export function checkCodeUnits(
  text: string,
  selection: LimitSelection,
  unit: GuardUnit = 'utf16_units',
): LimitCheck {
  const check = checkCodeUnitCount(utf16Length(text), selection);
  return { allowed: check.allowed, unit: { ...check.unit, unit } };
}

/**
 * The same comparison, against a count the caller measured itself.
 *
 * A caller that has to bind an exact projection (for example, the trimmed form of a body it
 * also measured untrimmed) checks the complete submission here and then evaluates only the
 * projection, so the recorded fields are the exact text the decision covers.
 */
export function checkCodeUnitCount(count: number, selection: LimitSelection): LimitCheck {
  const ceiling = effectiveCeiling(selection);
  // The raw value decides; the recorded counter is only clamped afterwards, so no
  // oversized candidate can be reported as smaller than the ceiling it broke.
  const allowed = Number.isInteger(count) && count >= 0 && count <= ceiling;
  return { allowed, unit: { unit: 'utf16_units', checked: boundedCount(count), ceiling } };
}

export function checkBytes(bytes: number, selection: LimitSelection): LimitCheck {
  const ceiling = effectiveCeiling(selection);
  const allowed = Number.isFinite(bytes) && bytes >= 0 && bytes <= ceiling;
  return { allowed, unit: { unit: 'bytes', checked: boundedCount(bytes), ceiling } };
}

export function checkSegments(segments: number, selection: LimitSelection): LimitCheck {
  const ceiling = effectiveCeiling(selection);
  const allowed = Number.isInteger(segments) && segments >= 1 && segments <= ceiling;
  return { allowed, unit: { unit: 'segments', checked: boundedCount(segments), ceiling } };
}

/**
 * The exact comparison a booking ceiling uses: integer minor units, inclusive maximum.
 *
 * The raw amount is compared before the reported counter is clamped. A negative, fractional
 * or non-finite amount can therefore never pass, and a ceiling of zero — a tenant that allows
 * no change fee — refuses every non-zero amount instead of being read as "unset".
 */
export function checkMinorUnits(amountMinor: number, ceiling: number): LimitCheck {
  assertNonNegativeInteger(ceiling, 'the effective ceiling');
  const allowed =
    Number.isInteger(amountMinor) && amountMinor >= 0 && amountMinor <= ceiling;
  return { allowed, unit: { unit: 'minor_units', checked: boundedCount(amountMinor), ceiling } };
}
