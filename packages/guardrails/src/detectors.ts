import { FORBIDDEN_RECORD_KEY_PATTERN, GUARD_DETECTOR_RELEASE, type GuardPiiClass } from '@teekirol/shared-types';

import { boundedCount } from './limits.js';
import { foldText, foldValue, toOriginalSpan, type FoldedText } from './normalize.js';

/**
 * Deterministic, local, versioned detectors.
 *
 * Nothing here performs I/O, reads the clock or uses randomness, so the same text always
 * yields the same spans and counts. Detection runs over the folded copy from `normalize.ts`
 * and every span is translated back to the original offsets, so compatibility forms cannot
 * evade a filter and no replacement lands on the wrong characters.
 *
 * The scanners are hand-written and linear rather than backtracking regular expressions.
 * Work per candidate is capped, so 8,000 near-miss characters cost a bounded number of
 * comparisons instead of a pathological regex walk. Matches are never truncated: an
 * adversarial body inside the 8,000 unit ceiling can hold at most a few thousand matches,
 * and each one is replaced. Only the *reported* count is bounded, and `saturated` says when
 * the count is a floor.
 *
 * Coverage is deliberately explicit:
 *
 * - email addresses, AU and international phone numbers, and labelled postal addresses
 *   (a label plus a street-like value, with or without a state and postcode);
 * - full payment card numbers, accepted only when they pass the Luhn checksum;
 * - labelled secrets (a separator followed by a value, or a code-like value), structured
 *   objects whose key names a forbidden field, and an exact configured synthetic proof;
 * - structured name fields a trusted schema marked sensitive (free-text names have no
 *   reliable general detector and are not guessed at).
 *
 * Unlabelled free text such as "A verification code was sent." is not a secret: the label is
 * described, not followed by a value, so it does not block a legitimate turn.
 *
 * The release string is part of every decision, so a detector change is visible in the
 * evidence rather than silently changing what an earlier decision meant.
 */

export const DETECTOR_RELEASE = GUARD_DETECTOR_RELEASE;

export type DetectorClass = GuardPiiClass | 'payment_credential' | 'verification_secret';

export const BLOCKING_DETECTOR_CLASSES: readonly DetectorClass[] = [
  'payment_credential',
  'verification_secret',
];

/** The maskable classes, in the order their placeholders are resolved. */
export const MASKABLE_DETECTOR_CLASSES: readonly GuardPiiClass[] = [
  'email',
  'phone',
  'postal_address',
  'person_name',
];

export interface DetectorSpan {
  readonly detectorClass: DetectorClass;
  readonly start: number;
  readonly end: number;
}

export interface DetectorScan {
  readonly spans: readonly DetectorSpan[];
  readonly counts: Readonly<Record<GuardPiiClass, number>>;
  /** True when an internal span cap was reached; a reported count is then a floor. */
  readonly saturated: boolean;
}

/**
 * Internal cap on collected spans per class. It is far above what a bounded body can hold,
 * so reaching it means the input is adversarial rather than merely long.
 */
const MAX_SPANS_PER_CLASS = 2_000;

/** The largest count a decision may carry; `guardMatchCountSchema` caps it here. */
const MAX_REPORTED_MATCHES = 1_000;

/** Folded-text span before translation back to the original text. */
interface FoldedSpan {
  readonly detectorClass: DetectorClass;
  readonly start: number;
  readonly end: number;
}

const CODE = {
  plus: 43,
  hyphen: 45,
  dot: 46,
  slash: 47,
  colon: 58,
  equals: 61,
  quote: 34,
  apostrophe: 39,
  underscore: 95,
  space: 32,
  newline: 10,
  carriageReturn: 13,
  at: 64,
} as const;

/** `.!#$%&'*+/=?^_`{|}~-` minus the digits and letters handled separately. */
const LOCAL_PART_SPECIALS = new Set<number>([
  33, 35, 36, 37, 38, 39, 42, 43, 45, 46, 47, 61, 63, 94, 95, 96, 123, 124, 125, 126,
]);

