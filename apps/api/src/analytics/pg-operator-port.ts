/**
 * The PostgreSQL operator port for Coach analytics.
 *
 * This is the concrete `AnalyticsOperatorPort`. It is composed of four modules, each owning one
 * kind of answer:
 *
 * - `pg-operator-context.ts` — the company transaction, the retention index and the failure mapping
 *   shared by every method below;
 * - `pg-operator-overview.ts` — readiness, coverage, the two-window comparison and its drivers, the
 *   shadow ledger and the draft list;
 * - `pg-operator-subject.ts` — one case's or one unclaimed message's detail, and one draft;
 * - `pg-operator-commands.ts` — the five review commands, the definition draft store and the
 *   maintenance request.
 *
 * Composition binds this factory; nothing here registers itself, reads a configuration file or
 * starts a timer. The grants are the fixture map the deployment passes, the clock is injected, and a
 * company id is required for every call.
 *
 * ## What it is allowed to write
 *
 * Reads, plus exactly four operator-requested things: a review decision with its audit trail, a
 * stored definition draft, a queued recomputation for a component a decision affected, and a durable
 * maintenance job that asks for a draft. It never writes a message, an ownership row, an operation, a
 * proposal's text, a policy, a score, a topic or a billing unit.
 *
 * ## Contract gaps this port reports rather than guesses
 *
 * 1. `ProposalSummaryRecord.driverTopicId` has no column. The port reads
 *    `definitions.driverTopicId` when the drafting worker recorded one and otherwise reports the
 *    dominant primary topic of the draft's supporting cases; with neither it is empty and the driver
 *    detail is `null`, so no topic id is invented.
 * 2. `AnalyticsJobKind` has no coaching value, so a queued draft request is a `source_reconcile` job
 *    whose `detail` names the pattern, window, evidence revision, baseline and metric. A later schema
 *    pass should add the kind.
 * 3. The slice persists no customer-visible offer ledger and no fee quote. When the deployment
 *    configured a fixture `fee_proof/v1` file, the quotes and the offer's visible terms are read
 *    from it and every one of them is matched to a stored offer, its reply basis, its proposal and
 *    its authenticated receipt before it can bind; without that file, fee evidence is reduced over
 *    the outbound proposals that are stored, with their visible terms unproven and no quote bound,
 *    so offers are excluded with a reason and no omission is claimed.
 * 4. `AnalyticsAssessment.totalState = 'scored'` whose rubric version is no longer stored is reported
 *    as unscored with `no_active_rubric`: no score is printed whose rubric cannot be shown.
 * 5. The tenant retention schedule is required. Without one, readiness reports `source_expired` and
 *    every citation that has no live link is withheld, so the failure mode is a dark report.
 * 6. A current billing unit is only shown when `effectProof` is bound and re-reads the effect as
 *    verified; without that adapter every unit is withheld and the case detail reports stale.
 * 7. `PublicationCommand` names a version and a digest, not a definition body. Publication therefore
 *    publishes a draft that was stored first through `saveDefinitionDraft`; an unstored version is
 *    reported stale instead of being created on the fly.
 */
import { randomUUID } from 'node:crypto';
import type { AnalyticsInterval, AnalyticsSubject } from '@teekirol/shared-types';
import type { CoachDraft } from './domain/coaching.js';

import type { FeeProofPort } from './fee-proof-fixture.js';
import type { AnalyticsCapabilities, AnalyticsFixtureGrantMap } from './http/capabilities.js';
import { capabilitiesFromFixtureGrants } from './http/capabilities.js';
import type {
  AnalyticsOperatorPort,
  AssessmentReviewCommand,
  EvidenceRead,
  HoldDispositionCommand,
  OverviewPage,
  ProposalReviewCommand,
  ProposalRevisionCommand,
  PublicationCommand,
  ReviewOutcome,
  TopicOverrideCommand,
} from './http/ports.js';
import type {
  AnalyticsReadinessRecord,
  OverviewRecord,
  ProposalRecord,
  ReviewReceiptRecord,
  SubjectAnalyticsRecord,
} from './http/read-models.js';
import { createPgAnalyticsContext, type EffectProofPort } from './pg-operator-context.js';
import { createPgOverviewReaders } from './pg-operator-overview.js';
import { createPgSubjectReaders } from './pg-operator-subject.js';
import { createPgAnalyticsCommands } from './pg-operator-commands.js';
import type {
  CoachingMaintenanceCommand,
  CoachingMaintenanceReport,
  DefinitionDraftCommand,
} from './pg-operator-port-types.js';

