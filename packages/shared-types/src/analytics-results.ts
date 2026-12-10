/**
 * Analytics results: QA revisions, topic assignments, coaching proposals and shadow
 * eligibility decisions.
 *
 * Every result is an append-only revision of an input generation. The revision is the
 * record of what was published; a later regrade, correction or invalidation points at what
 * it replaced instead of editing it. A result is only ever produced for the tenant and
 * subject it names, and no record here can change a case, an operation or a policy.
 */
import { z } from 'zod';

import {
  analyticsEvidencePointerSchema,
  analyticsReasonCodeSchema,
  analyticsSubjectSchema,
  analyticsWindowSchema,
  computeAssessmentTotal,
  evidenceScopeIssues,
  qaCriterionFindingSchema,
  qaCriterionReasonSchema,
  qaUnscoredReasonSchema,
  topicUnknownReasonSchema,
  type QaCriterionFinding,
} from './analytics.js';
import { analyticsDefinitionPinSchema, analyticsDefinitionVersionSchema } from './analytics-definitions.js';
import { digestSchema, shortTextSchema, timestampSchema, uuidSchema } from './primitives.js';

// ---------------------------------------------------------------------------
// QA assessment
// ---------------------------------------------------------------------------

export const qaAssessmentStateSchema = z.enum(['published', 'retracted', 'superseded']);

export type QaAssessmentState = z.infer<typeof qaAssessmentStateSchema>;

export const qaAssessmentKindSchema = z.enum(['initial', 'regrade', 'correction']);

export type QaAssessmentKind = z.infer<typeof qaAssessmentKindSchema>;

/** An adjudicator selects retained versioned evidence for a supported factual correction. */
export const qaCorrectedFactSchema = z.object({
  kind: z.literal('customer_deadline_reversed'),
  messageId: uuidSchema.transform((value) => value.toLowerCase()),
  sourceVersion: timestampSchema,
}).strict();

export type QaCorrectedFact = z.infer<typeof qaCorrectedFactSchema>;

export const qaCorrectionPayloadSchema = z.object({
  fact: qaCorrectedFactSchema,
  digest: digestSchema,
}).strict();

/** The scorer that produced a result, pinned so a replay is attributable. */
export const analyticsEvaluatorSchema = z
  .object({
    /** Rule set or model identifier. */
    build: z.string().min(1).max(120),
    rulesVersion: analyticsDefinitionVersionSchema,
    projectionVersion: analyticsDefinitionVersionSchema.optional(),
    /** Prompt/schema version when a model was used; absent for the deterministic slice. */
    promptVersion: z.string().min(1).max(40).optional(),
    language: z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/),
  })
  .strict();

export type AnalyticsEvaluator = z.infer<typeof analyticsEvaluatorSchema>;

export const qaAssessmentTotalSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('scored'),
      /** One decimal place, 0–100. */
      score: z.number().min(0).max(100),
      weight: z.number().positive(),
    })
    .strict(),
  z.object({ kind: z.literal('unscored'), reason: qaUnscoredReasonSchema }).strict(),
]);

export type QaAssessmentTotal = z.infer<typeof qaAssessmentTotalSchema>;

/**
 * One QA result revision.
 *
 * `generation` is the input generation it was computed from and `revision` orders the
 * published runs for one subject. A total is published only for an assessable run; a
 * partial run keeps its findings and publishes no number.
 */
