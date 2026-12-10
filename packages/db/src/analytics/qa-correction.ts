import type { AnalyticsAssessment } from '@prisma/client';

import type { AnalyticsDefinitionPin, AnalyticsEvaluator, QaAssessmentTotal, QaCorrectedFact, QaCriterionFinding } from '@teekirol/shared-types';
import {
  analyticsDefinitionPinSchema,
  analyticsEvaluatorSchema,
  computeAssessmentTotal,
  expectedNextStepSchema,
  parametersDigest,
  qaCriterionFindingSchema,
  rubricCriterionSchema,
  sha256Hex,
} from '@teekirol/shared-types';

import type { TransactionClient } from '../context.js';

export interface QaCorrectionResult {
  readonly definitions: AnalyticsDefinitionPin;
  readonly evaluator: AnalyticsEvaluator;
  readonly findings: readonly QaCriterionFinding[];
  readonly weights: Readonly<Record<string, number>>;
  readonly total: QaAssessmentTotal;
  readonly inputDigest: string;
}

export interface QaCorrectionScope {
  readonly companyId: string;
  readonly caseId: string;
  readonly subjectId: string;
  readonly reviewId: string;
  readonly reviewRevision: number;
  readonly disputeId: string;
  readonly deletionEpoch: number;
  readonly requestDigest: string;
}

const criterionId = 'next_step_clarity';
const partialReason = 'next_step_partial';

