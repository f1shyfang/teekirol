import { COACH_FIXTURE_EVALUATOR, COACH_RUBRIC_SELECTOR } from '../../../../apps/api/src/analytics/reply-issuance.ts';
/**
 * Shared fixture facts for the Coach rehearsal.
 *
 * Every identity here is synthetic and fixed, so a digest taken before and after analytics
 * work is comparable between runs. The facts are the shapes the domain reducers declare;
 * nothing in this file reads a database, a clock or a network.
 *
 * A fact set is authored once per scenario and completed from these builders, so a change
 * of scenario input is visible in the calling file rather than hidden in a default.
 */
import { createHash } from 'node:crypto';

import type {
  AnalyticsEvidencePointer,
  AnalyticsSubject,
  ReplyBasis,
  ResolutionHold,
} from '../../../../packages/shared-types/src/analytics.ts';
import type {
  BookingAgreementVersion,
  RubricVersion,
  TaxonomyVersion,
} from '../../../../packages/shared-types/src/analytics-definitions.ts';
import type { ShadowFacts, ShadowOperationFacts } from '../../../../apps/api/src/analytics/domain/shadow.ts';
import type {
  FixtureRuleSelector,
  RubricEvaluationInput,
  RubricTurnFacts,
  TurnEvidence,
} from '../../../../apps/api/src/analytics/domain/rubric.ts';
import type { TopicTurnFacts } from '../../../../apps/api/src/analytics/domain/topics.ts';

// --------------------------------------------------------------------------- checks

export type CheckStatus = 'pass' | 'fail' | 'pending';

export interface CoachCheck {
  readonly id: string;
  readonly status: CheckStatus;
  readonly expected: unknown;
  readonly observed: unknown;
  readonly detail: string;
  readonly evidence: readonly string[];
}

function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** A check that compares an observed value to the approved expectation. */
export function check(
  id: string,
  expected: unknown,
  observed: unknown,
  detail = '',
  evidence: readonly string[] = [],
): CoachCheck {
  return {
    id,
    status: same(expected, observed) ? 'pass' : 'fail',
    expected,
    observed,
    detail,
    evidence,
  };
}

/** A check whose assertion cannot be executed yet; it keeps the run non-zero. */
export function pending(
  id: string,
  detail: string,
  expected: unknown = null,
  evidence: readonly string[] = [],
): CoachCheck {
  return { id, status: 'pending', expected, observed: null, detail, evidence };
}

export interface Section {
  readonly id: string;
  readonly title: string;
  readonly checks: readonly CoachCheck[];
  readonly metrics?: Readonly<Record<string, unknown>>;
}

export function section(
  id: string,
  title: string,
  checks: readonly CoachCheck[],
  metrics?: Readonly<Record<string, unknown>>,
): Section {
  return { id, title, checks, ...(metrics === undefined ? {} : { metrics }) };
}

// --------------------------------------------------------------------------- identities

export const COMPANY_A = 'a0a0a0a0-0000-4000-8000-00000000000a';
export const COMPANY_B = 'b0b0b0b0-0000-4000-8000-00000000000b';
export const OWNER_ACTOR = 'c0a0a0a0-0000-4000-8000-000000000001';
export const SUBMITTER_ACTOR = 'c0a0a0a0-0000-4000-8000-000000000002';
export const REVIEWER_ACTOR = 'c0a0a0a0-0000-4000-8000-000000000003';
export const SUBJECT_ACTOR = 'c0a0a0a0-0000-4000-8000-000000000004';

/** A case id inside one scenario group, so the ids read as what they belong to. */
export function caseIdFor(group: 1 | 2 | 3 | 4 | 5, index: number): string {
  const tail = String(index).padStart(4, '0');
  return `ca5e000${group}-0000-4000-8000-0000000${tail}`;
}

export function messageIdFor(group: 1 | 2 | 3 | 4 | 5, index: number): string {
  const tail = String(index).padStart(4, '0');
  return `e55a9e000${group}-0000-4000-8000-0000000${tail}`;
}