export type {
  CoachingMaintenanceCommand,
  CoachingMaintenanceReport,
  DefinitionDraftCommand,
};
export { FEE_PATTERN } from './pg-operator-overview.js';
export type { EffectProofPort, UnitVerification } from './pg-operator-context.js';
export type { FeeProofCase, FeeProofPort } from './fee-proof-fixture.js';
export { EVIDENCE_RESTRICTED } from './pg-operator-rows.js';

export interface PgAnalyticsOperatorPortOptions {
  /** The existing store. The port opens its own company transactions inside it. */
  readonly store: import('@teekirol/db').ConciergeStore;
  /**
   * The explicit fixture grant map. An actor absent from it holds no Coach grant, and a map for
   * another company never answers for this one.
   */
  readonly grants: AnalyticsFixtureGrantMap;
  /** The fixture analytics option; an off deployment reports readiness as paused. */
  readonly enabled: boolean;
  /**
   * The read-only fixture ledger adapter. A current billing unit is not shown without it: the port
   * re-reads the applied effect under the case lock instead of trusting a citation alone.
   */
  readonly effectProof?: EffectProofPort;
  /**
   * The read-only fee proof the fixture rehearsal pinned. It answers one scoped question — the
   * quotes and offer versions pinned for this company and case — and holds no write, send,
   * charge or billing capability. Without it, no fee omission is ever claimed.
   */
  readonly feeProof?: FeeProofPort;
  readonly coachAuthorActorId?: string;
  /** The injected UTC clock: every as-of instant and deadline comparison uses it. */
  readonly clock?: () => Date;
  readonly limits?: {
    readonly examples?: number;
    readonly ledger?: number;
  };
}

/**
 * The port the routes are bound to, plus the two commands that are not route commands.
 *
 * `saveDefinitionDraft` stores the version a publication later makes current, and
 * `requestCoachingDraftMaintenance` is the maintenance pass's entry point: it deduplicates the drafts
 * of a flagged window and queues the missing one. Both are authorized by the caller's grants, which
 * the service layer checks before it reaches this interface.
 */
export interface PgAnalyticsOperatorPort extends AnalyticsOperatorPort {
  coachingDrafts(companyId: string): Promise<readonly CoachDraft[]>;
  saveDefinitionDraft(command: DefinitionDraftCommand): Promise<ReviewReceiptRecord>;
  requestCoachingDraftMaintenance(
    command: CoachingMaintenanceCommand,
  ): Promise<CoachingMaintenanceReport>;
}

