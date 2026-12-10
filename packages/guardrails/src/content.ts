import {
  GUARD_MIXED_PLACEHOLDER,
  GUARD_PLACEHOLDERS,
  type GuardDirection,
  type GuardOutcome,
  type GuardPiiClass,
  type GuardPiiHandling,
  type GuardReasonCode,
  type GuardRuleUnit,
} from '@teekirol/shared-types';

import {
  classesOf,
  mergeSpans,
  scanFolded,
  type DetectorClass,
  type DetectorSpan,
} from './detectors.js';
import {
  boundedCount,
  checkBytes,
  checkCodeUnits,
  checkCodeUnitCount,
  checkSegments,
  isWellFormedUnicode,
  utf16Length,
  type LimitCheck,
} from './limits.js';
import { foldText, foldValue, toOriginalSpan, type FoldedText } from './normalize.js';
import type { ResolvedGuardSettings } from './settings.js';

/**
 * Deterministic content policy.
 *
 * Precedence is fixed: any applicable block wins over redact, and redact wins over allow.
 * Every evaluated rule is recorded, the winning rule is named, and per-class counts are
 * bounded numbers. No matched text, span, original value, replacement or sample ever
 * appears in the result or the decision built from it.
 *
 * The order is deliberate. Immutable bounds and Unicode well-formedness are settled first,
 * on the raw candidate, and a preflight failure returns before any detector runs: there is
 * no point detecting PII in a body that is going to be refused, and a caller reading
 * `checkedRules` must not see a detector that never ran. Only a candidate that fits the
 * bounds is normalized and scanned, so detection work is bounded by the ceiling itself.
 *
 * Detectors always run on the body *and* the subject, and both contribute to the reported
 * counts and to the protected-term overlap check, because either field can deliver content
 * to a customer. Masking replaces the union of overlapping spans with fixed placeholders and
 * the final text is measured again, because a placeholder can be longer than the value it
 * replaces. SMS segments are measured on the exact final text through the caller's own
 * encoder, so a redaction that lengthens a message cannot slip past the segment ceiling.
 */

export interface ContentEndpointLimits {
  readonly messageBodyCodeUnits?: number;
  readonly emailSubjectCodeUnits?: number;
  readonly smsSegments?: number;
  readonly callbackEnvelopeBytes?: number;
}

export interface ContentPolicyInput {
  readonly settings: ResolvedGuardSettings;
  readonly direction: GuardDirection;
  readonly text: string;
  readonly subject?: string;
  /** Number of encoded segments the adapter measured on the candidate. */
  readonly smsSegments?: number;
  /**
   * The channel's own segment encoder. When supplied it measures the exact final text, so a
   * mask that grows the body is measured rather than assumed.
   */
  readonly measureSegments?: (text: string) => number;
  /** Uncompressed callback bytes, measured while reading and before parsing. */
  readonly envelopeBytes?: number;
  /** Content types of unsupported attachments; the bodies are never fetched. */
  readonly attachments?: readonly string[];
  /** Values a trusted schema marked as a person's name. Free-text names are not guessed. */
  readonly structuredNames?: readonly string[];
  /**
   * Exact synthetic proof values that must never appear in generic content. They are matched
   * literally and reported only as a blocking class; the value is never returned or recorded.
   */
  readonly configuredProofs?: readonly string[];
  /** Terms whose substitution would change meaning: price, destination, evidence, action. */
  readonly protectedTerms?: readonly string[];
  readonly endpointLimits?: ContentEndpointLimits;
  /**
   * The size of the complete submitted body when `text` is only the projection to be
   * admitted. A padded submission is still refused on its real length, while the decision
   * and its stored fields cover exactly the text that is admitted.
   */
  readonly measuredCodeUnits?: number;
  /**
   * The size of the complete subject before the channel's own header cap. A channel that
   * shortens a subject to fit a header must not shorten it below the candidate this decision
   * covers: the size decides the refusal, and only an admitted subject is cut.
   */
  readonly subjectCodeUnits?: number;
}

export interface ContentPolicyResult {
  readonly outcome: GuardOutcome;
  readonly reasonCodes: readonly GuardReasonCode[];
  readonly winningRule?: GuardReasonCode;
  readonly checkedRules: readonly GuardReasonCode[];
  readonly matchCounts: readonly { readonly piiClass: GuardPiiClass; readonly count: number }[];
  readonly ruleUnit?: GuardRuleUnit;
  /** Sanitized fields only. Absent when the candidate is blocked. */
  readonly fields?: { readonly text: string; readonly subject?: string; readonly segments?: number };
}