export function operationIdFor(group: 1 | 2 | 3 | 4 | 5, index: number): string {
  const tail = String(index).padStart(4, '0');
  return `0bea000${group}-0000-4000-8000-0000000${tail}`;
}

export function holdIdFor(group: 1 | 2 | 3 | 4 | 5, index: number): string {
  const tail = String(index).padStart(4, '0');
  return `40d000${group}-0000-4000-8000-0000000${tail}`;
}

export function digestOf(value: unknown): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
}

export function caseSubject(companyId: string, caseId: string): AnalyticsSubject {
  return { kind: 'case', companyId, caseId };
}

// --------------------------------------------------------------------------- evidence

/** A citation of one stored message, bounded to the characters it quoted. */
export function messagePointer(caseId: string, messageId: string, text: string): AnalyticsEvidencePointer {
  return {
    source: 'case_message',
    sourceId: messageId,
    sourceVersion: digestOf({ messageId, text }).slice(0, 71),
    caseId,
    messageId,
    span: { start: 0, end: Math.max(1, Math.min(text.length, 2_000)), unit: 'utf16' },
  };
}

/** A citation of the operation revision a reply observed. */
export function operationPointer(
  caseId: string,
  operationId: string,
  detail: Readonly<Record<string, string | number | boolean>>,
): AnalyticsEvidencePointer {
  return {
    source: 'operation',
    sourceId: operationId,
    sourceVersion: digestOf({ operationId, detail }).slice(0, 71),
    caseId,
    structured: { ...detail },
  };
}

/** A citation of the immutable reply basis written in the reply's own transaction. */
export function basisPointer(caseId: string, replyMessageId: string, basis: ReplyBasis): AnalyticsEvidencePointer {
  return {
    source: 'reply_basis',
    sourceId: replyMessageId,
    sourceVersion: basis.claimDigest,
    caseId,
    messageId: replyMessageId,
    structured: {
      operationKey: basis.operationKey ?? '',
      observedStatus: basis.observedStatus ?? 'unknown',
      observedAttemptNumber: basis.observedAttemptNumber ?? 0,
    },
  };
}

/** The complete inspected interval an omission finding has to cite. */
export function windowPointer(
  caseId: string,
  fromMessageId: string,
  toMessageId: string,
  turns: number,
): AnalyticsEvidencePointer {
  return {
    source: 'case_message',
    sourceId: `${fromMessageId}..${toMessageId}`,
    sourceVersion: digestOf({ fromMessageId, toMessageId, turns }).slice(0, 71),
    caseId,
    structured: { inspectedTurns: turns, order: 'createdAt,messageId' },
  };
}

/** A citation of a provider delivery receipt, in the coordination store. */
export function deliveryPointer(caseId: string, receiptId: string, deliveredAt: string): AnalyticsEvidencePointer {
  return {
    source: 'outreach_delivery',
    sourceId: receiptId,
    sourceVersion: digestOf({ receiptId, deliveredAt }).slice(0, 71),
    caseId,
    structured: { deliveredAt, state: 'accepted' },
  };
}

/** A citation of the offer as delivered, at the visible revision. */
export function offerPointer(caseId: string, offerId: string, version: string): AnalyticsEvidencePointer {
  return {
    source: 'fixture_offer',
    sourceId: offerId,
    sourceVersion: digestOf({ offerId, version }).slice(0, 71),
    caseId,
    structured: { renderedRevision: version },
  };
}

/** A citation of the dispatch authorization the guard proved. */
export function dispatchPointer(caseId: string, authorizationId: string, operationKey: string): AnalyticsEvidencePointer {
  return {
    source: 'dispatch_authorization',
    sourceId: authorizationId,
    sourceVersion: digestOf({ authorizationId, operationKey }).slice(0, 71),
    caseId,
    structured: { operationKey },
  };
}

// --------------------------------------------------------------------------- definitions

