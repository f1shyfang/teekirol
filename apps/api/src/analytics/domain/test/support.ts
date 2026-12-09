/**
 * Shared fixture facts for the domain reducers' tests.
 *
 * Every builder runs through the real shared schema, so a test cannot pass with a record
 * the production validator would reject. Nothing here stands in for a reducer's answer:
 * the builders produce input facts only.
 */
import {
  bookingAgreementVersionSchema,
  parametersDigest,
  replyBasisSchema,
  resolutionHoldSchema,
  rubricVersionSchema,
  taxonomyVersionSchema,
  type AnalyticsEvidencePointer,
  type AnalyticsWindow,
  type BookingAgreementVersion,
  type ReplyBasis,
  type ResolutionHold,
  type RubricCriterion,
  type RubricVersion,
  type TaxonomyVersion,
} from '@teekirol/shared-types';

export const COMPANY = '11111111-1111-4111-8111-111111111111';
export const OTHER_COMPANY = '22222222-2222-4222-8222-222222222222';
export const CASE = '33333333-3333-4333-8333-333333333333';
export const OTHER_CASE = '44444444-4444-4444-8444-444444444444';
export const MESSAGE = '55555555-5555-4555-8555-555555555555';
export const OTHER_MESSAGE = '66666666-6666-4666-8666-666666666666';
export const OPERATION = '77777777-7777-4777-8777-777777777777';
export const PROPOSAL = '88888888-8888-4888-8888-888888888888';
export const OWNER = '99999999-9999-4999-8999-999999999999';
export const REVIEWER = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
export const CONFIRMATION = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
export const DISPATCH_AUTHORIZATION = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
export const HOLD = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
export const THREAD = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
export const OFFER = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
export const RECEIPT = 'receipt:offer-1:1';

export const DIGEST = parametersDigest({ caseId: CASE, offer: OFFER });

export const SUBJECT = { kind: 'case' as const, companyId: COMPANY, caseId: CASE };

export const JANUARY_PRIOR: AnalyticsWindow = {
  from: '2026-01-05T00:00:00.000Z',
  to: '2026-01-12T00:00:00.000Z',
};

export const JANUARY_CURRENT: AnalyticsWindow = {
  from: '2026-01-12T00:00:00.000Z',
  to: '2026-01-19T00:00:00.000Z',
};

export function criterion(input: {
  readonly criterionId: string;
  readonly weight: number;
  readonly reasonCodes: readonly string[];
  readonly sources: readonly string[];
  readonly requiresOperation: boolean;
}): RubricCriterion {
  return {
    criterionId: input.criterionId,
    title: `${input.criterionId} anchor`,
    weight: input.weight,
    anchors: [
      { score: 0, definition: 'the claim contradicts what the producer had observed' },
      { score: 1, definition: 'part of the expected detail is present' },
      { score: 2, definition: 'the reply matches the evidence it was issued on' },
    ],
    applicability: {
      predicateReason: 'predicate_not_met',
      workflows: ['update_booking'],
      requiresOperation: input.requiresOperation,
    },
    reasonCodes: [...input.reasonCodes] as RubricCriterion['reasonCodes'],
    evidence: { required: true, sources: [...input.sources] as RubricCriterion['evidence']['sources'] },
  } as RubricCriterion;
}

export function rubric(overrides: Partial<RubricVersion> = {}): RubricVersion {
  const criteria = overrides.criteria ?? [
    criterion({
      criterionId: 'outcome_accuracy',
      weight: 2,
      reasonCodes: [
        'claim_matches_observed_reference',
        'detail_omitted',
        'claim_reference_mismatch',
        'premature_success',
        'pending_update_grounded',
        'expected_proof_missing',
        'turn_ordering_unprovable',
      ],
      sources: ['case_message', 'reply_basis', 'operation'],
      requiresOperation: true,
    }),
    criterion({
      criterionId: 'next_step_clarity',
      weight: 1,
      reasonCodes: [
        'next_step_complete',
        'next_step_partial',
        'next_step_missing',
        'next_step_not_required',
        'voice_span_withheld',
        'turn_ordering_unprovable',
      ],
      sources: ['case_message'],
      requiresOperation: false,
    }),
  ];
  return rubricVersionSchema.parse({
    companyId: COMPANY,
    rubricId: 'booking_quality',
    version: '1.0.0',
    status: 'published',
    ownerActorId: OWNER,
    languages: ['en'],
    workflows: ['update_booking'],
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    criteria,
    definitionDigest: parametersDigest({ rubric: 'booking_quality', version: '1.0.0' }),
    publishedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });
}

