import { readPointers } from './pg-operator-rows.js';
/**
 * The write side of the PostgreSQL analytics operator port.
 *
 * Five review commands, one draft store and one maintenance request. Every one of them runs in
 * exactly one company transaction and answers with a `ReviewOutcome`, so a caller can tell a
 * committed decision from a stale revision, a reused request key and a reviewer who may not
 * decide. Nothing here returns `committed` unless the row was written in that transaction.
 *
 * The rules these commands enforce, and where they come from:
 *
 * - **Compare-and-swap on the revision the reviewer saw.** A QA review claims
 *   `AnalyticsAssessment.reviewRevision`, a topic override claims the assignment revision and a
 *   coaching review claims the proposal revision. A racing decision loses and is reported stale.
 * - **The evidence generation has to be the one the reviewer read.** A decision against older
 *   evidence is refused, so a moved input cannot be adjudicated by accident.
 * - **Idempotent retry, conflicting reuse.** The request key is the idempotency key everywhere the
 *   schema has one; the same key with a different body is a conflict, never a second decision.
 * - **Independence.** The submitter of a proposal cannot decide it, and a hold clearance needs
 *   corroboration that is not the held turn itself.
 * - **Nothing is computed here.** A correction, a cleared hold and an exclusion are recorded as
 *   facts and the affected component is queued; the evaluator publishes the resulting unit.
 * - **Reviews cite retained, same-case evidence.** The pointers are read from what is still held
 *   and re-checked against the record's own case before they are written.
 */
import type {
  AnalyticsReasonCode,
  CoachingReviewDecision,
  HoldDispositionKind,
  RubricVersion,
  TaxonomyVersion,
} from '@teekirol/shared-types';
import {
  analyticsWindowSchema,
  parametersDigest,
  proposalStateAfterDecision,
  rubricVersionSchema,
  taxonomyVersionSchema,
  topicAssignmentStateSchema,
} from '@teekirol/shared-types';
import { isConciergePersistenceError, type TransactionClient } from '@teekirol/db';

import type {
  AssessmentReviewCommand,
  HoldDispositionCommand,
  ProposalReviewCommand,
  PublicationCommand,
  ReviewOutcome,
  TopicOverrideCommand,
} from './http/ports.js';
import type { ReviewReceiptRecord } from './http/read-models.js';
import type { PgAnalyticsContext } from './pg-operator-context.js';
import { boundedReason, randomId } from './pg-operator-context.js';
import type { AssignmentRow, HoldRow, ProposalRevisionRow } from './pg-operator-rows.js';
import type {
  CoachingMaintenanceCommand,
  CoachingMaintenanceReport,
  DefinitionDraftCommand,
} from './pg-operator-port-types.js';

export interface PgAnalyticsCommands {
  reviewAssessment(command: AssessmentReviewCommand): Promise<ReviewOutcome<ReviewReceiptRecord>>;
  overrideTopic(command: TopicOverrideCommand): Promise<ReviewOutcome<ReviewReceiptRecord>>;
  reviewProposal(command: ProposalReviewCommand): Promise<ReviewOutcome<ReviewReceiptRecord>>;
  disposeHold(command: HoldDispositionCommand): Promise<ReviewOutcome<ReviewReceiptRecord>>;
  publishDefinition(command: PublicationCommand): Promise<ReviewOutcome<ReviewReceiptRecord>>;
  saveDefinitionDraft(command: DefinitionDraftCommand): Promise<ReviewReceiptRecord>;
  requestCoachingDraftMaintenance(
    command: CoachingMaintenanceCommand,
  ): Promise<CoachingMaintenanceReport>;
}

/** A race this module detected, so the transaction rolls back and the answer stays honest. */
class ConflictRace extends Error {
  constructor() {
    super('a concurrent decision claimed the revision first');
  }
}

/** A refusal from the store's own hold disposition, mapped by code at the boundary. */
class HoldRefusal extends Error {
  constructor(readonly refusal: unknown) {
    super('the hold disposition was refused');
  }
}

class MaintenanceConflict extends Error {}