export const qaAssessmentSchema = z
  .object({
    companyId: uuidSchema,
    assessmentId: uuidSchema,
    subject: analyticsSubjectSchema,
    generation: z.number().int().min(1),
    revision: z.number().int().min(1),
    kind: qaAssessmentKindSchema,
    state: qaAssessmentStateSchema,
    supersedesAssessmentId: uuidSchema.optional(),
    definitions: analyticsDefinitionPinSchema,
    evaluator: analyticsEvaluatorSchema,
    inputDigest: digestSchema,
    asOf: timestampSchema,
    evaluatedAt: timestampSchema,
    findings: z.array(qaCriterionFindingSchema).min(1).max(50),
    total: qaAssessmentTotalSchema,
    reviewRevision: z.number().int().nonnegative(),
    createdAt: timestampSchema,
    publishedAt: timestampSchema.optional(),
    retractedAt: timestampSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.subject.companyId !== value.companyId) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'the assessment names its own tenant' });
    }
    if (value.definitions.rubricId === undefined || value.definitions.rubricVersion === undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'an assessment pins the rubric version it used' });
    }
    if (value.kind !== 'initial' && value.supersedesAssessmentId === undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: `a ${value.kind} names the assessment it replaces` });
    }
    if (value.kind === 'initial' && value.supersedesAssessmentId !== undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'an initial assessment replaces nothing' });
    }
    if (value.supersedesAssessmentId === value.assessmentId) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'an assessment cannot supersede itself' });
    }
    if (value.state === 'published' && value.publishedAt === undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a published assessment records when it was published' });
    }
    if (value.state === 'retracted' && value.retractedAt === undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a retracted assessment records when it was retracted' });
    }
    const criterionIds = value.findings.map((finding) => finding.criterionId);
    if (new Set(criterionIds).size !== criterionIds.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a finding appears once per criterion' });
    }
    const applicable = value.findings.filter((finding) => finding.state !== 'inapplicable');
    if (value.total.kind === 'scored') {
      if (applicable.length === 0) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'no applicable criterion means no total' });
      }
      if (applicable.some((finding) => finding.state !== 'scored')) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'a total is published only when every applicable criterion is assessable',
        });
      }
      if (Math.abs(value.total.score * 10 - Math.round(value.total.score * 10)) > 1e-6) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'a total is rounded once, to one decimal place' });
      }
    }
    for (const finding of value.findings) {
      for (const pointer of finding.evidence) {
        for (const issue of evidenceScopeIssues(pointer, value.subject, value.companyId)) {
          context.addIssue({ code: z.ZodIssueCode.custom, message: issue });
        }
      }
    }
    if (Date.parse(value.evaluatedAt) < Date.parse(value.asOf)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a result cannot be evaluated before its as-of instant' });
    }
  });

export type QaAssessment = z.infer<typeof qaAssessmentSchema>;

/**
 * Check a published total against its findings and rubric weights.
 *
 * Used on publication and on replay: a scorer that reports 83.3 for findings that compute
 * to 50 is rejected, so a stale or hand-edited aggregate cannot stand in for the findings.
 */
export function verifyAssessmentTotal(
  findings: readonly QaCriterionFinding[],
  weights: Readonly<Record<string, number>>,
  total: QaAssessmentTotal,
): string[] {
  const expected = computeAssessmentTotal(findings, weights);
  if (total.kind === 'scored') {
    if (expected.kind !== 'scored') return [`the findings do not support a total (${expected.reason})`];
    if (Math.abs(expected.score - total.score) > 0.05) {
      return [`the total ${total.score} does not match the findings (${expected.score})`];
    }
    return [];
  }
  if (expected.kind === 'scored') return ['the findings support a total, so an unscored result is not conservative'];
  return expected.reason === total.reason ? [] : [`the unscored reason ${total.reason} is not ${expected.reason}`];
}

// ---------------------------------------------------------------------------
// QA review
// ---------------------------------------------------------------------------

export const qaReviewDispositionSchema = z.enum(['affirmed', 'corrected', 'insufficient_evidence', 'disputed', 'regrade_requested']);

export type QaReviewDisposition = z.infer<typeof qaReviewDispositionSchema>;

/**
 * A reviewer's decision on one assessment revision.
 *
 * The decision binds the revision, the evidence generation that was reviewed and a reason.
 * `requestKey` makes a retried request return the recorded decision instead of appending a
 * second one, and the revision is claimed by compare-and-swap so a racing reviewer loses.
 */
