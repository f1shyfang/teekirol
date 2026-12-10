/**
 * Coach, Topics and shadow-eligibility analytics records.
 *
 * These are analytics DTOs: they are deliberately separate from the execution contracts
 * in `repository.ts`, `operation.ts` and `case.ts`. Nothing here authorises a write, a
 * charge, a message or a staffing action, and no record in this file is read by the
 * workflow that serves a customer.
 *
 * Two rules shape every record:
 *
 * - a record is identified by its tenant, its subject (one case or one provisional
 *   inbound message) and an explicit version, so a result can never be reattributed to
 *   another company or another conversation;
 * - a finding cites bounded evidence from the same subject. A pointer carries the source
 *   kind, the source id, the version that was read and either a bounded span or the
 *   structured fields that were compared. Free transcript text is never copied in.
 */
import { z } from 'zod';

import type { AuthenticatedActor } from './actor.js';
import type { ActionProposal, Confirmation } from './action.js';
import type { ServiceCase } from './case.js';
import { parametersDigest } from './digest.js';
import type { Operation } from './operation.js';
import type { PolicyDecision } from './policy.js';
import { verificationAuthorizes } from './verification.js';
import type { Verification } from './verification.js';

import type { ActionKind, ResourceType } from './primitives.js';
import {
  actionKindSchema,
  bodyTextSchema,
  channelSchema,
  digestSchema,
  operationKeySchema,
  resourceTypeSchema,
  timestampSchema,
  uuidSchema,
  workflowSchema,
} from './primitives.js';
import { operationStatusDetailSchema, operationStatusSchema } from './operation.js';
import { verificationStatusSchema } from './verification.js';

// ---------------------------------------------------------------------------
// Subjects and scope
// ---------------------------------------------------------------------------

/**
 * One inventory ticket.
 *
 * A case is the durable subject. An inbound message that no case has claimed yet is a
 * provisional subject: one ticket per company and message id, with no case evidence
 * readable through it.
 */
export const analyticsSubjectSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('case'), companyId: uuidSchema, caseId: uuidSchema }).strict(),
  z.object({ kind: z.literal('provisional'), companyId: uuidSchema, messageId: uuidSchema }).strict(),
]);

export type AnalyticsSubject = z.infer<typeof analyticsSubjectSchema>;

/** The primary channel of the ticket's case, or the channel of the provisional message. */
export const analyticsScopeSchema = z
  .object({
    subject: analyticsSubjectSchema,
    channel: channelSchema,
  })
  .strict();

export type AnalyticsScope = z.infer<typeof analyticsScopeSchema>;

/** A stable, escaped text form of a subject id, for a log line or a journal row. */
export function analyticsSubjectKey(subject: AnalyticsSubject): string {
  return subject.kind === 'case' ? `case:${subject.caseId}` : `message:${subject.messageId}`;
}

export function sameAnalyticsSubject(left: AnalyticsSubject, right: AnalyticsSubject): boolean {
  if (left.companyId !== right.companyId) return false;
  if (left.kind !== right.kind) return false;
  return left.kind === 'case' && right.kind === 'case'
    ? left.caseId === right.caseId
    : left.kind === 'provisional' && right.kind === 'provisional'
      ? left.messageId === right.messageId
      : false;
}

// ---------------------------------------------------------------------------
// Time
// ---------------------------------------------------------------------------

/** Half-open instant range, `[from, to)`. */
export const analyticsIntervalSchema = z
  .object({ from: timestampSchema, to: timestampSchema })
  .strict()
  .superRefine((value, context) => {
    const from = Date.parse(value.from);
    const to = Date.parse(value.to);
    if (!Number.isFinite(from) || !Number.isFinite(to)) return;
    if (from >= to) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'an interval must end after it starts' });
    }
  });

export type AnalyticsInterval = z.infer<typeof analyticsIntervalSchema>;

/** How long one trend window is; the trend comparison uses two adjacent windows. */
export const ANALYTICS_WINDOW_DAYS = 7;
const WINDOW_MS = ANALYTICS_WINDOW_DAYS * 24 * 60 * 60 * 1000;
const MIDNIGHT_UTC = /T00:00:00(\.0{1,3})?Z$/;

/**
 * One complete seven-day UTC window, half-open at midnight.
 *
 * Both boundaries must be UTC midnight and the window must be exactly seven days, so a
 * local-midnight or daylight-saving boundary cannot silently change a count.
 */
export const analyticsWindowSchema = analyticsIntervalSchema.superRefine((value, context) => {
  if (!MIDNIGHT_UTC.test(value.from) || !MIDNIGHT_UTC.test(value.to)) {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'window boundaries must be UTC midnight' });
    return;
  }
  if (Date.parse(value.to) - Date.parse(value.from) !== WINDOW_MS) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: `a window must be exactly ${ANALYTICS_WINDOW_DAYS} days`,
    });
  }
});

export type AnalyticsWindow = z.infer<typeof analyticsWindowSchema>;

/** The window that ends where `to` starts, for an adjacent comparison. */
export function previousAnalyticsWindow(window: AnalyticsWindow): AnalyticsWindow {
  const to = Date.parse(window.from);
  return analyticsWindowSchema.parse({
    from: new Date(to - WINDOW_MS).toISOString(),
    to: new Date(to).toISOString(),
  });
}

// ---------------------------------------------------------------------------
// Reason vocabulary
// ---------------------------------------------------------------------------

/**
 * A stable machine reason. Reasons are compared by downstream metrics, so they are
 * lower_snake_case and never carry a customer's words.
 */
export const analyticsReasonCodeSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{2,63}$/, 'a reason code is lower_snake_case and at most 64 characters');

export type AnalyticsReasonCode = z.infer<typeof analyticsReasonCodeSchema>;

/** Why a QA criterion could not be scored, independent of its rubric definition. */
export const qaCriterionReasonSchema = z.enum([
  'claim_matches_observed_reference',
  'detail_omitted',
  'claim_reference_mismatch',
  'claim_operation_unresolved',
  'premature_success',
  'pending_update_grounded',
  'pending_update_unsettled_unknown',
  'next_step_complete',
  'next_step_partial',
  'next_step_missing',
  'next_step_not_required',
  'expected_proof_missing',
  'turn_ordering_unprovable',
  'no_applicable_turn',
  'predicate_not_met',
  'insufficient_source_evidence',
  'unsupported_language',
  'source_expired',
  'voice_span_withheld',
]);

export type QaCriterionReason = z.infer<typeof qaCriterionReasonSchema>;

