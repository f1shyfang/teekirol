/**
 * Canonical JSON and parameter digests.
 *
 * Confirmations, approvals, policy decisions and operations are bound to the exact
 * action parameters by digest, so changing an amount or a destination invalidates
 * every earlier authorisation. The encoding is deliberately narrow so TypeScript and
 * Python produce byte-identical input:
 *
 * - object keys are printable ASCII, sorted by code unit
 * - numbers are safe integers only; a larger magnitude is not exact in both runtimes
 * - strings are well-formed UTF-16, so they have one UTF-8 encoding
 * - arrays are dense; a hole has no JSON representation
 * - only plain objects may be encoded, never a `Date`, `Map` or class instance
 * - `null` is not allowed
 * - no insignificant whitespace
 *
 * `tools/contracts.py` implements the same rules for the Python runtime, and
 * `test/digest.test.ts` compares the two runtimes value by value.
 */

import { sha256 } from '@noble/hashes/sha256';

const ASCII_KEY = /^[\x20-\x7e]+$/;

/** The largest integer both runtimes encode exactly; JavaScript numbers are exact to here. */
const MAX_SAFE_INTEGER = 9007199254740991;

/** A readable type for an error message, including objects whose type JSON cannot carry. */
function describeValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value !== 'object') return typeof value;
  const tag = Object.prototype.toString.call(value).slice(8, -1);
  return tag === 'Object' ? 'a non-plain object' : tag;
}

/**
 * Reject an unpaired surrogate.
 *
 * Such a string has no UTF-8 encoding, so Python raises where a lenient encoder would
 * substitute U+FFFD; refusing it here keeps the digest identical in both runtimes.
 */
function assertWellFormed(value: string, path: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xdc00 && unit <= 0xdfff) {
      throw new TypeError(`${path}: string contains an unpaired surrogate at index ${index}`);
    }
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) {
        throw new TypeError(`${path}: string contains an unpaired surrogate at index ${index}`);
      }
      index += 1;
    }
  }
}

function encodeValue(value: unknown, path: string): string {
  if (typeof value === 'string') {
    assertWellFormed(value, path);
    return JSON.stringify(value);
  }
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) {
      throw new TypeError(`${path}: parameters may not contain the non-integer number ${String(value)}`);
    }
    if (!Number.isSafeInteger(value)) {
      throw new TypeError(
        `${path}: parameters may not contain ${String(value)}; integers must stay within ±${MAX_SAFE_INTEGER} to be exact in every runtime`,
      );
    }
    return String(value);
  }
  if (Array.isArray(value)) {
    let encoded = '';
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.prototype.hasOwnProperty.call(value, index)) {
        throw new TypeError(`${path}[${index}]: a hole in a sparse array has no canonical encoding`);
      }
      encoded += `${index === 0 ? '' : ','}${encodeValue(value[index], `${path}[${index}]`)}`;
    }
    return `[${encoded}]`;
  }
  if (typeof value === 'object' && value !== null) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TypeError(`${path}: ${describeValue(value)} is not allowed in canonical parameters`);
    }
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    const encoded = keys.map((key) => {
      if (!ASCII_KEY.test(key)) {
        throw new TypeError(`${path}: object key ${JSON.stringify(key)} is not printable ASCII`);
      }
      return `${JSON.stringify(key)}:${encodeValue(record[key], `${path}.${key}`)}`;
    });
    return `{${encoded.join(',')}}`;
  }
  throw new TypeError(`${path}: ${describeValue(value)} is not allowed in canonical parameters`);
}

/** Canonical JSON encoding used for every parameter digest. */
export function canonicalJson(value: unknown): string {
  return encodeValue(value, '$');
}

/**
 * Lowercase hex SHA-256 of the UTF-8 encoding of `input`.
 *
 * The hash itself comes from `@noble/hashes`, an audited implementation that is
 * synchronous and browser-safe, rather than a copy kept in this package.
 */
export function sha256Hex(input: string): string {
  assertWellFormed(input, '$');
  let hex = '';
  for (const byte of sha256(new TextEncoder().encode(input))) {
    hex += byte.toString(16).padStart(2, '0');
  }
  return hex;
}

/** `sha256:<hex>` digest of a parameter object; the value stored on proposals and operations. */
export function parametersDigest(parameters: unknown): string {
  return `sha256:${sha256Hex(canonicalJson(parameters))}`;
}