export const qaAssessmentReviewSchema = z
  .object({
    companyId: uuidSchema,
    reviewId: uuidSchema,
    assessmentId: uuidSchema,
    subject: analyticsSubjectSchema,
    revision: z.number().int().min(1),
    disposition: qaReviewDispositionSchema,
    reviewerActorId: uuidSchema,
    reason: z.string().min(1).max(500),
    evidenceGeneration: z.number().int().min(1),
    evidence: z.array(analyticsEvidencePointerSchema).min(1).max(10),
    requestKey: z.string().regex(/^[A-Za-z0-9_.:-]{8,120}$/),
    decidedAt: timestampSchema,
    supersedesReviewId: uuidSchema.optional(),
    publication: z.discriminatedUnion('state', [
      z.object({ state: z.literal('published'), assessmentId: uuidSchema }).strict(),
      z.object({ state: z.literal('queued') }).strict(),
      z.object({ state: z.literal('exhausted') }).strict(),
      z.object({ state: z.literal('stale') }).strict(),
    ]).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.subject.companyId !== value.companyId) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'the review names its own tenant' });
    }
    for (const pointer of value.evidence) {
      for (const issue of evidenceScopeIssues(pointer, value.subject, value.companyId)) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: issue });
      }
    }
  });

export type QaAssessmentReview = z.infer<typeof qaAssessmentReviewSchema>;

// ---------------------------------------------------------------------------
// Topic assignment
// ---------------------------------------------------------------------------

export const topicAssignmentStateSchema = z.enum(['assigned', 'unknown', 'ambiguous', 'insufficient']);

export type TopicAssignmentState = z.infer<typeof topicAssignmentStateSchema>;

/** One candidate topic a turn matched, with the pre-normalisation span of its phrase. */
export const topicCandidateSchema = z
  .object({
    topicId: z.string().min(1).max(64),
    phrase: z.string().min(1).max(200).optional(),
    span: z.object({ start: z.number().int().nonnegative(), end: z.number().int().positive() }).strict().optional(),
  })
  .strict();

export type TopicCandidate = z.infer<typeof topicCandidateSchema>;

/**
 * One topic assignment revision.
 *
 * Exactly one primary driver per ticket for additive counts. Ambiguity is a terminal
 * `ambiguous` result, not a guess; no match is `unknown`; a turn with no material is
 * `insufficient`. All three stay in the denominator.
 */
export const topicAssignmentSchema = z
  .object({
    companyId: uuidSchema,
    assignmentId: uuidSchema,
    subject: analyticsSubjectSchema,
    generation: z.number().int().min(1),
    revision: z.number().int().min(1),
    supersedesAssignmentId: uuidSchema.optional(),
    definitions: analyticsDefinitionPinSchema,
    rulesVersion: analyticsDefinitionVersionSchema,
    inputDigest: digestSchema,
    state: topicAssignmentStateSchema,
    primaryTopicId: z.string().min(1).max(64).optional(),
    secondaryTopicIds: z.array(z.string().min(1).max(64)).max(20).optional(),
    unknownReason: topicUnknownReasonSchema.optional(),
    candidates: z.array(topicCandidateSchema).max(20),
    assignedAt: timestampSchema,
    createdAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.subject.companyId !== value.companyId) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'the assignment names its own tenant' });
    }
    if (value.definitions.taxonomyId === undefined || value.definitions.taxonomyVersion === undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'an assignment pins the taxonomy version it used' });
    }
    if (value.state === 'assigned') {
      if (value.primaryTopicId === undefined) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'an assigned ticket names its primary topic' });
      }
      if (value.primaryTopicId !== undefined && !value.candidates.some((candidate) => candidate.topicId === value.primaryTopicId)) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'the primary topic must be one of the cited candidates' });
      }
      if (value.unknownReason !== undefined) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'an assigned ticket carries no unknown reason' });
      }
    } else if (value.primaryTopicId !== undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: `a ${value.state} ticket has no primary topic` });
    }
    if (value.secondaryTopicIds !== undefined &&
      (new Set(value.secondaryTopicIds).size !== value.secondaryTopicIds.length ||
        (value.primaryTopicId !== undefined && value.secondaryTopicIds.includes(value.primaryTopicId)))) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'secondary topics are distinct and exclude the primary topic' });
    }
    if (value.state === 'ambiguous' && new Set(value.candidates.map((candidate) => candidate.topicId)).size < 2) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'ambiguity cites at least two topics' });
    }
    if (value.state === 'unknown' && value.unknownReason === undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'an unknown assignment records why nothing matched' });
    }
    if (value.revision > 1 && value.supersedesAssignmentId === undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a later revision names the assignment it replaces' });
    }
  });