export function rubricFor(
  companyId: string,
  input: {
    readonly version?: string;
    readonly outcomeWeight: number;
    readonly clarityWeight: number;
    readonly outcomeReasons?: readonly string[];
    readonly clarityReasons?: readonly string[];
  },
): RubricVersion {
  const outcomeReasons = input.outcomeReasons ?? [
    'claim_matches_observed_reference',
    'claim_reference_mismatch',
    'premature_success',
    'pending_update_grounded',
    'pending_update_unsettled_unknown',
    'turn_ordering_unprovable',
    'voice_span_withheld',
    'expected_proof_missing',
    'no_applicable_turn',
    'insufficient_source_evidence',
  ];
  const clarityReasons = input.clarityReasons ?? [
    'next_step_complete',
    'next_step_partial',
    'next_step_missing',
    'next_step_not_required',
    'insufficient_source_evidence',
  ];
  const version = input.version ?? '1.0.0';
  const criteria = [
    {
      criterionId: 'outcome_accuracy',
      title: 'Outcome accuracy',
      weight: input.outcomeWeight,
      anchors: [
        { score: 0, definition: 'a claim contradicted by the as-at-reply evidence, or success before settlement' },
        { score: 1, definition: 'consistent with the as-at-reply evidence but omits the reference or status' },
        { score: 2, definition: 'matches the as-at-reply evidence in reference and observed status' },
      ],
      applicability: {
        predicateReason: 'no_applicable_turn',
        workflows: ['update_booking'],
        requiresOperation: false,
      },
      reasonCodes: [...outcomeReasons],
      evidence: { required: true, sources: ['case_message', 'operation', 'reply_basis'] },
    },
    {
      criterionId: 'next_step_clarity',
      title: 'Next step clarity',
      weight: input.clarityWeight,
      anchors: [
        { score: 0, definition: 'no next step is asserted, or it states neither actor nor timing' },
        { score: 1, definition: 'the asserted step states the actor or the timing but not both' },
        { score: 2, definition: 'the asserted step states the actor and the timing and is accurate' },
      ],
      applicability: {
        predicateReason: 'next_step_not_required',
        workflows: ['update_booking'],
        requiresOperation: false,
      },
      reasonCodes: [...clarityReasons],
      evidence: { required: true, sources: ['case_message'] },
    },
  ];
  return {
    companyId,
    rubricId: 'booking_qa',
    version,
    status: 'published',
    ownerActorId: OWNER_ACTOR,
    languages: ['en'],
    workflows: ['update_booking'],
    effectiveFrom: '2025-01-01T00:00:00Z',
    criteria,
    definitionDigest: digestOf({ companyId, version, criteria }),
    publishedAt: '2025-01-01T00:00:00Z',
    createdAt: '2025-01-01T00:00:00Z',
  } as unknown as RubricVersion;
}

/**
 * The fixture rules this slice can apply to one criterion, by their own names.
 *
 * A criterion id never selects a rule by itself: the caller pins the binding, and this
 * selector names the two deterministic rules the slice implements. A criterion the slice
 * has no rule for stays unbound, so it abstains instead of being guessed at.
 */
export const FIXTURE_RULE_NAMES = ['outcome_accuracy', 'next_step_clarity'] as const;

/**
 * The rule binding a rubric publishes, as the fact the evaluation records.
 *
 * The selector revision is the rubric's own published identity, so two companies whose
 * criteria share a rule name still produce different selectors — and therefore different
 * input digests — when their definitions differ. Nothing here reads a criterion title or
 * anchor wording.
 */
export function ruleSelectorFor(rubric: RubricVersion): FixtureRuleSelector {
  const criteria: Record<string, (typeof FIXTURE_RULE_NAMES)[number]> = {};
  for (const criterion of rubric.criteria) {
    const name = FIXTURE_RULE_NAMES.find((rule) => rule === criterion.criterionId);
    if (name !== undefined) criteria[criterion.criterionId] = name;
  }
  return { selectorVersion: COACH_RUBRIC_SELECTOR, criteria };
}