/** Why an assessment has no total. */
export const qaUnscoredReasonSchema = z.enum([
  'no_applicable_criterion',
  'criterion_unassessable',
  'rubric_weight_missing',
  'insufficient_source_evidence',
  'source_expired',
  'no_active_rubric',
  'evaluator_unavailable',
  'input_over_limit',
  'exhausted_retries',
]);

export type QaUnscoredReason = z.infer<typeof qaUnscoredReasonSchema>;

/** Why a topic assignment is not one of the taxonomy's topics. */
export const topicUnknownReasonSchema = z.enum([
  'no_phrase_matched',
  'phrase_ambiguity',
  'insufficient_material',
  'source_expired',
  'outside_supported_language',
]);

export type TopicUnknownReason = z.infer<typeof topicUnknownReasonSchema>;

/** The closed disposition vocabulary of a post-resolution hold. */
export const holdDispositionKindSchema = z.enum([
  'clear_harmless',
  'clear_corroborated',
  'exclude_transfer_request',
  'exclude_wrong_effect',
  'remain_disputed',
]);

export type HoldDispositionKind = z.infer<typeof holdDispositionKindSchema>;

// ---------------------------------------------------------------------------
// Evidence pointers
// ---------------------------------------------------------------------------

/**
 * The record families a finding may cite.
 *
 * Every source is a durable row in this repository or in the coordination store. There is
 * no source for "the model said so", so an unsupported citation cannot be expressed.
 */
export const analyticsEvidenceSourceSchema = z.enum([
  'case_message',
  'turn_provenance',
  'reply_basis',
  'operation',
  'operation_attempt',
  'proposal',
  'policy_decision',
  'confirmation',
  'approval',
  'handoff',
  'ownership',
  'audit_event',
  'verification',
  'dispatch_authorization',
  'coordination_run',
  'outreach_delivery',
  'outreach_evidence',
  'outreach_publication',
  'lifecycle_event',
  'resolution_hold',
  'hold_disposition',
  'fixture_offer',
]);

export type AnalyticsEvidenceSource = z.infer<typeof analyticsEvidenceSourceSchema>;

/** A bounded slice of a stored text field, in UTF-16 code units. */
export const analyticsEvidenceSpanSchema = z
  .object({
    start: z.number().int().nonnegative(),
    end: z.number().int().positive(),
    unit: z.literal('utf16'),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.end <= value.start) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a span must end after it starts' });
    }
    if (value.end - value.start > 2_000) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a cited span may not exceed 2000 code units' });
    }
  });

export type AnalyticsEvidenceSpan = z.infer<typeof analyticsEvidenceSpanSchema>;

/** Structured field values that may be cited instead of a text span. */
export const analyticsStructuredEvidenceSchema = z
  .record(
    z.string().regex(/^[A-Za-z][A-Za-z0-9_.]{0,59}$/),
    z.union([z.string().max(200), z.number(), z.boolean()]),
  )
  .refine((value) => Object.keys(value).length >= 1 && Object.keys(value).length <= 20, {
    message: 'structured evidence cites between one and twenty fields',
  });

export type AnalyticsStructuredEvidence = z.infer<typeof analyticsStructuredEvidenceSchema>;

/**
 * One citation of a stored fact.
 *
 * `sourceVersion` is the revision or digest that was read, so a citation of a row that
 * changed afterwards is detectably stale rather than silently re-pointed. A citation must
 * name at least one bounded field; citing a whole transcript is not expressible.
 */
export const analyticsEvidencePointerSchema = z
  .object({
    source: analyticsEvidenceSourceSchema,
    sourceId: z.string().min(1).max(200),
    sourceVersion: z.string().min(1).max(120),
    digest: digestSchema.optional(),
    /** The case the cited row belongs to. Absent only for a provisional message's own row. */
    caseId: uuidSchema.optional(),
    messageId: uuidSchema.optional(),
    span: analyticsEvidenceSpanSchema.optional(),
    structured: analyticsStructuredEvidenceSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.span === undefined && value.structured === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'a citation needs a bounded span or the structured fields that were compared',
      });
    }
  });

export type AnalyticsEvidencePointer = z.infer<typeof analyticsEvidencePointerSchema>;

/**
 * Why a citation may not be shown for this subject.
 *
 * A case subject may cite its own case. A provisional subject may cite only its own
 * message, so it can never carry case evidence through an unclaimed identity. Anything
 * else is a different tenant or a different conversation.
 */
export function evidenceScopeIssues(
  pointer: AnalyticsEvidencePointer,
  subject: AnalyticsSubject,
  companyId: string,
): string[] {
  const issues: string[] = [];
  const owner = subject.companyId;
  if (owner !== companyId) {
    issues.push(`subject belongs to company ${owner}, not ${companyId}`);
  }
  if (subject.kind === 'case') {
    if (pointer.caseId !== subject.caseId) {
      issues.push(`evidence for ${pointer.source}:${pointer.sourceId} is not bound to case ${subject.caseId}`);
    }
    return issues;
  }
  if (pointer.caseId !== undefined) {
    issues.push(`provisional subject may not cite case evidence (${pointer.caseId})`);
  }
  if (pointer.source === 'case_message') {
    if (pointer.messageId !== subject.messageId) {
      issues.push(`provisional subject may cite only message ${subject.messageId}`);
    }
    return issues;
  }
  if (pointer.source !== 'fixture_offer') {
    issues.push(`provisional subject may not cite ${pointer.source} evidence`);
  }
  return issues;
}

/** True when every citation is readable for this subject and tenant. */
export function evidenceBelongsToSubject(
  pointers: readonly AnalyticsEvidencePointer[],
  subject: AnalyticsSubject,
  companyId: string,
): boolean {
  return pointers.every((pointer) => evidenceScopeIssues(pointer, subject, companyId).length === 0);
}

// ---------------------------------------------------------------------------
// Scored criteria and totals
// ---------------------------------------------------------------------------

/** A criterion is scored 0 (fail), 1 (partial) or 2 (pass). */
export const criterionScoreSchema = z.union([z.literal(0), z.literal(1), z.literal(2)]);

export type CriterionScore = z.infer<typeof criterionScoreSchema>;

/**
 * One criterion's finding for one turn, or the aggregate for a case.
 *
 * `unknown` is not a synonym for failure: it means the source evidence needed to decide
 * the criterion is missing, so the total is withheld instead of being lowered.
 */
