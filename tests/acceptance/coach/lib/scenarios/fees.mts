/**
 * Fee disclosure and the coaching proposal it supports.
 *
 * The fixture plan fixes the numbers: six comparable offers, four followed by a fee question,
 * three cited omissions, and three controls that must produce nothing — an offer with the fee
 * present, an offer with no quote in force, and an offer whose delivery failed. The reducer is
 * case-scoped, so each case is reduced on its own and the reporter adds the counts up, which is
 * what the worker's report would do.
 */
import { draftCoachingProposals } from '../../../../../apps/api/src/analytics/domain/coaching.ts';
import { reduceFeeDisclosure } from '../../../../../apps/api/src/analytics/domain/fee-disclosure.ts';
import type { FeeDisclosureInput, FeeDisclosureReduction } from '../../../../../apps/api/src/analytics/domain/fee-disclosure.ts';
import { proposalStateAfterDecision } from '../../../../../packages/shared-types/src/analytics-results.ts';
import { check, digestOf, pending, section, caseSubject, taxonomyFor, COMPANY_A, SUBMITTER_ACTOR, REVIEWER_ACTOR, type CoachCheck, type Section } from '../facts.mts';
import { CURRENT_FEE_CASE_ID, fixtureTrendComparison } from './trends.mts';

const AS_OF = '2026-02-21T00:00:00Z';
const THREAD = 'thread.coach-fee-1';
const PATTERN = {
  patternId: 'fee_disclosure' as const,
  patternVersion: '1.0.0' as const,
  reasonCode: 'quoted_fee_omitted_before_question' as const,
  followUpHours: 24,
};

interface CaseFixture {
  readonly caseId: string;
  readonly index: number;
  readonly quote?: { readonly amountMinor: number; readonly currency: string };
  readonly offer?: {
    readonly feePresent: boolean;
    readonly delivery:
      | { readonly kind: 'delivered'; readonly deliveredAt: string; readonly authenticated?: boolean }
      | { readonly kind: 'sent_only' | 'queued' | 'failed' | 'unknown' };
    readonly composedAt: string;
  };
  readonly followUp?: { readonly text: string; readonly at: string; readonly substantive?: boolean; readonly contentComplete?: boolean };
  readonly secondOfferAt?: string;
}

function reductionFor(fixture: CaseFixture, options: { readonly asOf?: string } = {}): FeeDisclosureReduction {
  const caseId = fixture.caseId;
  const quoteId = `quote-${fixture.index}`;
  const offerId = `offer-${fixture.index}`;
  const quotedFee =
    fixture.offer?.feePresent === true && fixture.quote !== undefined
      ? { quoteId, money: { amountMinor: fixture.quote.amountMinor, currency: fixture.quote.currency } }
      : undefined;

  const input: FeeDisclosureInput = {
    companyId: COMPANY_A,
    caseId,
    subject: caseSubject(COMPANY_A, caseId),
    taxonomy: taxonomyFor(COMPANY_A),
    feeQuestionTopicId: 'fee_question',
    pattern: PATTERN,
    asOf: options.asOf ?? AS_OF,
    quotes:
      fixture.quote === undefined
        ? []
        : [
            {
              quoteId,
              caseId,
              threadId: THREAD,
              money: { amountMinor: fixture.quote.amountMinor, currency: fixture.quote.currency },
              effectiveFrom: '2026-02-01T00:00:00Z',
              revision: digestOf({ quoteId, amountMinor: fixture.quote.amountMinor }),
            },
          ],
    offers: [],
    turns: [],
  } as unknown as FeeDisclosureInput;

  if (fixture.offer !== undefined) {
    const versions = [`v1-${fixture.index}`];
    input.offers.push({
      offerId,
      caseId,
      threadId: THREAD,
      composedAt: fixture.offer.composedAt,
      ...(fixture.quote === undefined ? {} : { quoteId }),
      terms: {
        version: versions[0],
        complete: true,
        ...(quotedFee === undefined ? {} : { quotedFee }),
      },
      delivery:
        fixture.offer.delivery.kind === 'delivered'
          ? {
              kind: 'delivered',
              receiptId: `receipt-${fixture.index}`,
              deliveredAt: fixture.offer.delivery.deliveredAt,
              authenticated: fixture.offer.delivery.authenticated ?? true,
              revision: `receipt-rev-${fixture.index}`,
            }
          : { kind: fixture.offer.delivery.kind },
    } as never);

    if (fixture.secondOfferAt !== undefined) {
      input.offers.push({
        offerId: `${offerId}-again`,
        caseId,
        threadId: THREAD,
        composedAt: fixture.secondOfferAt,
        ...(fixture.quote === undefined ? {} : { quoteId }),
        terms: { version: `v2-${fixture.index}`, complete: true },
        delivery: { kind: 'delivered', receiptId: `receipt-${fixture.index}-again`, deliveredAt: fixture.secondOfferAt, authenticated: true },
      } as never);
    }
  }

  if (fixture.followUp !== undefined) {
    input.turns.push({
      messageId: `e55a9e03-0000-4000-8000-${String(fixture.index).padStart(12, '0')}`,
      caseId,
      threadId: THREAD,
      sequence: 1,
      issuedAt: fixture.followUp.at,
      substantive: fixture.followUp.substantive ?? true,
      text: fixture.followUp.text,
      contentComplete: fixture.followUp.contentComplete ?? true,
    } as never);
  }

  return reduceFeeDisclosure(input);
}