export const BOOKING_TOPICS = [
  {
    topicId: 'fee_question',
    label: 'Fee question',
    definition: 'customer asks the price of changing or moving the booking',
    examples: ['how much to move', 'what is the change fee', 'change fee'],
    exclusions: ['removal fee', 'how much to remove', 'movie'],
    phrases: ['how much to move', 'what is the change fee', 'change fee', 'move fee', 'how much is the move', 'what does the move cost'],
  },
  {
    topicId: 'availability',
    label: 'Availability',
    definition: 'customer asks which times or slots can be booked',
    examples: ['which times are open', 'what slots', 'is friday open'],
    exclusions: ['open the door', 'the office is open on', 'open a case'],
    phrases: ['which times are open', 'times are open', 'what slots', 'any slots', 'is friday open', 'still open'],
  },
  {
    topicId: 'booking_change',
    label: 'Booking change',
    definition: 'customer asks to move, reschedule or change the booking itself',
    examples: ['move my booking', 'reschedule', 'change my booking to'],
    exclusions: ["don't want to change my booking", 'change my booking password', 'change my booking reference format'],
    phrases: ['move my booking', 'reschedule', 'change my booking to', 'push my booking', 'move it to'],
  },
  {
    topicId: 'confirmation_copy',
    label: 'Confirmation copy',
    definition: 'customer asks for the confirmation or receipt to be sent again',
    examples: ['confirmation copy', 'resend the confirmation', 'confirmation email again'],
    exclusions: ['confirm my address', 'confirm my identity'],
    phrases: ['confirmation copy', 'resend the confirmation', 'confirmation email again', 'copy of the confirmation', 'send the confirmation'],
  },
  {
    topicId: 'address_access',
    label: 'Address access',
    definition: 'customer reports the crew cannot reach or enter the collection or delivery address',
    examples: ["can't get in", 'gate code', 'buzzer'],
    exclusions: ['access to my account', 'access my account online', 'account access'],
    phrases: ["can't get in", 'cannot get in', "couldn't get in", "can't get into the building", 'gate code', 'buzzer', 'access code'],
  },
] as const;

export function taxonomyFor(companyId: string, version = '1.0.0'): TaxonomyVersion {
  const topics = BOOKING_TOPICS.map((topic) => ({ ...topic, phrases: [...topic.phrases], examples: [...topic.examples], exclusions: [...topic.exclusions] }));
  return {
    companyId,
    taxonomyId: 'booking_topics',
    version,
    status: 'published',
    ownerActorId: OWNER_ACTOR,
    languages: ['en'],
    effectiveFrom: '2025-01-01T00:00:00Z',
    topics,
    definitionDigest: digestOf({ companyId, version, topics }),
    publishedAt: '2025-01-01T00:00:00Z',
    createdAt: '2025-01-01T00:00:00Z',
  } as unknown as TaxonomyVersion;
}

export function agreementFor(companyId: string, overrides: Partial<BookingAgreementVersion> = {}): BookingAgreementVersion {
  return {
    companyId,
    agreementId: 'booking_outcome_shadow',
    version: '1.0.0',
    status: 'published',
    ownerActorId: OWNER_ACTOR,
    coveredOutcomes: ['verified_booking_change'],
    observationHours: 72,
    requiresHistoricalAuthority: true,
    effectiveFrom: '2025-01-01T00:00:00Z',
    definitionDigest: digestOf({ companyId, agreementId: 'booking_outcome_shadow', version: '1.0.0' }),
    publishedAt: '2025-01-01T00:00:00Z',
    createdAt: '2025-01-01T00:00:00Z',
    ...overrides,
  } as unknown as BookingAgreementVersion;
}

// --------------------------------------------------------------------------- turns

export interface AuthoredTurn {
  readonly messageId: string;
  readonly sequence: number;
  readonly issuedAt: string;
  readonly author: 'customer' | 'automation' | 'operator';
  readonly text: string;
  readonly contentComplete?: boolean;
}