export const qaCriterionFindingSchema = z.discriminatedUnion('state', [
  z
    .object({
      state: z.literal('scored'),
      criterionId: z.string().min(1).max(80),
      score: criterionScoreSchema,
      reason: qaCriterionReasonSchema,
      evidence: z.array(analyticsEvidencePointerSchema).min(1).max(20),
      /** The turn this finding is about, when the criterion is evaluated per turn. */
      messageId: uuidSchema.optional(),
    })
    .strict(),
  z
    .object({
      state: z.literal('unknown'),
      criterionId: z.string().min(1).max(80),
      reason: qaCriterionReasonSchema,
      evidence: z.array(analyticsEvidencePointerSchema).max(20),
      messageId: uuidSchema.optional(),
    })
    .strict(),
  z
    .object({
      state: z.literal('inapplicable'),
      criterionId: z.string().min(1).max(80),
      reason: qaCriterionReasonSchema,
      evidence: z.array(analyticsEvidencePointerSchema).max(20),
    })
    .strict(),
]);

export type QaCriterionFinding = z.infer<typeof qaCriterionFindingSchema>;

export type AssessmentTotal =
  | { readonly kind: 'scored'; readonly score: number; readonly weight: number }
  | { readonly kind: 'unscored'; readonly reason: QaUnscoredReason };

function roundToTenth(value: number): number {
  // One rounding, at the end: 100 * 5 / 6 = 83.33.. becomes 83.3, never 83.
  return Math.round(value * 10) / 10;
}

/**
 * The published total, or the reason there is none.
 *
 * The total is `100 * sum(weight * score) / (2 * sum(applicable weight))` over applicable
 * criteria, published only when every applicable criterion is assessable and at least one
 * applies. A missing weight is a rubric error, not a zero: it withholds the total.
 */
export function computeAssessmentTotal(
  findings: readonly QaCriterionFinding[],
  weights: Readonly<Record<string, number>>,
): AssessmentTotal {
  const applicable = findings.filter((finding) => finding.state !== 'inapplicable');
  if (applicable.length === 0) return { kind: 'unscored', reason: 'no_applicable_criterion' };
  if (applicable.some((finding) => finding.state === 'unknown')) {
    return { kind: 'unscored', reason: 'criterion_unassessable' };
  }
  let weighted = 0;
  let totalWeight = 0;
  for (const finding of applicable) {
    const weight = weights[finding.criterionId];
    if (typeof weight !== 'number' || !Number.isFinite(weight) || weight <= 0) {
      return { kind: 'unscored', reason: 'rubric_weight_missing' };
    }
    if (finding.state !== 'scored') continue;
    weighted += weight * finding.score;
    totalWeight += weight;
  }
  if (totalWeight === 0) return { kind: 'unscored', reason: 'no_applicable_criterion' };
  return { kind: 'scored', score: roundToTenth((100 * weighted) / (2 * totalWeight)), weight: totalWeight };
}

// ---------------------------------------------------------------------------
// Handling provenance
// ---------------------------------------------------------------------------

/**
 * Who authored a substantive service turn.
 *
 * `unknown` is a real answer: a legacy turn whose author was never recorded stays in the
 * denominator as unknown instead of being guessed from a handoff, an owner or a reply
 * template.
 */
export const turnAuthorKindSchema = z.enum(['customer', 'operator', 'automation', 'system']);

export type TurnAuthorKind = z.infer<typeof turnAuthorKindSchema>;

/** What the recorded author proves about a turn. */
export const turnHandlingKindSchema = z.enum([
  'customer_turn',
  'automated_reply',
  'human_reply',
  'recorded_handling',
  'mechanical_receipt',
]);

export type TurnHandlingKind = z.infer<typeof turnHandlingKindSchema>;

/**
 * A side record of who wrote a turn, written by a trusted caller in the transaction that
 * persists the turn.
 *
 * It is null for every legacy message: the absence of a row means authorship was never
 * recorded, which is different from automation.
 */
export const turnProvenanceSchema = z
  .object({
    companyId: uuidSchema,
    messageId: uuidSchema,
    caseId: uuidSchema.optional(),
    direction: z.enum(['inbound', 'outbound']),
    authorKind: turnAuthorKindSchema,
    authorActorId: uuidSchema.optional(),
    handling: turnHandlingKindSchema,
    authenticated: z.boolean(),
    recordedAt: timestampSchema,
    sourceGeneration: z.number().int().min(1),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.direction === 'inbound' && value.handling !== 'customer_turn' && value.handling !== 'mechanical_receipt' && value.handling !== 'recorded_handling') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'an inbound turn is a customer turn, a receipt or a recorded handling step',
      });
    }
    if (value.direction === 'outbound' && value.handling === 'customer_turn') {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'an outbound turn is not a customer turn' });
    }
    if (value.handling === 'human_reply' && value.authorActorId === undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a human reply names its author' });
    }
  });

export type TurnProvenance = z.infer<typeof turnProvenanceSchema>;

/** How a conversation was handled, from its substantive service turns. */
export const handlingBucketSchema = z.enum(['ai_only', 'human_only', 'mixed', 'unknown']);

export type HandlingBucket = z.infer<typeof handlingBucketSchema>;

/**
 * Count AI-only, human-only, mixed and unknown handling.
 *
 * Customer turns and mechanical receipts are excluded: they say nothing about who served
 * the customer. A single turn with no provenance makes the bucket unknown, because the
 * evidence cannot distinguish automation from a person.
 */
export function handlingBucket(provenances: readonly TurnProvenance[]): HandlingBucket {
  const serviceTurns = provenances.filter(
    (row) => row.handling !== 'customer_turn' && row.handling !== 'mechanical_receipt',
  );
  if (serviceTurns.length === 0) return 'unknown';
  let automated = false;
  let human = false;
  for (const turn of serviceTurns) {
    if (turn.authorKind === 'automation') automated = true;
    else if (turn.authorKind === 'operator') human = true;
    else if (turn.authorKind === 'system') {
      // A system receipt is not a person and not the conversation's assistant.
      continue;
    } else return 'unknown';
  }
  if (automated && human) return 'mixed';
  if (human) return 'human_only';
  if (automated) return 'ai_only';
  return 'unknown';
}

// ---------------------------------------------------------------------------
// Issuance basis
// ---------------------------------------------------------------------------

/**
 * What the producer of a reply had observed when it issued that reply.
 *
 * The record is written in the same transaction as the reply and is never updated, so a
 * later reconciliation cannot rewrite history. `observedAttemptNumber` is the operation's
 * revision at issuance: 0 means the operation had never been dispatched when the reply
 * was written.
 */
const observedSlotSchema = z.object({
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  startTime: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/),
}).strict();

export const expectedNextStepSchema = z.object({
  actor: z.enum(['customer', 'operator', 'automatic', 'none']),
  deadline: timestampSchema.optional(),
  deadlinePhrase: z.string().min(1).max(80).optional(),
  observedAt: timestampSchema,
}).strict();

export type ExpectedNextStep = z.infer<typeof expectedNextStepSchema>;
export type ObservedSlot = z.infer<typeof observedSlotSchema>;

