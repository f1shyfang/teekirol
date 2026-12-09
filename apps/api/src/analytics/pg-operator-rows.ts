/**
 * Row shapes and record mappers for the PostgreSQL analytics operator port.
 *
 * Every stored analytics table holds the contracts of `@teekirol/shared-types`, but a row is
 * not the contract: it carries `::text` enums, `Date`s, JSON blobs and columns the record does
 * not expose. These mappers are the one place that translation happens, so the port's readers
 * stay queries and the shapes they answer with are parsed against the same schemas the worker
 * publishes with.
 *
 * Two rules are enforced here rather than at the route:
 *
 * 1. **Retention first.** A citation is only mapped when `retain` says the source row it points
 *    at is still held. An expired or deleted source therefore disappears from a finding, a
 *    review, an override, a hold disposition and a draft instead of being rendered as if it were
 *    still inspectable. Nothing here drops an unretained pointer and leaves a claimed citation
 *    behind: the caller learns which pointers survived and can tell that something was withheld.
 * 2. **No invented text.** Rationale that was derived from expired evidence is not summarised,
 *    re-worded or guessed. A record whose whole evidence base is gone is reported with the
 *    fixed restriction sentence below, which names the restriction and no content.
 */
import type {
  AnalyticsDefinitionPin,
  AnalyticsEntitlement,
  AnalyticsEvidencePointer,
  AnalyticsReasonCode,
  AnalyticsSubject,
  CoachingProposal,
  CoachingProposalReview,
  CoachingProposalRevision,
  HoldDisposition,
  ObservationClock,
  QaAssessment,
  QaAssessmentReview,
  QaAssessmentTotal,
  QaCriterionFinding,
  QaUnscoredReason,
  ResolutionHold,
  ShadowAuthority,
  ShadowGate,
  ShadowOutcomeDecision,
  TopicAssignment,
  TopicCandidate,
  TopicOverride,
} from '@teekirol/shared-types';
import {
  analyticsDefinitionPinSchema,
  coachingProposalReviewSchema,
  coachingProposalRevisionSchema,
  coachingProposalSchema,
  criterionScoreSchema,
  holdDispositionSchema,
  qaAssessmentSchema,
  qaAssessmentReviewSchema,
  qaCriterionFindingSchema,
  qaUnscoredReasonSchema,
  resolutionHoldSchema,
  shadowOutcomeDecisionSchema,
  topicAssignmentSchema,
  topicOverrideSchema,
} from '@teekirol/shared-types';

/**
 * The sentence a record carries once its own evidence is no longer retained.
 *
 * It states the restriction and nothing else: no paraphrase of the original rationale, no case
 * identifier and no inference about whether the decision was right.
 */
export const EVIDENCE_RESTRICTED = 'The evidence this record reviewed is no longer retained.';

// ---------------------------------------------------------------------------
// Shared mapping input
// ---------------------------------------------------------------------------

/** True when the source a pointer cites is still held at the report's as-of instant. */
export type RetainEvidence = (pointer: AnalyticsEvidencePointer) => boolean;

/** The tenant and subject a row belongs to, so every mapped record names its own scope. */
export interface RecordScope {
  readonly companyId: string;
  readonly subject: AnalyticsSubject;
  readonly retain: RetainEvidence;
  /**
   * True when the turn detail a record copied out of a message may still be shown.
   *
   * A topic assignment stores the phrase it matched and the span of it. The topic id is an
   * aggregate; the phrase is the customer's own words, and the span points at where in their
   * message they are. Absent means the caller has not shown the message is still held, so the
   * copied detail is dropped and the ids and counts stay.
   */
  readonly retainsDetail?: boolean;
}

export interface MappedEvidence<T> {
  readonly record: T;
  /** True when a cited pointer was dropped because its source is no longer held. */
  readonly withheld: boolean;
}

// ---------------------------------------------------------------------------
// Subjects
// ---------------------------------------------------------------------------

