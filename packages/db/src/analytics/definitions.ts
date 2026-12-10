/**
 * Definition publication.
 *
 * A tenant-owned rubric, taxonomy or agreement is published as one immutable version. The
 * contracts validate the version, and the database refuses two published versions of the
 * same definition over an overlapping interval, so there is never an instant with two
 * answers in force. Publication itself is a recorded change, which is how a report can
 * explain why its pinned version differs from the one in force today.
 */
import type { BookingAgreementVersion, RubricVersion, TaxonomyVersion } from '@teekirol/shared-types';
import {
  bookingAgreementVersionSchema,
  rubricVersionSchema,
  taxonomyVersionSchema,
  validateAgreementPublication,
  validateRubricPublication,
  validateTaxonomyPublication,
} from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { conflict, contractViolation } from '../errors.js';

export interface RubricVersionSummary {
  readonly rubricId: string;
  readonly version: string;
  readonly status: string;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
  readonly definitionDigest: string;
}

export interface TaxonomyVersionSummary {
  readonly taxonomyId: string;
  readonly version: string;
  readonly status: string;
  readonly effectiveFrom: string;
  readonly effectiveTo: string | null;
  readonly definitionDigest: string;
}

export interface AnalyticsDefinitions {
  publishRubric(input: RubricVersion): Promise<RubricVersion>;
  publishTaxonomy(input: TaxonomyVersion): Promise<TaxonomyVersion>;
  publishAgreement(input: BookingAgreementVersion): Promise<BookingAgreementVersion>;
  listRubricVersions(): Promise<RubricVersionSummary[]>;
  listTaxonomyVersions(): Promise<TaxonomyVersionSummary[]>;
}

/** Record one company-level change in the journal, so a definition edit is visible. */
export async function recordCompanyChange(
  context: RepositoryContext,
  input: {
    readonly kind: 'definition_published' | 'evidence_expired' | 'lifecycle_changed';
    readonly sourceId: string;
    readonly sourceVersion?: string;
    readonly caseId?: string;
    readonly statusOld?: string;
    readonly statusNew?: string;
    readonly payload?: Record<string, string | number | boolean>;
  },
): Promise<void> {
  // The journal writer returns void, so the statement runs for its effect: reading it as a
  // result set would ask the driver to deserialize a void column.
  await context.tx.$executeRaw`
    SELECT "Analytics_record_change"(
      ${context.companyId}::uuid,
      ${input.kind}::"AnalyticsChangeKind",
      'insert'::"AnalyticsChangeOperation",
      ${input.sourceId},
      ${input.sourceVersion ?? null},
      ${input.caseId ?? null}::uuid,
      NULL::uuid,
      NULL::uuid,
      NULL::uuid,
      ${input.statusOld ?? null},
      ${input.statusNew ?? null},
      ${input.payload === undefined ? null : JSON.stringify(input.payload)}::jsonb
    )
  `;
}

/** Translate an overlap refusal from the database into a caller-facing conflict. */
function translateOverlap(error: unknown, message: string): never {
  const text = error instanceof Error ? error.message : String(error);
  if (text.includes('23P01') || text.includes('conflicting key value violates exclusion constraint')) {
    throw conflict(message);
  }
  throw error;
}

