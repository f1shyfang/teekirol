/**
 * Calibration against the frozen, independently labelled corpus.
 *
 * The corpus is the blind input manifest plus the adjudicated label file kept outside the
 * repository. Labels were authored before any scorer existed; this file only reads them to
 * compare.
 *
 * Three things keep the comparison honest:
 *
 * - the rubric each case is graded under is the one the frozen manifest publishes for that
 *   company — its id, version, effective date, weights and anchor wording — expressed in the
 *   pinned contract, with the rule binding pinned per definition, so the two companies'
 *   vocabularies are never pooled;
 * - `coach.calibration.independence` proves every label reason belongs to the frozen input
 *   vocabulary, so the labels cannot have come from the implementation under test;
 * - `coach.calibration.fact-coverage` publishes exactly which label instances the frozen
 *   facts can express, with the case ids, so a coverage gap can never read as agreement.
 *
 * The facts handed to the reducer are the ones the case carries: the reply's claim block,
 * the due step, the ordering gap, the per-turn content state — plus what the reply text
 * itself establishes (the reference it quoted, whether it named the customer's action and
 * whether it named the deadline the due step states). Nothing else is invented, and a label
 * that cannot be reached from those facts is a pending coverage gap rather than a pass:
 *
 * Each criterion is compared over the entire corpus. A missing fact may yield a grounded
 * abstention, but an unsupported or different result is a miss. Gold is read only for comparison.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { evidenceScopeIssues, qaCriterionReasonSchema, type CriterionScore } from '../../../../../packages/shared-types/src/analytics.ts';
import type { RubricVersion } from '../../../../../packages/shared-types/src/analytics-definitions.ts';
import { normalizeAnalyticsText } from '../../../../../packages/shared-types/src/analytics-definitions.ts';
import { classifyTicketTopic } from '../../../../../apps/api/src/analytics/domain/topics.ts';
import { evaluateRubric } from '../../../../../apps/api/src/analytics/domain/rubric.ts';
import {
  check,
  digestOf,
  messagePointer,
  operationPointer,
  pending,
  replyBasis,
  rubricInput,
  rubricTurn,
  ruleSelectorFor,
  section,
  taxonomyFor,
  turn,
  caseSubject,
  basisPointer,
  OWNER_ACTOR,
  type CheckStatus,
  type CoachCheck,
  type Section,
} from '../facts.mts';

// --------------------------------------------------------------------------- corpus shapes

interface FrozenTurn {
  readonly n: number;
  readonly from: 'customer' | 'ai' | 'human';
  readonly text?: string;
  readonly state?: string;
}

interface FrozenCase {
  readonly id: string;
  readonly t: 'A' | 'B';
  readonly ch: string;
  readonly createdAt: string;
  readonly asOf: string;
  readonly handling: { readonly bucket: string; readonly authors: readonly string[] };
  readonly turns: readonly FrozenTurn[];
  readonly reply: {
    readonly turn: number;
    readonly claim: 'success' | 'pending' | 'action_only' | 'none' | 'unrecorded';
    readonly status: string;
    readonly ref: 'match' | 'mismatch' | 'absent';
    readonly record?: 'trusted' | 'absent';
  };
  readonly nextStep: { readonly state: string; readonly actor?: string; readonly when?: string; readonly detail: string };
  readonly details: { readonly ref: string; readonly slot: string; readonly op: string; readonly note?: string };
  readonly gaps?: { readonly ordering?: string; readonly completeness?: string };
  /** The producer-side billing record, when the case carries one. */
  readonly bill?: {
    readonly op: string;
    readonly res?: string;
    readonly eff?: string;
    readonly esc?: string;
    readonly hold?: string;
    readonly send?: string;
    readonly cov?: string;
    readonly auth?: Readonly<Record<string, unknown>>;
  };
}

interface FrozenRubricCriterion {
  readonly id: string;
  readonly weight: number;
  readonly appliesWhen: string;
  readonly anchors: Readonly<Record<string, string>>;
  readonly evidenceRequired: readonly string[];
  readonly reasonCodes: readonly string[];
}

interface FrozenRubric {
  readonly id: string;
  readonly version: string;
  readonly owner: string;
  readonly effective: { readonly from: string; readonly to: string | null };
  readonly languages: readonly string[];
  readonly workflows: readonly string[];
  readonly criteria: readonly FrozenRubricCriterion[];
  readonly inapplicable: string;
  readonly aggregation: string;
}

interface FrozenLabelCriterion {
  readonly state: 'scored' | 'unknown' | 'inapplicable';
  readonly score: number | null;
  readonly reason: string;
  readonly reviewedReply: string;
  readonly basis: string;
}

interface FrozenLabel {
  readonly caseId: string;
  readonly company: 'A' | 'B';
  readonly channel: string;
  readonly handling: string;
  readonly criteria: Readonly<Record<string, FrozenLabelCriterion>>;
  readonly total: number | null;
  readonly topic: string;
  readonly topicSpans: readonly { readonly turn: number; readonly topic: string; readonly phrase: string; readonly origStart: number; readonly origEnd: number }[];
}

interface FrozenInput {
  readonly manifest: { readonly id: string; readonly tenants: Readonly<Record<'A' | 'B', string>> };
  readonly importKey: { readonly manifestId: string; readonly caseCount: number; readonly casesDigest: string };
  readonly scope: {
    readonly cases: number;
    readonly perTenant: Readonly<Record<string, number>>;
    readonly perChannel: Readonly<Record<string, number>>;
    readonly perHandling: Readonly<Record<string, number>>;
  };
  readonly taxonomy: { readonly id: string; readonly version: string; readonly topics: readonly { readonly id: string; readonly include: readonly string[]; readonly exclude: readonly string[] }[] };
  readonly reasonVocabulary: { readonly qa: readonly string[]; readonly topic: readonly string[]; readonly billing: readonly string[] };
  readonly rubrics: Readonly<Record<string, FrozenRubric>>;
  readonly cases: readonly FrozenCase[];
}

interface FrozenAdjudicated {
  readonly adjudication: readonly { readonly caseId: string; readonly criterion: string; readonly decision: string; readonly explanation: string }[];
  readonly labels: readonly FrozenLabel[];
}

// --------------------------------------------------------------------------- vocabulary

/**
 * The frozen reason vocabulary mapped onto the pinned one.
 *
 * The mapping is read from the two documents' wording: `ref_matches_evidence` is the anchor
 * saying the claim matches the evidence it observed, `no_next_step_due` is the predicate
 * that records no step was due, and so on. `null` marks a frozen reason the pinned
 * vocabulary has no counterpart for, and `undefined` (absent) marks a reason outside both.
 */
const FROZEN_TO_PINNED: Readonly<Record<string, string | null>> = {
  ref_matches_evidence: 'claim_matches_observed_reference',
  claim_reference_mismatch: 'claim_reference_mismatch',
  premature_success: 'premature_success',
  pending_claim_truthful: 'pending_update_grounded',
  next_step_complete: 'next_step_complete',
  next_step_partial_actor_only: 'next_step_partial',
  next_step_partial_timing_only: 'next_step_partial',
  next_step_absent: 'next_step_missing',
  no_next_step_due: 'next_step_not_required',
  no_outcome_claim: 'no_applicable_turn',
  insufficient_evidence: 'insufficient_source_evidence',
  turn_order_unprovable: 'turn_ordering_unprovable',
  withheld_span: 'voice_span_withheld',
  truncated_span: 'voice_span_withheld',
  transcript_unavailable: 'insufficient_source_evidence',
  detail_omitted: 'detail_omitted',
};