export const replyBasisSchema = z
  .object({
    companyId: uuidSchema,
    caseId: uuidSchema,
    replyMessageId: uuidSchema,
    claimKind: z.enum(['none', 'answer_from_record', 'action_confirmed', 'pending_update', 'next_step']),
    operationId: uuidSchema.optional(),
    operationKey: operationKeySchema.optional(),
    observedAttemptNumber: z.number().int().nonnegative().optional(),
    observedStatus: operationStatusSchema.optional(),
    observedStatusDetail: operationStatusDetailSchema.optional(),
    observedReference: z.string().min(1).max(200).optional(),
    observedRequiresReconciliation: z.boolean().optional(),
    observedParametersDigest: digestSchema.optional(),
    observedSlot: observedSlotSchema.optional(),
    expectedNextStep: expectedNextStepSchema.optional(),
    claimDigest: digestSchema,
    observedAt: timestampSchema,
    recordedAt: timestampSchema,
    sourceGeneration: z.number().int().min(1),
  })
  .strict()
  .superRefine((value, context) => {
    const needsOperation = value.claimKind === 'action_confirmed' || value.claimKind === 'pending_update';
    if (needsOperation && (value.operationId === undefined || value.observedStatus === undefined)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'a claim about the operation cites the operation revision it observed',
      });
    }
    // Historical evidence may show that the producer had not confirmed the operation.
    // The recorded observation must survive so QA can distinguish a premature claim.
    if (value.claimKind === 'action_confirmed' && value.observedStatus === 'confirmed' && value.observedReference === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'a success claim cites the reference the producer observed',
      });
    }
    if (value.expectedNextStep !== undefined && Date.parse(value.expectedNextStep.observedAt) > Date.parse(value.recordedAt)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a next step must be known before the reply was recorded' });
    }
    if (Date.parse(value.recordedAt) < Date.parse(value.observedAt)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a basis cannot be recorded before it was observed' });
    }
  });

export type ReplyBasis = z.infer<typeof replyBasisSchema>;

/**
 * The operation revision a reply's producer had read when it wrote the reply.
 *
 * The producer states this explicitly instead of the writer re-reading the mutable
 * operation row: a reconciliation that lands between the reply being composed and the
 * reply being stored must not retroactively make an unsettled claim look accurate.
 * `attemptNumber` is the revision: 0 means the operation had never been dispatched.
 */
export const observedOperationSchema = z
  .object({
    operationId: uuidSchema,
    caseId: uuidSchema,
    operationKey: operationKeySchema,
    parametersDigest: digestSchema,
    attemptNumber: z.number().int().nonnegative(),
    status: operationStatusSchema,
    statusDetail: operationStatusDetailSchema.optional(),
    reference: z.string().min(1).max(200).optional(),
    requiresReconciliation: z.boolean(),
    observedAt: timestampSchema,
    slot: observedSlotSchema.optional(),
  })
  .strict();

export type ObservedOperation = z.infer<typeof observedOperationSchema>;

/** Snapshot an operation at the instant its producer read it. */
export function observeOperation(operation: Operation, observedAt: string, slot?: ObservedSlot): ObservedOperation {
  return observedOperationSchema.parse({
    operationId: operation.operationId,
    caseId: operation.caseId,
    operationKey: operation.operationKey,
    parametersDigest: operation.parametersDigest,
    attemptNumber: operation.attempts.length,
    status: operation.status,
    statusDetail: operation.statusDetail,
    ...(operation.externalReference === undefined ? {} : { reference: operation.externalReference }),
    requiresReconciliation: operation.requiresReconciliation,
    observedAt,
    ...(slot === undefined ? {} : { slot }),
  });
}

/**
 * What the producer of an outbound reply declares about that reply.
 *
 * It is supplied by the component that wrote the turn, in the reply's own transaction,
 * and it is optional: a caller that cannot prove who wrote the turn or what it observed
 * passes nothing, and the turn stays unknown rather than being guessed to be automation.
 */
export const outboundProducerSchema = z
  .object({
    authorKind: z.enum(['automation', 'operator', 'system']),
    authorActorId: uuidSchema.optional(),
    observedOperation: observedOperationSchema.optional(),
    expectedNextStep: expectedNextStepSchema.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.authorKind === 'operator' && value.authorActorId === undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a human reply names its author' });
    }
    if (value.authorKind !== 'operator' && value.authorActorId !== undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'only a human reply names an author actor',
      });
    }
  });

export type OutboundProducer = z.infer<typeof outboundProducerSchema>;

// ---------------------------------------------------------------------------
// Historical dispatch authority
// ---------------------------------------------------------------------------

/**
 * One verification revision observed at a named instant.
 *
 * The success interval is half-open, `[validFrom, expiresAt)`, and both ends are retained
 * independently of the case's mutable verification summary, so a later re-verification
 * cannot rewrite which interval authorised this write. `validFrom` is absent on rows that
 * were persisted before the start was captured, and on a revision whose success never
 * began: a reader then has no interval to point at and must not assume the confirmation
 * instant, the dispatch instant or the moment the challenge started.
 */
export const verificationInstantSchema = z
  .object({
    verificationId: uuidSchema,
    /** Digest of the verification record as read at this instant. */
    revision: digestSchema,
    status: verificationStatusSchema,
    /** When the recorded success became effective; the trusted completion instant. */
    validFrom: timestampSchema.optional(),
    expiresAt: timestampSchema,
    /** True when this revision still authorised the action at this instant. */
    authorized: z.boolean(),
  })
  .strict();

export type VerificationInstant = z.infer<typeof verificationInstantSchema>;

/**
 * The binding the dispatch guard proved, captured in the transaction that claimed the
 * write.
 *
 * It records the same tenant, case, workflow, permitted action and resource at both
 * instants, so replacing the mutable case verification summary afterwards cannot erase
 * what was proven when the write left. No challenge response or identity document is
 * carried: only the record's digest.
 */