export interface SubjectRow {
  readonly subjectId: string;
  readonly companyId: string;
  readonly subjectKind: string;
  readonly caseId: string | null;
  readonly messageId: string | null;
  readonly channel: string;
  readonly caseCreatedAt: Date | null;
  readonly firstSeenAt: Date;
  readonly discoveredBy: string;
  readonly sourceGeneration: number;
  readonly deletionEpoch: number;
  readonly retiredAt: Date | null;
  readonly retiredIntoSubjectId: string | null;
  readonly lastChangedAt: Date;
}

/**
 * The subject a row names.
 *
 * A row with neither a case nor a message cannot be a ticket of either kind, and a row claiming
 * both is not one conversation: both throw instead of resolving to a plausible-looking scope.
 */
export function toSubject(row: SubjectRow): AnalyticsSubject {
  if (row.subjectKind === 'case') {
    if (row.caseId === null || row.messageId !== null) {
      throw new TypeError(`subject ${row.subjectId} is a case subject without exactly one case id`);
    }
    return { kind: 'case', companyId: row.companyId, caseId: row.caseId };
  }
  if (row.subjectKind === 'provisional') {
    if (row.messageId === null || row.caseId !== null) {
      throw new TypeError(`subject ${row.subjectId} is provisional without exactly one message id`);
    }
    return { kind: 'provisional', companyId: row.companyId, messageId: row.messageId };
  }
  throw new TypeError(`subject ${row.subjectId} has an unknown kind ${row.subjectKind}`);
}

// ---------------------------------------------------------------------------
// QA assessments
// ---------------------------------------------------------------------------

export interface AssessmentRow {
  readonly assessmentId: string;
  readonly companyId: string;
  readonly subjectId: string;
  readonly generation: number;
  readonly revision: number;
  readonly kind: string;
  readonly state: string;
  readonly supersedesAssessmentId: string | null;
  readonly definitions: unknown;
  readonly rubricId: string;
  readonly rubricVersion: string;
  readonly rubricDigest: string;
  readonly evaluatorBuild: string;
  readonly rulesVersion: string;
  readonly promptVersion: string | null;
  readonly projectionVersion?: string | null;
  readonly language: string;
  readonly inputDigest: string;
  readonly asOf: Date;
  readonly evaluatedAt: Date;
  readonly findings: unknown;
  readonly totalState: string;
  readonly totalTenths: number | null;
  readonly unscoredReason: string | null;
  readonly reviewRevision: number;
  readonly createdAt: Date;
  readonly publishedAt: Date | null;
  readonly retractedAt: Date | null;
}

interface MappedFindings {
  readonly findings: QaCriterionFinding[];
  /** True when a cited pointer was dropped because its source is no longer held. */
  readonly withheld: boolean;
  /**
   * True when a scored criterion lost all of its evidence. A score nobody can check is not
   * reported as a score: the criterion becomes `unknown` with `source_expired`, which also
   * withholds the case total.
   */
  readonly unscoredByExpiry: boolean;
}

/**
 * The stored findings with only retained citations.
 *
 * A scored finding cites at least one row, so a scored finding whose citations have all expired
 * cannot stay scored without citing nothing. It becomes `unknown` with `source_expired`, and the
 * result's total follows it to unscored. Known and inapplicable findings keep their (possibly
 * empty) citation lists, because their reasons are not claims about a source.
 */
