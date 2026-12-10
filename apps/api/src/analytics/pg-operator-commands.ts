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
 * - **Check before queueing.** A QA correction must prove its effect under the pinned rubric.
 *   The worker publishes after checking the same facts under its lease.
 * - **Reviews cite retained, same-case evidence.** The pointers are read from what is still held
 *   and re-checked against the record's own case before they are written.
 */
import type {
  AnalyticsEvidencePointer,
  AnalyticsReasonCode,
  CoachingReviewDecision,
  HoldDispositionKind,
  RubricVersion,
  TaxonomyVersion,
} from '@teekirol/shared-types';
import {
  analyticsWindowSchema,
  parametersDigest,
  qaCorrectedFactSchema,
  proposalStateAfterDecision,
  rubricVersionSchema,
  taxonomyVersionSchema,
} from '@teekirol/shared-types';
import { deriveQaCorrection, isConciergePersistenceError, type TransactionClient } from '@teekirol/db';

import type {
  AssessmentReviewCommand,
  HoldDispositionCommand,
  ProposalReviewCommand,
  ProposalRevisionCommand,
  PublicationCommand,
  ReviewOutcome,
  TopicOverrideCommand,
} from './http/ports.js';
import type { ReviewReceiptRecord } from './http/read-models.js';
import type { PgAnalyticsContext } from './pg-operator-context.js';
import { boundedReason, historicalReviewCases, proposalEvidenceRevision, proposalSourceVersions, randomId } from './pg-operator-context.js';
import type { HoldRow, ProposalRevisionRow } from './pg-operator-rows.js';
import type {
  CoachingMaintenanceCommand,
  CoachingMaintenanceReport,
  DefinitionDraftCommand,
} from './pg-operator-port-types.js';

