import type { Money } from '@teekirol/shared-types';

/**
 * Exact parameter matching.
 *
 * Rules bind to action parameters by value, not by digest: a rule that authorizes
 * `{ amountMinor: 48000, destination: { maskedInstrument: 'visa-4242' } }` must not
 * apply to `{ amountMinor: 96000, destination: { maskedInstrument: 'visa-4242' } }`
 * or to the same amount sent to a different card. Comparison is structural and
 * order-independent for object keys.
 */
export function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    if (left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (left === null || right === null) return left === right;
  if (typeof left !== 'object' || typeof right !== 'object') return false;
  const leftEntries = Object.entries(left as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const rightEntries = Object.entries(right as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (leftEntries.length !== rightEntries.length) return false;
  return leftEntries.every(([key, value], index) => {
    const other = rightEntries[index];
    return other !== undefined && other[0] === key && deepEqual(value, other[1]);
  });
}

/**
 * True when every key the rule names is present with a matching value.
 *
 * Nested objects are matched the same way, so a rule that names
 * `{ destination: { maskedInstrument: 'visa-4242' } }` matches a destination object
 * that carries that instrument and any other fields. Arrays and scalars must be equal
 * exactly. A rule that names too little authorises too much, so the configuration
 * helpers always write the amount and destination together.
 */
export function parametersMatchSubset(
  parameters: Readonly<Record<string, unknown>>,
  expected: Readonly<Record<string, unknown>>,
): boolean {
  return Object.entries(expected).every(
    ([key, value]) => Object.prototype.hasOwnProperty.call(parameters, key) && matchesExpected(parameters[key], value),
  );
}

function matchesExpected(actual: unknown, expected: unknown): boolean {
  if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
    if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false;
    return parametersMatchSubset(
      actual as Readonly<Record<string, unknown>>,
      expected as Readonly<Record<string, unknown>>,
    );
  }
  return deepEqual(actual, expected);
}

/**
 * Read an integer money value from the action parameters.
 *
 * Returns `null` when the field is missing, not an integer, or denominated in another
 * currency. Callers treat `null` as "this rule cannot be evaluated", which fails
 * closed: the proposal goes to review instead of guessing an amount.
 */
export function readMoney(
  parameters: Readonly<Record<string, unknown>>,
  field: string,
  currencyField = 'currency',
): Money | null {
  const amount = parameters[field];
  const currency = parameters[currencyField];
  if (typeof amount !== 'number' || !Number.isInteger(amount) || amount < 0) return null;
  if (typeof currency !== 'string' || !/^[A-Z]{3}$/.test(currency)) return null;
  return { amountMinor: amount, currency };
}

/** True when both amounts are the same currency and `value` is strictly above `limit`. */
export function moneyAbove(value: Money, limit: Money): boolean {
  return value.currency === limit.currency && value.amountMinor > limit.amountMinor;
}

/** True when two amounts are comparable and equal. */
export function moneyEqual(left: Money, right: Money): boolean {
  return left.currency === right.currency && left.amountMinor === right.amountMinor;
}

/** Human-readable money for decision reasons, such as `AUD 250.00`. */
export function formatMoney(money: Money): string {
  const major = Math.trunc(money.amountMinor / 100);
  const minor = String(money.amountMinor % 100).padStart(2, '0');
  return `${money.currency} ${major}.${minor}`;
}