function toFindings(raw: unknown, retain: RetainEvidence): MappedFindings {
  if (!Array.isArray(raw)) throw new TypeError('stored findings are not an array');
  const findings: QaCriterionFinding[] = [];
  let withheld = false;
  let unscoredByExpiry = false;
  for (const entry of raw) {
    const parsed = qaCriterionFindingSchema.parse(entry);
    const evidence = parsed.evidence.filter(retain);
    if (evidence.length !== parsed.evidence.length) withheld = true;
    if (evidence.length === parsed.evidence.length) {
      findings.push(parsed);
      continue;
    }
    // A score is a claim about the turn it cites. When part of that basis is gone, the score is not
    // one any more: the criterion becomes unknown and the result's total follows it to unscored, so
    // the console shows no number instead of a number computed from a source nobody holds.
    if (parsed.state === 'scored') {
      unscoredByExpiry = true;
      findings.push({
        state: 'unknown',
        criterionId: parsed.criterionId,
        reason: 'source_expired',
        evidence: [],
        ...(parsed.messageId === undefined ? {} : { messageId: parsed.messageId }),
      });
      continue;
    }
    findings.push({ ...parsed, evidence } as QaCriterionFinding);
  }
  return { findings, withheld, unscoredByExpiry };
}

/**
 * The published total, as stored.
 *
 * `weight` is the sum of the weights of the criteria that applied, which is what the published
 * number was computed from. It is read from the rubric version that the assessment pins, so a
 * report never re-weights a historical result against today's rubric; when that version is no
 * longer stored the total is reported as unscored with `no_active_rubric`, because a score whose
 * rubric cannot be shown is not a result an operator should read as one.
 */
function toTotal(row: AssessmentRow, weight: number | null): QaAssessmentTotal {
  if (row.totalState !== 'scored') {
    return { kind: 'unscored', reason: unscoredReason(row.unscoredReason) };
  }
  if (row.totalTenths === null || weight === null) {
    return { kind: 'unscored', reason: 'no_active_rubric' };
  }
  return { kind: 'scored', score: row.totalTenths / 10, weight };
}

/**
 * The stored reason a run published no total.
 *
 * A row whose reason is missing or outside the vocabulary is not a state to guess at: it is
 * reported as `insufficient_source_evidence`, the one reason that withholds a total without
 * asserting why it was withheld.
 */
function unscoredReason(value: string | null): QaUnscoredReason {
  const parsed = qaUnscoredReasonSchema.safeParse(value);
  return parsed.success ? parsed.data : 'insufficient_source_evidence';
}

export interface AssessmentWeights {
  /** Sum of the weights of the applicable criteria, or null when the rubric is not stored. */
  readonly applicableWeight: number | null;
}

export function toAssessment(
  row: AssessmentRow,
  scope: RecordScope,
  weights: AssessmentWeights,
): MappedEvidence<QaAssessment> {
  const { findings, withheld, unscoredByExpiry } = toFindings(row.findings, scope.retain);
  const definitions = analyticsDefinitionPinSchema.parse(row.definitions);
  const record = qaAssessmentSchema.parse({
    companyId: row.companyId,
    assessmentId: row.assessmentId,
    subject: scope.subject,
    generation: row.generation,
    revision: row.revision,
    kind: row.kind,
    state: row.state,
    ...(row.supersedesAssessmentId === null ? {} : { supersedesAssessmentId: row.supersedesAssessmentId }),
    definitions,
    evaluator: {
      build: row.evaluatorBuild,
      rulesVersion: row.rulesVersion,
      ...(row.promptVersion === null ? {} : { promptVersion: row.promptVersion }),
      ...(row.projectionVersion == null ? {} : { projectionVersion: row.projectionVersion }),
      language: row.language,
    },
    inputDigest: row.inputDigest,
    asOf: row.asOf.toISOString(),
    evaluatedAt: row.evaluatedAt.toISOString(),
    findings,
    total: unscoredByExpiry
      ? { kind: 'unscored', reason: 'source_expired' }
      : toTotal(row, weights.applicableWeight),
    reviewRevision: row.reviewRevision,
    createdAt: row.createdAt.toISOString(),
    ...(row.publishedAt === null ? {} : { publishedAt: row.publishedAt.toISOString() }),
    ...(row.retractedAt === null ? {} : { retractedAt: row.retractedAt.toISOString() }),
  });
  return { record, withheld };
}