/** One other value a message delivers, decided together with its body. */
export interface ContentProjectionField {
  /** Stable name of the field within the message, e.g. `resolutionClaim.summary`. */
  readonly key: string;
  readonly text: string;
  /**
   * A reference, template identity or grounded fact: published exactly as decided, or refused
   * when a mask would remove part of it.
   */
  readonly exact: boolean;
}

/** One projection decision: the body and every other field the message delivers. */
export interface ContentProjectionResult extends ContentPolicyResult {
  /** The admitted value of every decided field, keyed by its stable name. */
  readonly values?: Readonly<Record<string, string>>;
}

const PII_CLASSES: readonly GuardPiiClass[] = ['email', 'phone', 'postal_address', 'person_name'];

const PII_REASON: Readonly<Record<GuardPiiClass, GuardReasonCode>> = {
  email: 'pii_email',
  phone: 'pii_phone',
  postal_address: 'pii_postal_address',
  person_name: 'pii_person_name',
};

/** Published block precedence: the first applicable code is the winning rule. */
const BLOCK_PRECEDENCE: readonly GuardReasonCode[] = [
  'malformed_unicode',
  'body_too_large',
  'subject_too_large',
  'detector_saturated',
  'sms_segments_exceeded',
  'callback_envelope_too_large',
  'attachment_unsupported',
  'payment_credential',
  'verification_secret',
  'pii_email',
  'pii_phone',
  'pii_postal_address',
  'pii_person_name',
  'protected_term_masked',
  'content_only_placeholders',
];

function placeholderFor(group: readonly DetectorSpan[], settings: ResolvedGuardSettings): string {
  const maskable = classesOf(group).filter((entry): entry is GuardPiiClass =>
    entry === 'email' || entry === 'phone' || entry === 'postal_address' || entry === 'person_name',
  );
  if (maskable.length === 1) return settings.placeholders[maskable[0]];
  return GUARD_MIXED_PLACEHOLDER;
}

function applyMasking(
  text: string,
  spans: readonly DetectorSpan[],
  settings: ResolvedGuardSettings,
): string {
  const groups = mergeSpans(spans);
  let output = '';
  let cursor = 0;
  for (const group of groups) {
    const start = group[0]?.start ?? cursor;
    const end = group.reduce((widest, span) => Math.max(widest, span.end), start);
    if (start < cursor || end > text.length) continue;
    output += text.slice(cursor, start);
    output += placeholderFor(group, settings);
    cursor = end;
  }
  return output + text.slice(cursor);
}

/** True when the text still carries a letter or a number once the fixed placeholders go. */
function hasNonPlaceholderContent(text: string): boolean {
  let remaining = text;
  for (const placeholder of Object.values(GUARD_PLACEHOLDERS)) {
    remaining = remaining.split(placeholder).join('');
  }
  remaining = remaining.split(GUARD_MIXED_PLACEHOLDER).join('');
  // A non-ASCII word is content too; matching only ASCII would refuse a valid non-English
  // message that happened to mention a placeholder.
  return /[\p{L}\p{N}]/u.test(remaining);
}

/**
 * True when a masked span would cover a protected term.
 *
 * Both sides are compared after the same folding, so a fullwidth price or a differently
 * cased destination still counts as the protected term the caller named.
 */
function overlapsProtectedTerm(
  fields: readonly FoldedText[],
  spansByField: readonly (readonly DetectorSpan[])[],
  terms: readonly string[],
): boolean {
  if (terms.length === 0) return false;
  const foldedTerms = terms
    .slice(0, 16)
    .map((term) => foldValue(term.trim()))
    .filter((term) => term.length >= 2);
  if (foldedTerms.length === 0) return false;

  for (let field = 0; field < fields.length; field += 1) {
    const folded = fields[field];
    const spans = spansByField[field] ?? [];
    if (folded === undefined || spans.length === 0) continue;
    for (const needle of foldedTerms) {
      let from = 0;
      while (from < folded.text.length) {
        const at = folded.text.indexOf(needle, from);
        if (at < 0) break;
        from = at + needle.length;
        const original = toOriginalSpan(folded, at, at + needle.length);
        if (original === null) return true;
        const overlaps = spans.some(
          (span) => original.start < span.end && original.end > span.start,
        );
        if (overlaps) return true;
      }
    }
  }
  return false;
}

