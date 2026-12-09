import type { VoiceTranscriptSegment } from './types.js';

/**
 * Transcript redaction.
 *
 * Verification responses — one-time codes, spoken PINs, security answers, keyed digits
 * — must not reach a message, a case record or an execution trace. Two rules apply:
 *
 * 1. A segment the conversation marked `verification_response` is replaced outright.
 * 2. As defence in depth, a segment that names a verification artefact or that consists
 *    only of digits is replaced too. This catches a provider or IVR that forgets rule 1.
 *
 * The replacement is a fixed marker, so the record still shows that the customer
 * answered during a challenge while carrying none of the answer.
 */

export const REDACTED_SPEECH = '[verification response withheld]';

/** Speech that names a verification artefact. Deliberately broad. */
const VERIFICATION_SPEECH_PATTERN =
  /\b(?:one[\s-]?time\s?(?:code|pass\s?code|pin)|otp|pin|passcode|password|security\s?(?:answer|question)|verification\s?code|code\s+(?:is|was))\b/i;

/** A segment that is only a 4 to 8 digit run, e.g. "4 1 2 9 0 3". */
const DIGITS_ONLY_PATTERN = /^[\s-]*[0-9][\s0-9-]{2,14}$/;

function digitCount(text: string): number {
  return (text.match(/[0-9]/g) ?? []).length;
}

function mustRedact(segment: VoiceTranscriptSegment, redactDigitRuns: boolean): boolean {
  if (segment.sensitivity === 'verification_response') return true;
  if (VERIFICATION_SPEECH_PATTERN.test(segment.text)) return true;
  if (!redactDigitRuns || !DIGITS_ONLY_PATTERN.test(segment.text)) return false;
  const digits = digitCount(segment.text);
  return digits >= 4 && digits <= 8;
}

export interface RedactTranscriptOptions {
  /**
   * Also withhold a span that is nothing but a 4 to 8 digit run. On by default: it is
   * the safety net for a challenge that was not marked. Turn it off for a deployment
   * whose customers speak bare numbers other than codes (a time, a bay number), and
   * rely on `sensitivity: 'verification_response'` instead.
   */
  readonly redactDigitRuns?: boolean;
}

export interface RedactedTranscript {
  readonly segments: readonly VoiceTranscriptSegment[];
  /** How many spans were replaced. Reported so the conversation can treat them as evidence. */
  readonly withheldSpans: number;
}

/**
 * Replaces every span that could carry a verification secret.
 *
 * Offsets and finality are preserved so the transcript still lines up with the audio
 * timeline, which keeps traces understandable without keeping the secret.
 */
export function redactTranscriptSegments(
  segments: readonly VoiceTranscriptSegment[],
  options: RedactTranscriptOptions = {},
): RedactedTranscript {
  const redactDigitRuns = options.redactDigitRuns ?? true;
  let withheldSpans = 0;
  const redacted = segments.map((segment) => {
    if (!mustRedact(segment, redactDigitRuns)) return segment;
    withheldSpans += 1;
    return { ...segment, text: REDACTED_SPEECH, sensitivity: 'verification_response' as const };
  });
  return { segments: redacted, withheldSpans };
}

/** The longest spoken turn accepted in one inbound message body. */
export const MAX_TRANSCRIPT_CHARS = 8000;

export const TRUNCATION_MARKER = ' [transcript truncated]';

/** The separator between the spans of one complete spoken candidate. */
const CANDIDATE_SEPARATOR = '\n';

/**
 * The code-unit length of the complete spoken candidate, measured on the spans as transcribed.
 *
 * A withheld span is replaced by a fixed marker before joining, so the redacted turn is shorter
 * than what the customer actually said. The cap has to be compared against the length that was
 * spoken: only the count is returned, and nothing of the withheld span is retained or rebuilt.
 */