export interface AssessmentReviewRow {
  readonly reviewId: string;
  readonly companyId: string;
  readonly assessmentId: string;
  readonly revision: number;
  readonly disposition: string;
  readonly reviewerActorId: string;
  readonly reason: string;
  readonly evidenceGeneration: number;
  readonly evidence: unknown;
  readonly requestKey: string;
  readonly supersedesReviewId: string | null;
  readonly publicationState: 'queued' | 'exhausted' | 'stale' | 'published' | null;
  readonly publishedAssessmentId: string | null;
  readonly decidedAt: Date;
}

/**
 * One reviewer decision.
 *
 * When every pointer it cited is gone, the reviewer's own words go with them: the decision stays
 * recorded, its rationale does not. That is the restriction this function reports through
 * `withheld`, so a report can say the record was restricted instead of showing a claim nobody can
 * check any more.
 */
export function toAssessmentReview(
  row: AssessmentReviewRow,
  scope: RecordScope,
): MappedEvidence<QaAssessmentReview> {
  const pointers = readPointers(row.evidence);
  const evidence = pointers.filter(scope.retain);
  const withheld = evidence.length !== pointers.length;
  const record = qaAssessmentReviewSchema.parse({
    companyId: row.companyId,
    reviewId: row.reviewId,
    assessmentId: row.assessmentId,
    subject: scope.subject,
    revision: row.revision,
    disposition: row.disposition,
    reviewerActorId: row.reviewerActorId,
    reason: rationaleOf(row.reason, evidence.length, pointers.length),
    evidenceGeneration: row.evidenceGeneration,
    evidence: evidence.length === 0 ? [restrictionPointer(row.reviewId, scope)] : evidence,
    requestKey: row.requestKey,
    decidedAt: row.decidedAt.toISOString(),
    ...(row.supersedesReviewId === null ? {} : { supersedesReviewId: row.supersedesReviewId }),
    ...(row.publicationState === null ? {} : {
      publication: row.publicationState === 'published'
        ? { state: 'published', assessmentId: row.publishedAssessmentId }
        : { state: row.publicationState === 'exhausted' && !withheld ? 'exhausted'
          : row.publicationState === 'queued' && !withheld && evidence.length > 0 ? 'queued' : 'stale' },
    }),
  });
  return { record, withheld };
}

/**
 * The pointer that stands in for a record whose evidence has expired.
 *
 * It cites the record's own audit row with no span and no case field, so it discloses that a
 * decision exists and nothing about what it reviewed.
 */
function restrictionPointer(recordId: string, scope: RecordScope): AnalyticsEvidencePointer {
  return {
    source: 'audit_event',
    sourceId: recordId,
    sourceVersion: 'restricted',
    structured: { evidence_withheld: true },
    ...(scope.subject.kind === 'case' ? { caseId: scope.subject.caseId } : {}),
  };
}

/**
 * The rationale a record may still show.
 *
 * The words and the citations are one statement. Once any of the evidence a reviewer reasoned from
 * is no longer held, the reasoning cannot be shown in part: it is replaced by the restriction
 * sentence, while the decision, its actor and its instant stay as the operational record. A record
 * that cites nothing at all is treated the same way, because there is nothing left to check it
 * against.
 */
function rationaleOf(reason: string, retained: number, total: number): string {
  return total > 0 && retained === total ? reason : EVIDENCE_RESTRICTED;
}

export function readPointers(raw: unknown): AnalyticsEvidencePointer[] {
  if (!Array.isArray(raw)) return [];
  const pointers: AnalyticsEvidencePointer[] = [];
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue;
    const candidate = entry as Partial<AnalyticsEvidencePointer>;
    if (typeof candidate.source !== 'string' || typeof candidate.sourceId !== 'string') continue;
    if (typeof candidate.sourceVersion !== 'string') continue;
    pointers.push(entry as AnalyticsEvidencePointer);
  }
  return pointers;
}