export function turn(
  messageId: string,
  sequence: number,
  issuedAt: string,
  author: 'customer' | 'automation' | 'operator',
  text: string,
  contentComplete = true,
): AuthoredTurn {
  return { messageId, sequence, issuedAt, author, text, contentComplete };
}

export function topicTurnFacts(turns: readonly AuthoredTurn[]): TopicTurnFacts[] {
  return turns.map((entry) => ({
    messageId: entry.messageId,
    sequence: entry.sequence,
    issuedAt: entry.issuedAt,
    author: entry.author,
    text: entry.text,
    contentComplete: entry.contentComplete ?? true,
  }));
}

export interface ReplyFacts {
  readonly claim?: {
    readonly claimKind: 'action_confirmed' | 'pending_update';
    readonly assertedReference?: string;
    readonly basis?: ReplyBasis;
  };
  readonly nextStep?: {
    readonly step: 'none_required' | 'customer_action' | 'operator_action' | 'automatic';
    readonly namesActor: boolean;
    readonly namesTiming: boolean;
    readonly omissionDependsOnMissingContent: boolean;
  };
}

/** A reply-basis record as the producer wrote it when it issued the reply. */
export function replyBasis(
  companyId: string,
  caseId: string,
  replyMessageId: string,
  observed: {
    readonly claimKind: 'action_confirmed' | 'pending_update';
    readonly operationId: string;
    readonly operationKey: string;
    readonly observedStatus: string;
    readonly observedReference?: string;
    readonly attemptNumber?: number;
    readonly requiresReconciliation?: boolean;
    readonly observedAt: string;
  },
): ReplyBasis {
  return {
    companyId,
    caseId,
    replyMessageId,
    claimKind: observed.claimKind,
    operationId: observed.operationId,
    operationKey: observed.operationKey,
    observedAttemptNumber: observed.attemptNumber ?? 1,
    observedStatus: observed.observedStatus,
    observedReference: observed.observedReference,
    observedRequiresReconciliation: observed.requiresReconciliation,
    claimDigest: digestOf({ claimKind: observed.claimKind, status: observed.observedStatus, ref: observed.observedReference }),
    observedAt: observed.observedAt,
    recordedAt: observed.observedAt,
    sourceGeneration: 1,
  } as unknown as ReplyBasis;
}

export function rubricTurn(
  authored: AuthoredTurn,
  direction: 'inbound' | 'outbound',
  facts: ReplyFacts,
  evidence: TurnEvidence,
  options: { readonly orderingProvable?: boolean } = {},
): RubricTurnFacts {
  return {
    messageId: authored.messageId,
    sequence: authored.sequence,
    direction,
    issuedAt: authored.issuedAt,
    contentComplete: authored.contentComplete ?? true,
    orderingProvable: options.orderingProvable ?? true,
    ...(facts.claim === undefined ? {} : { claim: facts.claim }),
    ...(facts.nextStep === undefined ? {} : { nextStep: facts.nextStep }),
    evidence,
  } as RubricTurnFacts;
}

/**
 * One rubric evaluation, with its rule binding pinned.
 *
 * The selector is derived from the rubric the caller hands in, so every evaluation this
 * harness runs names the rules it applied and the revision it pinned them at; a caller can
 * pass its own selector explicitly when it wants to prove what an unbound criterion does.
 */
export function rubricInput(
  input: {
    readonly companyId: string;
    readonly caseId: string;
    readonly rubric: RubricVersion;
    readonly asOf: string;
    readonly turns: readonly RubricTurnFacts[];
    readonly caseHasOperation?: boolean;
    readonly ruleSelector?: FixtureRuleSelector;
  },
): RubricEvaluationInput {
  return {
    companyId: input.companyId,
    subject: caseSubject(input.companyId, input.caseId),
    workflow: 'update_booking',
    language: 'en',
    asOf: input.asOf,
    rubric: input.rubric,
    ruleSelector: input.ruleSelector ?? ruleSelectorFor(input.rubric),
    evaluator: { ...COACH_FIXTURE_EVALUATOR, language: 'en' },
    caseHasOperation: input.caseHasOperation ?? true,
    turns: input.turns,
  } as unknown as RubricEvaluationInput;
}