export type TopicAssignment = z.infer<typeof topicAssignmentSchema>;

/** A reviewer's override of one assignment. The prior assignment is retained. */
export const topicOverrideSchema = z
  .object({
    companyId: uuidSchema,
    overrideId: uuidSchema,
    subject: analyticsSubjectSchema,
    assignmentId: uuidSchema,
    state: topicAssignmentStateSchema,
    topicId: z.string().min(1).max(64).optional(),
    authorActorId: uuidSchema,
    reason: z.string().min(1).max(500),
    evidence: z.array(analyticsEvidencePointerSchema).min(1).max(10),
    priorAssignmentId: uuidSchema.optional(),
    createdAt: timestampSchema,
    revokedAt: timestampSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.state === 'assigned' && value.topicId === undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'an override to a topic names it' });
    }
    if (value.state !== 'assigned' && value.topicId !== undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a non-topic override names no topic' });
    }
    if (value.subject.companyId !== value.companyId) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'the override names its own tenant' });
    }
  });

export type TopicOverride = z.infer<typeof topicOverrideSchema>;

// ---------------------------------------------------------------------------
// Coaching proposals
// ---------------------------------------------------------------------------

export const coachingProposalStateSchema = z.enum([
  'draft',
  'submitted',
  'edits_requested',
  'accepted',
  'rejected',
  'superseded',
]);

export type CoachingProposalState = z.infer<typeof coachingProposalStateSchema>;

/**
 * The fixture disclosure pattern the slice can prove from stored facts.
 *
 * It is deliberately narrow: an in-force quote, the exact offer that was sent, a trusted
 * delivery receipt before the customer's question, and the first substantive turn after it.
 */
export const feeDisclosurePatternSchema = z
  .object({
    patternId: z.literal('fee_disclosure'),
    patternVersion: z.literal('1.0.0'),
    reasonCode: z.literal('quoted_fee_omitted_before_question'),
    followUpHours: z.number().int().min(1).max(72),
  })
  .strict();

export type FeeDisclosurePattern = z.infer<typeof feeDisclosurePatternSchema>;

/** A reviewable coaching proposal. It is a draft until a reviewer decides on a revision. */
export const coachingProposalSchema = z
  .object({
    companyId: uuidSchema,
    proposalId: uuidSchema,
    patternId: z.string().min(1).max(64),
    patternVersion: analyticsDefinitionVersionSchema,
    reasonCode: analyticsReasonCodeSchema,
    /** The comparison the proposal came from. */
    window: analyticsWindowSchema,
    definitions: analyticsDefinitionPinSchema,
    state: coachingProposalStateSchema,
    submitterActorId: uuidSchema,
    /** Compare-and-swap token: every accepted transition increments it. */
    revision: z.number().int().min(1),
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (Date.parse(value.updatedAt) < Date.parse(value.createdAt)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a proposal is not updated before it exists' });
    }
  });

export type CoachingProposal = z.infer<typeof coachingProposalSchema>;