// ---------------------------------------------------------------------------
// Topic assignments and overrides
// ---------------------------------------------------------------------------

export interface AssignmentRow {
  readonly assignmentId: string;
  readonly companyId: string;
  readonly subjectId: string;
  readonly generation: number;
  readonly revision: number;
  readonly supersedesAssignmentId: string | null;
  readonly definitions: unknown;
  readonly taxonomyId: string;
  readonly taxonomyVersion: string;
  readonly rulesVersion: string;
  readonly inputDigest: string;
  readonly state: string;
  readonly primaryTopicId: string | null;
  readonly unknownReason: string | null;
  readonly candidates: unknown;
  readonly secondaryTopicIds: readonly string[];
  readonly assignedAt: Date;
  readonly createdAt: Date;
}

/**
 * One topic assignment.
 *
 * The candidates keep their topic ids and their order either way: which topics a turn matched, and
 * how many, is an aggregate the report is built from. The phrase and the span are copied text out
 * of one message, so they are only shown while that message is still held — an out-of-retention
 * read keeps the ids and drops the detail instead of returning a span into text nobody may read.
 */
export function toAssignment(row: AssignmentRow, scope: RecordScope): TopicAssignment {
  const stored = Array.isArray(row.candidates) ? (row.candidates as TopicCandidate[]) : [];
  const candidates =
    scope.retainsDetail === true
      ? stored
      : stored.map((candidate) => ({ topicId: candidate.topicId }));
  return topicAssignmentSchema.parse({
    companyId: row.companyId,
    assignmentId: row.assignmentId,
    subject: scope.subject,
    generation: row.generation,
    revision: row.revision,
    ...(row.supersedesAssignmentId === null ? {} : { supersedesAssignmentId: row.supersedesAssignmentId }),
    definitions: analyticsDefinitionPinSchema.parse(row.definitions),
    rulesVersion: row.rulesVersion,
    inputDigest: row.inputDigest,
    state: row.state,
    ...(row.primaryTopicId === null ? {} : { primaryTopicId: row.primaryTopicId }),
    ...(row.unknownReason === null ? {} : { unknownReason: row.unknownReason }),
    candidates,
    secondaryTopicIds: row.secondaryTopicIds,
    assignedAt: row.assignedAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
  });
}

export interface OverrideRow {
  readonly overrideId: string;
  readonly companyId: string;
  readonly subjectId: string;
  readonly assignmentId: string;
  readonly state: string;
  readonly topicId: string | null;
  readonly authorActorId: string;
  readonly reason: string;
  readonly evidence: unknown;
  readonly priorAssignmentId: string | null;
  readonly createdAt: Date;
  readonly revokedAt: Date | null;
}

export function toOverride(row: OverrideRow, scope: RecordScope): MappedEvidence<TopicOverride> {
  const pointers = readPointers(row.evidence);
  const evidence = pointers.filter(scope.retain);
  const record = topicOverrideSchema.parse({
    companyId: row.companyId,
    overrideId: row.overrideId,
    subject: scope.subject,
    assignmentId: row.assignmentId,
    state: row.state,
    ...(row.topicId === null ? {} : { topicId: row.topicId }),
    authorActorId: row.authorActorId,
    reason: rationaleOf(row.reason, evidence.length, pointers.length),
    evidence: evidence.length === 0 ? [restrictionPointer(row.overrideId, scope)] : evidence,
    ...(row.priorAssignmentId === null ? {} : { priorAssignmentId: row.priorAssignmentId }),
    createdAt: row.createdAt.toISOString(),
    ...(row.revokedAt === null ? {} : { revokedAt: row.revokedAt.toISOString() }),
  });
  return { record, withheld: evidence.length !== pointers.length };
}

// ---------------------------------------------------------------------------
// Holds
// ---------------------------------------------------------------------------