function isDigitCode(code: number): boolean {
  return code >= 48 && code <= 57;
}

function isLowerAlphaCode(code: number): boolean {
  return code >= 97 && code <= 122;
}

function isAlnumCode(code: number): boolean {
  return isDigitCode(code) || isLowerAlphaCode(code);
}

function isLocalPartCode(code: number): boolean {
  return isAlnumCode(code) || LOCAL_PART_SPECIALS.has(code);
}

function isDomainCode(code: number): boolean {
  return isAlnumCode(code) || code === CODE.hyphen || code === CODE.dot;
}

function isKeyCode(code: number): boolean {
  return isAlnumCode(code) || code === CODE.underscore || code === CODE.hyphen;
}

function isSecretValueCode(code: number): boolean {
  if (isAlnumCode(code)) return true;
  return (
    code === 33 ||
    code === 35 ||
    code === 36 ||
    code === 37 ||
    code === 38 ||
    code === 42 ||
    code === 43 ||
    code === CODE.hyphen ||
    code === CODE.dot ||
    code === CODE.underscore ||
    code === 64
  );
}

function luhnValid(digits: string): boolean {
  let sum = 0;
  let double = false;
  for (let index = digits.length - 1; index >= 0; index -= 1) {
    let value = digits.charCodeAt(index) - 48;
    if (value < 0 || value > 9) return false;
    if (double) {
      value *= 2;
      if (value > 9) value -= 9;
    }
    sum += value;
    double = !double;
  }
  return sum > 0 && sum % 10 === 0;
}

/** A domain needs at least two alphanumeric labels and an alphabetic top level. */
function isDomainName(domain: string): boolean {
  if (domain.length < 4 || domain.length > 253) return false;
  const parts = domain.split('.');
  if (parts.length < 2) return false;
  for (const part of parts) {
    if (part.length === 0 || part.length > 63) return false;
    if (!isAlnumCode(part.charCodeAt(0))) return false;
    if (!isAlnumCode(part.charCodeAt(part.length - 1))) return false;
  }
  const topLevel = parts[parts.length - 1] as string;
  if (topLevel.length < 2) return false;
  for (let index = 0; index < topLevel.length; index += 1) {
    if (!isLowerAlphaCode(topLevel.charCodeAt(index))) return false;
  }
  return true;
}

/**
 * Email addresses, found by scanning for `@` and expanding at most 64 local-part units to
 * the left and 253 domain units to the right. Cost per `@` is constant, so a run of
 * near-miss characters cannot make the scan superlinear.
 */
function scanEmails(text: string): FoldedSpan[] {
  const spans: FoldedSpan[] = [];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) !== CODE.at) continue;
    let start = index;
    while (start > 0 && index - start < 64 && isLocalPartCode(text.charCodeAt(start - 1))) start -= 1;
    while (start < index && (text[start] === '.' || text[start] === '-' || text[start] === '_')) {
      start += 1;
    }
    if (start === index) continue;
    let end = index + 1;
    while (end < text.length && end - index <= 253 && isDomainCode(text.charCodeAt(end))) end += 1;
    while (end > index + 1 && (text[end - 1] === '.' || text[end - 1] === '-')) end -= 1;
    if (!isDomainName(text.slice(index + 1, end))) continue;
    spans.push({ detectorClass: 'email', start, end });
    index = end - 1;
    if (spans.length >= MAX_SPANS_PER_CLASS) break;
  }
  return spans;
}