export const dispatchAuthorizationSchema = z
  .object({
    companyId: uuidSchema,
    authorizationId: uuidSchema,
    caseId: uuidSchema,
    operationId: uuidSchema,
    operationKey: operationKeySchema,
    proposalId: uuidSchema,
    workflow: workflowSchema,
    action: actionKindSchema,
    resource: z.object({ type: resourceTypeSchema, id: uuidSchema }).strict(),
    permittedActions: z.array(actionKindSchema).min(1).max(10),
    actor: z
      .object({
        actorId: uuidSchema,
        /** The customer the verification was performed for. */
        subjectActorId: uuidSchema,
        kind: z.enum(['customer', 'operator', 'automation', 'system', 'service']),
      })
      .strict(),
    confirmation: z
      .object({
        confirmationId: uuidSchema,
        confirmedByActorId: uuidSchema,
        parametersDigest: digestSchema,
        confirmedAt: timestampSchema,
        digest: digestSchema,
      })
      .strict(),
    verification: z
      .object({ confirmation: verificationInstantSchema, dispatch: verificationInstantSchema })
      .strict(),
    policy: z
      .object({
        decisionId: uuidSchema,
        policyId: z.string().min(1).max(200),
        policyVersion: z.string().min(1).max(20),
        approvalId: uuidSchema.optional(),
      })
      .strict(),
    claimToken: uuidSchema,
    dispatchAt: timestampSchema,
    recordedAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (Date.parse(value.confirmation.confirmedAt) > Date.parse(value.dispatchAt)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a downstream dispatch cannot precede its confirmation' });
    }
    if (Date.parse(value.dispatchAt) > Date.parse(value.recordedAt)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'the binding is recorded no earlier than the dispatch' });
    }
    if (!value.verification.dispatch.authorized) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'a dispatch binding is captured only when the dispatch was authorised',
      });
    }
    const { confirmation, dispatch } = value.verification;
    if (confirmation.verificationId !== dispatch.verificationId && !confirmation.authorized) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'a refreshed verification must still have authorised the confirmation instant',
      });
    }
    if (!value.permittedActions.includes(value.action)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'the permitted actions must include the dispatched action' });
    }
  });

export type DispatchAuthorization = z.infer<typeof dispatchAuthorizationSchema>;

/**
 * What the confirmation transaction proved about the customer's authority, captured when
 * the customer confirmed.
 *
 * A later guard cannot reconstruct this: by the time a write is dispatched the case may
 * show a refreshed, replaced or expired verification, and asking today's record whether it
 * *would* have authorised yesterday's confirmation is not evidence about yesterday. The
 * binding is written in the confirmation's own transaction and never updated.
 */
export const confirmationBindingSchema = z
  .object({
    companyId: uuidSchema,
    confirmationId: uuidSchema,
    caseId: uuidSchema,
    proposalId: uuidSchema,
    parametersDigest: digestSchema,
    confirmedByActorId: uuidSchema,
    confirmedByKind: z.enum(['customer', 'operator']),
    confirmedAt: timestampSchema,
    channel: channelSchema,
    /** The scope the verification covered at the confirmation instant. */
    subjectActorId: uuidSchema,
    workflow: workflowSchema,
    resource: z.object({ type: resourceTypeSchema, id: uuidSchema }).strict(),
    permittedActions: z.array(actionKindSchema).min(1).max(10),
    /** The verification record as it stood at confirmation, with its validity interval. */
    verification: verificationInstantSchema,
    verificationStartedAt: timestampSchema,
    recordedAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (!value.verification.authorized) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'a confirmation binding is captured only when the confirmation was authorised',
      });
    }
    if (
      Date.parse(value.confirmedAt) < Date.parse(value.verificationStartedAt) ||
      Date.parse(value.confirmedAt) > Date.parse(value.verification.expiresAt)
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'the confirmation instant lies outside the verification it cites',
      });
    }
    if (value.confirmedByKind === 'customer' && value.confirmedByActorId !== value.subjectActorId) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'the customer who confirmed is the subject the verification was performed for',
      });
    }
  });

export type ConfirmationBinding = z.infer<typeof confirmationBindingSchema>;

/**
 * Capture what the confirmation transaction can prove.
 *
 * The verification is read here, while the confirmation is being recorded, so the record
 * states the authority that actually existed at that instant instead of whatever the case
 * says later.
 */
export function confirmationBindingFrom(input: {
  readonly companyId: string;
  readonly caseId: string;
  readonly confirmation: Confirmation;
  readonly verification: Verification;
  readonly action: ActionKind;
  readonly recordedAt: string;
}): ConfirmationBinding {
  const { confirmation, verification } = input;
  if (verification.companyId !== input.companyId || verification.caseId !== input.caseId) {
    throw new TypeError('a confirmation binding may not cross a tenant or a case');
  }
  if (!verification.scope.actions.includes(input.action)) {
    throw new TypeError('the confirmation is for an action this verification does not cover');
  }
  const validFrom = verificationValidFrom(verification);
  return confirmationBindingSchema.parse({
    companyId: input.companyId,
    confirmationId: confirmation.confirmationId,
    caseId: input.caseId,
    proposalId: confirmation.proposalId,
    parametersDigest: confirmation.parametersDigest,
    confirmedByActorId: confirmation.confirmedBy.actorId,
    confirmedByKind: confirmation.confirmedBy.kind,
    confirmedAt: confirmation.confirmedAt,
    channel: confirmation.channel,
    subjectActorId: verification.subjectActorId,
    workflow: verification.workflow,
    resource: { type: verification.scope.resourceType, id: verification.scope.resourceId },
    permittedActions: [...verification.scope.actions],
    verification: {
      verificationId: verification.verificationId,
      revision: verificationRevision(verification),
      status: verification.status,
      ...(validFrom === undefined ? {} : { validFrom }),
      expiresAt: verification.expiresAt,
      authorized: verificationAuthorizes(verification, confirmation.confirmedAt, input.action),
    },
    verificationStartedAt: verification.startedAt,
    recordedAt: input.recordedAt,
  });
}

// ---------------------------------------------------------------------------
// Lifecycle facts
// ---------------------------------------------------------------------------

/**
 * Durable lifecycle facts a positive decision depends on.
 *
 * `effectiveAt` is when the fact happened; `recordedAt` is when it became durable. A
 * backdated reopen is a late event with an earlier effective time, and never rewrites the
 * observation clock by being recorded late.
 */
export const analyticsLifecycleKindSchema = z.enum([
  'case_created',
  'case_resolved',
  'case_reopened',
  'case_re_resolved',
  'ownership_changed',
  'handoff_recorded',
  'escalation_recorded',
  'dispute_opened',
  'dispute_resolved',
  'correction_recorded',
  'manual_outcome_recorded',
  'source_deleted',
  'source_expired',
  'regrade_requested',
  'adjudication_recorded',
  'eligibility_retracted',
]);

export type AnalyticsLifecycleKind = z.infer<typeof analyticsLifecycleKindSchema>;