export interface HoldRow {
  readonly holdId: string;
  readonly companyId: string;
  readonly caseId: string;
  readonly messageId: string;
  readonly canonicalMessageId: string;
  readonly deliveryId: string | null;
  readonly deliveryAuthenticated: boolean;
  readonly state: string;
  readonly openedAt: Date;
  readonly dispositionRevision: number;
  readonly dispositionedAt: Date | null;
  readonly dispositionId: string | null;
  readonly sourceGeneration: number;
}

export function toHold(row: HoldRow): ResolutionHold {
  return resolutionHoldSchema.parse({
    companyId: row.companyId,
    holdId: row.holdId,
    caseId: row.caseId,
    messageId: row.messageId,
    canonicalMessageId: row.canonicalMessageId,
    ...(row.deliveryId === null ? {} : { deliveryId: row.deliveryId }),
    deliveryAuthenticated: row.deliveryAuthenticated,
    state: row.state,
    openedAt: row.openedAt.toISOString(),
    dispositionRevision: row.dispositionRevision,
    ...(row.dispositionedAt === null ? {} : { dispositionedAt: row.dispositionedAt.toISOString() }),
    ...(row.dispositionId === null ? {} : { dispositionId: row.dispositionId }),
    sourceGeneration: row.sourceGeneration,
  });
}

export interface DispositionRow {
  readonly dispositionId: string;
  readonly companyId: string;
  readonly holdId: string;
  readonly caseId: string;
  readonly messageId: string;
  readonly revision: number;
  readonly kind: string;
  readonly reviewerActorId: string;
  readonly reason: string;
  readonly evidence: unknown;
  readonly requestKey: string;
  readonly decidedAt: Date;
}

export function toDisposition(row: DispositionRow, scope: RecordScope): MappedEvidence<HoldDisposition> {
  const pointers = readPointers(row.evidence);
  const evidence = pointers.filter(scope.retain);
  const record = holdDispositionSchema.parse({
    companyId: row.companyId,
    dispositionId: row.dispositionId,
    holdId: row.holdId,
    caseId: row.caseId,
    messageId: row.messageId,
    revision: row.revision,
    kind: row.kind,
    reviewerActorId: row.reviewerActorId,
    reason: rationaleOf(row.reason, evidence.length, pointers.length),
    evidence: evidence.length === 0 ? [restrictionPointer(row.dispositionId, scope)] : evidence,
    requestKey: row.requestKey,
    decidedAt: row.decidedAt.toISOString(),
  });
  return { record, withheld: evidence.length !== pointers.length };
}

// ---------------------------------------------------------------------------
// Shadow eligibility
// ---------------------------------------------------------------------------

export interface DecisionRow {
  readonly decisionId: string;
  readonly companyId: string;
  readonly caseId: string;
  readonly entitlementKey: string;
  readonly agreementId: string;
  readonly agreementVersion: string;
  readonly generation: number;
  readonly revision: number;
  readonly ruleVersion: string;
  readonly configVersion: string;
  readonly inputDigest: string;
  readonly state: string;
  readonly unitCount: number;
  readonly gates: string[];
  readonly reasons: string[];
  readonly observation: unknown;
  readonly observationHours: number | null;
  readonly authority: unknown;
  readonly supersedesDecisionId: string | null;
  readonly retractedAt: Date | null;
  readonly retractionReason: string | null;
  readonly asOf: Date;
  readonly evaluatedAt: Date;
  readonly recordedAt: Date;
}

