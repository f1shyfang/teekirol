/**
 * Tenant-owned analytics definitions: rubrics, topic taxonomies and the billing agreement.
 *
 * A definition is immutable once published. A supervisor publishes a new version, and a
 * report names the versions it used, so the same text can be graded under a later anchor
 * set without changing an earlier result. Nothing in this file is read by the runtime that
 * answers a customer.
 *
 * Publication is validated here rather than in a database constraint, because the checks
 * are about a set of versions (non-overlapping intervals, unique criterion ids, complete
 * anchors) and each check has to produce a message a reviewer can act on.
 */
import { z } from 'zod';

import { analyticsReasonCodeSchema, criterionScoreSchema, qaCriterionReasonSchema } from './analytics.js';
import { analyticsEvidenceSourceSchema } from './analytics.js';
import { digestSchema, shortTextSchema, timestampSchema, uuidSchema, workflowSchema } from './primitives.js';

// ---------------------------------------------------------------------------
// Definition identity
// ---------------------------------------------------------------------------

/** A definition is inert until a supervisor publishes it. */
export const analyticsDefinitionStatusSchema = z.enum(['draft', 'published', 'retired']);

export type AnalyticsDefinitionStatus = z.infer<typeof analyticsDefinitionStatusSchema>;

/** Version strings are ordered lexically for display only; effective time is the selector. */
export const analyticsDefinitionVersionSchema = z.string().regex(/^[0-9]+\.[0-9]+\.[0-9]+$/);

export const analyticsLanguageSchema = z.string().regex(/^[a-z]{2}(-[A-Z]{2})?$/);

/** A stable identifier inside one tenant definition. */
export const analyticsDefinitionKeySchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{2,63}$/, 'a definition key is lower_snake_case and at most 64 characters');

/**
 * Half-open effective interval.
 *
 * An interval with no end stays open. Two published versions of the same definition in one
 * scope may not overlap, so there is never a moment with two answers in force.
 */
const effectiveIntervalShape = {
  effectiveFrom: timestampSchema,
  effectiveTo: timestampSchema.optional(),
} as const;

export const analyticsEffectiveIntervalSchema = z
  .object(effectiveIntervalShape)
  .strict()
  .superRefine((value, context) => {
    if (value.effectiveTo === undefined) return;
    if (Date.parse(value.effectiveTo) <= Date.parse(value.effectiveFrom)) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'an effective interval must end after it starts' });
    }
  });

export type AnalyticsEffectiveInterval = z.infer<typeof analyticsEffectiveIntervalSchema>;

function intervalsOverlap(left: AnalyticsEffectiveInterval, right: AnalyticsEffectiveInterval): boolean {
  const leftEnd = left.effectiveTo === undefined ? Number.POSITIVE_INFINITY : Date.parse(left.effectiveTo);
  const rightEnd = right.effectiveTo === undefined ? Number.POSITIVE_INFINITY : Date.parse(right.effectiveTo);
  return Date.parse(left.effectiveFrom) < rightEnd && Date.parse(right.effectiveFrom) < leftEnd;
}

// ---------------------------------------------------------------------------
// Rubric
// ---------------------------------------------------------------------------

/** One anchor of a criterion: what a 0, 1 or 2 means. */
export const rubricAnchorSchema = z
  .object({
    score: criterionScoreSchema,
    definition: z.string().min(1).max(500),
  })
  .strict();

export type RubricAnchor = z.infer<typeof rubricAnchorSchema>;

/** Whether a criterion applies to a subject at all, and why it may not. */
export const rubricApplicabilitySchema = z
  .object({
    /** Reason code recorded when the predicate does not hold. */
    predicateReason: analyticsReasonCodeSchema,
    workflows: z.array(workflowSchema).min(1).max(4),
    /** True when the criterion needs a business operation to be assessable. */
    requiresOperation: z.boolean(),
  })
  .strict();

export type RubricApplicability = z.infer<typeof rubricApplicabilitySchema>;

/**
 * One weighted criterion.
 *
 * Weights are positive: a zero-weight criterion would let a finding enter the evidence set
 * without affecting the total, and a negative one would invert the anchors. The three
 * anchors are all required, so "pass" and "partial" cannot be left to a scorer's taste.
 */