export const analyticsLifecycleEventSchema = z
  .object({
    companyId: uuidSchema,
    eventId: uuidSchema,
    kind: analyticsLifecycleKindSchema,
    subject: analyticsSubjectSchema,
    /** Who established the fact: an operator, a reviewer, a provider or a source clock. */
    authority: z.string().min(1).max(120),
    actorId: uuidSchema.optional(),
    reasonCode: analyticsReasonCodeSchema,
    reason: z.string().min(1).max(500).optional(),
    evidence: z.array(analyticsEvidencePointerSchema).max(20),
    effectiveAt: timestampSchema,
    recordedAt: timestampSchema,
    sourceGeneration: z.number().int().min(1),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.subject.companyId !== value.companyId) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'the lifecycle fact names its own tenant' });
    }
    if (Date.parse(value.recordedAt) < Date.parse(value.effectiveAt)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'a fact cannot be recorded before the instant it took effect',
      });
    }
    for (const issue of value.evidence.flatMap((pointer) =>
      evidenceScopeIssues(pointer, value.subject, value.companyId),
    )) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: issue });
    }
  });

export type AnalyticsLifecycleEvent = z.infer<typeof analyticsLifecycleEventSchema>;

// ---------------------------------------------------------------------------
// Post-resolution holds
// ---------------------------------------------------------------------------

export const resolutionHoldStateSchema = z.enum(['open', 'cleared', 'excluded']);

export type ResolutionHoldState = z.infer<typeof resolutionHoldStateSchema>;

/**
 * One open question about a customer turn that arrived after a resolution.
 *
 * The hold is keyed by the canonical inbound message, so a replayed delivery cannot open
 * a second one. It does not depend on the worker: it exists as soon as the message is
 * associated with the case, and any current unit is retracted in the same commit.
 */
export const resolutionHoldSchema = z
  .object({
    companyId: uuidSchema,
    holdId: uuidSchema,
    caseId: uuidSchema,
    messageId: uuidSchema,
    canonicalMessageId: uuidSchema,
    deliveryId: z.string().min(1).max(200).optional(),
    deliveryAuthenticated: z.boolean(),
    state: resolutionHoldStateSchema,
    openedAt: timestampSchema,
    dispositionRevision: z.number().int().nonnegative(),
    dispositionedAt: timestampSchema.optional(),
    dispositionId: uuidSchema.optional(),
    sourceGeneration: z.number().int().min(1),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.messageId !== value.canonicalMessageId) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a hold is keyed by its canonical message' });
    }
    if (value.state === 'open' && value.dispositionId !== undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'an open hold has no disposition' });
    }
    if (value.state !== 'open' && (value.dispositionId === undefined || value.dispositionedAt === undefined)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a decided hold names its disposition' });
    }
  });

export type ResolutionHold = z.infer<typeof resolutionHoldSchema>;

/** An authorized reviewer's decision on one hold revision. */
export const holdDispositionSchema = z
  .object({
    companyId: uuidSchema,
    dispositionId: uuidSchema,
    holdId: uuidSchema,
    caseId: uuidSchema,
    messageId: uuidSchema,
    revision: z.number().int().min(1),
    kind: holdDispositionKindSchema,
    reviewerActorId: uuidSchema,
    reason: z.string().min(1).max(500),
    evidence: z.array(analyticsEvidencePointerSchema).min(1).max(10),
    /** Idempotency key: a retried request returns the recorded decision. */
    requestKey: z.string().regex(/^[A-Za-z0-9_.:-]{8,120}$/),
    decidedAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const clears = value.kind === 'clear_harmless' || value.kind === 'clear_corroborated';
    if (!clears && value.kind === 'remain_disputed' && value.evidence.length === 0) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a disputed hold still cites what was reviewed' });
    }
    for (const pointer of value.evidence) {
      if (pointer.caseId !== value.caseId) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `disposition evidence ${pointer.source}:${pointer.sourceId} is not bound to case ${value.caseId}`,
        });
      }
    }
  });

export type HoldDisposition = z.infer<typeof holdDispositionSchema>;

// ---------------------------------------------------------------------------
// Change capture
// ---------------------------------------------------------------------------

export const analyticsChangeKindSchema = z.enum([
  'case_changed',
  'message_changed',
  'attachment_changed',
  'turn_provenance_changed',
  'reply_basis_changed',
  'operation_changed',
  'operation_attempt_changed',
  'proposal_changed',
  'policy_decision_changed',
  'confirmation_changed',
  'approval_changed',
  'handoff_changed',
  'ownership_changed',
  'audit_recorded',
  'verification_changed',
  'dispatch_authorization_changed',
  'coordination_run_changed',
  'outreach_delivery_changed',
  'outreach_evidence_changed',
  'outreach_publication_changed',
  'hold_changed',
  'lifecycle_changed',
  'definition_published',
  'evidence_expired',
]);

export type AnalyticsChangeKind = z.infer<typeof analyticsChangeKindSchema>;

export const analyticsChangeOperationSchema = z.enum(['insert', 'update', 'delete']);

export type AnalyticsChangeOperation = z.infer<typeof analyticsChangeOperationSchema>;

const FORBIDDEN_PAYLOAD_KEYS = ['text', 'body', 'content', 'transcript', 'message', 'snippet', 'reply'];

/**
 * A committed source change, as recorded by the transactional capture.
 *
 * `eventKey` is opaque and unique per company and logical change. `caseIdOld`/`caseIdNew`
 * and `statusOld`/`statusNew` are what an attachment or a reopen is detected from. The
 * payload is metadata only: it may never carry transcript text, so the change journal
 * cannot become a second copy of the conversation.
 */
export const analyticsSourceChangeSchema = z
  .object({
    companyId: uuidSchema,
    eventId: z.string().regex(/^[0-9]{1,20}$/),
    eventKey: z.string().min(1).max(200),
    kind: analyticsChangeKindSchema,
    operation: analyticsChangeOperationSchema,
    sourceId: z.string().min(1).max(200),
    sourceVersion: z.string().min(1).max(120).optional(),
    caseId: uuidSchema.optional(),
    messageId: uuidSchema.optional(),
    caseIdOld: uuidSchema.optional(),
    caseIdNew: uuidSchema.optional(),
    statusOld: z.string().min(1).max(40).optional(),
    statusNew: z.string().min(1).max(40).optional(),
    payload: analyticsStructuredEvidenceSchema.optional(),
    occurredAt: timestampSchema,
    recordedAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    const keys = Object.keys(value.payload ?? {});
    const forbidden = keys.filter((key) => FORBIDDEN_PAYLOAD_KEYS.includes(key.toLowerCase()));
    if (forbidden.length > 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `a change payload may not carry message content (${forbidden.join(', ')})`,
      });
    }
    if (value.kind === 'attachment_changed' && (value.caseIdOld === undefined || value.caseIdNew === undefined)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'an attachment change records the case before and after',
      });
    }
    if (value.operation === 'delete' && value.statusNew !== undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a deleted source has no new status' });
    }
  });

export type AnalyticsSourceChange = z.infer<typeof analyticsSourceChangeSchema>;