export function toDecision(row: DecisionRow): ShadowOutcomeDecision {
  return shadowOutcomeDecisionSchema.parse({
    companyId: row.companyId,
    decisionId: row.decisionId,
    caseId: row.caseId,
    entitlementKey: row.entitlementKey,
    agreementId: row.agreementId,
    agreementVersion: row.agreementVersion,
    generation: row.generation,
    revision: row.revision,
    ruleVersion: row.ruleVersion,
    configVersion: row.configVersion,
    inputDigest: row.inputDigest,
    state: row.state,
    unitCount: row.unitCount,
    gates: row.gates as ShadowGate[],
    reasons: row.reasons as AnalyticsReasonCode[],
    ...(row.observation === null ? {} : { observation: row.observation as ObservationClock }),
    ...(row.observationHours === null ? {} : { observationHours: row.observationHours }),
    ...(row.authority === null ? {} : { authority: row.authority as ShadowAuthority }),
    ...(row.supersedesDecisionId === null ? {} : { supersedesDecisionId: row.supersedesDecisionId }),
    ...(row.retractedAt === null ? {} : { retractedAt: row.retractedAt.toISOString() }),
    ...(row.retractionReason === null ? {} : { retractionReason: row.retractionReason }),
    asOf: row.asOf.toISOString(),
    evaluatedAt: row.evaluatedAt.toISOString(),
    recordedAt: row.recordedAt.toISOString(),
  });
}

export interface EntitlementRow {
  readonly companyId: string;
  readonly caseId: string;
  readonly entitlementKey: string;
  readonly agreementId: string;
  readonly agreementVersion: string;
  readonly state: string;
  readonly currentDecisionId: string | null;
  readonly unitCount: number;
  readonly revision: number;
  readonly observationDeadline: Date | null;
  readonly updatedAt: Date;
}

export function toEntitlement(row: EntitlementRow): AnalyticsEntitlement {
  return {
    companyId: row.companyId,
    caseId: row.caseId,
    entitlementKey: row.entitlementKey,
    agreementId: row.agreementId,
    agreementVersion: row.agreementVersion,
    state: row.state as AnalyticsEntitlement['state'],
    ...(row.currentDecisionId === null ? {} : { currentDecisionId: row.currentDecisionId }),
    unitCount: row.unitCount === 1 ? 1 : 0,
    revision: row.revision,
    ...(row.observationDeadline === null ? {} : { observationDeadline: row.observationDeadline.toISOString() }),
    updatedAt: row.updatedAt.toISOString(),
  };
}

// ---------------------------------------------------------------------------
// Coaching proposals
// ---------------------------------------------------------------------------