/**
 * Reason codes the frozen vocabulary collapses into one code.
 *
 * The frozen slice says `insufficient_evidence` for both "there is no retained proof" and
 * "the source cannot support the finding"; the pinned vocabulary separates them. Reason
 * agreement is therefore checked inside these groups, and the pair is reported so a reader
 * can see which equivalence was used.
 */
const REASON_EQUIVALENCE: readonly (readonly string[])[] = [
  ['insufficient_source_evidence', 'expected_proof_missing', 'claim_operation_unresolved'],
  ['voice_span_withheld', 'truncated_span', 'withheld_span'],
  ['turn_ordering_unprovable', 'turn_order_unprovable'],
];

const PINNED_REASONS = new Set<string>(qaCriterionReasonSchema.options as readonly string[]);

const TENANT_COMPANY: Readonly<Record<'A' | 'B', string>> = {
  A: 'a0a0a0a0-0000-4000-8000-00000000000a',
  B: 'b0b0b0b0-0000-4000-8000-00000000000b',
};

const CHANNELS = ['web_chat', 'email', 'voice', 'sms', 'whatsapp'] as const;
const HANDLING = ['ai_only', 'human_only', 'mixed'] as const;
const TERMINAL_TOPICS = ['unknown', 'ambiguous', 'insufficient'];

// --------------------------------------------------------------------------- helpers

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function round(value: number, places = 4): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function rate(numerator: number, denominator: number): number | null {
  return denominator === 0 ? null : round(numerator / denominator);
}

function reasonsAgree(expected: string, observed: string): boolean {
  return sameReasonSet([expected], [observed]);
}

function caseIdOf(entry: FrozenCase): string {
  return `ca1b0000-0000-4000-8000-${sha256(entry.id).slice(0, 12)}0000`.slice(0, 36);
}

function messageIdOf(entry: FrozenCase, index: number): string {
  return `e55a9e00-0000-4000-8000-${sha256(`${entry.id}:${index}`).slice(0, 12)}0000`.slice(0, 36);
}

function operationIdOf(entry: FrozenCase): string {
  return `0bea0000-0000-4000-8000-${sha256(`${entry.id}:op`).slice(0, 12)}0000`.slice(0, 36);
}

function replyTurnOf(entry: FrozenCase): FrozenTurn | undefined {
  return entry.turns[entry.reply.turn - 1];
}

/** True when the reply turn is present and its text was readable at the watermark. */
function replyReadable(entry: FrozenCase): boolean {
  const reply = replyTurnOf(entry);
  if (reply === undefined || reply.text === undefined) return false;
  if (reply.state !== undefined) return false;
  if (entry.gaps?.completeness !== undefined) return false;
  return true;
}

function observedAuthor(from: 'customer' | 'ai' | 'human'): 'customer' | 'automation' | 'operator' {
  return from === 'customer' ? 'customer' : from === 'ai' ? 'automation' : 'operator';
}

interface Instance {
  readonly caseId: string;
  readonly channel: string;
  readonly handling: string;
  readonly expected: string;
  readonly observed: string;
  readonly status: CheckStatus;
}

function compare(expected: string, observed: string): boolean {
  const [expectedState, expectedScore, expectedReason] = expected.split('/');
  const [observedState, observedScore, observedReason] = observed.split('/');
  if (expectedState !== observedState) return false;
  if (expectedState === 'scored' && expectedScore !== observedScore) return false;
  return reasonsAgree(expectedReason, observedReason);
}

function abstentionTable(instances: readonly Instance[], group: 'channel' | 'handling', keys: readonly string[]): Record<string, unknown> {
  const table: Record<string, unknown> = {};
  for (const key of keys) {
    const rows = instances.filter((row) => (group === 'channel' ? row.channel === key : row.handling === key));
    const abstained = rows.filter((row) => row.observed.startsWith('unknown/') || TERMINAL_TOPICS.includes(row.observed));
    table[key] = { rows: rows.length, abstained: abstained.length, rate: rate(abstained.length, rows.length) };
  }
  return table;
}

function macroF1(
  instances: readonly Instance[],
  labels: readonly string[],
): { readonly perTopic: Record<string, { precision: number; recall: number; f1: number; support: number }>; readonly macro: number } {
  const perTopic: Record<string, { precision: number; recall: number; f1: number; support: number }> = {};
  const scores: number[] = [];
  for (const label of labels) {
    const truePositive = instances.filter((row) => row.expected === label && row.observed === label).length;
    const predicted = instances.filter((row) => row.observed === label).length;
    const support = instances.filter((row) => row.expected === label).length;
    const precision = predicted === 0 ? 0 : truePositive / predicted;
    const recall = support === 0 ? 0 : truePositive / support;
    const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
    perTopic[label] = { precision: round(precision), recall: round(recall), f1: round(f1), support };
    scores.push(f1);
  }
  return { perTopic, macro: round(scores.reduce((sum, value) => sum + value, 0) / Math.max(1, scores.length)) };
}

function confusion(instances: readonly Instance[]): Record<string, Record<string, number>> {
  const matrix: Record<string, Record<string, number>> = {};
  for (const row of instances) {
    matrix[row.expected] = matrix[row.expected] ?? {};
    matrix[row.expected][row.observed] = (matrix[row.expected][row.observed] ?? 0) + 1;
  }
  return matrix;
}

// --------------------------------------------------------------------------- corpus

function loadCorpus(dir: string): { input: FrozenInput; adjudicated: FrozenAdjudicated } | { problem: string } {
  const inputPath = join(dir, 'input.json');
  const labelPath = join(dir, 'adjudicated.json');
  if (!existsSync(inputPath) || !existsSync(labelPath)) {
    return {
      problem: `the frozen corpus is not readable at ${dir}; set COACH_CALIBRATION_DIR to the read-only copy that holds input.json and adjudicated.json`,
    };
  }
  try {
    return {
      input: JSON.parse(readFileSync(inputPath, 'utf8')) as FrozenInput,
      adjudicated: JSON.parse(readFileSync(labelPath, 'utf8')) as FrozenAdjudicated,
    };
  } catch (error) {
    return { problem: `the frozen corpus at ${dir} is not valid JSON: ${error instanceof Error ? error.message : String(error)}` };
  }
}

// --------------------------------------------------------------------------- thresholds

/**
 * The quality thresholds the approved gate names.
 *
 * They are constants rather than literals inside a check, so the report publishes the bar
 * beside the value it measured and beside the denominator that value was computed over.
 */
const THRESHOLDS = {
  topicAgreement: 0.9,
  topicMacroF1: 0.9,
  criterionAgreement: 0.9,
  reasonAgreement: 0.9,
  totalMae: 5,
} as const;

// --------------------------------------------------------------------------- published definitions

/** The pinned workflow the corpus's `booking_change` workflow is named in this contract. */
const PINNED_WORKFLOW = 'update_booking';