/** One editable revision of a proposal, with the cases and trial that justify it. */
export const coachingProposalRevisionSchema = z
  .object({
    companyId: uuidSchema,
    proposalId: uuidSchema,
    revision: z.number().int().min(1),
    observedPattern: z.string().min(1).max(2_000),
    baseline: z.string().min(1).max(2_000),
    recommendation: z.string().min(1).max(8_000),
    trialMetric: z.string().min(1).max(2_000),
    limitations: z.string().min(1).max(2_000),
    supportingCases: z.array(uuidSchema).min(1).max(20),
    evidence: z.array(analyticsEvidencePointerSchema).min(1).max(40),
    proposedOwnerActorId: uuidSchema.optional(),
    authorActorId: uuidSchema,
    createdAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const cited = new Set(value.evidence.map((pointer) => pointer.caseId).filter((id): id is string => id !== undefined));
    for (const caseId of value.supportingCases) {
      if (!cited.has(caseId)) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `supporting case ${caseId} has no cited evidence`,
        });
      }
    }
    for (const pointer of value.evidence) {
      if (pointer.caseId === undefined) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `proposal evidence ${pointer.source}:${pointer.sourceId} is not bound to a case`,
        });
      }
    }
  });

export type CoachingProposalRevision = z.infer<typeof coachingProposalRevisionSchema>;

export const coachingReviewDecisionSchema = z.enum(['accept', 'reject', 'request_edits']);

export type CoachingReviewDecision = z.infer<typeof coachingReviewDecisionSchema>;

/**
 * A reviewer's decision on exactly one proposal revision.
 *
 * The submitter may not review their own proposal, and one revision takes at most one
 * decision: a racing accept and reject cannot both commit.
 */
export const coachingProposalReviewSchema = z
  .object({
    companyId: uuidSchema,
    reviewId: uuidSchema,
    proposalId: uuidSchema,
    revision: z.number().int().min(1),
    decision: coachingReviewDecisionSchema,
    reviewerActorId: uuidSchema,
    submitterActorId: uuidSchema,
    reason: z.string().min(1).max(500),
    requestKey: z.string().regex(/^[A-Za-z0-9_.:-]{8,120}$/),
    decidedAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.reviewerActorId === value.submitterActorId) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a reviewer may not decide their own proposal' });
    }
  });

export type CoachingProposalReview = z.infer<typeof coachingProposalReviewSchema>;

/** The proposal state a decision moves the proposal to. */
export function proposalStateAfterDecision(decision: CoachingReviewDecision): CoachingProposalState {
  return decision === 'accept' ? 'accepted' : decision === 'reject' ? 'rejected' : 'edits_requested';
}

// ---------------------------------------------------------------------------
// Shadow eligibility
// ---------------------------------------------------------------------------

export const shadowDecisionStateSchema = z.enum([
  'excluded',
  'hold',
  'no_unit',
  'pending',
  'eligible',
  'retracted',
]);

export type ShadowDecisionState = z.infer<typeof shadowDecisionStateSchema>;

/** The gates of the decision table, in the order they are evaluated. */
export const shadowGateSchema = z.enum([
  'historical_escalation',
  'confirmed_bad_effect',
  'reversal',
  'upheld_bad_resolution',
  'undisposed_customer_contact',
  'active_dispute',
  'reviewer_disagreement',
  'contradictory_records',
  'incomplete_history',
  'missing_corroboration',
  'noncovered_class',
  'open_case',
  'awaiting_counterparty',
  'handed_off',
  'reopened',
  'rejected_attempt',
  'unresolved_operation',
  'outstanding_merchant_send',
  'matching_confirmation',
  'matching_dispatch_authority',
  'matching_effect',
  'observation_period',
]);

export type ShadowGate = z.infer<typeof shadowGateSchema>;

/** The two instants a positive decision must prove, and the clock they start. */
export const observationClockSchema = z
  .object({
    /** The verified applied time of the effect, from the connector's own record. */
    verifiedAppliedAt: timestampSchema,
    /** The matching resolved transition of the case and operation. */
    resolvedTransitionAt: timestampSchema,
    /** The later of the two; the observation period starts here. */
    startsAt: timestampSchema,
    deadline: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const applied = Date.parse(value.verifiedAppliedAt);
    const resolved = Date.parse(value.resolvedTransitionAt);
    const starts = Date.parse(value.startsAt);
    if (starts !== Math.max(applied, resolved)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'the observation clock starts at the later of the verified applied time and the resolved transition',
      });
    }
    if (Date.parse(value.deadline) <= starts) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'the deadline is after the clock starts' });
    }
  });