export function spokenCandidateCodeUnits(segments: readonly VoiceTranscriptSegment[]): number {
  return segments
    .map((segment) => segment.text)
    .filter((text) => text.length > 0)
    .reduce((total, text, index) => total + text.length + (index === 0 ? 0 : CANDIDATE_SEPARATOR.length), 0);
}

export interface ComposedTranscript {
  readonly text: string;
  readonly truncated: boolean;
  /** True when every span was withheld, so no customer intent survived redaction. */
  readonly onlyWithheldSpans: boolean;
}

/** The spans one spoken turn is composed from: finals when any exist, otherwise interims. */
function spokenSegments(segments: readonly VoiceTranscriptSegment[]): readonly VoiceTranscriptSegment[] {
  const finalSegments = segments.filter((segment) => segment.final);
  return finalSegments.length > 0 ? finalSegments : segments;
}

/**
 * The complete logical candidate of one spoken turn: every span that could be persisted or
 * exposed, in order, with its original text.
 *
 * Interims and finals are both included, because both reach a record: a turn that carries a
 * final recognition and the interim it replaced would otherwise persist whichever spans the
 * message composer did not use, unchecked. Whitespace is preserved as transcribed; the spans
 * are separated by a newline so two spans cannot be glued into one token.
 *
 * The platform guard decides *this* text. Only what it admits is persisted or forwarded, which
 * is why nothing below recomposes a candidate from raw spans.
 */
export function joinSpokenCandidate(segments: readonly VoiceTranscriptSegment[]): string {
  return segments
    .map((segment) => segment.text)
    .filter((text) => text.length > 0)
    .join(CANDIDATE_SEPARATOR);
}

/** True when every span of the turn is the withheld marker, so no intent survived. */
export function onlyWithheldSpans(segments: readonly VoiceTranscriptSegment[]): boolean {
  return segments.length > 0 && segments.every((segment) => segment.text === REDACTED_SPEECH);
}

/**
 * The withheld-marker count of an admitted candidate.
 *
 * A resumed turn keeps only the sanitized candidate an earlier attempt had admitted, so the
 * number of spans it reports withheld is read back from that text rather than from the
 * recording: the markers are all that survived.
 */
export function withheldSpanCount(admitted: string): number {
  return admitted.split(CANDIDATE_SEPARATOR).filter((part) => part === REDACTED_SPEECH).length;
}

/** True when an admitted candidate is nothing but withheld markers, so no intent survived. */
export function onlyWithheldText(admitted: string): boolean {
  const parts = admitted.split(CANDIDATE_SEPARATOR).filter((part) => part.length > 0);
  return parts.length > 0 && parts.every((part) => part === REDACTED_SPEECH);
}

/**
 * The complete joined text of one spoken turn, before any truncation.
 *
 * The platform guard measures the complete candidate; this is the message-facing projection of
 * the spans it admitted, so an admission is decided on everything the customer said rather
 * than on the part that fits the contract.
 */
export function joinSpokenText(segments: readonly VoiceTranscriptSegment[]): string {
  return spokenSegments(segments)
    .map((segment) => segment.text.trim())
    .filter((text) => text.length > 0)
    .join(' ');
}

/**
 * Joins the redacted spans into the text of one inbound message.
 *
 * Final spans are preferred: providers emit interim recognitions that repeat the same
 * utterance, and joining both would duplicate the sentence in the case record. When
 * nothing is final yet, the interim spans are used because they are all that exists.
 */
export function composeTranscriptText(segments: readonly VoiceTranscriptSegment[]): ComposedTranscript {
  const used = spokenSegments(segments);
  const joined = joinSpokenText(segments);
  const allWithheld = onlyWithheldSpans(used);

  if (joined.length <= MAX_TRANSCRIPT_CHARS) {
    return { text: joined, truncated: false, onlyWithheldSpans: allWithheld };
  }
  const keep = MAX_TRANSCRIPT_CHARS - TRUNCATION_MARKER.length;
  return { text: `${joined.slice(0, keep).trimEnd()}${TRUNCATION_MARKER}`, truncated: true, onlyWithheldSpans: allWithheld };
}