function firstBlocking(reasons: readonly GuardReasonCode[]): GuardReasonCode | undefined {
  for (const code of BLOCK_PRECEDENCE) {
    if (reasons.includes(code)) return code;
  }
  return reasons[0];
}

function handlingFor(
  settings: ResolvedGuardSettings,
  direction: GuardDirection,
  piiClass: DetectorClass,
): GuardPiiHandling | 'block' {
  if (piiClass === 'payment_credential' || piiClass === 'verification_secret') return 'block';
  return settings.pii[direction][piiClass];
}

function dedupe(codes: readonly GuardReasonCode[]): GuardReasonCode[] {
  return [...new Set(codes)].slice(0, 20);
}

export interface ContentPreflight {
  readonly blocks: readonly GuardReasonCode[];
  readonly winningRule?: GuardReasonCode;
  readonly checkedRules: readonly GuardReasonCode[];
  readonly unit?: GuardRuleUnit;
  /** The body comparison, reused by the decision's `ruleUnit` when nothing blocks. */
  readonly bodyCheck: LimitCheck;
}

/**
 * The immutable bounds of one candidate, decided on the raw input.
 *
 * This is separated from the detector pass because it is also the per-attempt check a replay
 * has to repeat: the measurements of one attempt (its envelope size, the complete subject, the
 * padded body, the encoded segments) are deliberately not part of the replay fingerprint, so an
 * equal retry that now exceeds a bound must be refused on its own evidence instead of
 * inheriting an earlier allow.
 */
export function contentPreflight(input: ContentPolicyInput): ContentPreflight {
  const { settings, text, subject } = input;
  const endpoint = input.endpointLimits ?? {};

  const checkedRules: GuardReasonCode[] = [];
  const preflightBlocks: GuardReasonCode[] = [];
  let preflightUnit: GuardRuleUnit | undefined;

  checkedRules.push('malformed_unicode');
  if (!isWellFormedUnicode(text) || (subject !== undefined && !isWellFormedUnicode(subject))) {
    preflightBlocks.push('malformed_unicode');
  }

  checkedRules.push('body_too_large');
  const bodyCheck = checkCodeUnitCount(
    Math.max(utf16Length(text), input.measuredCodeUnits ?? 0),
    {
      code: settings.limits.messageBodyCodeUnits,
      ...(endpoint.messageBodyCodeUnits === undefined
        ? {}
        : { endpoint: endpoint.messageBodyCodeUnits }),
    },
  );
  if (!bodyCheck.allowed) {
    preflightBlocks.push('body_too_large');
    preflightUnit ??= bodyCheck.unit;
  }

  if (subject !== undefined || input.subjectCodeUnits !== undefined) {
    checkedRules.push('subject_too_large');
    // The complete candidate decides the length, not the capped header the channel would
    // send: a subject cut to fit a header cannot hide the part that was cut.
    const subjectCheck = checkCodeUnitCount(
      Math.max(utf16Length(subject ?? ''), input.subjectCodeUnits ?? 0),
      {
        code: settings.limits.emailSubjectCodeUnits,
        ...(endpoint.emailSubjectCodeUnits === undefined
          ? {}
          : { endpoint: endpoint.emailSubjectCodeUnits }),
      },
    );
    if (!subjectCheck.allowed) {
      preflightBlocks.push('subject_too_large');
      preflightUnit ??= subjectCheck.unit;
    }
  }

  if (input.smsSegments !== undefined) {
    checkedRules.push('sms_segments_exceeded');
    const segmentCheck = checkSegments(input.smsSegments, {
      code: settings.limits.smsSegments,
      ...(endpoint.smsSegments === undefined ? {} : { endpoint: endpoint.smsSegments }),
    });
    if (!segmentCheck.allowed) {
      preflightBlocks.push('sms_segments_exceeded');
      preflightUnit ??= segmentCheck.unit;
    }
  }

  if (input.envelopeBytes !== undefined) {
    checkedRules.push('callback_envelope_too_large');
    const envelopeCheck = checkBytes(input.envelopeBytes, {
      code: settings.limits.callbackEnvelopeBytes,
      ...(endpoint.callbackEnvelopeBytes === undefined
        ? {}
        : { endpoint: endpoint.callbackEnvelopeBytes }),
    });
    if (!envelopeCheck.allowed) {
      preflightBlocks.push('callback_envelope_too_large');
      preflightUnit ??= envelopeCheck.unit;
    }
  }

  checkedRules.push('attachment_unsupported');
  if ((input.attachments ?? []).length > 0) preflightBlocks.push('attachment_unsupported');

  const blocks = preflightBlocks;
  return {
    blocks,
    ...(blocks.length === 0 ? {} : { winningRule: firstBlocking(blocks) }),
    checkedRules,
    ...(preflightUnit === undefined ? {} : { unit: preflightUnit }),
    bodyCheck,
  };
}