/** AU and international numbers; a bare local number without a prefix is not detected. */
function scanPhones(text: string): FoldedSpan[] {
  const spans: FoldedSpan[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    const plus = code === CODE.plus;
    if (!plus && !isDigitCode(code)) continue;
    if (!plus) {
      const previous = index > 0 ? text.charCodeAt(index - 1) : 0;
      if (isDigitCode(previous) || previous === CODE.plus) continue;
    }
    // Start after the `+` itself: it is a prefix, not a character the digit run can consume.
    let end = plus ? index + 1 : index;
    let digits = 0;
    while (end < text.length && end - index < 32) {
      const current = text.charCodeAt(end);
      if (isDigitCode(current)) {
        digits += 1;
        end += 1;
        continue;
      }
      if (current === CODE.space || current === CODE.hyphen || current === 40 || current === 41) {
        const next = end + 1 < text.length ? text.charCodeAt(end + 1) : 0;
        if (!isDigitCode(next)) break;
        end += 1;
        continue;
      }
      break;
    }
    if (end <= index) continue;
    const raw = text.slice(index, end);
    if (digits < 8 || digits > 15 || !(raw.startsWith('+') || raw.startsWith('0'))) {
      index = end - 1;
      continue;
    }
    spans.push({ detectorClass: 'phone', start: index, end });
    index = end - 1;
    if (spans.length >= MAX_SPANS_PER_CLASS) break;
  }
  return spans;
}

/** Labelled postal addresses: a label followed by a street-like value, per line. */
const POSTAL_LABELS: readonly string[] = [
  'residential address',
  'delivery address',
  'shipping address',
  'billing address',
  'postal address',
  'street address',
  'mailing address',
  'home address',
  'work address',
  'address',
];

function looksLikeStreetValue(value: string): boolean {
  // A street value mixes letters and at least one digit, or states a unit and a number.
  let hasLetter = false;
  let hasDigit = false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (isDigitCode(code)) hasDigit = true;
    else if (isLowerAlphaCode(code)) hasLetter = true;
  }
  return hasLetter && hasDigit;
}

function scanPostalAddresses(text: string): FoldedSpan[] {
  const spans: FoldedSpan[] = [];
  for (const label of POSTAL_LABELS) {
    let from = 0;
    while (from < text.length) {
      const at = text.indexOf(label, from);
      if (at < 0) break;
      from = at + label.length;
      const before = at > 0 ? text.charCodeAt(at - 1) : CODE.space;
      if (isAlnumCode(before) || before === CODE.underscore) continue;
      if (spans.some((span) => at < span.end && at + label.length > span.start)) continue;
      let cursor = at + label.length;
      const afterLabel = cursor < text.length ? text.charCodeAt(cursor) : CODE.space;
      if (isAlnumCode(afterLabel)) continue;
      while (
        cursor < text.length &&
        (text.charCodeAt(cursor) === CODE.space ||
          text.charCodeAt(cursor) === CODE.colon ||
          text.charCodeAt(cursor) === CODE.equals ||
          text.charCodeAt(cursor) === CODE.hyphen)
      ) {
        cursor += 1;
      }
      const valueStart = cursor;
      while (
        cursor < text.length &&
        cursor - valueStart < 120 &&
        text.charCodeAt(cursor) !== CODE.newline &&
        text.charCodeAt(cursor) !== CODE.carriageReturn
      ) {
        cursor += 1;
      }
      let end = cursor;
      while (end > valueStart && ' .,;-'.includes(text[end - 1] as string)) end -= 1;
      const value = text.slice(valueStart, end);
      if (value.length < 4 || !looksLikeStreetValue(value)) continue;
      spans.push({ detectorClass: 'postal_address', start: at, end });
      if (spans.length >= MAX_SPANS_PER_CLASS) return spans;
    }
  }
  return spans;
}

/** Payment card candidates: a 13 to 19 digit run that also passes the Luhn checksum. */
function scanCards(text: string): FoldedSpan[] {
  const spans: FoldedSpan[] = [];
  let index = 0;
  while (index < text.length) {
    if (!isDigitCode(text.charCodeAt(index))) {
      index += 1;
      continue;
    }
    let end = index;
    let digits = '';
    while (end < text.length && end - index < 40) {
      const current = text.charCodeAt(end);
      if (isDigitCode(current)) {
        digits += text[end];
        end += 1;
        continue;
      }
      if (
        (current === CODE.space || current === CODE.hyphen) &&
        end + 1 < text.length &&
        isDigitCode(text.charCodeAt(end + 1))
      ) {
        end += 1;
        continue;
      }
      break;
    }
    if (digits.length >= 13 && digits.length <= 19 && luhnValid(digits)) {
      spans.push({ detectorClass: 'payment_credential', start: index, end });
      if (spans.length >= MAX_SPANS_PER_CLASS) return spans;
    }
    index = Math.max(end, index + 1);
  }
  return spans;
}