export const rubricCriterionSchema = z
  .object({
    criterionId: analyticsDefinitionKeySchema,
    title: shortTextSchema,
    weight: z.number().positive().max(100),
    anchors: z.array(rubricAnchorSchema).length(3),
    applicability: rubricApplicabilitySchema,
    reasonCodes: z.array(qaCriterionReasonSchema).min(1).max(10),
    evidence: z
      .object({
        required: z.boolean(),
        sources: z.array(analyticsEvidenceSourceSchema).min(1).max(10),
      })
      .strict(),
  })
  .strict()
  .superRefine((value, context) => {
    const scores = value.anchors.map((anchor) => anchor.score).sort();
    if (scores.join(',') !== '0,1,2') {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `criterion ${value.criterionId} must define exactly one anchor per score (0, 1, 2)`,
      });
    }
    const duplicated = value.anchors.filter(
      (anchor, index) => value.anchors.findIndex((other) => other.score === anchor.score) !== index,
    );
    if (duplicated.length > 0) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: `criterion ${value.criterionId} defines score ${duplicated[0].score} more than once`,
      });
    }
  });

export type RubricCriterion = z.infer<typeof rubricCriterionSchema>;

/**
 * One immutable rubric version.
 *
 * Selection is by tenant, scope and the subject's first persisted contact time, and the
 * chosen version is pinned on the result. There is no implicit fallback to another
 * company's rubric, which is why `companyId` is part of the record and not a query filter.
 */
export const rubricVersionSchema = z
  .object({
    companyId: uuidSchema,
    rubricId: analyticsDefinitionKeySchema,
    version: analyticsDefinitionVersionSchema,
    status: analyticsDefinitionStatusSchema,
    ownerActorId: uuidSchema,
    languages: z.array(analyticsLanguageSchema).min(1).max(20),
    workflows: z.array(workflowSchema).min(1).max(4),
    ...effectiveIntervalShape,
    criteria: z.array(rubricCriterionSchema).min(1).max(50),
    definitionDigest: digestSchema,
    publishedAt: timestampSchema.optional(),
    createdAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.status !== 'draft' && value.publishedAt === undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a published rubric records when it was published' });
    }
    const ids = value.criteria.map((criterion) => criterion.criterionId);
    if (new Set(ids).size !== ids.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'criterion ids must be unique inside a rubric' });
    }
    for (const criterion of value.criteria) {
      for (const workflow of criterion.applicability.workflows) {
        if (!value.workflows.includes(workflow)) {
          context.addIssue({
            code: z.ZodIssueCode.custom,
            message: `criterion ${criterion.criterionId} applies to ${workflow}, which this rubric does not cover`,
          });
        }
      }
    }
  });

export type RubricVersion = z.infer<typeof rubricVersionSchema>;

/**
 * Why a rubric may not be published.
 *
 * Empty means acceptable. The set is checked against the versions already stored for the
 * same company and rubric, so two published versions cannot both govern one instant.
 */
export function validateRubricPublication(
  candidate: RubricVersion,
  existing: readonly RubricVersion[] = [],
): string[] {
  const issues: string[] = [];
  if (candidate.status === 'published' && candidate.publishedAt === undefined) {
    issues.push('a published rubric names its publication time');
  }
  if (candidate.criteria.length === 0) {
    issues.push('a rubric needs at least one criterion');
  }
  for (const criterion of candidate.criteria) {
    if (!(criterion.weight > 0)) {
      issues.push(`criterion ${criterion.criterionId} must have a positive weight`);
    }
    const scores = new Set(criterion.anchors.map((anchor) => anchor.score));
    if (scores.size !== 3) {
      issues.push(`criterion ${criterion.criterionId} must define all three anchors`);
    }
  }
  const competing = existing.filter(
    (other) =>
      other.companyId === candidate.companyId &&
      other.rubricId === candidate.rubricId &&
      other.version !== candidate.version &&
      other.status === 'published',
  );
  if (candidate.status === 'published') {
    for (const other of competing) {
      if (intervalsOverlap(other, candidate)) {
        issues.push(
          `rubric ${candidate.rubricId} version ${other.version} is published over an overlapping interval`,
        );
      }
    }
  }
  return issues;
}