/**
 * The immutable bound this attempt breaches, if any.
 *
 * A caller that is about to replay an earlier disposition calls this first: a measurement that
 * now exceeds the cap is a refusal in its own right, and it never inherits the earlier allow.
 */
export function contentPreflightBreach(
  input: ContentPolicyInput,
): GuardReasonCode | undefined {
  const preflight = contentPreflight(input);
  return preflight.blocks.length === 0 ? undefined : preflight.winningRule;
}

export function evaluateContentPolicy(input: ContentPolicyInput): ContentPolicyResult {
  const { settings, direction, text, subject } = input;
  const endpoint = input.endpointLimits ?? {};

  // ---------------------------------------------------------------- immutable preflight
  const preflight = contentPreflight(input);
  const checkedRules: GuardReasonCode[] = [...preflight.checkedRules];
  const bodyCheck = preflight.bodyCheck;

  if (preflight.blocks.length > 0) {
    const reasonCodes = dedupe(preflight.blocks);
    return {
      outcome: 'block',
      reasonCodes,
      winningRule: firstBlocking(reasonCodes),
      checkedRules,
      matchCounts: [],
      ...(preflight.unit === undefined ? {} : { ruleUnit: preflight.unit }),
    };
  }

  // ------------------------------------------------------------------------- detection
  const foldedBody = foldText(text);
  const foldedSubject = subject === undefined ? null : foldText(subject);
  const scanOptions = {
    ...(input.structuredNames === undefined ? {} : { structuredNames: input.structuredNames }),
    ...(input.configuredProofs === undefined ? {} : { configuredProofs: input.configuredProofs }),
  };
  const bodyScan = scanFolded(foldedBody, scanOptions);
  const subjectScan = foldedSubject === null ? null : scanFolded(foldedSubject, scanOptions);

  checkedRules.push('payment_credential', 'verification_secret');

  // A saturated detector means some matches were not collected: masking the spans we have
  // would leave later matches in the admitted text. Refuse the whole candidate instead, and
  // say so, rather than reporting a count that is only a floor.
  if (bodyScan.saturated || (subjectScan?.saturated ?? false)) {
    return {
      outcome: 'block',
      reasonCodes: ['detector_saturated'],
      winningRule: 'detector_saturated',
      checkedRules,
      matchCounts: [],
    };
  }

  const blockReasons: GuardReasonCode[] = [];
  const allSpans: readonly DetectorSpan[] = [...bodyScan.spans, ...(subjectScan?.spans ?? [])];
  for (const span of allSpans) {
    if (span.detectorClass !== 'payment_credential' && span.detectorClass !== 'verification_secret') {
      continue;
    }
    blockReasons.push(span.detectorClass);
  }

  const maskableSpans: DetectorSpan[] = [];
  for (const span of bodyScan.spans) {
    if (span.detectorClass === 'payment_credential' || span.detectorClass === 'verification_secret') {
      continue;
    }
    if (handlingFor(settings, direction, span.detectorClass) === 'block') {
      blockReasons.push(PII_REASON[span.detectorClass]);
    } else {
      maskableSpans.push(span);
    }
  }
  const subjectMaskableSpans: DetectorSpan[] = [];
  for (const span of subjectScan?.spans ?? []) {
    if (span.detectorClass === 'payment_credential' || span.detectorClass === 'verification_secret') {
      continue;
    }
    if (handlingFor(settings, direction, span.detectorClass) === 'block') {
      blockReasons.push(PII_REASON[span.detectorClass]);
    } else {
      subjectMaskableSpans.push(span);
    }
  }

  checkedRules.push(
    'pii_email',
    'pii_phone',
    'pii_postal_address',
    'pii_person_name',
    'protected_term_masked',
  );

  // Both fields can deliver content, so both take part in the overlap check.
  if (
    overlapsProtectedTerm(
      foldedSubject === null ? [foldedBody] : [foldedBody, foldedSubject],
      foldedSubject === null ? [maskableSpans] : [maskableSpans, subjectMaskableSpans],
      input.protectedTerms ?? [],
    )
  ) {
    blockReasons.push('protected_term_masked');
  }

  // Both fields contribute to the reported counts; the number itself stays bounded.
  const matchCounts = PII_CLASSES.map((piiClass) => ({
    piiClass,
    count: boundedCount(bodyScan.counts[piiClass] + (subjectScan?.counts[piiClass] ?? 0)),
  }));

  const blockedReasons = dedupe(blockReasons);
  if (blockedReasons.length > 0) {
    return {
      outcome: 'block',
      reasonCodes: blockedReasons,
      winningRule: firstBlocking(blockedReasons),
      checkedRules,
      matchCounts,
    };
  }

  checkedRules.push('content_only_placeholders', 'allowed');

  const redactedText = applyMasking(text, maskableSpans, settings);
  const redactedSubject =
    subject === undefined ? undefined : applyMasking(subject, subjectMaskableSpans, settings);
  const masked = maskableSpans.length > 0 || subjectMaskableSpans.length > 0;

  if (masked && !hasNonPlaceholderContent(redactedText)) {
    return {
      outcome: 'block',
      reasonCodes: ['content_only_placeholders'],
      winningRule: 'content_only_placeholders',
      checkedRules,
      matchCounts,
    };
  }

  // Recheck the final text: a placeholder can be longer than the value it replaces.
  const finalBodyCheck = checkCodeUnits(redactedText, {
    code: settings.limits.messageBodyCodeUnits,
    ...(endpoint.messageBodyCodeUnits === undefined ? {} : { endpoint: endpoint.messageBodyCodeUnits }),
  });
  if (!finalBodyCheck.allowed) {
    return {
      outcome: 'block',
      reasonCodes: ['body_too_large'],
      winningRule: 'body_too_large',
      checkedRules,
      matchCounts,
      ruleUnit: finalBodyCheck.unit,
    };
  }
  if (redactedSubject !== undefined) {
    const finalSubjectCheck = checkCodeUnits(redactedSubject, {
      code: settings.limits.emailSubjectCodeUnits,
      ...(endpoint.emailSubjectCodeUnits === undefined
        ? {}
        : { endpoint: endpoint.emailSubjectCodeUnits }),
    });
    if (!finalSubjectCheck.allowed) {
      return {
        outcome: 'block',
        reasonCodes: ['subject_too_large'],
        winningRule: 'subject_too_large',
        checkedRules,
        matchCounts,
        ruleUnit: finalSubjectCheck.unit,
      };
    }
  }

  // SMS is measured on the exact text that would be sent, after any substitution.
  const finalSegments = input.measureSegments?.(redactedText) ?? input.smsSegments;
  if (finalSegments !== undefined) {
    if (!Number.isInteger(finalSegments) || finalSegments < 1) {
      return {
        outcome: 'block',
        reasonCodes: ['sms_segments_exceeded'],
        winningRule: 'sms_segments_exceeded',
        checkedRules,
        matchCounts,
      };
    }
    const finalSegmentCheck = checkSegments(finalSegments, {
      code: settings.limits.smsSegments,
      ...(endpoint.smsSegments === undefined ? {} : { endpoint: endpoint.smsSegments }),
    });
    if (!finalSegmentCheck.allowed) {
      return {
        outcome: 'block',
        reasonCodes: ['sms_segments_exceeded'],
        winningRule: 'sms_segments_exceeded',
        checkedRules,
        matchCounts,
        ruleUnit: finalSegmentCheck.unit,
      };
    }
  }

  const maskedReasons: GuardReasonCode[] = [];
  for (const span of [...maskableSpans, ...subjectMaskableSpans]) {
    if (span.detectorClass === 'payment_credential' || span.detectorClass === 'verification_secret') {
      continue;
    }
    maskedReasons.push(PII_REASON[span.detectorClass]);
  }
  const uniqueMasked = dedupe(maskedReasons);

  const fields = {
    text: redactedText,
    ...(redactedSubject === undefined ? {} : { subject: redactedSubject }),
    ...(finalSegments === undefined ? {} : { segments: finalSegments }),
  };

  if (uniqueMasked.length > 0) {
    return {
      outcome: 'redact',
      reasonCodes: uniqueMasked,
      winningRule: uniqueMasked[0],
      checkedRules,
      matchCounts,
      ruleUnit: bodyCheck.unit,
      fields,
    };
  }

  return {
    outcome: 'allow',
    reasonCodes: ['allowed'],
    winningRule: 'allowed',
    checkedRules,
    matchCounts,
    ruleUnit: bodyCheck.unit,
    fields,
  };
}