export function createDefinitions(context: RepositoryContext): AnalyticsDefinitions {
  const companyId = context.companyId;

  return {
    async publishRubric(input: RubricVersion): Promise<RubricVersion> {
      const rubric = rubricVersionSchema.parse(input);
      assertCompany(context, rubric.companyId);
      const issues = validateRubricPublication(rubric);
      if (issues.length > 0) {
        throw contractViolation('the rubric version cannot be published', { issues });
      }
      try {
        await context.tx.$queryRaw`
          INSERT INTO "AnalyticsRubricVersion" (
            "companyId", "rubricId", "version", "status", "ownerActorId", "languages",
            "workflows", "criteria", "definitionDigest", "effectiveFrom", "effectiveTo",
            "publishedAt", "createdAt"
          ) VALUES (
            ${rubric.companyId}::uuid, ${rubric.rubricId}, ${rubric.version},
            ${rubric.status}::"AnalyticsDefinitionStatus", ${rubric.ownerActorId}::uuid,
            ${rubric.languages}::text[], ${rubric.workflows}::text[],
            ${JSON.stringify(rubric.criteria)}::jsonb, ${rubric.definitionDigest},
            ${new Date(rubric.effectiveFrom)}::timestamptz,
            ${rubric.effectiveTo === undefined ? null : new Date(rubric.effectiveTo)}::timestamptz,
            ${rubric.publishedAt === undefined ? null : new Date(rubric.publishedAt)}::timestamptz,
            ${new Date(rubric.createdAt)}::timestamptz
          )
          ON CONFLICT ("companyId", "rubricId", "version") DO NOTHING
        `;
      } catch (error) {
        translateOverlap(error, `a published ${rubric.rubricId} version already covers this interval`);
      }
      await recordCompanyChange(context, {
        kind: 'definition_published',
        sourceId: `${rubric.rubricId}:${rubric.version}`,
        sourceVersion: rubric.definitionDigest,
        statusNew: rubric.status,
        payload: { definition: 'rubric', rubricId: rubric.rubricId, version: rubric.version },
      });
      return rubric;
    },

    async publishTaxonomy(input: TaxonomyVersion): Promise<TaxonomyVersion> {
      const taxonomy = taxonomyVersionSchema.parse(input);
      assertCompany(context, taxonomy.companyId);
      const issues = validateTaxonomyPublication(taxonomy);
      if (issues.length > 0) {
        throw contractViolation('the taxonomy version cannot be published', { issues });
      }
      try {
        await context.tx.$queryRaw`
          INSERT INTO "AnalyticsTaxonomyVersion" (
            "companyId", "taxonomyId", "version", "status", "ownerActorId", "languages",
            "topics", "definitionDigest", "effectiveFrom", "effectiveTo", "publishedAt", "createdAt"
          ) VALUES (
            ${taxonomy.companyId}::uuid, ${taxonomy.taxonomyId}, ${taxonomy.version},
            ${taxonomy.status}::"AnalyticsDefinitionStatus", ${taxonomy.ownerActorId}::uuid,
            ${taxonomy.languages}::text[], ${JSON.stringify(taxonomy.topics)}::jsonb,
            ${taxonomy.definitionDigest}, ${new Date(taxonomy.effectiveFrom)}::timestamptz,
            ${taxonomy.effectiveTo === undefined ? null : new Date(taxonomy.effectiveTo)}::timestamptz,
            ${taxonomy.publishedAt === undefined ? null : new Date(taxonomy.publishedAt)}::timestamptz,
            ${new Date(taxonomy.createdAt)}::timestamptz
          )
          ON CONFLICT ("companyId", "taxonomyId", "version") DO NOTHING
        `;
      } catch (error) {
        translateOverlap(error, `a published ${taxonomy.taxonomyId} version already covers this interval`);
      }
      await recordCompanyChange(context, {
        kind: 'definition_published',
        sourceId: `${taxonomy.taxonomyId}:${taxonomy.version}`,
        sourceVersion: taxonomy.definitionDigest,
        statusNew: taxonomy.status,
        payload: { definition: 'taxonomy', taxonomyId: taxonomy.taxonomyId, version: taxonomy.version },
      });
      return taxonomy;
    },

    async publishAgreement(input: BookingAgreementVersion): Promise<BookingAgreementVersion> {
      const agreement = bookingAgreementVersionSchema.parse(input);
      assertCompany(context, agreement.companyId);
      const issues = validateAgreementPublication(agreement);
      if (issues.length > 0) {
        throw contractViolation('the agreement version cannot be published', { issues });
      }
      try {
        await context.tx.$queryRaw`
          INSERT INTO "AnalyticsAgreementVersion" (
            "companyId", "agreementId", "version", "status", "ownerActorId", "coveredOutcomes",
            "observationHours", "requiresHistoricalAuthority", "definitionDigest",
            "effectiveFrom", "effectiveTo", "publishedAt", "createdAt"
          ) VALUES (
            ${agreement.companyId}::uuid, ${agreement.agreementId}, ${agreement.version},
            ${agreement.status}::"AnalyticsDefinitionStatus", ${agreement.ownerActorId}::uuid,
            ${agreement.coveredOutcomes}::text[], ${agreement.observationHours},
            ${agreement.requiresHistoricalAuthority}, ${agreement.definitionDigest},
            ${new Date(agreement.effectiveFrom)}::timestamptz,
            ${agreement.effectiveTo === undefined ? null : new Date(agreement.effectiveTo)}::timestamptz,
            ${agreement.publishedAt === undefined ? null : new Date(agreement.publishedAt)}::timestamptz,
            ${new Date(agreement.createdAt)}::timestamptz
          )
          ON CONFLICT ("companyId", "agreementId", "version") DO NOTHING
        `;
      } catch (error) {
        translateOverlap(error, `a published ${agreement.agreementId} version already covers this interval`);
      }
      await recordCompanyChange(context, {
        kind: 'definition_published',
        sourceId: `${agreement.agreementId}:${agreement.version}`,
        sourceVersion: agreement.definitionDigest,
        statusNew: agreement.status,
        payload: { definition: 'agreement', agreementId: agreement.agreementId, version: agreement.version },
      });
      return agreement;
    },

    async listRubricVersions(): Promise<RubricVersionSummary[]> {
      const rows = await context.tx.$queryRaw<
        {
          rubricId: string;
          version: string;
          status: string;
          effectiveFrom: Date;
          effectiveTo: Date | null;
          definitionDigest: string;
        }[]
      >`
        SELECT "rubricId", "version", "status"::text AS "status", "effectiveFrom", "effectiveTo",
               "definitionDigest"
        FROM "AnalyticsRubricVersion"
        WHERE "companyId" = ${companyId}::uuid
        ORDER BY "rubricId", "effectiveFrom" DESC
      `;
      return rows.map((row) => ({
        rubricId: row.rubricId,
        version: row.version,
        status: row.status,
        effectiveFrom: row.effectiveFrom.toISOString(),
        effectiveTo: row.effectiveTo === null ? null : row.effectiveTo.toISOString(),
        definitionDigest: row.definitionDigest,
      }));
    },

    async listTaxonomyVersions(): Promise<TaxonomyVersionSummary[]> {
      const rows = await context.tx.$queryRaw<
        {
          taxonomyId: string;
          version: string;
          status: string;
          effectiveFrom: Date;
          effectiveTo: Date | null;
          definitionDigest: string;
        }[]
      >`
        SELECT "taxonomyId", "version", "status"::text AS "status", "effectiveFrom", "effectiveTo",
               "definitionDigest"
        FROM "AnalyticsTaxonomyVersion"
        WHERE "companyId" = ${companyId}::uuid
        ORDER BY "taxonomyId", "effectiveFrom" DESC
      `;
      return rows.map((row) => ({
        taxonomyId: row.taxonomyId,
        version: row.version,
        status: row.status,
        effectiveFrom: row.effectiveFrom.toISOString(),
        effectiveTo: row.effectiveTo === null ? null : row.effectiveTo.toISOString(),
        definitionDigest: row.definitionDigest,
      }));
    },
  };
}