/** The rubric in force for a workflow at `at`, or null when none is published. */
export function selectRubricVersion(
  versions: readonly RubricVersion[],
  input: { companyId: string; at: string; workflow: RubricVersion['workflows'][number] },
): RubricVersion | null {
  const at = Date.parse(input.at);
  return (
    versions.find(
      (version) =>
        version.companyId === input.companyId &&
        version.status === 'published' &&
        version.workflows.includes(input.workflow) &&
        Date.parse(version.effectiveFrom) <= at &&
        (version.effectiveTo === undefined || at < Date.parse(version.effectiveTo)),
    ) ?? null
  );
}

// ---------------------------------------------------------------------------
// Topic taxonomy
// ---------------------------------------------------------------------------

/** A literal phrase label. Matching is whole-phrase on a normalised customer turn. */
export const taxonomyTopicSchema = z
  .object({
    topicId: analyticsDefinitionKeySchema,
    label: shortTextSchema,
    definition: z.string().min(1).max(500),
    examples: z.array(z.string().min(1).max(200)).max(10),
    exclusions: z.array(z.string().min(1).max(200)).max(10),
    phrases: z.array(z.string().min(1).max(200)).min(1).max(50),
  })
  .strict();

export type TaxonomyTopic = z.infer<typeof taxonomyTopicSchema>;

export const taxonomyVersionSchema = z
  .object({
    companyId: uuidSchema,
    taxonomyId: analyticsDefinitionKeySchema,
    version: analyticsDefinitionVersionSchema,
    status: analyticsDefinitionStatusSchema,
    ownerActorId: uuidSchema,
    languages: z.array(analyticsLanguageSchema).min(1).max(20),
    ...effectiveIntervalShape,
    topics: z.array(taxonomyTopicSchema).min(1).max(100),
    definitionDigest: digestSchema,
    publishedAt: timestampSchema.optional(),
    createdAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.status !== 'draft' && value.publishedAt === undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a published taxonomy records when it was published' });
    }
    const ids = value.topics.map((topic) => topic.topicId);
    if (new Set(ids).size !== ids.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'topic ids must be unique inside a taxonomy' });
    }
  });

export type TaxonomyVersion = z.infer<typeof taxonomyVersionSchema>;

/** Why a taxonomy may not be published. */
export function validateTaxonomyPublication(
  candidate: TaxonomyVersion,
  existing: readonly TaxonomyVersion[] = [],
): string[] {
  const issues: string[] = [];
  if (candidate.status === 'published' && candidate.publishedAt === undefined) {
    issues.push('a published taxonomy names its publication time');
  }
  const phraseOwners = new Map<string, string>();
  for (const topic of candidate.topics) {
    for (const phrase of topic.phrases) {
      const normalised = normalizeAnalyticsText(phrase).normalized;
      if (normalised.length === 0) {
        issues.push(`topic ${topic.topicId} has an empty phrase`);
        continue;
      }
      const owner = phraseOwners.get(normalised);
      if (owner !== undefined && owner !== topic.topicId) {
        issues.push(`phrase ${JSON.stringify(phrase)} is claimed by both ${owner} and ${topic.topicId}`);
      }
      phraseOwners.set(normalised, topic.topicId);
    }
  }
  const competing = existing.filter(
    (other) =>
      other.companyId === candidate.companyId &&
      other.taxonomyId === candidate.taxonomyId &&
      other.version !== candidate.version &&
      other.status === 'published',
  );
  if (candidate.status === 'published') {
    for (const other of competing) {
      if (intervalsOverlap(other, candidate)) {
        issues.push(
          `taxonomy ${candidate.taxonomyId} version ${other.version} is published over an overlapping interval`,
        );
      }
    }
  }
  return issues;
}

// ---------------------------------------------------------------------------
// Normalisation
// ---------------------------------------------------------------------------

export interface NormalisedText {
  /** NFKC, lowercased, whitespace collapsed. */
  readonly normalized: string;
  /** `offsets[i]` is the pre-normalisation UTF-16 index that produced `normalized[i]`. */
  readonly offsets: readonly number[];
}

const WHITESPACE = /\s/u;