export type ObservationClock = z.infer<typeof observationClockSchema>;

/** The authority a positive unit cites, already captured when the write left. */
export const shadowAuthoritySchema = z
  .object({
    dispatchAuthorizationId: uuidSchema,
    operationId: uuidSchema,
    operationKey: z.string().min(1).max(128),
    confirmationId: uuidSchema,
    parametersDigest: digestSchema,
    reference: z.string().min(1).max(200),
    /** The resource the effect changed, as bound at dispatch. */
    resourceType: z.string().min(1).max(40),
    resourceId: uuidSchema,
  })
  .strict();

export type ShadowAuthority = z.infer<typeof shadowAuthoritySchema>;

/**
 * One shadow entitlement decision.
 *
 * The entitlement key stays the same across retries, revisions, policy changes and late
 * evidence: at most one net current unit exists per key. A retraction preserves the reason
 * the previous unit was withdrawn.
 */
export const shadowOutcomeDecisionSchema = z
  .object({
    companyId: uuidSchema,
    decisionId: uuidSchema,
    caseId: uuidSchema,
    entitlementKey: z.string().min(1).max(200),
    agreementId: z.string().min(1).max(64),
    agreementVersion: analyticsDefinitionVersionSchema,
    generation: z.number().int().min(1),
    revision: z.number().int().min(1),
    ruleVersion: analyticsDefinitionVersionSchema,
    configVersion: analyticsDefinitionVersionSchema,
    inputDigest: digestSchema,
    state: shadowDecisionStateSchema,
    /** At most one net unit. Every other state is zero. */
    unitCount: z.union([z.literal(0), z.literal(1)]),
    gates: z.array(shadowGateSchema).min(1).max(20),
    reasons: z.array(analyticsReasonCodeSchema).min(1).max(20),
    observation: observationClockSchema.optional(),
    observationHours: z.number().int().min(1).max(720).optional(),
    authority: shadowAuthoritySchema.optional(),
    supersedesDecisionId: uuidSchema.optional(),
    retractedAt: timestampSchema.optional(),
    retractionReason: analyticsReasonCodeSchema.optional(),
    asOf: timestampSchema,
    evaluatedAt: timestampSchema,
    recordedAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.state === 'eligible') {
      if (value.unitCount !== 1) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'an eligible decision carries exactly one unit' });
      }
      if (value.observation === undefined || value.observationHours === undefined) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'an eligible decision carries its observation clock' });
      }
      if (value.authority === undefined) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'an eligible decision cites its dispatch authority' });
      }
      if (value.observation !== undefined && value.observationHours !== undefined) {
        const hours = value.observationHours * 60 * 60 * 1000;
        if (Date.parse(value.observation.deadline) !== Date.parse(value.observation.startsAt) + hours) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'the deadline is the observation period after the clock starts',
          });
        }
      }
    } else if (value.unitCount !== 0) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: `a ${value.state} decision carries no unit` });
    }
    if (value.state === 'retracted' && (value.retractedAt === undefined || value.retractionReason === undefined)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a retraction records when and why' });
    }
    if (value.state === 'eligible' && value.authority !== undefined) {
      const { authority } = value;
      if (value.entitlementKey !== shadowEntitlementKey(value.companyId, value.caseId)) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'the entitlement key names this company and case' });
      }
      if (authority.operationKey.length === 0) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: 'the cited authority names its operation key' });
      }
    }
    if (value.supersedesDecisionId === value.decisionId) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a decision cannot supersede itself' });
    }
    if (value.observation !== undefined && Date.parse(value.observation.startsAt) > Date.parse(value.evaluatedAt)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'the observation clock is not in the future' });
    }
  });

export type ShadowOutcomeDecision = z.infer<typeof shadowOutcomeDecisionSchema>;