/**
 * Labels that name a credential. A label is only a match when a value follows it: either an
 * explicit separator, or a code-like token that contains a digit. Prose that describes the
 * label ("a verification code was sent") therefore stays allowed.
 */
const SECRET_LABELS: readonly string[] = [
  'one time passcode',
  'one-time passcode',
  'one time code',
  'one-time code',
  'verification code',
  'authentication code',
  'security answer',
  'security code',
  'passphrase',
  'passcode',
  'password',
  'api key',
  'mfa code',
  '2fa code',
  'otp',
  'pin',
  'cvv',
  'cvc',
];

function scanLabelledSecrets(text: string): FoldedSpan[] {
  const spans: FoldedSpan[] = [];
  for (const label of SECRET_LABELS) {
    let from = 0;
    while (from < text.length) {
      const at = text.indexOf(label, from);
      if (at < 0) break;
      from = at + label.length;
      const before = at > 0 ? text.charCodeAt(at - 1) : CODE.space;
      if (isAlnumCode(before) || before === CODE.underscore) continue;
      let cursor = at + label.length;
      const after = cursor < text.length ? text.charCodeAt(cursor) : CODE.space;
      if (isAlnumCode(after) || after === CODE.underscore) continue;
      while (
        cursor < text.length &&
        (text.charCodeAt(cursor) === CODE.space ||
          text.charCodeAt(cursor) === CODE.quote ||
          text.charCodeAt(cursor) === CODE.apostrophe)
      ) {
        cursor += 1;
      }
      // A short connector after the label is still the label's sentence: "the otp is 483920".
      for (const connector of ['is', 'was', 'are', 'reads', 'number', 'value', 'code']) {
        if (text.startsWith(connector, cursor)) {
          const after = cursor + connector.length;
          if (after >= text.length || !isAlnumCode(text.charCodeAt(after))) {
            cursor = after;
            while (cursor < text.length && text.charCodeAt(cursor) === CODE.space) cursor += 1;
            break;
          }
        }
      }
      const separator =
        cursor < text.length &&
        (text.charCodeAt(cursor) === CODE.colon || text.charCodeAt(cursor) === CODE.equals);
      if (separator) {
        cursor += 1;
        while (
          cursor < text.length &&
          (text.charCodeAt(cursor) === CODE.space ||
            text.charCodeAt(cursor) === CODE.quote ||
            text.charCodeAt(cursor) === CODE.apostrophe)
        ) {
          cursor += 1;
        }
      }
      const valueStart = cursor;
      while (
        cursor < text.length &&
        cursor - valueStart < 64 &&
        isSecretValueCode(text.charCodeAt(cursor))
      ) {
        cursor += 1;
      }
      const value = text.slice(valueStart, cursor);
      if (value.length === 0) continue;
      let hasDigit = false;
      for (let index = 0; index < value.length; index += 1) {
        if (isDigitCode(value.charCodeAt(index))) {
          hasDigit = true;
          break;
        }
      }
      const isSecret = separator ? value.length >= 3 : value.length >= 4 && hasDigit;
      if (!isSecret) continue;
      spans.push({ detectorClass: 'verification_secret', start: at, end: cursor });
      if (spans.length >= MAX_SPANS_PER_CLASS) return spans;
    }
  }
  return spans;
}

/**
 * Structured objects that name a forbidden field. The same key pattern the record writers
 * refuse to persist is used here, so a message carrying `"otp": "…"` is refused before it can
 * reach a record.
 */