export interface ProposalRow {
  readonly proposalId: string;
  readonly companyId: string;
  readonly patternId: string;
  readonly patternVersion: string;
  readonly reasonCode: string;
  readonly windowFrom: Date;
  readonly windowTo: Date;
  readonly definitions: unknown;
  readonly state: string;
  readonly submitterActorId: string;
  readonly revision: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export function toProposal(row: ProposalRow): CoachingProposal {
  return coachingProposalSchema.parse({
    companyId: row.companyId,
    proposalId: row.proposalId,
    patternId: row.patternId,
    patternVersion: row.patternVersion,
    reasonCode: row.reasonCode,
    window: { from: row.windowFrom.toISOString(), to: row.windowTo.toISOString() },
    definitions: analyticsDefinitionPinSchema.parse(row.definitions),
    state: row.state,
    submitterActorId: row.submitterActorId,
    revision: row.revision,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

export interface ProposalRevisionRow {
  readonly companyId: string;
  readonly proposalId: string;
  readonly revision: number;
  readonly observedPattern: string;
  readonly baseline: string;
  readonly recommendation: string;
  readonly trialMetric: string;
  readonly limitations: string;
  readonly supportingCases: string[];
  readonly evidence: unknown;
  readonly proposedOwnerActorId: string | null;
  readonly authorActorId: string;
  readonly createdAt: Date;
}

/**
 * One draft revision with its bound evidence.
 *
 * A revision is indivisible: it describes one pattern across several cases, so its text cannot be
 * shown in part. When no cited pointer survives, the text is withheld whole and the revision keeps
 * only its structured fields, which is what `withheld` tells the caller.
 */
export function toProposalRevision(
  row: ProposalRevisionRow,
  scope: RecordScope,
): MappedEvidence<CoachingProposalRevision> {
  const pointers = readPointers(row.evidence);
  const evidence = pointers.filter(scope.retain);
  const withheld = evidence.length !== pointers.length;
  // A cited case that lost every pointer makes the draft unshowable: its text is indivisible and it
  // would otherwise claim support from a case it no longer cites.
  const uncited = row.supportingCases.filter(
    (caseId) => !evidence.some((pointer) => pointer.caseId === caseId),
  );
  if (withheld || evidence.length === 0 || uncited.length > 0) {
    const caseIds = [...new Set(row.supportingCases)];
    return {
      record: coachingProposalRevisionSchema.parse({
        companyId: row.companyId,
        proposalId: row.proposalId,
        revision: row.revision,
        observedPattern: EVIDENCE_RESTRICTED,
        baseline: EVIDENCE_RESTRICTED,
        recommendation: EVIDENCE_RESTRICTED,
        trialMetric: EVIDENCE_RESTRICTED,
        limitations: EVIDENCE_RESTRICTED,
        supportingCases: row.supportingCases,
        // One restriction marker per cited case: the record says what happened without lending a
        // case the support of another.
        evidence: caseIds.map((caseId) => ({
          source: 'audit_event' as const,
          sourceId: row.proposalId,
          sourceVersion: 'restricted',
          caseId,
          structured: { evidence_withheld: true },
        })),
        ...(row.proposedOwnerActorId === null ? {} : { proposedOwnerActorId: row.proposedOwnerActorId }),
        authorActorId: row.authorActorId,
        createdAt: row.createdAt.toISOString(),
      }),
      withheld: true,
    };
  }
  return {
    record: coachingProposalRevisionSchema.parse({
      companyId: row.companyId,
      proposalId: row.proposalId,
      revision: row.revision,
      observedPattern: row.observedPattern,
      baseline: row.baseline,
      recommendation: row.recommendation,
      trialMetric: row.trialMetric,
      limitations: row.limitations,
      supportingCases: row.supportingCases,
      evidence,
      ...(row.proposedOwnerActorId === null ? {} : { proposedOwnerActorId: row.proposedOwnerActorId }),
      authorActorId: row.authorActorId,
      createdAt: row.createdAt.toISOString(),
    }),
    withheld,
  };
}

export interface ProposalReviewRow {
  readonly reviewId: string;
  readonly companyId: string;
  readonly proposalId: string;
  readonly revision: number;
  readonly decision: string;
  readonly reviewerActorId: string;
  readonly submitterActorId: string;
  readonly reason: string;
  readonly requestKey: string;
  readonly decidedAt: Date;
}

export function toProposalReview(row: ProposalReviewRow): CoachingProposalReview {
  return coachingProposalReviewSchema.parse({
    companyId: row.companyId,
    reviewId: row.reviewId,
    proposalId: row.proposalId,
    revision: row.revision,
    decision: row.decision,
    reviewerActorId: row.reviewerActorId,
    submitterActorId: row.submitterActorId,
    reason: row.reason,
    requestKey: row.requestKey,
    decidedAt: row.decidedAt.toISOString(),
  });
}

// ---------------------------------------------------------------------------
// Misc
// ---------------------------------------------------------------------------

/** The score of a stored total in tenths, or null when the run published no number. */
export function storedScore(tenths: number | null): number | null {
  return tenths === null ? null : tenths / 10;
}

/** A criterion score read back from JSON, refusing anything outside 0, 1, 2. */
export function readScore(value: unknown): 0 | 1 | 2 {
  return criterionScoreSchema.parse(value);
}

/** The pin a stored `definitions` blob holds, or an empty pin when the blob is absent. */
export function readPin(raw: unknown): AnalyticsDefinitionPin {
  return analyticsDefinitionPinSchema.parse(raw ?? {});
}