// ---------------------------------------------------------------------------
// Work and leases
// ---------------------------------------------------------------------------

export const analyticsComponentSchema = z.enum(['qa', 'topic', 'eligibility']);

export type AnalyticsComponent = z.infer<typeof analyticsComponentSchema>;

export const analyticsWorkStateSchema = z.enum([
  'pending',
  'claimed',
  'retrying',
  'done',
  'unscored',
  'exhausted',
]);

export type AnalyticsWorkState = z.infer<typeof analyticsWorkStateSchema>;

/**
 * One dirty input generation for one component.
 *
 * The three components are separate rows, so a rubric failure cannot stop outcome
 * eligibility. `generation` is the input generation a worker must still hold when it
 * publishes; a later change bumps it and a stale worker loses publication rights.
 */
export const analyticsWorkItemSchema = z
  .object({
    companyId: uuidSchema,
    workItemId: uuidSchema,
    subject: analyticsSubjectSchema,
    component: analyticsComponentSchema,
    state: analyticsWorkStateSchema,
    generation: z.number().int().min(1),
    attemptCount: z.number().int().nonnegative(),
    maxAttempts: z.number().int().min(1),
    leaseToken: uuidSchema.optional(),
    leaseExpiresAt: timestampSchema.optional(),
    nextEligibleAt: timestampSchema.optional(),
    lastError: z.string().min(1).max(500).optional(),
    updatedAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.state === 'claimed' && (value.leaseToken === undefined || value.leaseExpiresAt === undefined)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a claimed item holds a lease' });
    }
    if (value.attemptCount > value.maxAttempts) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'an item cannot exceed its attempt budget' });
    }
    if (value.subject.companyId !== value.companyId) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a work item names its own tenant' });
    }
  });

export type AnalyticsWorkItem = z.infer<typeof analyticsWorkItemSchema>;

// ---------------------------------------------------------------------------
// Retention
// ---------------------------------------------------------------------------

export const analyticsRetentionSchema = z
  .object({
    companyId: uuidSchema,
    sourceDays: z.number().int().min(1).max(3650),
    derivedDays: z.number().int().min(1).max(3650),
    auditDays: z.number().int().min(1).max(3650),
    updatedAt: timestampSchema,
  })
  .strict();

export type AnalyticsRetention = z.infer<typeof analyticsRetentionSchema>;

/** A retention or deletion epoch: work queued before it must not publish after it. */
export const analyticsDeletionEpochSchema = z
  .object({
    companyId: uuidSchema,
    epoch: z.number().int().min(1),
    scope: z.enum(['company', 'case', 'subject', 'expired_sources']),
    scopeId: z.string().min(1).max(200).optional(),
    reason: analyticsReasonCodeSchema,
    effectiveAt: timestampSchema,
    recordedAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.scope !== 'company' && value.scope !== 'expired_sources' && value.scopeId === undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a scoped epoch names its scope id' });
    }
    if (Date.parse(value.recordedAt) < Date.parse(value.effectiveAt)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'an epoch is recorded no earlier than it applies' });
    }
  });

export type AnalyticsDeletionEpoch = z.infer<typeof analyticsDeletionEpochSchema>;

/** The typed prose lengths the analytics review surfaces accept. */
export const analyticsReviewReasonSchema = z.string().min(1).max(500);
export const analyticsProposalTextSchema = z.string().min(1).max(8_000);
export const analyticsNoteSchema = bodyTextSchema;

// ---------------------------------------------------------------------------
// Native capture
// ---------------------------------------------------------------------------

/**
 * Build the dispatch binding from the records the guard just evaluated.
 *
 * The caller is the dispatch transaction, immediately after it won the claim. The same
 * tenant, case, workflow, action and resource are asserted at both instants, and the
 * record is validated before it is returned, so a binding that the contracts would refuse
 * is never persisted.
 */
export function buildDispatchAuthorization(input: DispatchAuthorizationInput): DispatchAuthorization {
  const { actor, serviceCase, proposal, operation, verification, decision } = input;
  const confirmation = proposal.confirmation;
  if (confirmation === undefined) {
    throw new TypeError('a dispatch binding needs the confirmation it was authorised by');
  }
  if (
    actor.companyId !== serviceCase.companyId ||
    operation.companyId !== serviceCase.companyId ||
    proposal.companyId !== serviceCase.companyId ||
    verification.companyId !== serviceCase.companyId ||
    decision.companyId !== serviceCase.companyId ||
    operation.caseId !== serviceCase.caseId ||
    proposal.caseId !== serviceCase.caseId
  ) {
    throw new TypeError('a dispatch binding may not cross a tenant or a case');
  }
  const dispatchAuthorized = verificationAuthorizes(verification, input.dispatchAt, proposal.action);
  if (!dispatchAuthorized) {
    throw new TypeError('a dispatch binding is only written for an authorised dispatch');
  }
  if (
    input.resource.type !== verification.scope.resourceType ||
    input.resource.id !== verification.scope.resourceId
  ) {
    throw new TypeError('the dispatch binding must name the resource the verification covers');
  }
  if (!input.permittedActions.includes(proposal.action)) {
    throw new TypeError('the permitted actions must include the action that was dispatched');
  }

  // The confirmation instant comes from what was captured when the customer confirmed; the
  // dispatch instant comes from the record the guard is evaluating now. Both must describe
  // the same subject and the same scope, or the pair proves nothing about this write. The
  // confirmation instant is copied verbatim, so the success interval it retained when the
  // customer confirmed is preserved rather than restated from today's verification.
  const binding = input.confirmationBinding;
  const confirmationInstant = binding.verification;
  const dispatchInstant = verificationInstant(verification, input.dispatchAt, proposal.action);
  const mismatches: string[] = [];
  if (
    binding.companyId !== serviceCase.companyId ||
    binding.caseId !== serviceCase.caseId ||
    binding.proposalId !== proposal.proposalId ||
    binding.confirmationId !== confirmation.confirmationId ||
    binding.parametersDigest !== confirmation.parametersDigest ||
    binding.confirmedByActorId !== confirmation.confirmedBy.actorId ||
    binding.confirmedAt !== confirmation.confirmedAt
  ) {
    mismatches.push('the confirmation binding describes a different confirmation');
  }
  if (
    binding.subjectActorId !== verification.subjectActorId ||
    binding.workflow !== proposal.workflow ||
    binding.resource.type !== input.resource.type ||
    binding.resource.id !== input.resource.id
  ) {
    mismatches.push('the confirmation and the dispatch name a different subject or scope');
  }
  if (!binding.permittedActions.includes(proposal.action)) {
    mismatches.push('the confirmation did not permit the dispatched action');
  }
  if (
    Date.parse(input.dispatchAt) < Date.parse(verification.startedAt) ||
    Date.parse(input.dispatchAt) > Date.parse(verification.expiresAt)
  ) {
    mismatches.push('the dispatch instant lies outside the verification it cites');
  }
  if (binding.verification.verificationId !== verification.verificationId) {
    // A refreshed verification may authorise the dispatch, but it must still cover the
    // same subject and scope, and the confirmation instant keeps its own record.
    if (
      verification.scope.resourceType !== binding.resource.type ||
      verification.scope.resourceId !== binding.resource.id ||
      verification.subjectActorId !== binding.subjectActorId ||
      !verification.scope.actions.includes(proposal.action)
    ) {
      mismatches.push('the refreshed verification does not cover the confirmed write');
    }
  }
  if (mismatches.length > 0) {
    throw new TypeError(mismatches.join('; '));
  }
  return dispatchAuthorizationSchema.parse({
    companyId: serviceCase.companyId,
    authorizationId: input.authorizationId,
    caseId: serviceCase.caseId,
    operationId: operation.operationId,
    operationKey: operation.operationKey,
    proposalId: proposal.proposalId,
    workflow: proposal.workflow,
    action: proposal.action,
    resource: { type: input.resource.type, id: input.resource.id },
    permittedActions: [...input.permittedActions],
    actor: {
      actorId: actor.actorId,
      subjectActorId: verification.subjectActorId,
      kind: actor.kind,
    },
    confirmation: {
      confirmationId: confirmation.confirmationId,
      confirmedByActorId: confirmation.confirmedBy.actorId,
      parametersDigest: confirmation.parametersDigest,
      confirmedAt: confirmation.confirmedAt,
      digest: parametersDigest({
        confirmationId: confirmation.confirmationId,
        proposalId: proposal.proposalId,
        parametersDigest: confirmation.parametersDigest,
        confirmedBy: confirmation.confirmedBy.actorId,
        confirmedAt: confirmation.confirmedAt,
        channel: confirmation.channel,
      }),
    },
    verification: { confirmation: confirmationInstant, dispatch: dispatchInstant },
    policy: {
      decisionId: decision.decisionId,
      policyId: decision.policy.policyId,
      policyVersion: decision.policy.version,
      ...(input.approvalId === undefined ? {} : { approvalId: input.approvalId }),
    },
    claimToken: input.claimToken,
    dispatchAt: input.dispatchAt,
    recordedAt: input.recordedAt,
  });
}