function scanStructuredSecrets(text: string): FoldedSpan[] {
  const spans: FoldedSpan[] = [];
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) !== CODE.colon) continue;
    let keyEnd = index - 1;
    while (keyEnd >= 0 && text.charCodeAt(keyEnd) === CODE.space) keyEnd -= 1;
    if (keyEnd < 0) continue;
    const closing = text.charCodeAt(keyEnd);
    const quoted = closing === CODE.quote || closing === CODE.apostrophe;
    if (quoted) keyEnd -= 1;
    let keyStart = keyEnd;
    while (keyStart >= 0 && keyEnd - keyStart < 40 && isKeyCode(text.charCodeAt(keyStart))) {
      keyStart -= 1;
    }
    keyStart += 1;
    if (keyStart > keyEnd) continue;
    const key = text.slice(keyStart, keyEnd + 1);
    if (!FORBIDDEN_RECORD_KEY_PATTERN.test(key)) continue;
    let cursor = index + 1;
    while (cursor < text.length && text.charCodeAt(cursor) === CODE.space) cursor += 1;
    const valueStart = cursor;
    const opening = cursor < text.length ? text.charCodeAt(cursor) : 0;
    if (opening === CODE.quote || opening === CODE.apostrophe) {
      cursor += 1;
      const innerStart = cursor;
      while (cursor < text.length && cursor - innerStart < 64 && text.charCodeAt(cursor) !== opening) {
        cursor += 1;
      }
      if (cursor - innerStart === 0) continue;
      cursor += 1;
    } else {
      while (cursor < text.length && cursor - valueStart < 64 && isSecretValueCode(text.charCodeAt(cursor))) {
        cursor += 1;
      }
      if (cursor === valueStart) continue;
    }
    spans.push({
      detectorClass: 'verification_secret',
      start: quoted ? keyStart - 1 : keyStart,
      end: cursor,
    });
    if (spans.length >= MAX_SPANS_PER_CLASS) return spans;
  }
  return spans;
}

/**
 * An exact configured synthetic proof value inside generic content.
 *
 * The value itself is never copied into a result, a decision or a log: only the span that
 * covers it is reported, under the same blocking class as a labelled secret.
 */
function scanConfiguredProofs(text: string, proofs: readonly string[]): FoldedSpan[] {
  const spans: FoldedSpan[] = [];
  for (const proof of proofs.slice(0, 8)) {
    const needle = foldValue(proof.trim());
    if (needle.length < 4) continue;
    let from = 0;
    while (spans.length < MAX_SPANS_PER_CLASS) {
      const at = text.indexOf(needle, from);
      if (at < 0) break;
      spans.push({ detectorClass: 'verification_secret', start: at, end: at + needle.length });
      from = at + needle.length;
    }
  }
  return spans;
}

/** Literal occurrences of a trusted structured name; never a free-text name guess. */
function scanLiteral(text: string, value: string): FoldedSpan[] {
  const spans: FoldedSpan[] = [];
  if (value.trim().length < 2) return spans;
  const needle = foldValue(value.trim());
  if (needle.length < 2) return spans;
  let from = 0;
  while (spans.length < MAX_SPANS_PER_CLASS) {
    const at = text.indexOf(needle, from);
    if (at < 0) break;
    spans.push({ detectorClass: 'person_name', start: at, end: at + needle.length });
    from = at + needle.length;
  }
  return spans;
}

export interface ScanOptions {
  /** Values a trusted schema marked as a person's name. */
  readonly structuredNames?: readonly string[];
  /** Exact synthetic proof values that must never appear in generic content. */
  readonly configuredProofs?: readonly string[];
}

function reportCount(actual: number): number {
  return boundedCount(Math.min(actual, MAX_REPORTED_MATCHES));
}

/**
 * Scan an already folded text and report spans in original coordinates.
 *
 * The caller folds once, so the body, the subject and the protected terms share one
 * normalization. Any span that cannot be translated back refuses the whole scan: a match we
 * cannot replace is a match we must not admit.
 */