/**
 * Normalise a turn for phrase matching and keep the map back to the original text.
 *
 * Each code point is normalised on its own before being lowercased, so a citation can
 * point at the exact characters of the stored message instead of at a copy of it. A run of
 * whitespace becomes one space, and every character produced by one code point keeps that
 * code point's original index.
 */
export function normalizeAnalyticsText(text: string): NormalisedText {
  const pieces: string[] = [];
  const offsets: number[] = [];
  let index = 0;
  for (const character of text) {
    const normalized = character.normalize('NFKC').toLowerCase();
    const sourceIndex = index;
    index += character.length;
    if (normalized === '') continue;
    if (WHITESPACE.test(normalized)) {
      if (pieces.length === 0 || pieces[pieces.length - 1] === ' ') continue;
      pieces.push(' ');
      offsets.push(sourceIndex);
      continue;
    }
    for (const output of normalized) {
      pieces.push(output);
      offsets.push(sourceIndex);
    }
  }
  while (pieces.length > 0 && pieces[pieces.length - 1] === ' ') {
    pieces.pop();
    offsets.pop();
  }
  return { normalized: pieces.join(''), offsets };
}

const WORD_CHARACTER = /[\p{L}\p{N}_]/u;

function isWholePhrase(haystack: string, start: number, end: number): boolean {
  const before = start === 0 ? '' : haystack[start - 1];
  const after = end >= haystack.length ? '' : haystack[end];
  return (before === '' || !WORD_CHARACTER.test(before)) && (after === '' || !WORD_CHARACTER.test(after));
}

export interface TopicPhraseMatch {
  readonly topicId: string;
  readonly phrase: string;
  /** Offsets into the original, un-normalised text. */
  readonly start: number;
  readonly end: number;
}

/**
 * Every whole-phrase match in one turn, in canonical order.
 *
 * Overlapping matches of one topic are reported once; the order is by original offset, then
 * topic id, then phrase, so a replay of the same text produces the same citations.
 */
export function matchTopicPhrases(taxonomy: TaxonomyVersion, text: string): TopicPhraseMatch[] {
  const { normalized, offsets } = normalizeAnalyticsText(text);
  if (normalized.length === 0) return [];
  const matches: TopicPhraseMatch[] = [];
  for (const topic of taxonomy.topics) {
    for (const phrase of topic.phrases) {
      const needle = normalizeAnalyticsText(phrase).normalized;
      if (needle.length === 0) continue;
      let from = 0;
      for (;;) {
        const found = normalized.indexOf(needle, from);
        if (found === -1) break;
        from = found + 1;
        if (!isWholePhrase(normalized, found, found + needle.length)) continue;
        const start = offsets[found];
        const lastIndex = found + needle.length - 1;
        const end = offsets[lastIndex] + 1;
        matches.push({ topicId: topic.topicId, phrase, start, end });
      }
    }
  }
  matches.sort((left, right) => left.start - right.start || left.topicId.localeCompare(right.topicId) || left.phrase.localeCompare(right.phrase));
  return matches;
}

export type TopicClassification =
  | { readonly kind: 'assigned'; readonly topicId: string; readonly span: { start: number; end: number } }
  | { readonly kind: 'ambiguous'; readonly topicIds: readonly string[] }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'insufficient' };

/**
 * Exactly one primary topic, or an explicit non-answer.
 *
 * A turn that matches phrases of two topics is ambiguous rather than being resolved by
 * order: the fixture slice promises a single unique match. No match is unknown; no
 * customer material at all is insufficient evidence.
 */
export function classifyTopicTurn(taxonomy: TaxonomyVersion, text: string): TopicClassification {
  if (normalizeAnalyticsText(text).normalized.length === 0) return { kind: 'insufficient' };
  const matches = matchTopicPhrases(taxonomy, text);
  if (matches.length === 0) return { kind: 'unknown' };
  const topicIds = [...new Set(matches.map((match) => match.topicId))];
  if (topicIds.length > 1) return { kind: 'ambiguous', topicIds };
  return { kind: 'assigned', topicId: topicIds[0], span: { start: matches[0].start, end: matches[0].end } };
}

// ---------------------------------------------------------------------------
// Billing agreement
// ---------------------------------------------------------------------------

/** The outcome classes the slice can verify. A class outside this list is not covered. */
export const coveredOutcomeClassSchema = z.literal('verified_booking_change');