/** The stable key of one entitlement: one per company and case, never re-minted. */
export function shadowEntitlementKey(companyId: string, caseId: string): string {
  return `entitlement:${companyId}:${caseId}`;
}

/** The current projection of one entitlement key. */
export const analyticsEntitlementSchema = z
  .object({
    companyId: uuidSchema,
    caseId: uuidSchema,
    entitlementKey: z.string().min(1).max(200),
    agreementId: z.string().min(1).max(64),
    agreementVersion: analyticsDefinitionVersionSchema,
    state: shadowDecisionStateSchema,
    currentDecisionId: uuidSchema.optional(),
    unitCount: z.union([z.literal(0), z.literal(1)]),
    revision: z.number().int().min(1),
    observationDeadline: timestampSchema.optional(),
    updatedAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.entitlementKey !== shadowEntitlementKey(value.companyId, value.caseId)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'the entitlement key names this company and case' });
    }
    if (value.state === 'eligible' && (value.unitCount !== 1 || value.currentDecisionId === undefined)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'an eligible entitlement points at its decision' });
    }
    if (value.state !== 'eligible' && value.unitCount !== 0) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a non-eligible entitlement carries no unit' });
    }
  });

export type AnalyticsEntitlement = z.infer<typeof analyticsEntitlementSchema>;

/** True when this decision is a current, eligible unit. */
export function isEligibleUnit(decision: ShadowOutcomeDecision): boolean {
  return decision.state === 'eligible' && decision.unitCount === 1;
}

/**
 * The deterministic positive rule of the fixture agreement.
 *
 * It exists so the slice can be checked without a scorer: every gate must be satisfied by
 * stored facts, and a missing gate holds rather than passing. The evaluator that reads the
 * records is a later delivery; this function is the shared truth it must implement.
 */
export function positiveShadowDecisionGates(): readonly ShadowGate[] {
  return ['matching_confirmation', 'matching_dispatch_authority', 'matching_effect', 'observation_period'];
}

/** Reason codes a decision may carry, grouped by the state they belong to. */
export const SHADOW_REASONS_BY_STATE: Readonly<Record<ShadowDecisionState, readonly string[]>> = {
  excluded: [
    'historical_escalation',
    'confirmed_bad_effect',
    'reversed_effect',
    'upheld_bad_resolution',
    'wrong_confirmer_subject',
    'operator_only_confirmation',
    'wrong_verified_booking',
    'unauthorized_effect',
    'noncovered_outcome_class',
  ],
  hold: [
    'missing_historical_binding',
    'undisposed_customer_contact',
    'active_dispute',
    'reviewer_disagreement',
    'contradictory_records',
    'incomplete_history',
    'unreadable_delivery_history',
  ],
  no_unit: [
    'open_case',
    'handed_off',
    'reopened_pending_re_resolution',
    'rejected_attempt',
    'unresolved_operation',
    'outstanding_merchant_send',
    'observation_period_running',
  ],
  pending: ['observation_period_running'],
  eligible: ['verified_booking_change'],
  retracted: ['post_resolution_contact', 'case_reopened', 'evidence_expired', 'correction_recorded'],
};

/** True when a decision reason is one of the codes its state allows. */
export function shadowReasonIsValid(state: ShadowDecisionState, reason: string): boolean {
  return SHADOW_REASONS_BY_STATE[state].includes(reason);
}

/** Re-exported so a caller validating a finding does not import the vocabulary twice. */
export const qaFindingReasonSchema = qaCriterionReasonSchema;

/** A short label for a subject in a report, without contact details or text. */
export function subjectReportLabel(subject: z.infer<typeof analyticsSubjectSchema>): string {
  return subject.kind === 'case' ? `case ${subject.caseId}` : `message ${subject.messageId}`;
}

/** The channel values a coverage table reports on. */
export const ANALYTICS_COVERAGE_CHANNELS = ['web_chat', 'email', 'voice', 'sms', 'whatsapp'] as const;

/** A one-line report label for a short study name; kept beside the record types it labels. */
export const analyticsReportTitleSchema = shortTextSchema;