/**
 * Decide one complete projection: the body and every other value the message delivers.
 *
 * A reply says more than its body. A next-step summary, a record label, an external reference
 * and a template identity all reach the addressee, so each is a candidate in its own right and
 * is decided here, inside the same evaluation and against the same settings revision, rather
 * than in a second decision taken after the body was admitted. One outcome therefore describes
 * the whole projection: nothing can be allowed on the strength of a body whose subsidiary
 * values were refused or never read.
 *
 * Each field is judged on its own text with the rules that apply to delivered content —
 * detectors, protected terms and the per-direction handling — and without the body's size
 * measurements, which belong to the body candidate alone. A field the settings would mask is
 * published in its masked form only when masking is faithful for it; an `exact` field — a
 * reference, a template identity, a grounded fact — is refused instead, because a partly
 * replaced value asserts something else.
 */
export function evaluateProjectionPolicy(
  input: ContentPolicyInput,
  fields: readonly ContentProjectionField[],
): ContentProjectionResult {
  const body = evaluateContentPolicy(input);
  if (fields.length === 0) return body;

  const results = fields.map((field) => ({
    field,
    policy: evaluateContentPolicy({
      settings: input.settings,
      direction: input.direction,
      text: field.text,
      ...(input.configuredProofs === undefined ? {} : { configuredProofs: input.configuredProofs }),
      ...(input.protectedTerms === undefined ? {} : { protectedTerms: input.protectedTerms }),
    }),
  }));

  const checkedRules = dedupe([
    ...body.checkedRules,
    ...results.flatMap((result) => result.policy.checkedRules),
  ]);
  const matchCounts = PII_CLASSES.map((piiClass) => ({
    piiClass,
    count: boundedCount(
      (body.matchCounts.find((count) => count.piiClass === piiClass)?.count ?? 0) +
        results.reduce(
          (sum, result) =>
            sum + (result.policy.matchCounts.find((count) => count.piiClass === piiClass)?.count ?? 0),
          0,
        ),
    ),
  }));

  const blockedReasons: GuardReasonCode[] =
    body.outcome === 'block' ? [...body.reasonCodes] : [];
  for (const { field, policy } of results) {
    if (policy.outcome === 'block') {
      blockedReasons.push(...policy.reasonCodes);
      continue;
    }
    if (field.exact && policy.outcome === 'redact') blockedReasons.push('protected_term_masked');
  }

  if (blockedReasons.length > 0) {
    const reasonCodes = dedupe(blockedReasons);
    return {
      outcome: 'block',
      reasonCodes,
      winningRule: firstBlocking(reasonCodes),
      // `allowed` describes an admitted projection, so it does not belong to a refusal.
      checkedRules: checkedRules.filter((code) => code !== 'allowed'),
      matchCounts,
      ...(body.ruleUnit === undefined ? {} : { ruleUnit: body.ruleUnit }),
    };
  }
  if (body.fields === undefined) return body;

  const values: Record<string, string> = {};
  const maskedReasons: GuardReasonCode[] = body.outcome === 'redact' ? [...body.reasonCodes] : [];
  for (const { field, policy } of results) {
    if (policy.fields === undefined) return body;
    values[field.key] = policy.fields.text;
    if (policy.outcome === 'redact') maskedReasons.push(...policy.reasonCodes);
  }

  const masked = maskedReasons.length > 0;
  const reasonCodes: readonly GuardReasonCode[] = masked ? dedupe(maskedReasons) : ['allowed'];
  return {
    outcome: masked ? 'redact' : 'allow',
    reasonCodes,
    winningRule: reasonCodes[0],
    checkedRules,
    matchCounts,
    ...(body.ruleUnit === undefined ? {} : { ruleUnit: body.ruleUnit }),
    fields: body.fields,
    values,
  };
}