function verificationInstant(
  verification: Verification,
  at: string,
  action: ActionKind,
): VerificationInstant {
  const validFrom = verificationValidFrom(verification);
  return {
    verificationId: verification.verificationId,
    revision: verificationRevision(verification),
    status: verification.status,
    ...(validFrom === undefined ? {} : { validFrom }),
    expiresAt: verification.expiresAt,
    authorized: verificationAuthorizes(verification, at, action),
  };
}

/**
 * The start of the interval in which this verification's success was effective.
 *
 * It is the trusted completion instant recorded on the verification, never the moment the
 * challenge began and never the confirmation or the dispatch timestamp being evaluated.
 * A revision that did not succeed has no success interval, and one persisted before the
 * start was captured carries none either: both are left absent, so the capture stays
 * missing instead of inventing a start that a later reader would take as evidence.
 */
function verificationValidFrom(verification: Verification): string | undefined {
  if (verification.status !== 'succeeded') return undefined;
  return verification.completedAt;
}

/**
 * A digest of the verification record, so a citation binds the revision that was read
 * instead of a verification id whose scope may since have changed.
 */
export function verificationRevision(verification: Verification): string {
  return parametersDigest({
    verificationId: verification.verificationId,
    companyId: verification.companyId,
    caseId: verification.caseId ?? '',
    subjectActorId: verification.subjectActorId,
    workflow: verification.workflow,
    level: verification.level,
    status: verification.status,
    resourceType: verification.scope.resourceType,
    resourceId: verification.scope.resourceId,
    actions: [...verification.scope.actions],
    startedAt: verification.startedAt,
    expiresAt: verification.expiresAt,
    completedAt: verification.completedAt ?? '',
    attemptsUsed: verification.attempts.used,
    attemptsLimit: verification.attempts.limit,
  });
}

/** The facts one dispatch binding is built from. */
export interface DispatchAuthorizationInput {
  readonly authorizationId: string;
  readonly actor: AuthenticatedActor;
  readonly serviceCase: ServiceCase;
  readonly proposal: ActionProposal;
  readonly operation: Operation;
  /** The verification as it stands now, which must still authorise this dispatch. */
  readonly verification: Verification;
  /** What the confirmation transaction captured about the customer's authority. */
  readonly confirmationBinding: ConfirmationBinding;
  readonly decision: PolicyDecision;
  readonly approvalId?: string;
  readonly resource: { readonly type: ResourceType; readonly id: string };
  readonly permittedActions: readonly ActionKind[];
  readonly claimToken: string;
  readonly dispatchAt: string;
  readonly recordedAt: string;
}

/**
 * The analytics side records a trusted caller writes inside its own transaction.
 *
 * It is optional on the transaction scope: a deployment without analytics capture still
 * dispatches, replies and serves customers exactly as before.
 */
export interface AnalyticsTurnProvenanceRepository {
  record(input: TurnProvenance): Promise<TurnProvenance>;
  findForMessage(companyId: string, messageId: string): Promise<TurnProvenance | null>;
}

export interface AnalyticsReplyBasisRepository {
  record(input: ReplyBasis): Promise<ReplyBasis>;
  findForReply(companyId: string, replyMessageId: string): Promise<ReplyBasis | null>;
}

export interface AnalyticsDispatchAuthorizationRepository {
  record(input: DispatchAuthorization): Promise<DispatchAuthorization>;
  findForOperation(companyId: string, operationId: string): Promise<DispatchAuthorization | null>;
  findForClaim(companyId: string, claimToken: string): Promise<DispatchAuthorization | null>;
}

export interface AnalyticsConfirmationBindingRepository {
  record(input: ConfirmationBinding): Promise<ConfirmationBinding>;
  find(input: {
    readonly companyId: string;
    readonly proposalId: string;
    readonly parametersDigest: string;
  }): Promise<ConfirmationBinding | null>;
}

export interface AnalyticsCaptureScope {
  readonly turnProvenance: AnalyticsTurnProvenanceRepository;
  readonly replyBasis: AnalyticsReplyBasisRepository;
  readonly dispatchAuthorizations: AnalyticsDispatchAuthorizationRepository;
  /** Written in the confirmation's transaction, read in the dispatch's. */
  readonly confirmationBindings: AnalyticsConfirmationBindingRepository;
}