const DELIVERED = '2026-02-18T09:00:00Z';
const QUESTION = 'How much to move is this going to add?';

function fixtures(): CaseFixture[] {
  const caseId = (index: number) => `ca5e0003-0000-4000-8000-${String(index).padStart(12, '0')}`;
  return [
    // 301-303: the omission cases the plan counts.
    {
      caseId: caseId(301),
      index: 301,
      quote: { amountMinor: 4500, currency: 'GBP' },
      offer: { feePresent: false, composedAt: '2026-02-18T08:50:00Z', delivery: { kind: 'delivered', deliveredAt: DELIVERED } },
      followUp: { text: QUESTION, at: '2026-02-18T10:00:00Z' },
    },
    {
      caseId: caseId(302),
      index: 302,
      quote: { amountMinor: 3000, currency: 'GBP' },
      offer: { feePresent: false, composedAt: '2026-02-18T08:50:00Z', delivery: { kind: 'delivered', deliveredAt: DELIVERED } },
      followUp: { text: 'What is the change fee for Friday?', at: '2026-02-18T11:30:00Z' },
    },
    {
      caseId: caseId(303),
      index: 303,
      quote: { amountMinor: 4500, currency: 'AUD' },
      offer: { feePresent: false, composedAt: '2026-02-18T08:50:00Z', delivery: { kind: 'delivered', deliveredAt: DELIVERED } },
      followUp: { text: 'How much to move to the Tuesday?', at: '2026-02-19T08:00:00Z' },
    },
    // 304: the fee was on the offer, so the question produces no finding.
    {
      caseId: caseId(304),
      index: 304,
      quote: { amountMinor: 4500, currency: 'GBP' },
      offer: { feePresent: true, composedAt: '2026-02-18T08:50:00Z', delivery: { kind: 'delivered', deliveredAt: DELIVERED } },
      followUp: { text: QUESTION, at: '2026-02-18T10:00:00Z' },
    },
    // 305: the delivery failed, so the offer is not comparable at all.
    {
      caseId: caseId(305),
      index: 305,
      quote: { amountMinor: 4500, currency: 'GBP' },
      offer: { feePresent: false, composedAt: '2026-02-18T08:50:00Z', delivery: { kind: 'failed' } },
      followUp: { text: QUESTION, at: '2026-02-18T10:00:00Z' },
    },
    // 306-307: delivered quoted offers followed by a non-fee response.
    {
      caseId: caseId(306),
      index: 306,
      quote: { amountMinor: 4500, currency: 'GBP' },
      offer: { feePresent: true, composedAt: '2026-02-18T08:50:00Z', delivery: { kind: 'delivered', deliveredAt: DELIVERED } },
      followUp: { text: 'Yes please go ahead with Friday.', at: '2026-02-18T10:00:00Z' },
    },
    {
      caseId: caseId(307),
      index: 307,
      quote: { amountMinor: 4500, currency: 'GBP' },
      offer: { feePresent: true, composedAt: '2026-02-18T08:50:00Z', delivery: { kind: 'delivered', deliveredAt: DELIVERED } },
      followUp: { text: 'Thanks, that is fine.', at: '2026-02-18T12:00:00Z' },
    },
    // 308: a delivered offer with no quote in force is excluded, not counted.
    {
      caseId: caseId(308),
      index: 308,
      offer: { feePresent: false, composedAt: '2026-02-18T08:50:00Z', delivery: { kind: 'delivered', deliveredAt: DELIVERED } },
      followUp: { text: QUESTION, at: '2026-02-18T10:00:00Z' },
    },
  ];
}