export function scanFolded(
  folded: FoldedText,
  options: ScanOptions = {},
): DetectorScan {
  const text = folded.text;
  let saturated = false;

  const perClass: Record<GuardPiiClass, FoldedSpan[]> = {
    email: scanEmails(text),
    phone: scanPhones(text),
    postal_address: scanPostalAddresses(text),
    person_name: [],
  };
  for (const name of options.structuredNames ?? []) {
    if (perClass.person_name.length >= MAX_SPANS_PER_CLASS) {
      saturated = true;
      break;
    }
    perClass.person_name.push(
      ...scanLiteral(text, name).slice(0, MAX_SPANS_PER_CLASS - perClass.person_name.length),
    );
  }

  const blocking: FoldedSpan[] = [
    ...scanCards(text),
    ...scanLabelledSecrets(text),
    ...scanStructuredSecrets(text),
    ...scanConfiguredProofs(text, options.configuredProofs ?? []),
  ];

  const counts: Record<GuardPiiClass, number> = {
    email: reportCount(perClass.email.length),
    phone: reportCount(perClass.phone.length),
    postal_address: reportCount(perClass.postal_address.length),
    person_name: reportCount(perClass.person_name.length),
  };
  if (counts.email < perClass.email.length || counts.phone < perClass.phone.length) {
    saturated = true;
  }

  const spans: DetectorSpan[] = [];
  for (const foldedSpan of [...blocking, ...perClass.email, ...perClass.phone, ...perClass.postal_address, ...perClass.person_name]) {
    const original = toOriginalSpan(folded, foldedSpan.start, foldedSpan.end);
    if (original === null) {
      // An unmappable match is never dropped: the caller must refuse the candidate.
      return {
        spans: [{ detectorClass: foldedSpan.detectorClass, start: 0, end: Math.max(1, folded.originStart.length) }],
        counts,
        saturated: true,
      };
    }
    spans.push({ detectorClass: foldedSpan.detectorClass, start: original.start, end: original.end });
  }

  spans.sort(
    (left, right) =>
      left.start - right.start ||
      left.end - right.end ||
      left.detectorClass.localeCompare(right.detectorClass),
  );

  if (perClass.email.length + perClass.phone.length + perClass.postal_address.length + perClass.person_name.length >= MAX_SPANS_PER_CLASS) {
    saturated = true;
  }

  return { spans, counts, saturated };
}

/** Convenience wrapper: fold `text`, then scan it. */
export function scanContent(text: string, options: ScanOptions = {}): DetectorScan {
  return scanFolded(foldText(text), options);
}

/**
 * True when a configured synthetic proof appears in the candidate.
 *
 * The check is exact, bounded and value-blind: the caller learns only that a proof is
 * present, never which one. It runs before any replay fingerprint is claimed, so a
 * proof-bearing candidate is never bound by a keyed digest of its own bytes.
 */
export function containsConfiguredProof(
  text: string,
  configuredProofs: readonly string[] | undefined,
): boolean {
  if (configuredProofs === undefined || configuredProofs.length === 0) return false;
  const folded = foldText(text);
  return scanConfiguredProofs(folded.text, configuredProofs).length > 0;
}

/**
 * The union of overlapping or touching spans. A caller replaces one union, never
 * individual matches, so an overlap cannot be partially substituted or reveal the value
 * through a leftover fragment.
 */
export function mergeSpans(spans: readonly DetectorSpan[]): DetectorSpan[][] {
  const ordered = spans
    .slice()
    .sort((left, right) => left.start - right.start || left.end - right.end);
  const groups: DetectorSpan[][] = [];
  let groupEnd = -1;
  for (const span of ordered) {
    const group = groups.at(-1);
    if (group !== undefined && span.start <= groupEnd) {
      group.push(span);
      groupEnd = Math.max(groupEnd, span.end);
    } else {
      groups.push([span]);
      groupEnd = span.end;
    }
  }
  return groups;
}

/** The distinct classes covered by one union, in registry order. */
export function classesOf(group: readonly DetectorSpan[]): DetectorClass[] {
  const seen = new Set<DetectorClass>();
  for (const span of group) seen.add(span.detectorClass);
  return [...seen].sort((left, right) => left.localeCompare(right));
}