export type CoveredOutcomeClass = z.infer<typeof coveredOutcomeClassSchema>;

/**
 * The agreement effective at ticket creation.
 *
 * It names its covered class explicitly, the observation period, and whether historical
 * authority is required. It is a fixture definition owned by the tenant, not a contract
 * extracted from an invoice.
 */
export const bookingAgreementVersionSchema = z
  .object({
    companyId: uuidSchema,
    agreementId: analyticsDefinitionKeySchema,
    version: analyticsDefinitionVersionSchema,
    status: analyticsDefinitionStatusSchema,
    ownerActorId: uuidSchema,
    coveredOutcomes: z.array(coveredOutcomeClassSchema).min(1).max(1),
    observationHours: z.number().int().min(1).max(720),
    requiresHistoricalAuthority: z.boolean(),
    ...effectiveIntervalShape,
    definitionDigest: digestSchema,
    publishedAt: timestampSchema.optional(),
    createdAt: timestampSchema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.status !== 'draft' && value.publishedAt === undefined) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'a published agreement records when it was published' });
    }
  });

export type BookingAgreementVersion = z.infer<typeof bookingAgreementVersionSchema>;

export function validateAgreementPublication(
  candidate: BookingAgreementVersion,
  existing: readonly BookingAgreementVersion[] = [],
): string[] {
  const issues: string[] = [];
  if (candidate.status === 'published' && candidate.publishedAt === undefined) {
    issues.push('a published agreement names its publication time');
  }
  if (candidate.coveredOutcomes.length === 0) {
    issues.push('an agreement covers at least one outcome class explicitly');
  }
  if (candidate.status === 'published') {
    for (const other of existing) {
      if (
        other.companyId === candidate.companyId &&
        other.agreementId === candidate.agreementId &&
        other.version !== candidate.version &&
        other.status === 'published' &&
        intervalsOverlap(other, candidate)
      ) {
        issues.push(`agreement ${candidate.agreementId} version ${other.version} is published over an overlapping interval`);
      }
    }
  }
  return issues;
}

/** The agreement in force when a ticket was created, or null when none covers it. */
export function selectAgreementVersion(
  versions: readonly BookingAgreementVersion[],
  input: { companyId: string; at: string },
): BookingAgreementVersion | null {
  const at = Date.parse(input.at);
  return (
    versions.find(
      (version) =>
        version.companyId === input.companyId &&
        version.status === 'published' &&
        Date.parse(version.effectiveFrom) <= at &&
        (version.effectiveTo === undefined || at < Date.parse(version.effectiveTo)),
    ) ?? null
  );
}

/** True when this agreement admits the class an effect belongs to. */
export function agreementCovers(agreement: BookingAgreementVersion, outcomeClass: string): boolean {
  return (agreement.coveredOutcomes as readonly string[]).includes(outcomeClass);
}

// ---------------------------------------------------------------------------
// Definition receipt
// ---------------------------------------------------------------------------

/** The exact definitions a result or report was produced with. */
export const analyticsDefinitionPinSchema = z
  .object({
    rubricId: analyticsDefinitionKeySchema.optional(),
    rubricVersion: analyticsDefinitionVersionSchema.optional(),
    rubricDigest: digestSchema.optional(),
    taxonomyId: analyticsDefinitionKeySchema.optional(),
    taxonomyVersion: analyticsDefinitionVersionSchema.optional(),
    taxonomyDigest: digestSchema.optional(),
    agreementId: analyticsDefinitionKeySchema.optional(),
    agreementVersion: analyticsDefinitionVersionSchema.optional(),
    agreementDigest: digestSchema.optional(),
  })
  .strict();

export type AnalyticsDefinitionPin = z.infer<typeof analyticsDefinitionPinSchema>;

/** A stable key for a pinned definition set, used to detect a mixed-version report. */
export function definitionPinKey(pin: AnalyticsDefinitionPin): string {
  return [
    pin.rubricId ?? '-',
    pin.rubricVersion ?? '-',
    pin.taxonomyId ?? '-',
    pin.taxonomyVersion ?? '-',
    pin.agreementId ?? '-',
    pin.agreementVersion ?? '-',
  ].join(':');
}