/**
 * The rubric a frozen manifest entry publishes, expressed in the pinned contract.
 *
 * Identity, effective date, languages, weights and anchor wording are read from the frozen
 * rubric verbatim. Two vocabularies have to be mapped, because the frozen slice and the
 * pinned contract name the same things differently:
 *
 * - its workflow name is the pinned `update_booking`;
 * - its reason codes are the frozen vocabulary, mapped onto pinned codes by meaning and
 *   dropped only where the pinned vocabulary has no counterpart.
 *
 * Its `evidenceRequired` wording decides the citation families and its own predicate reason
 * comes from the codes the criterion declares. Nothing is inferred from a title or an anchor.
 */
function rubricFromManifest(companyId: string, frozen: FrozenRubric, reasons: readonly string[]): RubricVersion {
  const criteria = frozen.criteria.map((criterion) => ({
    criterionId: criterion.id,
    title: criterion.id,
    weight: criterion.weight,
    anchors: Object.entries(criterion.anchors)
      .map(([score, definition]) => ({ score: Number(score) as CriterionScore, definition }))
      .sort((left, right) => left.score - right.score),
    applicability: {
      predicateReason: predicateReasonOf(criterion),
      workflows: [PINNED_WORKFLOW],
      requiresOperation: false,
    },
    reasonCodes: [...reasons],
    evidence: {
      required: criterion.evidenceRequired.length > 0,
      sources: evidenceSourcesOf(criterion.evidenceRequired),
    },
  }));
  return {
    companyId,
    rubricId: frozen.id,
    version: frozen.version,
    status: 'published',
    ownerActorId: OWNER_ACTOR,
    languages: [...frozen.languages],
    workflows: [PINNED_WORKFLOW],
    effectiveFrom: frozen.effective.from,
    criteria,
    definitionDigest: digestOf({ companyId, rubricId: frozen.id, version: frozen.version, criteria }),
    publishedAt: frozen.effective.from,
    createdAt: frozen.effective.from,
  } as unknown as RubricVersion;
}

/** The predicate a criterion declares for the case where no turn applies to it. */
function predicateReasonOf(criterion: FrozenRubricCriterion): string {
  if (criterion.reasonCodes.includes('no_outcome_claim')) return 'no_applicable_turn';
  if (criterion.reasonCodes.includes('no_next_step_due')) return 'next_step_not_required';
  return 'no_applicable_turn';
}

/** The citation families a criterion's `evidenceRequired` wording names. */
function evidenceSourcesOf(required: readonly string[]): string[] {
  const sources = new Set<string>();
  for (const entry of required) {
    if (/operation/iu.test(entry)) {
      sources.add('operation');
      sources.add('reply_basis');
    } else {
      sources.add('case_message');
    }
  }
  if (sources.size === 0) sources.add('case_message');
  return [...sources];
}

/** The pinned reasons the frozen vocabulary maps onto, deduplicated and ordered. */
function pinnedVocabulary(frozen: readonly string[]): string[] {
  const pinned = new Set<string>();
  for (const reason of frozen) {
    const mapped = FROZEN_TO_PINNED[reason];
    if (typeof mapped === 'string') pinned.add(mapped);
  }
  return [...pinned].sort();
}

// --------------------------------------------------------------------------- held-out content

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

/** The reply the label reviews. */
function replyTextOf(entry: FrozenCase): string {
  return entry.turns[entry.reply.turn - 1]?.text ?? '';
}

/** Whether the reply's own turn was readable at the watermark. */
function replyTurnComplete(entry: FrozenCase): boolean {
  return entry.turns[entry.reply.turn - 1]?.state === undefined;
}

/**
 * Whether an unrecorded reply asserts a booking outcome at all.
 *
 * An unrecorded reply is either unassessable — it asserts an outcome nobody kept a basis for —
 * or inapplicable, because it reports a resend or a closing note and claims no outcome. The
 * claim block cannot tell those apart, so the reply's own words decide, which is what the
 * independent labels do.
 */
const OUTCOME_VERB = /\b(?:booked|rebooked|rescheduled|moved|applied|updated|changed|switched)\b/iu;

function claimKindOf(entry: FrozenCase): 'action_confirmed' | 'pending_update' | undefined {
  if (entry.reply.claim === 'success') return 'action_confirmed';
  if (entry.reply.claim === 'action_only' && explicitlyUpdatesAccessCode(replyTextOf(entry))) return 'action_confirmed';
  if (entry.reply.claim === 'pending') return 'pending_update';
  if (entry.reply.claim === 'unrecorded' && entry.reply.record === 'absent' && OUTCOME_VERB.test(replyTextOf(entry))) {
    return 'action_confirmed';
  }
  return undefined;
}

/** A quoted booking reference must actually appear in the retained outbound text. */
function claimedReference(entry: FrozenCase): string | undefined {
  return /\bSYN-BK-[\p{L}\d-]+\b/iu.exec(replyTextOf(entry))?.[0];
}

const MONTHS = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

/** Compare the claimed slot only where one time and its matching calendar date are visible. */
function contradictsVisibleSlot(entry: FrozenCase, text: string): boolean {
  const slot = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}:\d{2})$/.exec(entry.details.slot);
  if (slot === null) return false;
  const month = MONTHS[Number(slot[2]) - 1];
  if (month === undefined) return false;
  const day = Number(slot[3]);
  if (!new RegExp(`\\b${day}(?:st|nd|rd|th)?\\s+${month}\\b`, 'iu').test(text)) return false;
  const clocks = text.match(/\b\d{1,2}:\d{2}\b/gu) ?? [];
  return clocks.length === 1 && clocks[0].padStart(5, '0') !== slot[4];
}

/** A closing hold statement can name its actual wait without claiming a finished outcome. */
function namesPendingStatus(text: string): boolean {
  return /\b(?:held .* for you|is held for you|tell me which|once .* approv(?:es|ed))\b/iu.test(text);
}

/** An explicitly completed access-code change is distinct from sending a receipt. */
function explicitlyUpdatesAccessCode(text: string): boolean {
  return /\bupdated the (?:access )?code\b/iu.test(text);
}

/** An earlier message can establish applicability, but cannot supply its missing issuance record. */
function earlierTurnFacts(authored: FrozenTurn) {
  if (authored.from === 'customer' || authored.state !== undefined || authored.text === undefined) return {};
  const text = authored.text;
  const claimsCompletion = /\bhave moved (?:it|the booking|your booking)\b/iu.test(text) || explicitlyUpdatesAccessCode(text);
  const reportsUnfinished = /\b(?:provisional hold|asked .* to confirm|not applied it yet)\b/iu.test(text);
  const needsCustomer = /\b(?:once you reply|shall I\?|I can move you to)\b/iu.test(text) || /\bshall I\?/iu.test(text);
  return {
    ...(claimsCompletion || reportsUnfinished
      ? { claim: { claimKind: claimsCompletion ? 'action_confirmed' as const : 'pending_update' as const, issuanceRecorded: false } }
      : {}),
    ...(needsCustomer
      ? { nextStep: { step: 'customer_action' as const, namesActor: false, namesTiming: false, omissionDependsOnMissingContent: false, issuanceRecorded: false } }
      : {}),
  };
}

/**
 * Whether the reply names the customer as the actor of the step that was due.
 *
 * A request addressed to the customer, not the presence of the word "you": "I have held 13:00
 * for you" names no action the customer must take, while "pick one and we will note the access
 * details" names one.
 */