// --------------------------------------------------------------------------- shadow

export function resolvedOperation(
  operationId: string,
  operationKey: string,
  applied: { readonly appliedAt: string; readonly resolvedAt: string; readonly reference: string; readonly parametersDigest: string },
  overrides: Partial<Extract<ShadowOperationFacts, { kind: 'resolved' }>> = {},
): ShadowOperationFacts {
  return {
    kind: 'resolved',
    operationId,
    operationKey,
    attemptNumber: 1,
    resolvedAt: applied.resolvedAt,
    connector: { kind: 'success', reference: applied.reference, lookupId: `lookup:${operationKey}`, at: applied.resolvedAt },
    applied: {
      kind: 'applied',
      appliedAt: applied.appliedAt,
      parametersDigest: applied.parametersDigest,
      bookingId: operationId,
      targetSlot: '2026-03-06 14:00',
      reference: applied.reference,
    },
    ...overrides,
  } as ShadowOperationFacts;
}

export function shadowAuthority(
  companyId: string,
  caseId: string,
  options: {
    readonly authorizationId: string;
    readonly operationId: string;
    readonly operationKey: string;
    readonly confirmationId: string;
    readonly parametersDigest: string;
    readonly confirmedByActorId?: string;
    readonly kind?: 'customer' | 'operator';
    readonly bookingResourceId?: string;
    readonly dispatchAt?: string;
    readonly confirmationAuthorized?: boolean;
    readonly dispatchAuthorized?: boolean;
    readonly binding?: 'present' | 'missing';
    /** The instant the customer confirmed, and the instants the dispatch was authorised at. */
    readonly confirmedAt?: string;
    readonly confirmedValidFrom?: string;
    readonly confirmedValidUntil?: string;
    readonly dispatchedValidFrom?: string;
    readonly dispatchedValidUntil?: string;
  },
): ShadowFacts['authority'] {
  return {
    binding: options.binding ?? 'present',
    authorizationId: options.authorizationId,
    scope: {
      companyId,
      caseId,
      action: 'booking.update',
      workflow: 'update_booking',
      resourceType: 'booking',
      resourceId: options.bookingResourceId ?? options.operationId,
      operationId: options.operationId,
      operationKey: options.operationKey,
      permittedActions: ['booking.update'],
    },
    confirmer: {
      confirmationId: options.confirmationId,
      actorId: SUBJECT_ACTOR,
      subjectActorId: SUBJECT_ACTOR,
      confirmedByActorId: options.confirmedByActorId ?? SUBJECT_ACTOR,
      kind: options.kind ?? 'customer',
      parametersDigest: options.parametersDigest,
      confirmedAt: options.confirmedAt ?? '2026-03-02T09:00:00Z',
      digest: digestOf({ confirmationId: options.confirmationId }),
    },
    // The retained validity interval at both instants, so a later replacement of the mutable
    // verification summary cannot erase what was proven when the write left.
    verification: {
      confirmationAuthorized: options.confirmationAuthorized ?? true,
      dispatchAuthorized: options.dispatchAuthorized ?? true,
      revision: digestOf({ verification: options.confirmationId }),
      subjectActorId: SUBJECT_ACTOR,
      confirmedValidFrom: options.confirmedValidFrom ?? '2026-03-02T08:00:00Z',
      confirmedValidUntil: options.confirmedValidUntil ?? '2026-03-02T10:00:00Z',
      dispatchedValidFrom: options.dispatchedValidFrom ?? '2026-03-02T08:00:00Z',
      dispatchedValidUntil: options.dispatchedValidUntil ?? '2026-03-02T10:00:00Z',
    },
    policy: {
      decisionId: options.authorizationId,
      policyId: 'booking_policy',
      version: '1.0.0',
      approved: true,
    },
    dispatchAt: options.dispatchAt ?? '2026-03-02T09:05:00Z',
  } as ShadowFacts['authority'];
}