export function taxonomy(overrides: Partial<TaxonomyVersion> = {}): TaxonomyVersion {
  return taxonomyVersionSchema.parse({
    companyId: COMPANY,
    taxonomyId: 'support_topics',
    version: '1.0.0',
    status: 'published',
    ownerActorId: OWNER,
    languages: ['en'],
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    topics: [
      {
        topicId: 'move_fee_question',
        label: 'Move fee question',
        definition: 'the customer asks what it costs to move the booking',
        examples: ['how much to move'],
        exclusions: ['refund timing'],
        phrases: ['how much to move', 'what is the change fee', 'move fee'],
      },
      {
        topicId: 'booking_availability',
        label: 'Availability question',
        definition: 'the customer asks which times are open',
        examples: ['which times are open'],
        exclusions: [],
        phrases: ['which times are open'],
      },
    ],
    definitionDigest: parametersDigest({ taxonomy: 'support_topics', version: '1.0.0' }),
    publishedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });
}

export function agreement(overrides: Partial<BookingAgreementVersion> = {}): BookingAgreementVersion {
  return bookingAgreementVersionSchema.parse({
    companyId: COMPANY,
    agreementId: 'booking_change_entitlement',
    version: '1.0.0',
    status: 'published',
    ownerActorId: OWNER,
    coveredOutcomes: ['verified_booking_change'],
    observationHours: 72,
    requiresHistoricalAuthority: true,
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    definitionDigest: parametersDigest({ agreement: 'booking_change_entitlement', version: '1.0.0' }),
    publishedAt: '2026-01-01T00:00:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  });
}

export function basis(overrides: Partial<ReplyBasis> = {}): ReplyBasis {
  return replyBasisSchema.parse({
    companyId: COMPANY,
    caseId: CASE,
    replyMessageId: MESSAGE,
    claimKind: 'action_confirmed',
    operationId: OPERATION,
    operationKey: 'op:booking:1',
    observedAttemptNumber: 1,
    observedStatus: 'confirmed',
    observedReference: 'BK-1001',
    observedRequiresReconciliation: false,
    observedParametersDigest: DIGEST,
    claimDigest: DIGEST,
    observedAt: '2026-01-12T09:00:00.000Z',
    recordedAt: '2026-01-12T09:00:05.000Z',
    sourceGeneration: 1,
    ...overrides,
  });
}

export function hold(overrides: Partial<ResolutionHold> = {}): ResolutionHold {
  return resolutionHoldSchema.parse({
    companyId: COMPANY,
    holdId: HOLD,
    caseId: CASE,
    messageId: OTHER_MESSAGE,
    canonicalMessageId: OTHER_MESSAGE,
    deliveryId: 'delivery:1',
    deliveryAuthenticated: true,
    state: 'open',
    openedAt: '2026-01-19T09:00:00.000Z',
    dispositionRevision: 0,
    sourceGeneration: 1,
    ...overrides,
  });
}

/** A stored message citation, bounded to a span of one turn. */
export function messagePointer(messageId: string, span = { start: 0, end: 12 }): AnalyticsEvidencePointer {
  return {
    source: 'case_message' as const,
    sourceId: messageId,
    sourceVersion: '2026-01-12T09:00:00.000Z',
    caseId: CASE,
    messageId,
    span: { start: span.start, end: span.end, unit: 'utf16' as const },
  };
}

/** A stored reply-basis row citation. */
export function basisPointer(messageId: string): AnalyticsEvidencePointer {
  return {
    source: 'reply_basis' as const,
    sourceId: `basis:${messageId}`,
    sourceVersion: '1',
    caseId: CASE,
    structured: { claimKind: 'action_confirmed', observedStatus: 'confirmed' },
  };
}

/** A stored operation revision citation. */
export function operationPointer(): AnalyticsEvidencePointer {
  return {
    source: 'operation' as const,
    sourceId: OPERATION,
    sourceVersion: '2',
    caseId: CASE,
    structured: { status: 'confirmed', attemptNumber: 1 },
  };
}

/** A calendar-checked seven-day window ending seven days after `from`. */
export function windowFrom(from: string): AnalyticsWindow {
  const start = Date.parse(from);
  return { from: new Date(start).toISOString(), to: new Date(start + 7 * 24 * 60 * 60 * 1000).toISOString() };
}

export const iso = (at: string): string => new Date(Date.parse(at)).toISOString();