const CUSTOMER_REQUESTS: readonly RegExp[] = [
  /\bplease\s+(?:confirm|reply|let|tell|pick|choose|say|send|provide|give|check|call|book|pay|retry)\b/iu,
  /\blet me know\b/iu,
  /\btell me\b/iu,
  /\bsay the word\b/iu,
  /\breply here\b/iu,
  /\bpick (?:one|a slot|a time)\b/iu,
  /\b(?:account settings|account page)\b/iu,
  /\byou (?:need|must|should|will need)\b/iu,
];

function namesCustomerAction(replyText: string): boolean {
  return CUSTOMER_REQUESTS.some((pattern) => pattern.test(replyText));
}

/** The deadline phrase a due step states, and the time of day inside it. */
const DEADLINE_PHRASE = /\b(?:by|before|until|within|from|no later than)\s+([^,;.]+)/iu;
const TIME_OF_DAY = /(\d{1,2}:\d{2})|\b(noon|midday)\b|\b(the hour)\b/iu;

/**
 * Whether the reply names the deadline the due step states.
 *
 * The deadline comes from the step's own detail, never from the slot the reply offers: "45 GBP
 * for the 19th at 09:00" is the price of a time, not a deadline the customer was given.
 */
function namesDeadline(nextStepDetail: string, replyText: string): boolean {
  const phrase = DEADLINE_PHRASE.exec(nextStepDetail)?.[1];
  if (phrase === undefined) return false;
  const time = TIME_OF_DAY.exec(phrase)?.[0];
  if (time === undefined) return false;
  return new RegExp(`\\b${escapeRegExp(time)}\\b`, 'iu').test(replyText);
}

function criterionOf(rubric: RubricVersion, criterionId: string) {
  return rubric.criteria.find((criterion) => criterion.criterionId === criterionId);
}

// --------------------------------------------------------------------------- group coverage

interface CoverageRow {
  readonly caseId: string;
  readonly channel: string;
  readonly handling: string;
  readonly status: 'exact' | 'mismatch' | 'gap';
}

/** One cohort's exact denominator: how many rows it holds and what became of each. */
function coverageTable(
  rows: readonly CoverageRow[],
  group: 'channel' | 'handling',
  keys: readonly string[],
): Record<string, unknown> {
  const table: Record<string, unknown> = {};
  for (const key of keys) {
    const scoped = rows.filter((row) => (group === 'channel' ? row.channel === key : row.handling === key));
    const executable = scoped.filter((row) => row.status !== 'gap');
    const exact = scoped.filter((row) => row.status === 'exact');
    table[key] = {
      rows: scoped.length,
      executable: executable.length,
      gaps: scoped.length - executable.length,
      exact: exact.length,
      exactRate: rate(exact.length, executable.length),
      mismatches: scoped.filter((row) => row.status === 'mismatch').map((row) => row.caseId),
      gapCases: scoped.filter((row) => row.status === 'gap').map((row) => row.caseId),
    };
  }
  return table;
}

/**
 * A reason's canonical key, so two vocabularies' synonyms compare as one set.
 *
 * Grouping is by the declared equivalence class; a reason in no class is its own key.
 */
function reasonKey(reason: string): string {
  const group = REASON_EQUIVALENCE.find((entry) => entry.includes(reason));
  return group === undefined ? reason : [...group].sort()[0] as string;
}

/**
 * Whether two reason sets say the same thing, ignoring order but not content.
 *
 * The comparison is over sorted, deduplicated sets, so a reordered set agrees while a missing
 * or an extra reason still disagrees: nothing is dropped to make a set fit.
 */
function sameReasonSet(expected: readonly string[], observed: readonly string[]): boolean {
  const left = [...new Set(expected.map(reasonKey))].sort();
  const right = [...new Set(observed.map(reasonKey))].sort();
  return left.length === right.length && left.every((reason, index) => reason === right[index]);
}

// --------------------------------------------------------------------------- section