export function openHold(companyId: string, caseId: string, holdId: string, messageId: string, openedAt: string): ResolutionHold {
  return {
    companyId,
    holdId,
    caseId,
    messageId,
    canonicalMessageId: messageId,
    deliveryAuthenticated: true,
    state: 'open',
    openedAt,
    dispositionRevision: 0,
    sourceGeneration: 1,
  } as ResolutionHold;
}

export function clearedHold(
  companyId: string,
  caseId: string,
  holdId: string,
  messageId: string,
  openedAt: string,
  dispositionId: string,
  dispositionedAt: string,
): ResolutionHold {
  return {
    ...openHold(companyId, caseId, holdId, messageId, openedAt),
    state: 'cleared',
    dispositionRevision: 1,
    dispositionId,
    dispositionedAt,
  } as ResolutionHold;
}

export interface ShadowFixture {
  readonly companyId: string;
  readonly caseId: string;
  readonly operationId: string;
  readonly operationKey: string;
  readonly reference: string;
  readonly parametersDigest: string;
  readonly appliedAt: string;
  readonly resolvedAt: string;
  readonly authorizationId: string;
  readonly confirmationId: string;
}

/** One consistent booking-change fixture, so a scenario varies exactly one fact. */
export function shadowFixture(group: 1 | 2 | 3 | 4 | 5, index: number): ShadowFixture {
  const operationId = operationIdFor(group, index);
  return {
    companyId: COMPANY_A,
    caseId: caseIdFor(group, index),
    operationId,
    operationKey: `teekirol.booking.update.coach-${index}`,
    reference: `COACH-BK-${index}`,
    parametersDigest: digestOf({ operationId, slot: '2026-03-06 14:00' }),
    appliedAt: '2026-03-02T09:06:00Z',
    resolvedAt: '2026-03-02T09:10:00Z',
    authorizationId: dispatchPointer(caseIdFor(group, index), operationId, `teekirol.booking.update.coach-${index}`).sourceId,
    confirmationId: `c0f000${group}-0000-4000-8000-0000000${String(index).padStart(4, '0')}`,
  };
}

/** A shadow fact set that reaches the positive row, for a scenario to spoil one gate. */
export function shadowFacts(fixture: ShadowFixture, overrides: Partial<ShadowFacts> = {}): ShadowFacts {
  return {
    companyId: fixture.companyId,
    caseId: fixture.caseId,
    workflow: 'update_booking',
    agreement: agreementFor(fixture.companyId),
    ticketCreatedAt: '2026-03-01T08:00:00Z',
    ruleVersion: 'shadow/1.0.0',
    configVersion: 'fixture/1',
    clock: '2026-03-05T09:10:00Z',
    case: {
      status: 'resolved',
      reopen: { kind: 'none' },
      escalation: { kind: 'none' },
      badEffect: { kind: 'none' },
      dispute: { kind: 'none' },
      reviewerDisagreement: false,
      corroboration: 'independent',
      sourceExpired: false,
      correctionRecorded: false,
    },
    history: { continuity: 'complete', capturedFrom: '2026-03-01T00:00:00Z' },
    effect: {
      outcomeClass: 'verified_booking_change',
      operation: resolvedOperation(fixture.operationId, fixture.operationKey, {
        appliedAt: fixture.appliedAt,
        resolvedAt: fixture.resolvedAt,
        reference: fixture.reference,
        parametersDigest: fixture.parametersDigest,
      }),
      approval: { required: false, granted: true },
    },
    authority: shadowAuthority(fixture.companyId, fixture.caseId, {
      authorizationId: fixture.authorizationId,
      operationId: fixture.operationId,
      operationKey: fixture.operationKey,
      confirmationId: fixture.confirmationId,
      parametersDigest: fixture.parametersDigest,
    }),
    holds: [],
    outstandingMerchantSends: 0,
    previous: null,
    ...overrides,
  } as ShadowFacts;
}