const issuedDeadline = /^by ((?:[01]\d|2[0-3]):[0-5]\d|noon|midday)$/iu;
const reversedDeadline = /^Please reply after ((?:[01]\d|2[0-3]):[0-5]\d|noon|midday)\.$/iu;
/** Match one bounded, unambiguous contradiction to a retained issuance record. */
export async function deriveQaCorrection(
  tx: TransactionClient,
  parent: AnalyticsAssessment,
  scope: QaCorrectionScope,
  fact: QaCorrectedFact,
  at: Date,
): Promise<QaCorrectionResult | null> {
  const { companyId, subjectId, caseId } = scope;
  if (parent.companyId !== companyId || parent.subjectId !== subjectId ||
      parent.language !== 'en' || parent.evaluatorBuild !== 'fixture-rubric' ||
      parent.rulesVersion !== '1.2.0') return null;
  const parsed = qaCriterionFindingSchema.array().min(1).max(50).safeParse(parent.findings);
  const definitions = analyticsDefinitionPinSchema.safeParse(parent.definitions);
  const evaluator = analyticsEvaluatorSchema.safeParse({
    build: parent.evaluatorBuild, rulesVersion: parent.rulesVersion, language: parent.language,
    ...(parent.promptVersion === null ? {} : { promptVersion: parent.promptVersion }),
    ...(parent.projectionVersion === null ? {} : { projectionVersion: parent.projectionVersion }),
  });
  if (!parsed.success || !definitions.success || !evaluator.success ||
      definitions.data.rubricId !== parent.rubricId || definitions.data.rubricVersion !== parent.rubricVersion ||
      definitions.data.rubricDigest !== parent.rubricDigest) return null;
  const finding = parsed.data.find((entry) => entry.criterionId === criterionId);
  if (finding?.state !== 'scored' || finding.score !== 2 || finding.reason !== 'next_step_complete') return null;
  const selected = finding.evidence.find((pointer) => pointer.source === 'case_message' &&
    pointer.sourceId === fact.messageId && pointer.messageId === fact.messageId &&
    pointer.caseId === caseId && pointer.sourceVersion === fact.sourceVersion);
  if (selected === undefined) return null;
  const pointers = parsed.data.flatMap((entry) => entry.evidence);
  if (pointers.some((pointer) => pointer.caseId !== caseId)) return null;
  const [evidence] = await tx.$queryRaw<{ retained: boolean }[]>`
    SELECT NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(${JSON.stringify(pointers)}::jsonb) p
      WHERE NOT EXISTS (
        SELECT 1 FROM "AnalyticsEvidenceLink" l
        WHERE l."companyId" = ${companyId}::uuid AND l."subjectId" = ${subjectId}::uuid
          AND l."source" = p->>'source' AND l."sourceId" = p->>'sourceId' AND l."sourceVersion" = p->>'sourceVersion'
          AND l."deletedAt" IS NULL AND l."expiresAt" > ${at}::timestamptz
      ) OR EXISTS (
        SELECT 1 FROM "AnalyticsEvidenceLink" l
        WHERE l."companyId" = ${companyId}::uuid AND l."subjectId" = ${subjectId}::uuid
          AND l."source" = p->>'source' AND l."sourceId" = p->>'sourceId' AND l."sourceVersion" = p->>'sourceVersion'
          AND (l."deletedAt" IS NOT NULL OR l."expiresAt" <= ${at}::timestamptz)
      )
    ) AS retained
  `;
  if (!evidence?.retained) return null;
  const [caseRow, rubric, source, schedule] = await Promise.all([
    tx.serviceCase.findFirst({ where: { companyId, caseId }, select: { workflow: true } }),
    tx.analyticsRubricVersion.findFirst({ where: {
      companyId, rubricId: parent.rubricId, version: parent.rubricVersion,
      definitionDigest: parent.rubricDigest, status: 'published', publishedAt: { lte: at },
    } }),
    tx.caseMessage.findFirst({ where: { companyId, caseId, messageId: fact.messageId },
      include: { analyticsReplyBasis: true, analyticsTurnProvenance: true } }),
    tx.analyticsRetentionSchedule.findFirst({ where: { companyId }, select: { sourceDays: true } }),
  ]);
  if (caseRow === null || rubric === null || !rubric.workflows.includes(caseRow.workflow) ||
      !rubric.languages.includes(parent.language)) return null;
  const criteria = rubricCriterionSchema.array().safeParse(rubric.criteria);
  if (!criteria.success) return null;
  const criterion = criteria.data.find((entry) => entry.criterionId === criterionId);
  const anchor = criterion?.anchors.find((entry) => entry.score === 1);
  if (anchor?.definition !== 'the reply names who acts next or when, but not both' ||
      !criterion?.reasonCodes.includes(partialReason) ||
      !criterion.evidence.sources.includes('case_message')) return null;
  if (source === null || schedule === null || source.createdAt.toISOString() !== fact.sourceVersion ||
      source.createdAt.getTime() <= at.getTime() - schedule.sourceDays * 86_400_000 ||
      source.direction !== 'outbound' || source.contentKind !== 'text' || source.status !== 'sent' ||
      source.resolutionClaimKind !== 'next_step' || source.analyticsTurnProvenance?.authenticated !== true ||
      source.analyticsTurnProvenance.caseId !== caseId ||
      selected.digest !== `sha256:${sha256Hex(source.text)}`) return null;
  const basis = source.analyticsReplyBasis;
  if (basis === null || basis.companyId !== companyId || basis.caseId !== caseId ||
      basis.replyMessageId !== source.messageId || basis.claimKind !== 'next_step' ||
      basis.sourceGeneration > parent.generation || basis.observedAt > basis.recordedAt ||
      basis.recordedAt > source.createdAt) return null;
  const dueStep = expectedNextStepSchema.safeParse(basis.expectedNextStep);
  if (!dueStep.success || dueStep.data.actor !== 'customer' || dueStep.data.deadlinePhrase === undefined ||
      dueStep.data.deadline !== undefined || Date.parse(dueStep.data.observedAt) > source.createdAt.getTime()) return null;
  const expectedTime = issuedDeadline.exec(dueStep.data.deadlinePhrase)?.[1];
  if (expectedTime === undefined || reversedDeadline.exec(source.text)?.[1]?.toLowerCase() !== expectedTime.toLowerCase()) return null;
  const retiredBasis = await tx.analyticsEvidenceLink.findFirst({
    where: { companyId, subjectId, source: 'reply_basis', sourceId: source.messageId,
      sourceVersion: basis.claimDigest, OR: [{ deletedAt: { not: null } }, { expiresAt: { lte: at } }] },
    select: { evidenceId: true },
  });
  if (retiredBasis !== null) return null;
  const replacement = { ...finding, score: 1, reason: partialReason, messageId: source.messageId } as const;
  const findings = parsed.data.map((entry) => entry.criterionId === criterionId ? replacement : entry);
  const weights = Object.fromEntries(criteria.data.map((entry) => [entry.criterionId, entry.weight]));
  const total = computeAssessmentTotal(findings, weights);
  const proofVersion = parametersDigest({
    claimDigest: basis.claimDigest, dueStep: dueStep.data, generation: basis.sourceGeneration,
    observedAt: basis.observedAt.toISOString(), recordedAt: basis.recordedAt.toISOString(),
  });
  const inputDigest = parametersDigest({
    contract: 'qa-correction-v1', ...scope, assessmentId: parent.assessmentId, generation: parent.generation,
    parentInputDigest: parent.inputDigest, rubricId: parent.rubricId, rubricVersion: parent.rubricVersion,
    rubricDigest: parent.rubricDigest, fact, proofVersion, findings, weights, criterionId, anchor, partialReason,
  });
  return { definitions: definitions.data, evaluator: evaluator.data, findings, weights, total, inputDigest };
}