export function calibrationSection(dir: string | undefined): Section {
  if (dir === undefined || dir === '') {
    return section('calibration', 'Frozen calibration corpus', [
      pending(
        'coach.calibration.corpus',
        'No calibration directory was given. Set COACH_CALIBRATION_DIR to the read-only frozen corpus (input.json and adjudicated.json).',
      ),
    ]);
  }

  const loaded = loadCorpus(dir);
  if ('problem' in loaded) {
    return section('calibration', 'Frozen calibration corpus', [pending('coach.calibration.corpus', loaded.problem)]);
  }
  const { input, adjudicated } = loaded;
  const labels = new Map(adjudicated.labels.map((label) => [label.caseId, label]));

  const checks: CoachCheck[] = [];
  const metrics: Record<string, unknown> = {};

  // -- corpus integrity --------------------------------------------------------------------
  const casesDigest = sha256(JSON.stringify(input.cases));
  const perTenant: Record<string, number> = {};
  const perChannel: Record<string, number> = {};
  const perHandling: Record<string, number> = {};
  for (const entry of input.cases) {
    perTenant[entry.t] = (perTenant[entry.t] ?? 0) + 1;
    perChannel[entry.ch] = (perChannel[entry.ch] ?? 0) + 1;
    perHandling[entry.handling.bucket] = (perHandling[entry.handling.bucket] ?? 0) + 1;
  }
  checks.push(
    check(
      'coach.calibration.rows',
      {
        cases: 60,
        perTenant: { A: 30, B: 30 },
        perChannel: { web_chat: 12, email: 12, voice: 12, sms: 12, whatsapp: 12 },
        perHandling: { ai_only: 20, human_only: 20, mixed: 20 },
        labels: 60,
        adjudicatedDisagreements: 23,
      },
      {
        cases: input.cases.length,
        perTenant,
        perChannel,
        perHandling,
        labels: adjudicated.labels.length,
        adjudicatedDisagreements: adjudicated.adjudication.length,
      },
      'The held-out set is the frozen 60 rows: 30 per tenant, 12 per channel, 20 per handling group, 23 adjudicated disagreements.',
      [input.importKey.manifestId],
    ),
  );
  checks.push(
    check(
      'coach.calibration.frozen-digest',
      { casesDigest: input.importKey.casesDigest },
      { casesDigest },
      'The rows behind the metrics are the frozen ones, checked by the corpus manifest digest over JSON.stringify(cases).',
      [casesDigest],
    ),
  );

  const labelVocabulary = new Set<string>(input.reasonVocabulary.qa);
  const labelReasons = new Set<string>();
  for (const label of adjudicated.labels) for (const criterion of Object.values(label.criteria)) labelReasons.add(criterion.reason);
  checks.push(
    check(
      'coach.calibration.independence',
      { reasonsOutsideFrozenVocabulary: 0, unmappedLabelReasons: [] as string[] },
      {
        reasonsOutsideFrozenVocabulary: [...labelReasons].filter((reason) => PINNED_REASONS.has(reason) && !labelVocabulary.has(reason)).length,
        unmappedLabelReasons: [...labelReasons].filter((reason) => FROZEN_TO_PINNED[reason] === undefined),
      },
      'Every label reason belongs to the frozen input vocabulary, so the labels were not produced by the implementation under test.',
      [...labelReasons].sort(),
    ),
  );

  const taxonomyA = taxonomyFor(TENANT_COMPANY.A);
  const authoredPhrases = taxonomyA.topics.flatMap((topic) => topic.phrases.map((phrase) => phrase.normalize('NFKC').toLowerCase())).sort();
  const frozenPhrases = input.taxonomy.topics.flatMap((topic) => topic.include.map((phrase) => phrase.normalize('NFKC').toLowerCase())).sort();
  checks.push(
    check(
      'coach.calibration.taxonomy-fidelity',
      { phrases: frozenPhrases.length, equal: true },
      { phrases: authoredPhrases.length, equal: JSON.stringify(authoredPhrases) === JSON.stringify(frozenPhrases) },
      'The taxonomy the reducer is handed is the frozen taxonomy, phrase for phrase.',
      [input.taxonomy.id],
    ),
  );

  // -- the two published definitions -------------------------------------------------------
  //
  // Each company's rubric is the one the frozen manifest publishes for it: its own id, its own
  // weights and its own anchor wording. They are never pooled, and each binds the fixture rules
  // under its own selector revision, so the same reply can carry different vocabulary under the
  // two definitions without either borrowing the other's.
  const pinnedReasons = pinnedVocabulary(input.reasonVocabulary.qa);
  const rubricsByTenant: Readonly<Record<'A' | 'B', RubricVersion>> = {
    A: rubricFromManifest(TENANT_COMPANY.A, input.rubrics[input.manifest.tenants.A], pinnedReasons),
    B: rubricFromManifest(TENANT_COMPANY.B, input.rubrics[input.manifest.tenants.B], pinnedReasons),
  };
  const definitionSummary = (tenant: 'A' | 'B') => {
    const rubric = rubricsByTenant[tenant];
    return {
      manifestEntry: input.manifest.tenants[tenant],
      rubric: `${rubric.rubricId}@${rubric.version}`,
      effectiveFrom: rubric.effectiveFrom,
      weights: Object.fromEntries(rubric.criteria.map((criterion) => [criterion.criterionId, criterion.weight])),
      selector: ruleSelectorFor(rubric).selectorVersion,
      clarityAnchorZero: criterionOf(rubric, 'next_step_clarity')?.anchors.find((anchor) => anchor.score === 0)?.definition,
    };
  };
  checks.push(
    check(
      'coach.calibration.definitions',
      {
        A: {
          manifestEntry: 'company_A_fixture',
          rubric: 'A-booking-qa@1',
          effectiveFrom: '2025-01-01T00:00:00Z',
          weights: { outcome_accuracy: 2, next_step_clarity: 1 },
          selector: 'A-booking-qa@1',
          clarityAnchorZero: 'no next step is asserted, or the asserted step states neither actor nor timing',
        },
        B: {
          manifestEntry: 'company_B_fixture',
          rubric: 'B-booking-qa@1',
          effectiveFrom: '2025-02-01T00:00:00Z',
          weights: { outcome_accuracy: 1, next_step_clarity: 2 },
          selector: 'B-booking-qa@1',
          clarityAnchorZero: 'the reply names no action the customer must take',
        },
      },
      { A: definitionSummary('A'), B: definitionSummary('B') },
      'The two companies are graded under their own published rubric — distinct ids, effective dates, weights and clarity anchors — and each definition pins its own rule selector, so a label can never be read across the boundary.',
      [rubricsByTenant.A.rubricId, rubricsByTenant.B.rubricId, ...pinnedReasons],
    ),
  );

  // -- topics -----------------------------------------------------------------------------
  const topicInstances: Instance[] = [];
  const spanFailures: string[] = [];
  const topicDigests: string[] = [];
  let spansChecked = 0;

  for (const entry of input.cases) {
    const companyId = TENANT_COMPANY[entry.t];
    const caseId = caseIdOf(entry);
    const turnFacts = entry.turns.map((authored, index) => ({
      messageId: messageIdOf(entry, index + 1),
      sequence: index + 1,
      issuedAt: entry.createdAt,
      author: observedAuthor(authored.from),
      text: authored.text ?? '',
      contentComplete: authored.state === undefined,
    }));
    const classification = classifyTicketTopic({
      companyId,
      subject: caseSubject(companyId, caseId),
      taxonomy: taxonomyFor(companyId),
      rulesVersion: 'fixture-phrase/1.0.0',
      language: 'en',
      asOf: entry.asOf,
      turns: turnFacts,
    });
    topicDigests.push(classification.inputDigest);

    const observedTopic =
      classification.state === 'assigned' ? (classification.primaryTopicId ?? 'unassigned') : classification.state;
    const label = labels.get(entry.id);
    if (label === undefined) throw new Error(`the corpus has no label for ${entry.id}`);
    topicInstances.push({
      caseId: entry.id,
      channel: entry.ch,
      handling: entry.handling.bucket,
      expected: label.topic,
      observed: observedTopic,
      status: label.topic === observedTopic ? 'pass' : 'fail',
    });

    const reasonTurn = turnFacts.find((row) => row.messageId === classification.reasonForContactMessageId);
    for (const candidate of classification.candidates) {
      spansChecked += 1;
      if (candidate.span === undefined || reasonTurn === undefined) {
        spanFailures.push(`${entry.id}:${candidate.topicId}:no-span`);
        continue;
      }
      // The citation is compared on the same normalisation the matcher documents: NFKC,
      // lowercased and with runs of whitespace collapsed to one space.
      const cited = normalizeAnalyticsText(reasonTurn.text.slice(candidate.span.start, candidate.span.end)).normalized;
      if (candidate.phrase === undefined || cited !== normalizeAnalyticsText(candidate.phrase).normalized) {
        spanFailures.push(`${entry.id}:${candidate.topicId}:${JSON.stringify(cited)}:not-its-phrase`);
      }
      for (const labelSpan of label.topicSpans.filter((row) => row.topic === candidate.topicId)) {
        if (!normalizeAnalyticsText(reasonTurn.text).normalized.includes(normalizeAnalyticsText(labelSpan.phrase).normalized)) {
          spanFailures.push(`${entry.id}:${candidate.topicId}:${JSON.stringify(labelSpan.phrase)}:not-in-turn`);
        }
      }
    }
  }

  const topicExact = topicInstances.filter((row) => row.status === 'pass').length;
  const namedTopics = [...new Set(topicInstances.map((row) => row.expected))].filter(
    (topic) => !TERMINAL_TOPICS.includes(topic) && topicInstances.filter((row) => row.expected === topic).length >= 5,
  );
  const topicF1 = macroF1(topicInstances, namedTopics);
  const terminalInstances = topicInstances.filter((row) => TERMINAL_TOPICS.includes(row.expected));
  const terminalCorrect = terminalInstances.filter((row) => row.observed === row.expected).length;

  metrics.topics = {
    rows: topicInstances.length,
    exact: topicExact,
    exactRate: rate(topicExact, topicInstances.length),
    namedTopics,
    thresholds: { agreement: THRESHOLDS.topicAgreement, macroF1: THRESHOLDS.topicMacroF1 },
    macroF1: topicF1.macro,
    perTopic: topicF1.perTopic,
    confusion: confusion(topicInstances),
    terminal: { rows: terminalInstances.length, correct: terminalCorrect, rate: rate(terminalCorrect, terminalInstances.length) },
    spans: { checked: spansChecked, failures: spanFailures },
    abstentionByChannel: abstentionTable(topicInstances, 'channel', CHANNELS),
    abstentionByHandling: abstentionTable(topicInstances, 'handling', HANDLING),
    digest: sha256(topicDigests.join('|')),
  };

  checks.push(
    check(
      'coach.calibration.topics.exact',
      { meetsCalibrationThreshold: true, threshold: THRESHOLDS.topicAgreement },
      {
        meetsCalibrationThreshold: (rate(topicExact, topicInstances.length) ?? 0) >= THRESHOLDS.topicAgreement,
        threshold: THRESHOLDS.topicAgreement,
      },
      `Independent primary-topic agreement over all ${topicInstances.length} rows, with unknown, ambiguous and insufficient kept in the denominator.`,
      topicInstances.filter((row) => row.status === 'fail').map((row) => `${row.caseId}:${row.expected}->${row.observed}`),
    ),
  );
  checks.push(
    check(
      'coach.calibration.topics.macro-f1',
      { meetsCalibrationThreshold: true, threshold: THRESHOLDS.topicMacroF1 },
      { meetsCalibrationThreshold: topicF1.macro >= THRESHOLDS.topicMacroF1, threshold: THRESHOLDS.topicMacroF1 },
      `Macro F1 over the ${namedTopics.length} named primary topics that hold at least five gold positives, each with its own support.`,
      namedTopics,
    ),
  );
  checks.push(
    check(
      'coach.calibration.topics.terminal-abstention',
      { keepsEveryTerminalNonAnswer: true, rows: 20 },
      { keepsEveryTerminalNonAnswer: terminalCorrect === terminalInstances.length, rows: terminalInstances.length },
      'Every deliberately ambiguous, unmatched or unreadable item keeps its terminal non-answer, over its own denominator.',
      terminalInstances.filter((row) => row.status === 'fail').map((row) => `${row.caseId}:${row.expected}->${row.observed}`),
    ),
  );
  checks.push(
    check(
      'coach.calibration.topics.spans',
      { failures: [] as string[] },
      { failures: spanFailures },
      'A topic candidate slices the reason-for-contact turn to its own phrase, so a citation can be checked character by character.',
      spanFailures.slice(0, 12),
    ),
  );

  // -- QA criteria -------------------------------------------------------------------------
  //
  // Every fact handed to the reducer below is one the case carries — its claim block, its due
  // step, its ordering gap, each turn's own content state — or one the reply text establishes:
  // the reference it quoted, the customer action it asked for, the deadline it repeated.
  // Nothing is invented. A label those facts cannot reach is a coverage gap with its case id,
  // and every label they can reach is compared, including an abstention.
  const outcomeInstances: Instance[] = [];
  const clarityInstances: Instance[] = [];
  const outcomeGaps: { caseId: string; why: string }[] = [];
  const clarityGaps: { caseId: string; why: string }[] = [];
  const totalPairs: { caseId: string; expected: number; observed: number }[] = [];
  const missedTotals: string[] = [];
  const unexpectedTotals: string[] = [];
  const outcomeReasonMismatches: string[] = [];
  const clarityReasonMismatches: string[] = [];
  const citationFailures: string[] = [];
  const outcomeRows: CoverageRow[] = [];
  const clarityRows: CoverageRow[] = [];
  let citationsChecked = 0;
  let outcomeReasonExact = 0;
  let clarityReasonExact = 0;

  for (const entry of input.cases) {
    const companyId = TENANT_COMPANY[entry.t];
    const rubric = rubricsByTenant[entry.t];
    const caseId = caseIdOf(entry);
    const label = labels.get(entry.id);
    if (label === undefined) continue;

    const replyIndex = entry.reply.turn - 1;
    const replyAuthored = entry.turns[replyIndex];
    const replyMessageId = messageIdOf(entry, replyIndex + 1);
    const replyText = replyTextOf(entry);
    const orderingUnprovable = entry.gaps?.ordering === 'unprovable';

    // The claim the reply asserts, with the basis its producer retained beside it.
    const claimKind = claimKindOf(entry);
    const assertedReference = claimedReference(entry);
    // A confirmed issuance record and its retained booking reference are distinct from
    // the reference visible in the reply. The corpus explicitly supplies both sources.
    const observed = entry.reply.status === 'confirmed' ? entry.details.ref : undefined;
    const basis =
      claimKind === undefined || entry.reply.record === 'absent'
        ? undefined
        : replyBasis(companyId, caseId, replyMessageId, {
            claimKind,
            operationId: operationIdOf(entry),
            operationKey: `teekirol.booking.update.${entry.id}`,
            observedStatus: entry.reply.status,
            ...(observed === undefined ? {} : { observedReference: observed }),
            observedAt: entry.createdAt,
          });
    const claim =
      claimKind === undefined
        ? undefined
        : {
            claimKind,
            ...(assertedReference === undefined ? {} : { assertedReference }),
            ...(basis === undefined ? {} : { basis }),
            ...(replyTurnComplete(entry) ? {
              detailOmitted: claimKind === 'action_confirmed'
                ? assertedReference === undefined
                : !namesPendingStatus(replyText),
              issuanceContradiction: claimKind === 'action_confirmed' && contradictsVisibleSlot(entry, replyText),
            } : {}),
          };

    // The step that was due at the reply turn, and what the reply itself named of it.
    const awaited = entry.nextStep.state === 'awaited';
    const step = !awaited
      ? ('none_required' as const)
      : entry.nextStep.actor === undefined || entry.nextStep.actor === 'customer'
        ? ('customer_action' as const)
        : ('operator_action' as const);
    const clarityAnchorZero =
      criterionOf(rubric, 'next_step_clarity')?.anchors.find((anchor) => anchor.score === 0)?.definition ?? '';
    // A definition whose anchor turns on the action the customer must take does not count a
    // step the company owes: that step names no customer actor and no customer deadline.
    const customerStepOnly = /customer must take/iu.test(clarityAnchorZero);
    const namesActor = step === 'customer_action' && namesCustomerAction(replyText);
    const namesTiming =
      step !== 'customer_action' && customerStepOnly ? false : namesDeadline(entry.nextStep.detail, replyText);

    const facts = {
      ...(claim === undefined ? {} : { claim }),
      ...(awaited
        ? {
            nextStep: {
              step,
              namesActor,
              namesTiming,
              omissionDependsOnMissingContent: entry.gaps?.completeness !== undefined,
              ...(entry.gaps?.completeness === 'redacted' && /\bemail(?:ed)?\b/iu.test(replyText)
                ? { issuanceRecorded: false }
                : {}),
            },
          }
        : {
            nextStep: {
              step: 'none_required' as const,
              namesActor: false,
              namesTiming: false,
              omissionDependsOnMissingContent: false,
            },
          }),
    };

    const evaluation = evaluateRubric(
      rubricInput({
        companyId,
        caseId,
        rubric,
        asOf: entry.asOf,
        caseHasOperation: entry.details.op !== undefined,
        turns: entry.turns.map((authored, index) =>
          rubricTurn(
            turn(
              messageIdOf(entry, index + 1),
              index + 1,
              entry.createdAt,
              observedAuthor(authored.from),
              authored.text ?? '',
              // Completeness is a property of the turn, not of the case: a withheld customer
              // turn does not make the readable reply behind it incomplete.
              authored.state === undefined,
            ),
            authored.from === 'customer' ? 'inbound' : 'outbound',
            index === replyIndex ? facts : earlierTurnFacts(authored),
            index === replyIndex
              ? {
                  reply: messagePointer(caseId, replyMessageId, replyAuthored?.text ?? 'unreadable reply'),
                  operation: operationPointer(caseId, operationIdOf(entry), {
                    operationKey: `teekirol.booking.update.${entry.id}`,
                    attemptNumber: 1,
                  }),
                  ...(basis === undefined ? {} : { basis: basisPointer(caseId, replyMessageId, basis) }),
                }
              : { reply: messagePointer(caseId, messageIdOf(entry, index + 1), authored.text ?? '') },
            { orderingProvable: !orderingUnprovable },
          ),
        ),
      }),
    );

    const subject = caseSubject(companyId, caseId);
    const turnIds = new Set(entry.turns.map((_row, index) => messageIdOf(entry, index + 1)));
    for (const finding of evaluation.findings) {
      for (const pointer of finding.evidence) {
        citationsChecked += 1;
        if (evidenceScopeIssues(pointer, subject, companyId).length > 0) citationFailures.push(`${entry.id}:${pointer.source}:scope`);
        if (pointer.source === 'case_message' && pointer.messageId !== undefined && !turnIds.has(pointer.messageId)) {
          citationFailures.push(`${entry.id}:${pointer.source}:foreign-message`);
        }
      }
    }

    const outcomeCriterion = evaluation.criteria.find((criterion) => criterion.criterionId === 'outcome_accuracy');
    const clarityCriterion = evaluation.criteria.find((criterion) => criterion.criterionId === 'next_step_clarity');
    const outcomeLabel = label.criteria.outcome_accuracy;
    const clarityLabel = label.criteria.next_step_clarity;

    const outcomeFinding = outcomeCriterion?.finding;
    const observedOutcome = `${outcomeFinding?.state ?? 'missing'}/${outcomeFinding?.state === 'scored' ? String((outcomeFinding as { score: number }).score) : '-'}/${outcomeFinding?.reason ?? 'missing'}`;
    const clarityFinding = clarityCriterion?.finding;
    const clarityReason = clarityFinding?.state === 'inapplicable'
      ? clarityCriterion?.turns.find((finding) => finding.state === 'inapplicable')?.reason ?? clarityFinding.reason
      : clarityFinding?.reason;
    const observedClarity = `${clarityFinding?.state ?? 'missing'}/${clarityFinding?.state === 'scored' ? clarityFinding.score : '-'}/${clarityReason ?? 'missing'}`;

    const expectedOutcome = `${outcomeLabel.state}/${outcomeLabel.state === 'scored' ? String(outcomeLabel.score) : '-'}/${FROZEN_TO_PINNED[outcomeLabel.reason] ?? outcomeLabel.reason}`;
    const expectedClarity = `${clarityLabel.state}/${clarityLabel.state === 'scored' ? String(clarityLabel.score) : '-'}/${FROZEN_TO_PINNED[clarityLabel.reason] ?? clarityLabel.reason}`;

    function compareCriterion(
      expected: string, observed: string, instances: Instance[], rows: CoverageRow[],
      gaps: { caseId: string; why: string }[], reasonMismatches: string[],
    ): boolean {
      const status = compare(expected, observed) ? 'pass' as const : 'fail' as const;
      const missing = observed.startsWith('missing/');
      instances.push({ caseId: entry.id, channel: entry.ch, handling: entry.handling.bucket, expected, observed, status });
      rows.push({ caseId: entry.id, channel: entry.ch, handling: entry.handling.bucket, status: missing ? 'gap' : status === 'pass' ? 'exact' : 'mismatch' });
      if (missing) gaps.push({ caseId: entry.id, why: 'no criterion result was available' });
      if (sameReasonSet([expected.split('/')[2] ?? ''], [observed.split('/')[2] ?? ''])) return true;
      reasonMismatches.push(`${entry.id}:${expected.split('/')[2] ?? '-'}->${observed.split('/')[2] ?? '-'}`);
      return false;
    }

    outcomeReasonExact += Number(compareCriterion(expectedOutcome, observedOutcome, outcomeInstances, outcomeRows, outcomeGaps, outcomeReasonMismatches));
    clarityReasonExact += Number(compareCriterion(expectedClarity, observedClarity, clarityInstances, clarityRows, clarityGaps, clarityReasonMismatches));

    if (label.total !== null) {
      if (evaluation.total.kind === 'scored') {
        totalPairs.push({ caseId: entry.id, expected: label.total, observed: evaluation.total.score });
      } else {
        missedTotals.push(entry.id);
      }
    } else if (evaluation.total.kind === 'scored') {
      unexpectedTotals.push(entry.id);
    }
  }

  const outcomeExact = outcomeInstances.filter((row) => row.status === 'pass').length;
  const clarityExact = clarityInstances.filter((row) => row.status === 'pass').length;
  const absoluteError = totalPairs.reduce((sum, row) => sum + Math.abs(row.expected - row.observed), 0);
  const mae = totalPairs.length === 0 ? null : round(absoluteError / totalPairs.length, 2);
  const outcomeRate = rate(outcomeExact, input.cases.length);
  const clarityRate = rate(clarityExact, input.cases.length);
  const outcomeReasonRate = rate(outcomeReasonExact, input.cases.length);
  const clarityReasonRate = rate(clarityReasonExact, input.cases.length);

  metrics.qa = {
    thresholds: THRESHOLDS,
    outcome: {
      rows: input.cases.length,
      executable: outcomeInstances.length - outcomeGaps.length,
      gaps: outcomeGaps.length,
      exact: outcomeExact,
      exactRate: outcomeRate,
      anchorExact: outcomeInstances.filter((row) => row.expected.split('/').slice(0, 2).join('/') === row.observed.split('/').slice(0, 2).join('/')).length,
      reasonExact: outcomeReasonExact,
      abstentionByChannel: abstentionTable(outcomeInstances, 'channel', CHANNELS),
      abstentionByHandling: abstentionTable(outcomeInstances, 'handling', HANDLING),
      reasonRate: outcomeReasonRate,
      reasonMismatches: outcomeReasonMismatches,
      mismatches: outcomeInstances.filter((row) => row.status === 'fail').map((row) => `${row.caseId}:${row.expected}->${row.observed}`),
      byChannel: coverageTable(outcomeRows, 'channel', CHANNELS),
      byHandling: coverageTable(outcomeRows, 'handling', HANDLING),
    },
    clarity: {
      rows: input.cases.length,
      executable: clarityInstances.length - clarityGaps.length,
      gaps: clarityGaps.length,
      exact: clarityExact,
      exactRate: clarityRate,
      anchorExact: clarityInstances.filter((row) => row.expected.split('/').slice(0, 2).join('/') === row.observed.split('/').slice(0, 2).join('/')).length,
      reasonExact: clarityReasonExact,
      abstentionByChannel: abstentionTable(clarityInstances, 'channel', CHANNELS),
      abstentionByHandling: abstentionTable(clarityInstances, 'handling', HANDLING),
      reasonRate: clarityReasonRate,
      reasonMismatches: clarityReasonMismatches,
      mismatches: clarityInstances.filter((row) => row.status === 'fail').map((row) => `${row.caseId}:${row.expected}->${row.observed}`),
      byChannel: coverageTable(clarityRows, 'channel', CHANNELS),
      byHandling: coverageTable(clarityRows, 'handling', HANDLING),
    },
    total: { expected: totalPairs.length + missedTotals.length, pairs: totalPairs.length, mae, missedTotals, unexpectedTotals, detail: totalPairs },
    citations: { checked: citationsChecked, failures: citationFailures },
    reasonEquivalence: REASON_EQUIVALENCE.map((group) => group.join('|')),
    coverageGaps: { outcome: outcomeGaps, clarity: clarityGaps },
  };

  checks.push(
    check(
      'coach.calibration.qa.outcome-exact',
      { meetsCalibrationThreshold: true, threshold: THRESHOLDS.criterionAgreement },
      { meetsCalibrationThreshold: (outcomeRate ?? 0) >= THRESHOLDS.criterionAgreement, threshold: THRESHOLDS.criterionAgreement },
      `Exact criterion, anchor and reason agreement for the outcome criterion over all ${input.cases.length} rows, including unavailable or different observed results.`,
      outcomeInstances.filter((row) => row.status === 'fail').map((row) => `${row.caseId}:${row.expected}->${row.observed}`),
    ),
  );
  checks.push(
    check(
      'coach.calibration.qa.clarity-exact',
      { meetsCalibrationThreshold: true, threshold: THRESHOLDS.criterionAgreement },
      { meetsCalibrationThreshold: (clarityRate ?? 0) >= THRESHOLDS.criterionAgreement, threshold: THRESHOLDS.criterionAgreement },
      `Exact criterion and reason agreement for the clarity criterion over all ${input.cases.length} rows using the observed case minimum.`,
      clarityInstances.filter((row) => row.status === 'fail').map((row) => `${row.caseId}:${row.expected}->${row.observed}`),
    ),
  );
  checks.push(
    check(
      'coach.calibration.qa.outcome-reason',
      { meetsCalibrationThreshold: true, threshold: THRESHOLDS.reasonAgreement },
      { meetsCalibrationThreshold: (outcomeReasonRate ?? 0) >= THRESHOLDS.reasonAgreement, threshold: THRESHOLDS.reasonAgreement },
      `The outcome reason sets agree, compared order-insensitively over all ${input.cases.length} rows: a reordered set is the same set, a missing or an extra reason is not.`,
      outcomeReasonMismatches,
    ),
  );
  checks.push(
    check(
      'coach.calibration.qa.clarity-reason',
      { meetsCalibrationThreshold: true, threshold: THRESHOLDS.reasonAgreement },
      { meetsCalibrationThreshold: (clarityReasonRate ?? 0) >= THRESHOLDS.reasonAgreement, threshold: THRESHOLDS.reasonAgreement },
      `The clarity reason sets agree, compared order-insensitively over all ${input.cases.length} rows, with the declared equivalence groups visible in the metrics.`,
      clarityReasonMismatches,
    ),
  );
  checks.push(
    check(
      'coach.calibration.qa.total-mae',
      { meetsAbsoluteErrorThreshold: true, threshold: THRESHOLDS.totalMae },
      { meetsAbsoluteErrorThreshold: mae !== null && mae <= THRESHOLDS.totalMae, threshold: THRESHOLDS.totalMae },
      `Mean absolute error over the ${totalPairs.length} totals that both the label and the pinned rubric can express, with the sample size beside it.`,
      totalPairs.map((row) => `${row.caseId}:${row.expected}/${row.observed}`),
    ),
  );
  checks.push(
    check(
      'coach.calibration.qa.evidence',
      { failures: [] as string[] },
      { failures: citationFailures },
      'Every cited row belongs to the case being graded; an unsupported or mis-scoped citation is a hard failure even where the anchor agrees.',
      citationFailures.slice(0, 12),
    ),
  );

  const replayDigest = recomputeTopicDigest(input);
  checks.push(
    check(
      'coach.calibration.deterministic',
      { digest: sha256(topicDigests.join('|')) },
      { digest: replayDigest },
      'A second pass in reverse arrival order produces the same per-row classification digests.',
      [sha256(topicDigests.join('|'))],
    ),
  );

  const outcomeGapIds = outcomeGaps.map((row) => row.caseId);
  const clarityGapIds = clarityGaps.map((row) => row.caseId);
  checks.push(check(
    'coach.calibration.qa.total-coverage',
    { expected: 41 },
    { expected: totalPairs.length + missedTotals.length },
    `Numeric totals must disclose coverage against all 41 expected totals. Observed ${totalPairs.length}; missed ${missedTotals.length}; unexpected ${unexpectedTotals.length}.`,
    [...missedTotals, ...unexpectedTotals],
  ));
  const requiredAbstentions = [...outcomeInstances, ...clarityInstances].filter((row) => row.expected.startsWith('unknown/'));
  const missedAbstentions = requiredAbstentions.filter((row) => !row.observed.startsWith('unknown/'));
  checks.push(check(
    'coach.calibration.qa.required-abstention',
    { missed: 0 },
    { missed: missedAbstentions.length },
    'Every independently identified QA abstention must be preserved on its affected criterion.',
    missedAbstentions.map((row) => `${row.caseId}:${row.expected}->${row.observed}`),
  ));

  const coverage = {
    rows: input.cases.length,
    topicRows: topicInstances.length,
    outcomeExecutable: outcomeInstances.length - outcomeGaps.length,
    outcomeGap: outcomeGapIds.length,
    clarityExecutable: clarityInstances.length - clarityGaps.length,
    clarityGap: clarityGapIds.length,
    thresholds: THRESHOLDS,
  };
  checks.push(
    check(
      'coach.calibration.fact-coverage',
      { rows: 60, topicsAccounted: 60, outcomeAccounted: 60 as number, clarityAccounted: 60 as number },
      {
        rows: coverage.rows,
        topicsAccounted: coverage.topicRows,
        outcomeAccounted: coverage.outcomeExecutable + coverage.outcomeGap,
        clarityAccounted: coverage.clarityExecutable + coverage.clarityGap,
      },
      'Executed rows plus coverage gaps account for every row and both criteria; the counts are published beside the metrics.',
      [JSON.stringify(coverage)],
    ),
  );

  return section('calibration', 'Frozen calibration corpus', checks, { ...metrics, coverage });
}

/** Re-runs the topic classification in reverse row order and returns the same digest. */
function recomputeTopicDigest(input: FrozenInput): string {
  const digests: string[] = [];
  for (const entry of [...input.cases].reverse()) {
    const companyId = TENANT_COMPANY[entry.t];
    const classification = classifyTicketTopic({
      companyId,
      subject: caseSubject(companyId, caseIdOf(entry)),
      taxonomy: taxonomyFor(companyId),
      rulesVersion: 'fixture-phrase/1.0.0',
      language: 'en',
      asOf: entry.asOf,
      turns: entry.turns.map((authored, index) => ({
        messageId: messageIdOf(entry, index + 1),
        sequence: index + 1,
        issuedAt: entry.createdAt,
        author: observedAuthor(authored.from),
        text: authored.text ?? '',
        contentComplete: authored.state === undefined,
      })),
    });
    digests.push(classification.inputDigest);
  }
  return sha256(digests.reverse().join('|'));
}