export function createPgAnalyticsCommands(context: PgAnalyticsContext): PgAnalyticsCommands {
  const { withCompany, clock, staleOutcome, mapPersistenceFailure } = context;

  // -------------------------------------------------------------------------
  // QA review
  // -------------------------------------------------------------------------

  async function reviewAssessment(
    command: AssessmentReviewCommand,
  ): Promise<ReviewOutcome<ReviewReceiptRecord>> {
    return withCompany<ReviewOutcome<ReviewReceiptRecord>>(command.companyId, async ({ tx }) => {
      const scope = await context.scopeOfCase(
        tx,
        command.companyId,
        command.caseId,
        clock().toISOString(),
      );
      const subjectRow = await context.subjectOfCase(tx, command.companyId, command.caseId);
      if (scope === null || subjectRow === null) {
        return staleOutcome(0, 'This case has no analytics ticket yet.');
      }
      const assessments = await tx.$queryRaw<
        { assessmentId: string; revision: number; reviewRevision: number }[]
      >`
        SELECT "assessmentId", "revision", "reviewRevision"
        FROM "AnalyticsAssessment"
        WHERE "companyId" = ${command.companyId}::uuid AND "subjectId" = ${subjectRow.subjectId}::uuid
          AND "state" = 'published'
        ORDER BY "revision" DESC
        LIMIT 1
      `;
      const assessment = assessments[0];
      if (assessment === undefined) {
        return staleOutcome(0, 'No published result exists for this case yet.');
      }
      if (subjectRow.sourceGeneration !== command.evidenceGeneration) {
        return staleOutcome(
          assessment.reviewRevision,
          `The evidence is now at generation ${subjectRow.sourceGeneration}, not the one reviewed.`,
        );
      }
      if (assessment.reviewRevision !== command.revision) {
        return staleOutcome(assessment.reviewRevision, 'That review revision is no longer current.');
      }
      const evidence = await context.retainedPointers(
        tx,
        command.companyId,
        subjectRow.subjectId,
        scope,
        5,
      );
      if (evidence.length === 0) {
        return {
          kind: 'not_independent',
          detail:
            'The evidence this result rests on is no longer retained, so the decision cannot be made from the stored records.',
        };
      }
      const replay = await existingReview(tx, command.companyId, command.requestKey);
      if (replay !== null) {
        if (
          replay.assessmentId !== assessment.assessmentId ||
          replay.revision !== command.revision + 1 ||
          replay.disposition !== command.disposition ||
          replay.reviewerActorId !== command.actorId
        ) {
          return {
            kind: 'conflict',
            detail: 'That request key was already used for a different review.',
          };
        }
        return { kind: 'committed', record: replay.receipt };
      }
      const reviewId = randomId();
      const decidedAt = clock();
      const inserted = await tx.$queryRaw<{ reviewId: string }[]>`
        INSERT INTO "AnalyticsAssessmentReview" (
          "reviewId", "companyId", "assessmentId", "subjectId", "revision", "disposition",
          "reviewerActorId", "reason", "evidenceGeneration", "evidence", "requestKey", "decidedAt"
        ) VALUES (
          ${reviewId}::uuid, ${command.companyId}::uuid, ${assessment.assessmentId}::uuid,
          ${subjectRow.subjectId}::uuid, ${command.revision + 1},
          ${command.disposition}::"AnalyticsQaReviewDisposition", ${command.actorId}::uuid,
          ${boundedReason(command.reason)}, ${command.evidenceGeneration},
          ${JSON.stringify(evidence)}::jsonb, ${command.requestKey}, ${decidedAt}::timestamptz
        )
        ON CONFLICT ("companyId", "requestKey") DO NOTHING
        RETURNING "reviewId"
      `;
      if (inserted.length === 0) {
        const raced = await existingReview(tx, command.companyId, command.requestKey);
        if (raced === null) {
          return { kind: 'conflict', detail: 'That request key could not be recorded.' };
        }
        return { kind: 'committed', record: raced.receipt };
      }
      const advanced = await tx.$queryRaw<{ reviewRevision: number }[]>`
        UPDATE "AnalyticsAssessment"
        SET "reviewRevision" = "reviewRevision" + 1
        WHERE "companyId" = ${command.companyId}::uuid
          AND "assessmentId" = ${assessment.assessmentId}::uuid
          AND "reviewRevision" = ${assessment.reviewRevision}
        RETURNING "reviewRevision"
      `;
      if (advanced.length === 0) throw new ConflictRace();
      if (command.disposition === 'corrected') {
        // A correction is a new result and only the evaluator may publish one. The request queues
        // that work; it never presents the reviewer's words as a replacement score.
        await context.enqueueComponent(
          tx,
          command.companyId,
          subjectRow.subjectId,
          'qa',
          subjectRow.sourceGeneration,
        );
      }
      return {
        kind: 'committed',
        record: {
          kind: 'qa_assessment_review',
          recordId: reviewId,
          revision: command.revision + 1,
          state: command.disposition,
          decidedAt: decidedAt.toISOString(),
          actorId: command.actorId,
          replayed: false,
        },
      };
    }).catch((error: unknown) => {
      if (error instanceof ConflictRace) {
        return staleOutcome(command.revision, 'Another review claimed that revision first.');
      }
      return mapPersistenceFailure(error, command.revision);
    });
  }

  // -------------------------------------------------------------------------
  // Topic override
  // -------------------------------------------------------------------------

  async function overrideTopic(
    command: TopicOverrideCommand,
  ): Promise<ReviewOutcome<ReviewReceiptRecord>> {
    return withCompany<ReviewOutcome<ReviewReceiptRecord>>(command.companyId, async ({ tx }) => {
      const subjectRow = await context.subjectOfCase(tx, command.companyId, command.caseId);
      const scope = await context.scopeOfCase(
        tx,
        command.companyId,
        command.caseId,
        clock().toISOString(),
      );
      if (subjectRow === null || scope === null) {
        return staleOutcome(0, 'This case has no analytics ticket yet.');
      }
      if (subjectRow.sourceGeneration !== command.evidenceGeneration) {
        return staleOutcome(
          command.revision,
          `The evidence is now at generation ${subjectRow.sourceGeneration}, not the one reviewed.`,
        );
      }
      const state = topicAssignmentStateSchema.parse(command.state);
      if (state === 'assigned' && command.topicId === undefined) {
        return { kind: 'conflict', detail: 'An override to a topic has to name the topic.' };
      }
      if (state !== 'assigned' && command.topicId !== undefined) {
        return { kind: 'conflict', detail: 'An override that names no topic cannot also name one.' };
      }
      const assignments = await tx.$queryRaw<AssignmentRow[]>`
        SELECT "assignmentId", "companyId", "subjectId", "generation", "revision",
               "supersedesAssignmentId", "definitions", "taxonomyId", "taxonomyVersion",
               "rulesVersion", "inputDigest", "state"::text AS "state", "primaryTopicId",
               "unknownReason"::text AS "unknownReason", "candidates", "assignedAt", "createdAt"
        FROM "AnalyticsTopicAssignment"
        WHERE "companyId" = ${command.companyId}::uuid AND "subjectId" = ${subjectRow.subjectId}::uuid
        ORDER BY "revision" DESC
        LIMIT 1
      `;
      const assignment = assignments[0];
      if (assignment === undefined) return staleOutcome(0, 'This case has no topic assignment yet.');
      if (assignment.revision !== command.revision) {
        return staleOutcome(assignment.revision, 'That assignment revision is no longer current.');
      }
      const evidence = await context.retainedPointers(
        tx,
        command.companyId,
        subjectRow.subjectId,
        scope,
        5,
      );
      if (evidence.length === 0) {
        return {
          kind: 'not_independent',
          detail:
            'No retained evidence supports an override of this classification, so the decision cannot be recorded.',
        };
      }
      const previous = await tx.$queryRaw<
        {
          overrideId: string;
          state: string;
          topicId: string | null;
          authorActorId: string;
          createdAt: Date;
        }[]
      >`
        SELECT "overrideId", "state"::text AS "state", "topicId", "authorActorId", "createdAt"
        FROM "AnalyticsTopicOverride"
        WHERE "companyId" = ${command.companyId}::uuid AND "assignmentId" = ${assignment.assignmentId}::uuid
          AND "revokedAt" IS NULL
        ORDER BY "createdAt" DESC
        LIMIT 1
      `;
      const prior = previous[0];
      if (prior !== undefined) {
        const identical =
          prior.state === state &&
          (prior.topicId ?? undefined) === command.topicId &&
          prior.authorActorId === command.actorId;
        if (identical) {
          return {
            kind: 'committed',
            record: {
              kind: 'topic_override',
              recordId: prior.overrideId,
              revision: assignment.revision,
              state,
              decidedAt: prior.createdAt.toISOString(),
              actorId: command.actorId,
              replayed: true,
            },
          };
        }
        return {
          kind: 'conflict',
          detail: 'This assignment revision already carries a different override.',
        };
      }
      const overrideId = randomId();
      const createdAt = clock();
      await tx.$queryRaw`
        INSERT INTO "AnalyticsTopicOverride" (
          "overrideId", "companyId", "subjectId", "assignmentId", "state", "topicId",
          "authorActorId", "reason", "evidence", "createdAt"
        ) VALUES (
          ${overrideId}::uuid, ${command.companyId}::uuid, ${subjectRow.subjectId}::uuid,
          ${assignment.assignmentId}::uuid, ${state}::"AnalyticsTopicState",
          ${command.topicId ?? null}, ${command.actorId}::uuid, ${boundedReason(command.reason)},
          ${JSON.stringify(evidence)}::jsonb, ${createdAt}::timestamptz
        )
      `;
      return {
        kind: 'committed',
        record: {
          kind: 'topic_override',
          recordId: overrideId,
          revision: assignment.revision,
          state,
          decidedAt: createdAt.toISOString(),
          actorId: command.actorId,
          replayed: false,
        },
      };
    }).catch((error: unknown) => mapPersistenceFailure(error, command.revision));
  }

  // -------------------------------------------------------------------------
  // Coaching review
  // -------------------------------------------------------------------------

  async function reviewProposal(
    command: ProposalReviewCommand,
  ): Promise<ReviewOutcome<ReviewReceiptRecord>> {
    return withCompany<ReviewOutcome<ReviewReceiptRecord>>(command.companyId, async ({ tx }) => {
      const rows = await tx.$queryRaw<
        { proposalId: string; state: string; submitterActorId: string; revision: number }[]
      >`
        SELECT "proposalId", "state"::text AS "state", "submitterActorId", "revision"
        FROM "AnalyticsCoachingProposal"
        WHERE "companyId" = ${command.companyId}::uuid AND "proposalId" = ${command.proposalId}::uuid
        FOR UPDATE
      `;
      const proposal = rows[0];
      if (proposal === undefined) {
        return staleOutcome(command.revision, 'That proposal does not exist in this company.');
      }
      if (proposal.submitterActorId === command.actorId) {
        return {
          kind: 'not_independent',
          detail: 'The submitter cannot decide their own proposal; a different reviewer has to.',
        };
      }
      const reason = boundedReason(command.reason);
      const requestDigest = parametersDigest({
        proposalId: command.proposalId, actorId: command.actorId, revision: command.revision,
        evidenceGeneration: command.evidenceGeneration, decision: command.decision, reason,
      });
      const decided = await tx.$queryRaw<
        { reviewId: string; proposalId: string; revision: number; decision: string; reviewerActorId: string; decidedAt: Date; reason: string; requestDigest: string | null }[]
      >`
        SELECT "reviewId", "proposalId", "revision", "decision"::text AS "decision", "reviewerActorId", "decidedAt", "reason", "requestDigest"
        FROM "AnalyticsProposalReview"
        WHERE "companyId" = ${command.companyId}::uuid AND "requestKey" = ${command.requestKey}
      `;
      const existing = decided[0];
      if (existing !== undefined) {
        if (
          existing.proposalId !== command.proposalId ||
          (existing.requestDigest === null ? existing.reason !== reason : existing.requestDigest !== requestDigest) ||
          existing.revision !== command.revision ||
          existing.decision !== command.decision ||
          existing.reviewerActorId !== command.actorId
        ) {
          return {
            kind: 'conflict',
            detail: 'That request key was already used for a different decision.',
          };
        }
        return {
          kind: 'committed',
          record: {
            kind: 'coaching_proposal_review',
            recordId: existing.reviewId,
            revision: existing.revision,
            state: proposalStateAfterDecision(command.decision),
            decidedAt: existing.decidedAt.toISOString(),
            actorId: command.actorId,
            replayed: true,
          },
        };
      }
      if (proposal.revision !== command.revision) {
        return staleOutcome(proposal.revision, 'The draft changed after you read it.');
      }
      if (proposal.state === 'accepted' || proposal.state === 'rejected' || proposal.state === 'superseded') {
        return {
          kind: 'conflict',
          detail: `That revision already has a terminal decision (${proposal.state}).`,
        };
      }
      const [draft] = await tx.$queryRaw<{ supportingCases: string[]; evidence: unknown }[]>`
        SELECT "supportingCases", "evidence" FROM "AnalyticsProposalRevision"
        WHERE "companyId" = ${command.companyId}::uuid AND "proposalId" = ${command.proposalId}::uuid
          AND "revision" = ${command.revision}
      `;
      if (draft === undefined) return staleOutcome(proposal.revision, 'The requested draft no longer exists.');
      const [generation] = await tx.$queryRaw<{ generation: number }[]>`
        SELECT coalesce(min("sourceGeneration"), 1)::int AS "generation"
        FROM (
          SELECT "sourceGeneration" FROM "AnalyticsSubject"
          WHERE "companyId" = ${command.companyId}::uuid AND "caseId" = ANY(${draft.supportingCases}::uuid[])
          FOR SHARE
        ) scoped
      `;
      if (generation?.generation !== command.evidenceGeneration) {
        return staleOutcome(proposal.revision, 'The supporting evidence changed before the review.');
      }
      const pointers = readPointers(draft.evidence);
      const retain = await context.proposalRetainer(tx, command.companyId, draft.supportingCases, clock().toISOString());
      if (pointers.length === 0 || pointers.some((pointer) => pointer.sourceVersion === 'restricted' || !retain(pointer))) {
        return staleOutcome(proposal.revision, 'The supporting evidence is no longer retained.');
      }
      const reviewId = randomId();
      const decidedAt = clock();
      const inserted = await tx.$queryRaw<{ reviewId: string }[]>`
        INSERT INTO "AnalyticsProposalReview" (
          "reviewId", "companyId", "proposalId", "revision", "decision", "reviewerActorId",
          "submitterActorId", "reason", "requestKey", "requestDigest", "decidedAt"
        ) VALUES (
          ${reviewId}::uuid, ${command.companyId}::uuid, ${command.proposalId}::uuid,
          ${command.revision}, ${command.decision}::"AnalyticsReviewDecision",
          ${command.actorId}::uuid, ${proposal.submitterActorId}::uuid,
          ${reason}, ${command.requestKey}, ${requestDigest}, ${decidedAt}::timestamptz
        )
        ON CONFLICT ("companyId", "requestKey") DO NOTHING
        RETURNING "reviewId"
      `;
      if (inserted.length === 0) {
        return { kind: 'conflict', detail: 'That request key was already used for a different decision.' };
      }
      const state = proposalStateAfterDecision(command.decision as CoachingReviewDecision);
      const updated = await tx.$queryRaw<{ revision: number }[]>`
        UPDATE "AnalyticsCoachingProposal"
        SET "state" = ${state}::"AnalyticsProposalState",
            "revision" = "revision" + 1,
            "updatedAt" = ${decidedAt}::timestamptz
        WHERE "companyId" = ${command.companyId}::uuid AND "proposalId" = ${command.proposalId}::uuid
          AND "revision" = ${command.revision}
        RETURNING "revision"
      `;
      if (updated.length === 0) throw new ConflictRace();
      return {
        kind: 'committed',
        record: {
          kind: 'coaching_proposal_review',
          recordId: reviewId,
          revision: command.revision,
          state,
          decidedAt: decidedAt.toISOString(),
          actorId: command.actorId,
          replayed: false,
        },
      };
    }).catch((error: unknown) => {
      if (error instanceof ConflictRace) {
        return staleOutcome(command.revision, 'Another decision claimed that revision first.');
      }
      return mapPersistenceFailure(error, command.revision);
    });
  }

  // -------------------------------------------------------------------------
  // Hold disposition
  // -------------------------------------------------------------------------

  async function disposeHold(
    command: HoldDispositionCommand,
  ): Promise<ReviewOutcome<ReviewReceiptRecord>> {
    return withCompany<ReviewOutcome<ReviewReceiptRecord>>(command.companyId, async ({ tx, analytics, coordination }) => {
      // The same row lock the coordination writers take, so a clearance cannot race a send, an
      // ownership change or a fresh customer turn arriving on this case.
      const gate = await coordination.cases.lock(command.companyId, command.caseId);
      if (gate === null) return staleOutcome(command.revision, 'That case does not exist in this company.');
      const replay = await replayHoldDisposition(tx, command);
      if (replay !== null) return replay;

      const subjectRow = await context.subjectOfCase(tx, command.companyId, command.caseId);
      const scope = await context.scopeOfCase(tx, command.companyId, command.caseId, clock().toISOString());
      if (subjectRow === null || scope === null) {
        return staleOutcome(0, 'This case has no analytics ticket yet.');
      }
      const holdRows = await tx.$queryRaw<HoldRow[]>`
        SELECT "holdId", "companyId", "caseId", "messageId", "canonicalMessageId", "deliveryId",
               "deliveryAuthenticated", "state"::text AS "state", "openedAt",
               "dispositionRevision", "dispositionedAt", "dispositionId", "sourceGeneration"
        FROM "AnalyticsResolutionHold"
        WHERE "companyId" = ${command.companyId}::uuid AND "holdId" = ${command.holdId}::uuid
          AND "caseId" = ${command.caseId}::uuid
      `;
      const hold = holdRows[0];
      if (hold === undefined) return staleOutcome(0, 'That hold does not exist in this case.');
      if (subjectRow.sourceGeneration !== command.evidenceGeneration) {
        return staleOutcome(
          hold.dispositionRevision,
          `The evidence is now at generation ${subjectRow.sourceGeneration}, not the one reviewed.`,
        );
      }
      const evidence = await context.retainedPointers(
        tx,
        command.companyId,
        subjectRow.subjectId,
        scope,
        4,
      );
      const holdPointer = heldTurnPointer(hold);
      // The message under review cannot corroborate itself: a clearance needs something else that
      // is still retained, or it is the reviewer's own reading of the disputed turn.
      const corroborating = evidence.filter((pointer) =>
        pointer.source === 'operation' || pointer.source === 'operation_attempt' ||
        pointer.source === 'dispatch_authorization' || pointer.source === 'confirmation');

      const clears = command.kind === 'clear_harmless' || command.kind === 'clear_corroborated';
      if (clears && corroborating.length === 0) {
        return {
          kind: 'not_independent',
          detail:
            'A clearance needs independent corroboration; the held turn cannot corroborate itself and no other retained record does.',
        };
      }
      const pointers = [holdPointer, ...(corroborating.length === 0 ? evidence : corroborating)].slice(
        0,
        5,
      );
      const outcome = await analytics.holds
        .dispose({
          holdId: command.holdId,
          expectedRevision: command.revision,
          expectedEvidenceGeneration: command.evidenceGeneration,
          kind: command.kind,
          reviewerActorId: command.actorId,
          reason: boundedReason(command.reason),
          evidence: pointers.map((pointer) => ({
            source: pointer.source,
            sourceId: pointer.sourceId,
            caseId: command.caseId,
          })),
          requestKey: command.requestKey,
          requestDigest: parametersDigest({
            holdId: command.holdId,
            caseId: command.caseId,
            actorId: command.actorId,
            revision: command.revision,
            evidenceGeneration: command.evidenceGeneration,
            kind: command.kind,
            reason: boundedReason(command.reason),
          }),
          decidedAt: clock().toISOString(),
        })
        .catch((error: unknown) => {
          throw new HoldRefusal(error);
        });

      const decidedAt = clock();
      if (!outcome.replayed) {
        const kind =
          command.kind === 'exclude_transfer_request'
            ? 'escalation_recorded'
            : command.kind === 'exclude_wrong_effect'
              ? 'correction_recorded'
              : 'adjudication_recorded';
        await analytics.lifecycle.append({
          companyId: command.companyId,
          eventId: randomId(),
          kind,
          subject: scope.subject,
          authority: 'analytics_reviewer',
          actorId: command.actorId,
          reasonCode: dispositionReason(command.kind),
          reason: 'A post-resolution hold was adjudicated by an authorized billing reviewer.',
          evidence: [holdPointer],
          effectiveAt: decidedAt.toISOString(),
          recordedAt: decidedAt.toISOString(),
          sourceGeneration: subjectRow.sourceGeneration,
        });
        // The lifecycle write advances the generation. Re-evaluate only that current revision.
        const latest = await context.subjectOfCase(tx, command.companyId, command.caseId);
        if (latest !== null) {
          await context.enqueueComponent(tx, command.companyId, latest.subjectId, 'eligibility', latest.sourceGeneration);
        }
      }
      return {
        kind: 'committed',
        record: {
          kind: 'hold_disposition',
          recordId: outcome.dispositionId,
          revision: outcome.hold.dispositionRevision,
          state: outcome.hold.state,
          decidedAt: decidedAt.toISOString(),
          actorId: command.actorId,
          replayed: outcome.replayed,
        },
      };
    }).catch((error: unknown) => {
      if (error instanceof HoldRefusal) return holdFailure(error.refusal, command.revision);
      return mapPersistenceFailure(error, command.revision);
    });
  }

  /**
   * The pointer that names the held turn.
   *
   * It cites the hold itself with the state and the delivery authentication that was recorded, so
   * the decision says which question was adjudicated without carrying any of its text.
   */
  function heldTurnPointer(hold: HoldRow) {
    return {
      source: 'resolution_hold' as const,
      sourceId: hold.holdId,
      sourceVersion: `${hold.dispositionRevision}`,
      caseId: hold.caseId,
      messageId: hold.messageId,
      structured: {
        hold_state: hold.state,
        delivery_authenticated: hold.deliveryAuthenticated,
        opened_at: hold.openedAt.toISOString(),
      },
    };
  }

  function holdFailure(error: unknown, currentRevision: number): ReviewOutcome<ReviewReceiptRecord> {
    if (isConciergePersistenceError(error)) {
      if (error.code === 'conflict') {
        const actual = Number((error.details as { actualRevision?: unknown }).actualRevision);
        if (Number.isFinite(actual)) return staleOutcome(actual, error.message);
        return { kind: 'conflict', detail: error.message };
      }
      if (error.code === 'contract_violation' || error.code === 'forbidden') {
        return { kind: 'not_independent', detail: error.message };
      }
      return staleOutcome(currentRevision, error.message);
    }
    throw error;
  }

  // -------------------------------------------------------------------------
  // Definition drafts and publication
  // -------------------------------------------------------------------------

  async function saveDefinitionDraft(command: DefinitionDraftCommand): Promise<ReviewReceiptRecord> {
    return withCompany(command.companyId, async ({ tx, analytics }) => {
      if (command.kind === 'rubric') {
        const draft: RubricVersion = rubricVersionSchema.parse(command.definition);
        if (draft.companyId !== command.companyId) {
          throw new TypeError('the draft belongs to another company');
        }
        const stored = await tx.$queryRaw<{ version: string }[]>`
          SELECT "version" FROM "AnalyticsRubricVersion"
          WHERE "companyId" = ${command.companyId}::uuid AND "rubricId" = ${draft.rubricId}
            AND "version" = ${draft.version}
        `;
        if (draft.status !== 'draft') {
          throw new TypeError('a stored definition draft has to be submitted with status draft');
        }
        const replayed = stored.length > 0;
        if (!replayed) await analytics.definitions.publishRubric(draft);
        return {
          kind: 'rubric_publication',
          recordId: `${draft.rubricId}@${draft.version}`,
          revision: 0,
          state: replayed ? 'draft_unchanged' : 'draft',
          decidedAt: clock().toISOString(),
          actorId: command.actorId,
          replayed,
        };
      }
      const draft: TaxonomyVersion = taxonomyVersionSchema.parse(command.definition);
      if (draft.companyId !== command.companyId) {
        throw new TypeError('the draft belongs to another company');
      }
      const stored = await tx.$queryRaw<{ version: string }[]>`
        SELECT "version" FROM "AnalyticsTaxonomyVersion"
        WHERE "companyId" = ${command.companyId}::uuid AND "taxonomyId" = ${draft.taxonomyId}
          AND "version" = ${draft.version}
      `;
      if (draft.status !== 'draft') {
        throw new TypeError('a stored definition draft has to be submitted with status draft');
      }
      const replayed = stored.length > 0;
      if (!replayed) await analytics.definitions.publishTaxonomy(draft);
      return {
        kind: 'taxonomy_publication',
        recordId: `${draft.taxonomyId}@${draft.version}`,
        revision: 0,
        state: replayed ? 'draft_unchanged' : 'draft',
        decidedAt: clock().toISOString(),
        actorId: command.actorId,
        replayed,
      };
    });
  }

  async function publishDefinition(
    command: PublicationCommand,
  ): Promise<ReviewOutcome<ReviewReceiptRecord>> {
    return withCompany<ReviewOutcome<ReviewReceiptRecord>>(command.companyId, async ({ tx }) => {
      const table = command.kind === 'rubric' ? '"AnalyticsRubricVersion"' : '"AnalyticsTaxonomyVersion"';
      const idColumn = command.kind === 'rubric' ? '"rubricId"' : '"taxonomyId"';
      const candidates = await tx.$queryRawUnsafe<
        {
          definitionId: string;
          version: string;
          status: string;
          digest: string;
          effectiveFrom: Date;
          publishedAt: Date | null;
        }[]
      >(
        `SELECT ${idColumn} AS "definitionId", "version", "status"::text AS "status",
                "definitionDigest" AS "digest", "effectiveFrom", "publishedAt"
         FROM ${table}
         WHERE "companyId" = $1::uuid AND "version" = $2
         ORDER BY ${idColumn}
         FOR UPDATE`,
        command.companyId,
        command.version,
      );
      if (candidates.length === 0) {
        return staleOutcome(
          0,
          'That version was never stored as a draft, so there is nothing to publish.',
        );
      }
      const matching = candidates.filter((row) => row.digest === command.digest);
      if (matching.length === 0) {
        return { kind: 'conflict', detail: 'The stored draft does not match the digest in this request.' };
      }
      if (matching.length > 1) {
        return {
          kind: 'conflict',
          detail: 'That version names more than one stored definition, so publication needs the exact id.',
        };
      }
      const target = matching[0];
      if (target.status === 'published') {
        if (target.effectiveFrom.toISOString() !== new Date(command.effectiveFrom).toISOString()) {
          return {
            kind: 'conflict',
            detail: 'That version is published with a different effective time.',
          };
        }
        return {
          kind: 'committed',
          record: {
            kind: command.kind === 'rubric' ? 'rubric_publication' : 'taxonomy_publication',
            recordId: `${target.definitionId}@${command.version}`,
            revision: await publishedCount(tx, command.companyId, table),
            state: 'published',
            decidedAt: (target.publishedAt ?? clock()).toISOString(),
            actorId: command.actorId,
            replayed: true,
          },
        };
      }
      if (target.status !== 'draft') {
        return { kind: 'conflict', detail: `That version is ${target.status}, not a draft to publish.` };
      }
      const publishedAt = clock();
      const updated = await tx.$queryRawUnsafe<{ definitionId: string }[]>(
        `UPDATE ${table}
         SET "status" = 'published',
             "effectiveFrom" = $3::timestamptz,
             "publishedAt" = $4::timestamptz
         WHERE "companyId" = $1::uuid AND "version" = $2 AND "status" = 'draft'
           AND "definitionDigest" = $5
         RETURNING ${idColumn} AS "definitionId"`,
        command.companyId,
        command.version,
        new Date(command.effectiveFrom),
        publishedAt,
        command.digest,
      );
      if (updated.length === 0) {
        return { kind: 'conflict', detail: 'That version is no longer a draft.' };
      }
      return {
        kind: 'committed',
        record: {
          kind: command.kind === 'rubric' ? 'rubric_publication' : 'taxonomy_publication',
          recordId: `${updated[0].definitionId}@${command.version}`,
          revision: await publishedCount(tx, command.companyId, table),
          state: 'published',
          decidedAt: publishedAt.toISOString(),
          actorId: command.actorId,
          replayed: false,
        },
      };
    }).catch((error: unknown) => mapPersistenceFailure(error, 0, 'publish'));
  }

  async function publishedCount(
    tx: TransactionClient,
    companyId: string,
    table: string,
  ): Promise<number> {
    const rows = await tx.$queryRawUnsafe<{ count: bigint }[]>(
      `SELECT count(*)::bigint AS "count" FROM ${table}
       WHERE "companyId" = $1::uuid AND "status" = 'published'`,
      companyId,
    );
    return Number(rows[0]?.count ?? 0n);
  }

  // -------------------------------------------------------------------------
  // Maintenance
  // -------------------------------------------------------------------------

  /**
   * Deduplicate the drafts of one flagged window and queue the missing one.
   *
   * The request key carries the pattern, the window and the evidence revision, so a retry is one
   * job and a different body under the same key is a conflict rather than a second draft. Within
   * the window, drafts whose current revision carries the same baseline and metric are duplicates:
   * an undecided duplicate is superseded and the oldest draft stays current, while a decided one is
   * reported and left alone, because a decision is history a maintenance pass may name but never
   * rewrite.
   */
  async function requestCoachingDraftMaintenance(
    command: CoachingMaintenanceCommand,
  ): Promise<CoachingMaintenanceReport> {
    const window = analyticsWindowSchema.parse(command.window);
    const requestKey = `coaching_draft:${command.patternId}:${command.patternVersion}:${window.from}:${window.to}:${command.evidenceGeneration}`;
    const payloadDigest = parametersDigest({
      baseline: command.baseline,
      metric: command.metric,
      evidenceGeneration: command.evidenceGeneration,
      patternId: command.patternId,
      patternVersion: command.patternVersion,
      window,
    });
    return withCompany(command.companyId, async ({ tx }) => {
      const jobs = await tx.$queryRaw<{ jobId: string; payloadDigest: string; state: string }[]>`
        SELECT "jobId", "payloadDigest", "state"::text AS "state"
        FROM "AnalyticsJob"
        WHERE "companyId" = ${command.companyId}::uuid AND "kind" = 'source_reconcile'
          AND "requestKey" = ${requestKey}
      `;
      const job = jobs[0];
      if (job !== undefined && job.payloadDigest !== payloadDigest) {
        throw new MaintenanceConflict(
          'that maintenance request key was already used for a different baseline or metric',
        );
      }
      const drafts = await tx.$queryRaw<{ proposalId: string; state: string; createdAt: Date }[]>`
        SELECT "proposalId", "state"::text AS "state", "createdAt"
        FROM "AnalyticsCoachingProposal"
        WHERE "companyId" = ${command.companyId}::uuid
          AND "patternId" = ${command.patternId}
          AND "patternVersion" = ${command.patternVersion}
          AND "windowFrom" = ${new Date(window.from)}::timestamptz
          AND "windowTo" = ${new Date(window.to)}::timestamptz
        ORDER BY "createdAt", "proposalId"
      `;
      const contentKey = async (proposalId: string): Promise<string | null> => {
        const rows = await tx.$queryRaw<ProposalRevisionRow[]>`
          SELECT "companyId", "proposalId", "revision", "observedPattern", "baseline",
                 "recommendation", "trialMetric", "limitations", "supportingCases", "evidence",
                 "proposedOwnerActorId", "authorActorId", "createdAt"
          FROM "AnalyticsProposalRevision"
          WHERE "companyId" = ${command.companyId}::uuid AND "proposalId" = ${proposalId}::uuid
          ORDER BY "revision" DESC
          LIMIT 1
        `;
        const row = rows[0];
        return row === undefined
          ? null
          : parametersDigest({ baseline: row.baseline, metric: row.trialMetric });
      };
      const wanted = parametersDigest({ baseline: command.baseline, metric: command.metric });
      const duplicates: string[] = [];
      for (const draft of drafts) {
        if ((await contentKey(draft.proposalId)) === wanted) duplicates.push(draft.proposalId);
      }

      const superseded: string[] = [];
      const retained: string[] = [];
      for (const [index, proposalId] of duplicates.entries()) {
        const state = drafts.find((draft) => draft.proposalId === proposalId)?.state ?? 'draft';
        if (state === 'accepted' || state === 'rejected') {
          retained.push(proposalId);
          continue;
        }
        if (index === 0) continue;
        await tx.$queryRaw`
          UPDATE "AnalyticsCoachingProposal"
          SET "state" = 'superseded',
              "revision" = "revision" + 1,
              "updatedAt" = ${clock()}::timestamptz
          WHERE "companyId" = ${command.companyId}::uuid AND "proposalId" = ${proposalId}::uuid
        `;
        superseded.push(proposalId);
      }
      if (duplicates.length > 0) {
        return {
          companyId: command.companyId,
          patternId: command.patternId,
          patternVersion: command.patternVersion,
          window,
          evidenceGeneration: command.evidenceGeneration,
          queuedJobId: null,
          replayed: job !== undefined,
          supersededProposalIds: superseded,
          retainedProposalIds: retained,
          note:
            superseded.length === 0
              ? 'One draft already covers this window; no second draft was queued.'
              : `Superseded ${superseded.length} duplicate undecided draft(s); the oldest draft stays current.`,
        };
      }
      if (job !== undefined) {
        return {
          companyId: command.companyId,
          patternId: command.patternId,
          patternVersion: command.patternVersion,
          window,
          evidenceGeneration: command.evidenceGeneration,
          queuedJobId: job.jobId,
          replayed: true,
          supersededProposalIds: [],
          retainedProposalIds: retained,
          note: `The draft request is already queued (${job.state}).`,
        };
      }
      const jobId = randomId();
      const now = clock();
      await tx.$queryRaw`
        INSERT INTO "AnalyticsJob" (
          "jobId", "companyId", "kind", "state", "requestKey", "payloadDigest",
          "attemptCount", "maxAttempts", "nextEligibleAt", "detail", "createdAt", "updatedAt"
        ) VALUES (
          ${jobId}::uuid, ${command.companyId}::uuid, 'source_reconcile', 'pending',
          ${requestKey}, ${payloadDigest}, 0, 5, ${now}::timestamptz,
          ${JSON.stringify({
            request: 'coaching_draft',
            patternId: command.patternId,
            patternVersion: command.patternVersion,
            window,
            evidenceGeneration: command.evidenceGeneration,
            baseline: command.baseline,
            metric: command.metric,
            actorId: command.actorId,
            reason: boundedReason(command.reason),
          })}::jsonb,
          ${now}::timestamptz, ${now}::timestamptz
        )
      `;
      return {
        companyId: command.companyId,
        patternId: command.patternId,
        patternVersion: command.patternVersion,
        window,
        evidenceGeneration: command.evidenceGeneration,
        queuedJobId: jobId,
        replayed: false,
        supersededProposalIds: [],
        retainedProposalIds: retained,
        note:
          'Queued the draft; the evaluator drafts from stored evidence and no proposal text is written here.',
      };
    });
  }

  return {
    reviewAssessment,
    overrideTopic,
    reviewProposal,
    disposeHold,
    publishDefinition,
    saveDefinitionDraft,
    requestCoachingDraftMaintenance,
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function existingReview(
  tx: TransactionClient,
  companyId: string,
  requestKey: string,
): Promise<
  | {
      readonly assessmentId: string;
      readonly revision: number;
      readonly disposition: string;
      readonly reviewerActorId: string;
      readonly receipt: ReviewReceiptRecord;
    }
  | null
> {
  const rows = await tx.$queryRaw<
    {
      reviewId: string;
      assessmentId: string;
      revision: number;
      disposition: string;
      reviewerActorId: string;
      decidedAt: Date;
    }[]
  >`
    SELECT "reviewId", "assessmentId", "revision", "disposition"::text AS "disposition",
           "reviewerActorId", "decidedAt"
    FROM "AnalyticsAssessmentReview"
    WHERE "companyId" = ${companyId}::uuid AND "requestKey" = ${requestKey}
  `;
  const row = rows[0];
  if (row === undefined) return null;
  return {
    assessmentId: row.assessmentId,
    revision: row.revision,
    disposition: row.disposition,
    reviewerActorId: row.reviewerActorId,
    receipt: {
      kind: 'qa_assessment_review',
      recordId: row.reviewId,
      revision: row.revision,
      state: row.disposition,
      decidedAt: row.decidedAt.toISOString(),
      actorId: row.reviewerActorId,
      replayed: true,
    },
  };
}

async function replayHoldDisposition(
  tx: TransactionClient,
  command: HoldDispositionCommand,
): Promise<ReviewOutcome<ReviewReceiptRecord> | null> {
  const [row] = await tx.$queryRaw<{
    dispositionId: string;
    caseId: string;
    holdId: string;
    revision: number;
    evidenceGeneration: number;
    kind: string;
    reason: string;
    decidedAt: Date;
    reviewerActorId: string;
  }[]>`
    SELECT "dispositionId", "caseId", "holdId", "revision", "evidenceGeneration",
           "kind"::text AS "kind", "reason", "decidedAt", "reviewerActorId"
    FROM "AnalyticsHoldDisposition"
    WHERE "companyId" = ${command.companyId}::uuid AND "requestKey" = ${command.requestKey}
  `;
  if (row === undefined) return null;
  if (row.caseId !== command.caseId || row.holdId !== command.holdId ||
      row.reviewerActorId !== command.actorId || row.revision !== command.revision + 1 ||
      row.evidenceGeneration !== command.evidenceGeneration || row.kind !== command.kind ||
      row.reason !== boundedReason(command.reason)) {
    return { kind: 'conflict', detail: 'That request key was already used for a different disposition.' };
  }
  const state = row.kind === 'remain_disputed'
    ? 'open'
    : row.kind === 'clear_harmless' || row.kind === 'clear_corroborated' ? 'cleared' : 'excluded';
  return {
    kind: 'committed',
    record: {
      kind: 'hold_disposition',
      recordId: row.dispositionId,
      revision: row.revision,
      state,
      decidedAt: row.decidedAt.toISOString(),
      actorId: row.reviewerActorId,
      replayed: true,
    },
  };
}

function dispositionReason(kind: HoldDispositionKind): AnalyticsReasonCode {
  switch (kind) {
    case 'clear_corroborated':
    case 'clear_harmless':
      return 'post_resolution_contact';
    case 'exclude_transfer_request':
      return 'historical_escalation';
    case 'exclude_wrong_effect':
      return 'confirmed_bad_effect';
    default:
      return 'active_dispute';
  }
}
