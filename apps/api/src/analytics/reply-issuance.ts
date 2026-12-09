// The scorer and projection pins travel with the worker's result and the held-out run.
export const COACH_FIXTURE_EVALUATOR = {
  build: 'fixture-rubric',
  rulesVersion: '1.2.0',
  projectionVersion: '1.1.0',
} as const;

export const COACH_TOPIC_RULES = '1.0.0';
export const COACH_RUBRIC_SELECTOR = '1.1.0';

const MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
] as const;
type Slot = { readonly date: string; readonly startTime: string };

/** A contradiction needs one explicit dated time. Offers with several dates remain unbound. */
export function contradictsReplySlot(text: string, expected: Slot | undefined): boolean {
  if (expected === undefined) return false;
  const month = MONTHS.join('|');
  const natural = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(${month})(?:\\s+(\\d{4}))?\\b(?:\\s+at)?\\s+(\\d{1,2}:\\d{2})(?:\\s*([ap]m))?\\b`, 'giu');
  const iso = /\b(\d{4}-\d{2}-\d{2})(?:\s+at)?[ T]+(\d{1,2}:\d{2})(?:\s*([ap]m))?\b/giu;
  const candidates = [
    ...[...text.matchAll(natural)].map((match) => ({
      date: `${match[3] ?? expected.date.slice(0, 4)}-${String(MONTHS.findIndex((name) => name === match[2]?.toLowerCase()) + 1).padStart(2, '0')}-${match[1]?.padStart(2, '0')}`,
      time: normalizedTime(match[4], match[5]),
    })),
    ...[...text.matchAll(iso)].map((match) => ({ date: match[1], time: normalizedTime(match[2], match[3]) })),
  ];
  if (candidates.length !== 1 || candidates[0]?.time === undefined || !validDate(candidates[0].date)) return false;
  return candidates[0].date !== expected.date || candidates[0].time !== expected.startTime;
}

export function namedCustomerAction(text: string): boolean {
  return /\b(?:please\s+(?:confirm|reply|let|tell|pick|choose|say|send|provide|give|check|call|book|pay|retry)|let me know|tell me|say the word|reply here|pick (?:one|a slot|a time)|account settings|account page|enter (?:the|it)|you (?:need|must|should|will need))\b/iu.test(text);
}

export function namedOperatorAction(text: string): boolean {
  return /\b(?:(?:I|we) (?:will|shall|can)|the (?:team|merchant|provider|colleague|depot)|an? (?:adviser|advisor|agent|operator))\b/iu.test(text);
}

export function namedExpectedTiming(detail: string, text: string): boolean {
  const phrase = /\b(?:by|before|until|within|from|no later than)\s+([^,;.]+)/iu.exec(detail)?.[1];
  const time = /(?:\d{1,2}:\d{2})|\b(?:noon|midday|the hour)\b/iu.exec(phrase ?? '')?.[0];
  if (time === undefined) return false;
  return new RegExp(`\\b${time}\\b`, 'iu').test(text);
}

export function namedPendingState(text: string): boolean {
  return /\b(?:held .* for you|is held for you|tell me which|once .* approv(?:es|ed))\b/iu.test(text);
}

/** Only a missing source the criterion actually depends on can suppress a finding. */
export function missingReplySource(input: {
  readonly channel: string;
  readonly replyComplete: boolean;
  readonly linkedTurnMissing: boolean;
  readonly stepIndependentlyKnown: boolean;
}): 'voice_span_withheld' | 'expected_proof_missing' | undefined {
  if (input.replyComplete && (!input.linkedTurnMissing || input.stepIndependentlyKnown)) return undefined;
  return input.channel === 'voice' ? 'voice_span_withheld' : 'expected_proof_missing';
}

function normalizedTime(value: string | undefined, suffix: string | undefined): string | undefined {
  const parts = /^(\d{1,2}):(\d{2})$/.exec(value ?? '');
  if (parts === null || Number(parts[2]) > 59) return undefined;
  const hour = Number(parts[1]);
  if (suffix === undefined) return hour > 23 ? undefined : `${String(hour).padStart(2, '0')}:${parts[2]}`;
  if (hour < 1 || hour > 12) return undefined;
  const converted = hour % 12 + (suffix.toLowerCase() === 'pm' ? 12 : 0);
  return `${String(converted).padStart(2, '0')}:${parts[2]}`;
}

function validDate(value: string | undefined): value is string {
  if (value === undefined) return false;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}