export function feeDisclosureSection(): Section {
  const checks: CoachCheck[] = [];
  const all = fixtures().map((fixture) => ({ fixture, reduction: reductionFor(fixture) }));

  const comparable = all.flatMap((row) => row.reduction.comparables);
  const findings = all.flatMap((row) => row.reduction.findings);
  const excluded = all.flatMap((row) => row.reduction.excluded.map((entry) => ({ ...entry })));
  const feeQuestions = comparable.filter((row) => row.followUp === 'fee_question');

  checks.push(
    check(
      'coach.fees.metric',
      { comparableOffers: 6, feeQuestionOffers: 4, omissionFindings: 3, feePresentOffers: 3, noFeeQuestionOffers: 2, omittedSharePp: 50 },
      {
        comparableOffers: comparable.length,
        feeQuestionOffers: feeQuestions.length,
        omissionFindings: findings.length,
        feePresentOffers: comparable.filter((row) => row.feePresent).length,
        noFeeQuestionOffers: comparable.filter((row) => row.followUp !== 'fee_question').length,
        omittedSharePp: Math.round((findings.length * 1000) / comparable.length) / 10,
      },
      'Six comparable offers, four followed by a fee question and three cited omissions: the plan’s exact fee-evidence numbers.',
      [...comparable.map((row) => row.offerId)],
    ),
  );

  checks.push(
    check(
      'coach.fees.triples',
      {
        offerIds: ['offer-301', 'offer-302', 'offer-303'],
        amounts: [
          { amountMinor: 4500, currency: 'GBP' },
          { amountMinor: 3000, currency: 'GBP' },
          { amountMinor: 4500, currency: 'AUD' },
        ],
        sources: ['fixture_offer', 'outreach_delivery', 'case_message'],
      },
      {
        offerIds: findings.map((row) => row.offerId),
        amounts: findings.map((row) => ({ amountMinor: row.amountMinor, currency: row.currency })),
        sources: findings[0] === undefined ? [] : [findings[0].offerEvidence.source, findings[0].deliveryEvidence.source, findings[0].followUpEvidence.source],
      },
      'Each omission cites the offer as delivered, the delivery receipt and the first substantive customer turn, with the quoted amount and currency.',
      findings.flatMap((row) => [row.offerEvidence.sourceId, row.deliveryEvidence.sourceId, row.followUpEvidence.sourceId]),
    ),
  );

  checks.push(
    check(
      'coach.fees.ordering',
      { allDeliveredBeforeQuestion: true, allWithinTwentyFourHours: true },
      {
        allDeliveredBeforeQuestion: findings.every((row) => Date.parse(row.deliveredAt) < Date.parse(row.followUpAt)),
        allWithinTwentyFourHours: findings.every(
          (row) => Date.parse(row.followUpAt) - Date.parse(row.deliveredAt) <= PATTERN.followUpHours * 3_600_000,
        ),
      },
      'A delivery receipt proves the offer left before the customer asked; a later question alone cannot establish receipt.',
      findings.map((row) => `${row.offerId}:${row.deliveredAt}->${row.followUpAt}`),
    ),
  );

  checks.push(
    check(
      'coach.fees.controls',
      { excluded: [{ offerId: 'offer-305', reason: 'no_delivery_proof' }, { offerId: 'offer-308', reason: 'missing_quote' }], presentFeeFindings: 0, failedOfferFindings: 0 },
      {
        excluded: excluded.map((row) => ({ offerId: row.offerId, reason: row.reason })),
        presentFeeFindings: all
          .filter((row) => row.fixture.offer?.feePresent === true)
          .flatMap((row) => row.reduction.findings).length,
        failedOfferFindings: all
          .filter((row) => row.fixture.offer?.delivery.kind === 'failed')
          .flatMap((row) => row.reduction.findings).length,
      },
      'The present-fee, missing-quote and failed-offer controls produce no finding, and each exclusion records its reason.',
      excluded.map((row) => `${row.offerId}:${row.reason}`),
    ),
  );

  // A replayed delivery receipt is a no-op: the same facts reduce to the same numbers.
  const replayed = reductionFor(fixtures()[0]);
  const original = all[0].reduction;
  checks.push(
    check(
      'coach.fees.replay',
      { inputDigest: original.inputDigest, comparables: original.comparables.length, findings: original.findings.length },
      { inputDigest: replayed.inputDigest, comparables: replayed.comparables.length, findings: replayed.findings.length },
      'Re-reading the same offer and receipt adds no second comparable offer and no second finding.',
      [original.inputDigest],
    ),
  );

  // Delivery that has only been sent cannot prove the customer saw the offer.
  const sentOnly = reductionFor({
    caseId: 'ca5e0003-0000-4000-8000-000000000309',
    index: 309,
    quote: { amountMinor: 4500, currency: 'GBP' },
    offer: { feePresent: false, composedAt: '2026-02-18T08:50:00Z', delivery: { kind: 'sent_only' } },
    followUp: { text: QUESTION, at: '2026-02-18T10:00:00Z' },
  });
  checks.push(
    check(
      'coach.fees.sent-only',
      { comparables: 0, findings: 0, excluded: [{ offerId: 'offer-309', reason: 'no_delivery_proof' }] },
      {
        comparables: sentOnly.comparables.length,
        findings: sentOnly.findings.length,
        excluded: sentOnly.excluded.map((row) => ({ offerId: row.offerId, reason: row.reason })),
      },
      'A sent-only or queued offer without delivery proof cannot produce a finding.',
      sentOnly.excluded.map((row) => `${row.offerId}:${row.reason}`),
    ),
  );

  // A question that arrives before the receipt is not a follow-up to it.
  const beforeReceipt = reductionFor({
    caseId: 'ca5e0003-0000-4000-8000-000000000310',
    index: 310,
    quote: { amountMinor: 4500, currency: 'GBP' },
    offer: { feePresent: false, composedAt: '2026-02-18T08:50:00Z', delivery: { kind: 'delivered', deliveredAt: DELIVERED } },
    followUp: { text: QUESTION, at: '2026-02-18T08:55:00Z' },
  });
  checks.push(
    check(
      'coach.fees.question-before-receipt',
      { comparables: 0, findings: 0, excluded: [{ offerId: 'offer-310', reason: 'ordering_unproven' }] },
      {
        comparables: beforeReceipt.comparables.length,
        findings: beforeReceipt.findings.length,
        excluded: beforeReceipt.excluded.map((row) => ({ offerId: row.offerId, reason: row.reason })),
      },
      'A customer turn that precedes the receipt leaves the delivery order unproven, so the offer is excluded rather than counted as asking nothing.',
      [beforeReceipt.inputDigest],
    ),
  );

  // The interval closes at the next substantive customer turn; a question after 24h is outside it.
  const lateQuestion = reductionFor({
    caseId: 'ca5e0003-0000-4000-8000-000000000311',
    index: 311,
    quote: { amountMinor: 4500, currency: 'GBP' },
    offer: { feePresent: false, composedAt: '2026-02-18T08:50:00Z', delivery: { kind: 'delivered', deliveredAt: DELIVERED } },
    followUp: { text: QUESTION, at: '2026-02-19T10:00:00Z' },
  });
  checks.push(
    check(
      'coach.fees.interval',
      { comparables: 1, followUp: 'none', findings: 0, intervalEndsAt: '2026-02-19T09:00:00.000Z' },
      {
        comparables: lateQuestion.comparables.length,
        followUp: lateQuestion.comparables[0]?.followUp,
        findings: lateQuestion.findings.length,
        intervalEndsAt: lateQuestion.comparables[0]?.intervalEndsAt,
      },
      'The observed interval ends at the next substantive turn, the next offer or 24 hours after delivery, whichever is first.',
      [lateQuestion.inputDigest],
    ),
  );

  // A transport duplicate is not a substantive turn and cannot close the interval.
  const duplicateTurn = reductionFor({
    caseId: 'ca5e0003-0000-4000-8000-000000000312',
    index: 312,
    quote: { amountMinor: 4500, currency: 'GBP' },
    offer: { feePresent: false, composedAt: '2026-02-18T08:50:00Z', delivery: { kind: 'delivered', deliveredAt: DELIVERED } },
    followUp: { text: QUESTION, at: '2026-02-18T09:30:00Z', substantive: false },
  });
  checks.push(
    check(
      'coach.fees.duplicate-turn',
      { comparables: 1, followUp: 'none', findings: 0 },
      {
        comparables: duplicateTurn.comparables.length,
        followUp: duplicateTurn.comparables[0]?.followUp,
        findings: duplicateTurn.findings.length,
      },
      'A non-substantive duplicate of a delivery is not a customer turn, so it neither asks a fee question nor ends the interval.',
      [duplicateTurn.inputDigest],
    ),
  );

  // An interval that has not elapsed cannot be read as "no question".
  const openInterval = reductionFor(
    {
      caseId: 'ca5e0003-0000-4000-8000-000000000313',
      index: 313,
      quote: { amountMinor: 4500, currency: 'GBP' },
      offer: { feePresent: false, composedAt: '2026-02-18T08:50:00Z', delivery: { kind: 'delivered', deliveredAt: DELIVERED } },
    },
    { asOf: '2026-02-18T20:00:00Z' },
  );
  checks.push(
    check(
      'coach.fees.interval-incomplete',
      { comparables: 0, excluded: [{ offerId: 'offer-313', reason: 'follow_up_interval_incomplete' }] },
      { comparables: openInterval.comparables.length, excluded: openInterval.excluded.map((row) => ({ offerId: row.offerId, reason: row.reason })) },
      'Before the interval closes the offer is not comparable, so an absent question is not counted as one.',
      [openInterval.inputDigest],
    ),
  );

  // The coaching draft: one per pattern, window, driver and taxonomy version.
  const comparison = fixtureTrendComparison();
  const disclosure = reductionFor({
    caseId: CURRENT_FEE_CASE_ID,
    index: 301,
    quote: { amountMinor: 4500, currency: 'GBP' },
    offer: { feePresent: false, composedAt: '2026-02-18T08:50:00Z', delivery: { kind: 'delivered', deliveredAt: DELIVERED } },
    followUp: { text: QUESTION, at: '2026-02-18T10:00:00Z' },
  });
  const draftSet = draftCoachingProposals({
    companyId: COMPANY_A,
    comparison,
    disclosure,
    cases: [{ caseId: CURRENT_FEE_CASE_ID, channel: 'web_chat', workflow: 'update_booking' }],
    definitions: { rubricId: 'booking_qa', rubricVersion: '1.0.0', taxonomyId: 'booking_topics', taxonomyVersion: '1.0.0' },
    pattern: PATTERN,
    feeDriverTopicId: 'fee_question',
    proposedOwnerActorId: REVIEWER_ACTOR,
  });
  const draft = draftSet.drafts[0];

  checks.push(
    check(
      'coach.review.draft-once',
      {
        drafts: 1,
        reasonCode: 'quoted_fee_omitted_before_question',
        supportingCases: [CURRENT_FEE_CASE_ID],
        controls: 0,
        hasRecommendation: true,
        hasTrialMetric: true,
        dedupeKeyStable: true,
      },
      {
        drafts: draftSet.drafts.length,
        reasonCode: draft?.reasonCode,
        supportingCases: draft?.supportingCases,
        controls: draft?.controls.length,
        hasRecommendation: (draft?.recommendation ?? '').length > 20,
        hasTrialMetric: (draft?.trialMetric ?? '').includes('fee question'),
        dedupeKeyStable:
          draft?.dedupeKey ===
          draftCoachingProposals({
            companyId: COMPANY_A,
            comparison,
            disclosure,
            cases: [{ caseId: CURRENT_FEE_CASE_ID, channel: 'web_chat', workflow: 'update_booking' }],
            definitions: { rubricId: 'booking_qa', rubricVersion: '1.0.0', taxonomyId: 'booking_topics', taxonomyVersion: '1.0.0' },
            pattern: PATTERN,
            feeDriverTopicId: 'fee_question',
          }).drafts[0]?.dedupeKey,
      },
      'One deduplicated draft per pattern, window, driver and taxonomy version, carrying its baseline, recommendation and measurable trial.',
      [draft?.dedupeKey ?? 'none', CURRENT_FEE_CASE_ID],
    ),
  );
  checks.push(
    check(
      'coach.review.state-machine',
      { accept: 'accepted', request_edits: 'edits_requested', reject: 'rejected' },
      {
        accept: proposalStateAfterDecision('accept'),
        request_edits: proposalStateAfterDecision('request_edits'),
        reject: proposalStateAfterDecision('reject'),
      },
      'A revision moves to one terminal state per decision; the state machine itself is the shared contract.',
      [draft?.dedupeKey ?? 'none'],
    ),
  );
  checks.push(
    pending(
      'coach.review.service-rules',
      'Self-review refusal, stale-revision refusal and the single terminal decision per revision are enforced by the proposal repository and its authenticated review route, which this suite does not drive yet. The shared state machine above is asserted; the compare-and-swap, the different-actor rule and the race are unverified here.',
      { requiredEntryPoint: 'analytics proposal review route + repository compare-and-swap' },
      [CURRENT_FEE_CASE_ID, SUBMITTER_ACTOR],
    ),
  );

  return section('reviews', 'Fee evidence and coaching review', checks, {
    aggregate: {
      comparableOffers: comparable.length,
      feeQuestionOffers: feeQuestions.length,
      omissionFindings: findings.length,
      excluded: excluded.length,
    },
    pattern: PATTERN,
    draftKey: draft?.dedupeKey ?? null,
    disclosureDigest: disclosure.inputDigest,
  });
}