export function createPgAnalyticsOperatorPort(
  options: PgAnalyticsOperatorPortOptions,
): PgAnalyticsOperatorPort {
  const context = createPgAnalyticsContext({
    store: options.store,
    enabled: options.enabled,
    ...(options.effectProof === undefined ? {} : { effectProof: options.effectProof }),
    ...(options.feeProof === undefined ? {} : { feeProof: options.feeProof }),
    ...(options.clock === undefined ? {} : { clock: options.clock }),
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  });
  const overview = createPgOverviewReaders(context, options.coachAuthorActorId);
  const subjects = createPgSubjectReaders(context, overview);
  const commands = createPgAnalyticsCommands(context);

  /**
   * The grants this company records for one actor.
   *
   * The map belongs to one company. Asking it about another yields no grants, never a fallback
   * entry, and an unmapped actor holds nothing.
   */
  async function capabilities(input: {
    readonly companyId: string;
    readonly actorId: string;
  }): Promise<AnalyticsCapabilities> {
    return capabilitiesFromFixtureGrants(options.grants, input.companyId, input.actorId);
  }

  function readiness(input: { readonly companyId: string }): Promise<AnalyticsReadinessRecord> {
    return overview.readiness(input);
  }

  function readOverview(input: {
    readonly companyId: string;
    readonly interval: AnalyticsInterval;
    readonly page: OverviewPage;
  }): Promise<OverviewRecord> {
    return overview.overview(input);
  }

  function subject(input: {
    readonly companyId: string;
    readonly subject: AnalyticsSubject;
  }): Promise<SubjectAnalyticsRecord | null> {
    return subjects.subject(input);
  }

  function proposal(input: {
    readonly companyId: string;
    readonly proposalId: string;
  }): Promise<ProposalRecord | null> {
    return subjects.proposal(input);
  }

  async function recordEvidenceRead(read: EvidenceRead): Promise<void> {
    await context.withCompany(read.companyId, async ({ tx }) => {
      // Serialize evidence read publication with explicit deletion for this tenant.
      await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${read.companyId}, 0))`;
      const caseIds = [...new Set(read.caseIds)].sort();
      const messageId = read.provisionalMessageId ?? null;
      const [check] = await tx.$queryRaw<{ permitted: boolean }[]>`
        SELECT NOT EXISTS (
          SELECT 1 FROM "AnalyticsDeletionFence" f WHERE f."companyId" = ${read.companyId}::uuid AND (
            f."scope" = 'company' OR
            (f."scope" = 'case' AND EXISTS (
              SELECT 1 FROM unnest(${caseIds}::uuid[]) AS c("id") WHERE f."scopeId" = lower(c."id"::text)
            )) OR
            (f."scope" = 'subject' AND EXISTS (
              SELECT 1 FROM "AnalyticsSubject" s
              WHERE s."companyId" = f."companyId" AND f."scopeId" = lower(s."subjectId"::text)
                AND (s."caseId" = ANY(${caseIds}::uuid[]) OR s."messageId" = ${messageId}::uuid)
            ))
          )
        ) AS "permitted"
      `;
      if (check?.permitted !== true) throw new Error('Evidence was removed before access could be recorded.');
      const versions = [...new Map(read.versions.map((pin) => [
        JSON.stringify([pin.kind, pin.id, pin.version]),
        { kind: pin.kind, id: pin.id, version: pin.version },
      ])).values()];
      await tx.analyticsEvidenceReadAudit.create({
        data: {
          auditId: randomUUID(), companyId: read.companyId, actorId: read.actorId,
          purpose: read.purpose, occurredAt: context.clock(), caseIds,
          provisionalMessageId: messageId, versions,
        },
      });
    });
  }

  return {
    capabilities,
    readiness,
    recordEvidenceRead,
    overview: readOverview,
    coachingDrafts: overview.coachingDrafts,
    subject,
    proposal,
    reviewAssessment: (command: AssessmentReviewCommand) => commands.reviewAssessment(command),
    overrideTopic: (command: TopicOverrideCommand) => commands.overrideTopic(command),
    reviewProposal: (command: ProposalReviewCommand) => commands.reviewProposal(command),
    reviseProposal: (command: ProposalRevisionCommand) => commands.reviseProposal(command),
    disposeHold: (command: HoldDispositionCommand) => commands.disposeHold(command),
    publishDefinition: (command: PublicationCommand): Promise<ReviewOutcome<ReviewReceiptRecord>> =>
      commands.publishDefinition(command),
    saveDefinitionDraft: (command: DefinitionDraftCommand) => commands.saveDefinitionDraft(command),
    requestCoachingDraftMaintenance: (command: CoachingMaintenanceCommand) =>
      commands.requestCoachingDraftMaintenance(command),
  };
}