export interface PgAnalyticsCommands {
  reviewAssessment(command: AssessmentReviewCommand): Promise<ReviewOutcome<ReviewReceiptRecord>>;
  overrideTopic(command: TopicOverrideCommand): Promise<ReviewOutcome<ReviewReceiptRecord>>;
  reviewProposal(command: ProposalReviewCommand): Promise<ReviewOutcome<ReviewReceiptRecord>>;
  reviseProposal(command: ProposalRevisionCommand): Promise<ReviewOutcome<ReviewReceiptRecord>>;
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
    const digest = parametersDigest({ ...command });
    return withCompany<ReviewOutcome<ReviewReceiptRecord>>(command.companyId, async ({ tx, analytics, coordination }) => {
      const replay = async (): Promise<ReviewOutcome<ReviewReceiptRecord> | null> => {
        const prior = await existingReview(tx, command.companyId, command.requestKey);
        if (prior === null) return null;
        return prior.requestDigest === digest
          ? { kind: 'committed', record: prior.receipt }
          : { kind: 'conflict', detail: 'That request key was already used for a different review.' };
      };
      const gate = await coordination.cases.lock(command.companyId, command.caseId);
      const replayed = await replay();
      if (replayed !== null) return replayed;
      const subject = await context.subjectOfCase(tx, command.companyId, command.caseId);
      if (gate === null || subject === null) return staleOutcome(0, 'This case has no analytics ticket yet.');
      const [lockedSubject] = await tx.$queryRaw<{ sourceGeneration: number; deletionEpoch: number }[]>`
        SELECT "sourceGeneration", "deletionEpoch" FROM "AnalyticsSubject"
        WHERE "companyId" = ${command.companyId}::uuid AND "subjectId" = ${subject.subjectId}::uuid
        FOR UPDATE
      `;
      if (lockedSubject === undefined || lockedSubject.sourceGeneration !== command.evidenceGeneration) {
        return staleOutcome(0, 'The assessment evidence has changed.');
      }
      const scope = await context.scopeOfCase(tx, command.companyId, command.caseId, clock().toISOString());
      const fence = await analytics.retention.readSubjectFence({ subjectId: subject.subjectId });
      if (scope === null || fence?.tombstoneEpoch != null) return staleOutcome(0, 'The assessment source is no longer available.');
      const assessment = await tx.analyticsAssessment.findFirst({
        where: { companyId: command.companyId, subjectId: subject.subjectId, state: 'published' },
        orderBy: { revision: 'desc' },
      });
      if (assessment === null) return staleOutcome(0, 'No published result exists for this case yet.');
      if (assessment.assessmentId !== command.assessmentId || assessment.reviewRevision !== command.revision ||
          subject.sourceGeneration !== command.evidenceGeneration || assessment.generation !== subject.sourceGeneration) {
        return staleOutcome(assessment.reviewRevision, 'The assessment or its evidence has changed.');
      }
      const latest = await tx.analyticsAssessmentReview.findFirst({
        where: { companyId: command.companyId, assessmentId: assessment.assessmentId },
        orderBy: { revision: 'desc' },
      });
      const queued = await tx.analyticsWorkItem.findFirst({
        where: { companyId: command.companyId, subjectId: subject.subjectId, component: 'qa' },
        select: { authorizationReviewId: true, generation: true },
      });
      if (latest?.reviewId === queued?.authorizationReviewId && queued?.generation === lockedSubject.sourceGeneration &&
          latest?.publicationDeletionEpoch === lockedSubject.deletionEpoch) {
        return { kind: 'conflict', detail: 'This assessment already has a queued authorized replacement.' };
      }
      const unresolved = latest?.disposition === 'disputed' ? latest : null;
      const corrected = command.disposition === 'corrected';
      if (corrected && unresolved === null) {
        return { kind: 'conflict', detail: 'A correction must adjudicate an open dispute.' };
      }
      const target = command.targetRubric;
      const regrade = command.disposition === 'regrade_requested';
      if (regrade && (target === undefined || unresolved !== null)) {
        return { kind: 'conflict', detail: 'A versioned regrade needs a target rubric and a settled QA review.' };
      }
      if (!regrade && target !== undefined) return { kind: 'conflict', detail: 'Only a regrade names a rubric.' };
      const rubric = target === undefined ? null : await tx.analyticsRubricVersion.findUnique({
        where: { companyId_rubricId_version: { companyId: command.companyId, rubricId: target.id, version: target.version } },
      });
      if (regrade) {
        const ticket = await tx.serviceCase.findFirst({
          where: { companyId: command.companyId, caseId: command.caseId }, select: { workflow: true },
        });
        if (rubric === null || rubric.status !== 'published' || rubric.publishedAt === null ||
            rubric.publishedAt > clock() || ticket === null || !rubric.workflows.includes(ticket.workflow) ||
            !rubric.languages.includes(assessment.language) ||
            (rubric.rubricId === assessment.rubricId && rubric.version === assessment.rubricVersion)) {
          return { kind: 'conflict', detail: 'Choose a different published rubric that covers this case and language.' };
        }
      }
      if (unresolved !== null && command.disposition === 'disputed') {
        return { kind: 'conflict', detail: 'This assessment already has an open dispute.' };
      }
      if (unresolved !== null && unresolved.reviewerActorId === command.actorId) {
        return { kind: 'not_independent', detail: 'A different adjudicator must decide this dispute.' };
      }
      const assessmentEvidence = Array.isArray(assessment.findings)
        ? assessment.findings.flatMap((finding) =>
            typeof finding === 'object' && finding !== null && 'evidence' in finding ? readPointers(finding.evidence) : [])
        : [];
      const original = unresolved === null ? assessmentEvidence : readPointers(unresolved.evidence);
      const retained = original.filter(scope.retain);
      if (original.length === 0 || retained.length !== original.length ||
          (unresolved !== null && unresolved.evidenceGeneration !== subject.sourceGeneration)) {
        return { kind: 'not_independent', detail: 'The evidence being reviewed is no longer fully retained.' };
      }
      const reviewId = randomId();
      const decidedAt = clock();
      let evidence = retained.slice(0, 5);
      let correctionPayload: { fact: NonNullable<AssessmentReviewCommand['correction']>; digest: string } | null = null;
      if (corrected) {
        const fact = qaCorrectedFactSchema.safeParse(command.correction);
        if (!fact.success || unresolved === null) {
          return { kind: 'conflict', detail: 'Choose a retained reply and a supported correction.' };
        }
        const selected = assessmentEvidence.find((pointer) => pointer.source === 'case_message' &&
          pointer.sourceId === fact.data.messageId && pointer.sourceVersion === fact.data.sourceVersion);
        const correction = selected === undefined || !scope.retain(selected) ? null : await deriveQaCorrection(tx, assessment, {
          companyId: command.companyId, caseId: command.caseId, subjectId: subject.subjectId,
          reviewId, reviewRevision: command.revision + 1, disputeId: unresolved.reviewId,
          deletionEpoch: lockedSubject.deletionEpoch, requestDigest: digest,
        }, fact.data, decidedAt);
        if (correction === null || selected === undefined) {
          return { kind: 'conflict', detail: 'The retained reply does not support a change under this rubric.' };
        }
        evidence = [selected, ...retained.filter((pointer) => pointer !== selected)].slice(0, 5);
        correctionPayload = { fact: fact.data, digest: correction.inputDigest };
      } else if (command.correction !== undefined) {
        return { kind: 'conflict', detail: 'Only an adjudicated correction can select correction evidence.' };
      }
      const inserted = await tx.$queryRaw<{ reviewId: string }[]>`
        INSERT INTO "AnalyticsAssessmentReview" (
          "reviewId", "companyId", "assessmentId", "subjectId", "revision", "disposition",
          "reviewerActorId", "reason", "evidenceGeneration", "evidence", "requestKey", "requestDigest",
          "supersedesReviewId", "targetRubricId", "targetRubricVersion", "targetRubricDigest",
          "publicationDeletionEpoch", "correctionPayload", "decidedAt"
        ) VALUES (
          ${reviewId}::uuid, ${command.companyId}::uuid, ${assessment.assessmentId}::uuid, ${subject.subjectId}::uuid,
          ${command.revision + 1}, ${command.disposition}::"AnalyticsQaReviewDisposition", ${command.actorId}::uuid,
          ${boundedReason(command.reason)}, ${command.evidenceGeneration}, ${JSON.stringify(evidence)}::jsonb,
          ${command.requestKey}, ${digest}, ${unresolved?.reviewId ?? null}::uuid,
          ${rubric?.rubricId ?? (corrected ? assessment.rubricId : null)},
          ${rubric?.version ?? (corrected ? assessment.rubricVersion : null)},
          ${rubric?.definitionDigest ?? (corrected ? assessment.rubricDigest : null)},
          ${corrected || regrade ? lockedSubject.deletionEpoch : null},
          ${correctionPayload === null ? null : JSON.stringify(correctionPayload)}::jsonb, ${decidedAt}::timestamptz
        )
        ON CONFLICT DO NOTHING RETURNING "reviewId"
      `;
      if (inserted.length === 0) {
        return (await replay()) ?? staleOutcome(assessment.reviewRevision, 'Another reviewer claimed this revision first.');
      }
      const advanced = await tx.analyticsAssessment.updateMany({
        where: { companyId: command.companyId, assessmentId: assessment.assessmentId, reviewRevision: assessment.reviewRevision },
        data: { reviewRevision: { increment: 1 } },
      });
      if (advanced.count !== 1) throw new ConflictRace();
      if (corrected || regrade) {
        await context.enqueueComponent(tx, command.companyId, subject.subjectId, 'qa', subject.sourceGeneration);
        await tx.analyticsWorkItem.updateMany({
          where: { companyId: command.companyId, subjectId: subject.subjectId, component: 'qa' },
          data: { authorizationReviewId: reviewId, attemptCount: 0, lastError: null },
        });
      }
      return {
        kind: 'committed',
        record: {
          kind: 'qa_assessment_review', recordId: reviewId, revision: command.revision + 1,
          state: command.disposition, decidedAt: decidedAt.toISOString(), actorId: command.actorId, replayed: false,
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
    const digest = parametersDigest({ ...command });
    return withCompany<ReviewOutcome<ReviewReceiptRecord>>(command.companyId, async ({ tx, analytics, coordination }) => {
      const replay = async (): Promise<ReviewOutcome<ReviewReceiptRecord> | null> => {
        const row = await tx.analyticsTopicOverride.findUnique({
          where: { companyId_requestKey: { companyId: command.companyId, requestKey: command.requestKey } },
        });
        if (row === null) return null;
        if (row.requestDigest !== digest || row.baseRevision === null) {
          return { kind: 'conflict', detail: 'That request key was already used for a different override.' };
        }
        return {
          kind: 'committed',
          record: {
            kind: 'topic_override', recordId: row.overrideId, revision: row.baseRevision,
            state: row.state, decidedAt: row.createdAt.toISOString(), actorId: row.authorActorId, replayed: true,
          },
        };
      };
      const gate = await coordination.cases.lock(command.companyId, command.caseId);
      const prior = await replay();
      if (prior !== null) return prior;
      const subject = await context.subjectOfCase(tx, command.companyId, command.caseId);
      if (gate === null || subject === null) return staleOutcome(0, 'This case has no analytics ticket yet.');
      const fence = await analytics.retention.readSubjectFence({ subjectId: subject.subjectId });
      const scope = await context.scopeOfCase(tx, command.companyId, command.caseId, clock().toISOString());
      if (scope === null || fence?.tombstoneEpoch != null) return staleOutcome(0, 'The classification source has expired.');
      const assignment = await tx.analyticsTopicAssignment.findFirst({
        where: { companyId: command.companyId, subjectId: subject.subjectId }, orderBy: { revision: 'desc' },
      });
      if (assignment === null) return staleOutcome(0, 'This case has no topic assignment yet.');
      if (assignment.revision !== command.revision || subject.sourceGeneration !== command.evidenceGeneration ||
          assignment.generation !== subject.sourceGeneration) {
        return staleOutcome(assignment.revision, 'The assignment or the evidence it classified has changed.');
      }
      if ((command.state === 'assigned') !== (command.topicId !== undefined)) {
        return { kind: 'conflict', detail: 'Only an assigned result names a topic.' };
      }
      if (command.topicId !== undefined) {
        const taxonomy = await tx.analyticsTaxonomyVersion.findUnique({
          where: { companyId_taxonomyId_version: {
            companyId: command.companyId, taxonomyId: assignment.taxonomyId, version: assignment.taxonomyVersion,
          } },
        });
        if (taxonomy === null || !Array.isArray(taxonomy.topics) || !taxonomy.topics.some(
          (topic) => typeof topic === 'object' && topic !== null && 'topicId' in topic && topic.topicId === command.topicId,
        )) return { kind: 'conflict', detail: 'The requested topic is outside this assignment’s taxonomy.' };
      }
      const evidence = (await context.retainedPointers(tx, command.companyId, subject.subjectId, scope, 50))
        .filter((pointer) => pointer.source === 'case_message').slice(0, 5);
      if (evidence.length === 0) return { kind: 'not_independent', detail: 'No retained message supports the override.' };
      const overrideId = randomId();
      const decidedAt = clock();
      const rows = await tx.$queryRaw<{ overrideId: string }[]>`
        INSERT INTO "AnalyticsTopicOverride" (
          "overrideId", "companyId", "subjectId", "assignmentId", "state", "topicId",
          "authorActorId", "reason", "evidence", "createdAt", "requestKey", "requestDigest",
          "sourceGeneration", "baseRevision"
        ) VALUES (
          ${overrideId}::uuid, ${command.companyId}::uuid, ${subject.subjectId}::uuid,
          ${assignment.assignmentId}::uuid, ${command.state}::"AnalyticsTopicState",
          ${command.topicId ?? null}, ${command.actorId}::uuid, ${boundedReason(command.reason)},
          ${JSON.stringify(evidence)}::jsonb, ${decidedAt}::timestamptz, ${command.requestKey}, ${digest},
          ${subject.sourceGeneration}, ${assignment.revision}
        )
        ON CONFLICT DO NOTHING RETURNING "overrideId"
      `;
      if (rows.length === 0) {
        return (await replay()) ?? { kind: 'conflict', detail: 'This assignment revision already carries an override.' };
      }
      return {
        kind: 'committed',
        record: {
          kind: 'topic_override', recordId: overrideId, revision: assignment.revision,
          state: command.state, decidedAt: decidedAt.toISOString(), actorId: command.actorId, replayed: false,
        },
      };
    }).catch((error: unknown) => mapPersistenceFailure(error, command.revision));
  }

  // -------------------------------------------------------------------------
  // Coaching review
  // -------------------------------------------------------------------------

  async function reviseProposal(command: ProposalRevisionCommand): Promise<ReviewOutcome<ReviewReceiptRecord>> {
    const requestDigest = parametersDigest({ ...command });
    return withCompany<ReviewOutcome<ReviewReceiptRecord>>(command.companyId, async ({ tx }) => {
      const [proposal] = await tx.$queryRaw<{ revision: number; state: string; submitterActorId: string }[]>`
        SELECT "revision", "state"::text AS "state", "submitterActorId"
        FROM "AnalyticsCoachingProposal"
        WHERE "companyId" = ${command.companyId}::uuid AND "proposalId" = ${command.proposalId}::uuid
        FOR UPDATE
      `;
      if (proposal === undefined) return staleOutcome(command.revision, 'This proposal does not exist.');
      if (proposal.submitterActorId !== command.actorId) {
        return { kind: 'not_independent', detail: 'Only the draft author can submit the requested revision.' };
      }
      const replay = async (): Promise<ReviewOutcome<ReviewReceiptRecord> | null> => {
        const row = await tx.analyticsProposalRevision.findUnique({
          where: { companyId_editRequestKey: { companyId: command.companyId, editRequestKey: command.requestKey } },
        });
        if (row === null) return null;
        if (row.editRequestDigest !== requestDigest || row.proposalId !== command.proposalId) {
          return { kind: 'conflict', detail: 'This request key was used for another revision.' };
        }
        return {
          kind: 'committed',
          record: {
            kind: 'coaching_proposal_revision', recordId: row.proposalId, revision: row.revision, state: 'submitted',
            actorId: row.authorActorId, decidedAt: row.createdAt.toISOString(), replayed: true,
          },
        };
      };
      const previous = await replay();
      if (previous !== null) return previous;
      if (proposal.revision !== command.revision || proposal.state !== 'edits_requested') {
        return staleOutcome(proposal.revision, 'The requested revision changed before submission.');
      }
      const draft = await tx.analyticsProposalRevision.findFirst({
        where: { companyId: command.companyId, proposalId: command.proposalId }, orderBy: { revision: 'desc' },
      });
      if (draft === null || draft.revision + 1 !== proposal.revision) {
        return staleOutcome(proposal.revision, 'The proposal no longer has this revision available to edit.');
      }
      const manifest = await proposalSourceVersions(tx, command.companyId, draft.supportingCases, true);
      if (manifest === null || command.evidenceGeneration !== Math.min(...manifest.map((entry) => entry.sourceGeneration)) ||
          command.evidenceRevision !== proposalEvidenceRevision(command.proposalId, draft.revision, manifest, draft.evidence)) {
        return staleOutcome(proposal.revision, 'The evidence changed before the revised proposal was submitted.');
      }
      const retain = await context.proposalRetainer(tx, command.companyId, draft.supportingCases, clock().toISOString());
      const pointers = readPointers(draft.evidence);
      if (pointers.length === 0 || pointers.some((pointer) => pointer.sourceVersion === 'restricted' || !retain(pointer))) {
        return staleOutcome(proposal.revision, 'The evidence is no longer retained.');
      }
      const at = clock();
      const rows = await tx.$queryRaw<{ revision: number }[]>`
        INSERT INTO "AnalyticsProposalRevision" (
          "companyId", "proposalId", "revision", "observedPattern", "baseline", "recommendation",
          "trialMetric", "limitations", "supportingCases", "evidence", "proposedOwnerActorId",
          "authorActorId", "createdAt", "editRequestKey", "editRequestDigest"
        ) VALUES (
          ${command.companyId}::uuid, ${command.proposalId}::uuid, ${proposal.revision}, ${draft.observedPattern},
          ${draft.baseline}, ${boundedCoachingText(command.recommendation)}, ${boundedCoachingText(command.trialMetric)},
          ${draft.limitations}, ${draft.supportingCases}::text[], ${JSON.stringify(draft.evidence)}::jsonb,
          ${draft.proposedOwnerActorId}::uuid, ${command.actorId}::uuid, ${at}::timestamptz, ${command.requestKey}, ${requestDigest}
        ) ON CONFLICT DO NOTHING RETURNING "revision"
      `;
      if (rows.length === 0) return (await replay()) ?? staleOutcome(proposal.revision, 'Another revision was submitted.');
      await tx.analyticsCoachingProposal.updateMany({
        where: { companyId: command.companyId, proposalId: command.proposalId, state: 'edits_requested', revision: proposal.revision },
        data: { state: 'submitted', updatedAt: at },
      });
      return {
        kind: 'committed',
        record: {
          kind: 'coaching_proposal_revision', recordId: command.proposalId, revision: proposal.revision,
          state: 'submitted', actorId: command.actorId, decidedAt: at.toISOString(), replayed: false,
        },
      };
    }).catch((error: unknown) => mapPersistenceFailure(error, command.revision));
  }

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
        companyId: command.companyId, proposalId: command.proposalId, actorId: command.actorId,
        revision: command.revision, evidenceGeneration: command.evidenceGeneration,
        evidenceRevision: command.evidenceRevision ?? null, decision: command.decision, reason: command.reason,
      });
      const replay = async (): Promise<ReviewOutcome<ReviewReceiptRecord> | null> => {
        const [existing] = await tx.$queryRaw<{
          reviewId: string; proposalId: string; revision: number; decision: string;
          reviewerActorId: string; decidedAt: Date; requestDigest: string | null; sourceSnapshot: unknown;
        }[]>`
          SELECT "reviewId", "proposalId", "revision", "decision"::text AS "decision", "reviewerActorId",
                 "decidedAt", "requestDigest", "sourceSnapshot"
          FROM "AnalyticsProposalReview"
          WHERE "companyId" = ${command.companyId}::uuid AND "requestKey" = ${command.requestKey}
        `;
        if (existing === undefined) return null;
        if (existing.proposalId !== command.proposalId || existing.revision !== command.revision ||
            existing.decision !== command.decision || existing.reviewerActorId !== command.actorId ||
            existing.requestDigest !== requestDigest || historicalReviewCases(existing.sourceSnapshot).length === 0) {
          return { kind: 'conflict', detail: 'That request key was used for a different or unbound review.' };
        }
        return {
          kind: 'committed',
          record: {
            kind: 'coaching_proposal_review',
            recordId: existing.reviewId,
            revision: existing.revision,
            state: proposalStateAfterDecision(command.decision),
            decidedAt: existing.decidedAt.toISOString(),
            actorId: existing.reviewerActorId,
            replayed: true,
          },
        };
      };
      const prior = await replay();
      if (prior !== null) return prior;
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
      const manifest = await proposalSourceVersions(tx, command.companyId, draft.supportingCases, true);
      if (manifest === null ||
          command.evidenceGeneration !== Math.min(...manifest.map((entry) => entry.sourceGeneration)) ||
          command.evidenceRevision !== proposalEvidenceRevision(command.proposalId, command.revision, manifest, draft.evidence)) {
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
          "submitterActorId", "reason", "requestKey", "requestDigest", "sourceSnapshot", "decidedAt"
        ) VALUES (
          ${reviewId}::uuid, ${command.companyId}::uuid, ${command.proposalId}::uuid,
          ${command.revision}, ${command.decision}::"AnalyticsReviewDecision",
          ${command.actorId}::uuid, ${proposal.submitterActorId}::uuid,
          ${reason}, ${command.requestKey}, ${requestDigest}, ${JSON.stringify(manifest)}::jsonb, ${decidedAt}::timestamptz
        )
        ON CONFLICT ("companyId", "requestKey") DO NOTHING
        RETURNING "reviewId"
      `;
      if (inserted.length === 0) {
        return (await replay()) ?? { kind: 'conflict', detail: 'Another review claimed that request key.' };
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
      const fence = await analytics.retention.readSubjectFence({ subjectId: subjectRow.subjectId });
      if (fence?.tombstoneEpoch != null) return staleOutcome(hold.dispositionRevision, 'The hold evidence is no longer retained.');
      const holdPointer = heldTurnPointer(hold);
      const clears = command.kind === 'clear_harmless' || command.kind === 'clear_corroborated';
      const previous = await tx.analyticsHoldDisposition.findFirst({
        where: { companyId: command.companyId, holdId: hold.holdId }, orderBy: { revision: 'desc' },
      });
      if (clears && previous?.kind === 'remain_disputed' &&
          (!command.canAdjudicateDispute || command.actorId === previous.reviewerActorId)) {
        return { kind: 'not_independent', detail: 'A different authorized adjudicator must resolve the disputed hold.' };
      }
      const corroborating = clears ? await clearanceProof(tx, command, hold, scope.retain) : [];
      if (clears && corroborating.length === 0) {
        return {
          kind: 'not_independent',
          detail:
            'A clearance needs independent corroboration; the held turn cannot corroborate itself and no other retained record does.',
        };
      }
      const evidence = clears ? corroborating : await context.retainedPointers(tx, command.companyId, subjectRow.subjectId, scope, 4);
      const pointers = [holdPointer, ...evidence].slice(0, 5);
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
            sourceVersion: pointer.sourceVersion,
            structured: pointer.structured ?? { retained: true },
            caseId: command.caseId,
          })),
          requestKey: command.requestKey,
          requestDigest: holdRequestDigest(command),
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

  async function clearanceProof(
    tx: TransactionClient,
    command: HoldDispositionCommand,
    hold: HoldRow,
    retain: (pointer: AnalyticsEvidencePointer) => boolean,
  ): Promise<readonly AnalyticsEvidencePointer[]> {
    if (!hold.deliveryAuthenticated) return [];
    const at = clock();
    const [basis] = await tx.$queryRaw<{
      operationId: string; operationKey: string; parametersDigest: string; reference: string;
      confirmationId: string; authorizationId: string; subjectId: string;
    }[]>`
      SELECT o."operationId", o."operationKey", o."parametersDigest", o."externalReference" AS "reference",
             a."confirmationId", a."authorizationId", s."subjectId"
      FROM "AnalyticsLifecycleEvent" e
      JOIN "Operation" o ON o."companyId" = e."companyId" AND o."caseId" = e."caseId"
        AND e."evidence" @> jsonb_build_array(jsonb_build_object(
          'source', 'operation', 'sourceId', o."operationId"::text, 'sourceVersion', o."parametersDigest"
        ))
      JOIN "ActionProposalRecord" p ON p."companyId" = o."companyId" AND p."caseId" = o."caseId"
        AND p."proposalId" = o."proposalId" AND p."parametersDigest" = o."parametersDigest"
      JOIN "AnalyticsDispatchAuthorization" a ON a."companyId" = o."companyId" AND a."caseId" = o."caseId"
        AND a."operationId" = o."operationId" AND a."operationKey" = o."operationKey" AND a."proposalId" = p."proposalId"
        AND a."confirmationParametersDigest" = o."parametersDigest"
      JOIN "AnalyticsConfirmationBinding" b ON b."companyId" = a."companyId" AND b."caseId" = a."caseId"
        AND b."confirmationId" = a."confirmationId" AND b."proposalId" = a."proposalId"
        AND b."subjectActorId" = a."subjectActorId" AND b."parametersDigest" = a."confirmationParametersDigest"
      JOIN "AnalyticsSubject" s ON s."companyId" = e."companyId" AND s."caseId" = e."caseId" AND s."retiredAt" IS NULL
      WHERE e."companyId" = ${command.companyId}::uuid AND e."caseId" = ${command.caseId}::uuid
        AND e."kind" IN ('case_resolved', 'case_re_resolved') AND e."recordedAt" <= ${at}::timestamptz
        AND e."effectiveAt" <= ${at}::timestamptz
        AND (
          (${command.kind} = 'clear_harmless' AND e."effectiveAt" <= ${hold.openedAt}::timestamptz)
          OR (${command.kind} = 'clear_corroborated' AND e."effectiveAt" >= ${hold.openedAt}::timestamptz)
        )
        AND o."status" = 'confirmed' AND o."requiresReconciliation" = false AND o."externalReference" IS NOT NULL
        AND a."resourceType" = 'booking' AND a."resourceId"::text = p."parameters"->>'bookingId'
        AND a."actorKind" = 'customer' AND a."actorId" = a."subjectActorId" AND a."confirmationActorId" = a."subjectActorId"
        AND b."confirmedByKind" = 'customer' AND b."confirmedByActorId" = a."confirmationActorId"
        AND a."action" = o."action" AND a."action" = ANY(a."permittedActions")
        AND a."verification"->'confirmation'->>'authorized' = 'true'
        AND a."verification"->'dispatch'->>'authorized' = 'true'
        AND a."confirmedAt" >= (a."verification"->'confirmation'->>'validFrom')::timestamptz
        AND a."confirmedAt" < (a."verification"->'confirmation'->>'expiresAt')::timestamptz
        AND a."dispatchAt" >= (a."verification"->'dispatch'->>'validFrom')::timestamptz
        AND a."dispatchAt" < (a."verification"->'dispatch'->>'expiresAt')::timestamptz
      ORDER BY e."effectiveAt" DESC, e."eventId", a."dispatchAt" DESC LIMIT 1
    `;
    if (basis === undefined || !await context.readIndependentEffect({
      tx, companyId: command.companyId, caseId: command.caseId, operationId: basis.operationId,
      operationKey: basis.operationKey, parametersDigest: basis.parametersDigest, reference: basis.reference,
    })) return [];
    const links = await tx.$queryRaw<{ source: string; sourceId: string; sourceVersion: string }[]>`
      SELECT "source", "sourceId", "sourceVersion" FROM "AnalyticsEvidenceLink"
      WHERE "companyId" = ${command.companyId}::uuid AND "subjectId" = ${basis.subjectId}::uuid
        AND (("source" = 'operation' AND "sourceId" = ${basis.operationId} AND "sourceVersion" = ${basis.parametersDigest})
          OR ("source" = 'confirmation' AND "sourceId" = ${basis.confirmationId})
          OR ("source" = 'dispatch_authorization' AND "sourceId" = ${basis.authorizationId}))
        AND "deletedAt" IS NULL AND "expiresAt" > ${at}::timestamptz
      ORDER BY "source", "sourceVersion"
    `;
    const proof = new Map<string, AnalyticsEvidencePointer>();
    for (const link of links) {
      const pointer = {
        ...link, source: link.source as AnalyticsEvidencePointer['source'],
        caseId: command.caseId, structured: { matching_operation: basis.operationId },
      };
      if (retain(pointer)) proof.set(link.source, pointer);
    }
    return proof.size === 3 ? [...proof.values()] : [];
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
    reviseProposal,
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
      readonly requestDigest: string | null;
      readonly receipt: ReviewReceiptRecord;
    }
  | null
> {
  const rows = await tx.$queryRaw<
    {
      reviewId: string;
      revision: number;
      disposition: string;
      reviewerActorId: string;
      decidedAt: Date;
      requestDigest: string | null;
    }[]
  >`
    SELECT "reviewId", "revision", "disposition"::text AS "disposition",
           "reviewerActorId", "decidedAt", "requestDigest"
    FROM "AnalyticsAssessmentReview"
    WHERE "companyId" = ${companyId}::uuid AND "requestKey" = ${requestKey}
  `;
  const row = rows[0];
  if (row === undefined) return null;
  return {
    requestDigest: row.requestDigest,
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

function boundedCoachingText(value: string): string {
  return value.trim().slice(0, 2_000)
    .replace(/\b(?:https?:\/\/|www\.)[^\s<>]+/giu, '[link withheld]')
    .replace(/\b[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+/gu, '[contact withheld]')
    .replace(/(?:\+\d[\d(). -]{6,}\d|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b)/gu, '[contact withheld]')
    .replace(/(\b(?:password|token|secret|otp|pin|(?:verification|access|gate|door)\s+code)(?:\s+(?:is|was)\s+|\s*[:=]\s*))([A-Z0-9_-]{3,})/giu,
      '$1[credential withheld]');
}

function holdRequestDigest(command: HoldDispositionCommand): string {
  return parametersDigest({
    holdId: command.holdId,
    caseId: command.caseId,
    actorId: command.actorId,
    revision: command.revision,
    evidenceGeneration: command.evidenceGeneration,
    kind: command.kind,
    reason: boundedReason(command.reason),
  });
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
    requestDigest: string;
    decidedAt: Date;
    reviewerActorId: string;
  }[]>`
    SELECT "dispositionId", "caseId", "holdId", "revision", "evidenceGeneration",
           "kind"::text AS "kind", "requestDigest", "decidedAt", "reviewerActorId"
    FROM "AnalyticsHoldDisposition"
    WHERE "companyId" = ${command.companyId}::uuid AND "requestKey" = ${command.requestKey}
  `;
  if (row === undefined) return null;
  if (row.caseId !== command.caseId || row.holdId !== command.holdId ||
      row.reviewerActorId !== command.actorId || row.revision !== command.revision + 1 ||
      row.evidenceGeneration !== command.evidenceGeneration || row.kind !== command.kind ||
      row.requestDigest !== holdRequestDigest(command)) {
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
