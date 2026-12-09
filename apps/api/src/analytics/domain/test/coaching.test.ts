import assert from 'node:assert/strict';
import test from 'node:test';

import {
  coachingProposalRevisionSchema,
  parametersDigest,
  type AnalyticsWindow,
  type FeeDisclosurePattern,
  type Money,
} from '@teekirol/shared-types';

import { draftCoachingProposals } from '../coaching.js';
import { reduceFeeDisclosure, type FeeOfferFact } from '../fee-disclosure.js';
import { compareTopicWindows, type TrendTicketFacts, type TrendWindowFacts } from '../trends.js';
import {
  COMPANY,
  JANUARY_CURRENT,
  JANUARY_PRIOR,
  OTHER_MESSAGE,
  PROPOSAL,
  taxonomy,
  THREAD,
} from './support.js';

/**
 * Coach drafts exist only for a ready comparison, a flagged driver and a proven triple.
 * The controls the disclosure excluded travel with the draft so a reviewer can check them.
 */

const TAXONOMY = {
  taxonomyId: 'support_topics',
  version: '1.0.0',
  digest: parametersDigest({ taxonomy: 'support_topics', version: '1.0.0' }),
};
const WATERMARK = '2026-01-19T06:00:00.000Z';
const CLOCK = '2026-01-19T09:00:00.000Z';
const MONEY: Money = { amountMinor: 2500, currency: 'GBP' };
const PATTERN: FeeDisclosurePattern = {
  patternId: 'fee_disclosure',
  patternVersion: '1.0.0',
  reasonCode: 'quoted_fee_omitted_before_question',
  followUpHours: 24,
};

function caseId(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

type TicketKind = 'move_fee_question' | 'booking_availability' | 'pending';

function ticket(index: number, window: AnalyticsWindow, kind: TicketKind): TrendTicketFacts {
  const createdAt = new Date(Date.parse(window.from) + index * 60 * 60 * 1000).toISOString();
  if (kind === 'pending') return { caseId: caseId(index), createdAt, primaryChannel: 'web_chat', work: 'pending' };
  return {
    caseId: caseId(index),
    createdAt,
    primaryChannel: index % 2 === 0 ? 'web_chat' : 'email',
    work: 'terminal',
    assignment: { state: 'assigned', topicId: kind, ...TAXONOMY },
  };
}

function windowFacts(window: AnalyticsWindow, kinds: readonly TicketKind[]): TrendWindowFacts {
  return {
    window,
    mapping: TAXONOMY,
    reconciledAtWatermark: WATERMARK,
    inventoryReconciled: true,
    scanned: 'complete',
    tickets: kinds.map((kind, index) => ticket(index, window, kind)),
  };
}

const PRIOR: TicketKind[] = [
  'move_fee_question',
  'booking_availability',
  'booking_availability',
  'booking_availability',
  'booking_availability',
  'booking_availability',
  'booking_availability',
  'booking_availability',
  'booking_availability',
  'booking_availability',
];

const CURRENT: TicketKind[] = [
  'move_fee_question',
  'move_fee_question',
  'move_fee_question',
  'move_fee_question',
  'move_fee_question',
  'booking_availability',
  'booking_availability',
  'booking_availability',
  'booking_availability',
  'booking_availability',
];

function comparison(currentKinds: readonly TicketKind[] = CURRENT) {
  return compareTopicWindows({
    companyId: COMPANY,
    filtersKey: 'all-channels/update_booking',
    watermark: WATERMARK,
    clock: CLOCK,
    prior: windowFacts(JANUARY_PRIOR, PRIOR),
    current: windowFacts(JANUARY_CURRENT, currentKinds),
  });
}

function disclosure(caseIdValue: string, mode: 'omitted' | 'fee_present' | 'no_question' = 'omitted') {
  const offer: FeeOfferFact = {
    offerId: 'offer:1',
    caseId: caseIdValue,
    threadId: THREAD,
    composedAt: '2026-01-12T09:00:00.000Z',
    quoteId: 'quote:1',
    terms: {
      version: 'v1',
      complete: true,
      ...(mode === 'fee_present' ? { quotedFee: { quoteId: 'quote:1', money: MONEY } } : {}),
    },
    delivery: {
      kind: 'delivered',
      receiptId: 'receipt:1',
      deliveredAt: '2026-01-12T09:05:00.000Z',
      authenticated: true,
    },
  };
  return reduceFeeDisclosure({
    companyId: COMPANY,
    caseId: caseIdValue,
    subject: { kind: 'case', companyId: COMPANY, caseId: caseIdValue },
    taxonomy: taxonomy(),
    feeQuestionTopicId: 'move_fee_question',
    pattern: PATTERN,
    quotes: [
      {
        quoteId: 'quote:1',
        caseId: caseIdValue,
        threadId: THREAD,
        money: MONEY,
        effectiveFrom: '2026-01-12T08:00:00.000Z',
        revision: 'q1',
      },
    ],
    offers: [offer],
    turns: [
      {
        messageId: OTHER_MESSAGE,
        caseId: caseIdValue,
        threadId: THREAD,
        sequence: 1,
        issuedAt: '2026-01-12T09:30:00.000Z',
        substantive: true,
        text: mode === 'no_question' ? 'thanks, that works' : 'how much to move my booking?',
        contentComplete: true,
      },
    ],
    asOf: '2026-01-19T09:00:00.000Z',
  });
}

function draft(
  overrides: {
    readonly comparison?: ReturnType<typeof comparison>;
    readonly disclosure?: ReturnType<typeof disclosure>;
    readonly pattern?: FeeDisclosurePattern;
  } = {},
) {
  return draftCoachingProposals({
    companyId: COMPANY,
    comparison: overrides.comparison ?? comparison(),
    disclosure: overrides.disclosure ?? disclosure(caseId(0)),
    cases: [
      { caseId: caseId(0), channel: 'web_chat', workflow: 'update_booking' },
      { caseId: caseId(1), channel: 'email', workflow: 'update_booking' },
    ],
    definitions: { taxonomyId: 'support_topics', taxonomyVersion: '1.0.0' },
    pattern: overrides.pattern ?? PATTERN,
    feeDriverTopicId: 'move_fee_question',
    proposedOwnerActorId: caseId(7),
  });
}

test('a flagged driver with a proven triple yields one draft with its controls', () => {
  const result = draft();
  assert.equal(result.skipped.length, 0);
  assert.equal(result.drafts.length, 1);

  const only = result.drafts[0]!;
  assert.equal(
    only.dedupeKey,
    'fee_disclosure@1.0.0:move_fee_question:2026-01-12T00:00:00.000Z:1.0.0',
  );
  assert.deepEqual(only.supportingCases, [caseId(0)]);
  assert.equal(only.evidence.length, 3);
  assert.ok(only.evidence.every((pointer) => pointer.caseId === caseId(0)));
  assert.equal(only.channelMix.web_chat, 1);
  assert.equal(only.workflowMix.update_booking, 1);
  assert.match(only.observedPattern, /5 of 10 tickets/);
  assert.match(only.observedPattern, /1 of 1 comparable offers/);
  assert.match(only.recommendation, /quoted fee/);
  assert.match(only.trialMetric, /Baseline 1\/1/);
  assert.ok(only.uncertainty.includes('association_not_causation'));
  assert.equal(only.window.from, JANUARY_CURRENT.from);
  // The one comparable offer is the finding, so no control is left to list.
  assert.deepEqual(only.controls, []);
  assert.equal(only.proposedOwnerActorId, caseId(7));

  const revision = coachingProposalRevisionSchema.parse({
    companyId: COMPANY,
    proposalId: PROPOSAL,
    revision: 1,
    observedPattern: only.observedPattern,
    baseline: only.baseline,
    recommendation: only.recommendation,
    trialMetric: only.trialMetric,
    limitations: only.limitations,
    supportingCases: [...only.supportingCases],
    evidence: [...only.evidence],
    proposedOwnerActorId: only.proposedOwnerActorId,
    authorActorId: caseId(8),
    createdAt: '2026-01-19T10:00:00.000Z',
  });
  assert.equal(revision.supportingCases.length, 1);
});

test('an unflagged driver, an unready comparison and an unknown driver are skipped with a reason', () => {
  const unflagged = draft({ comparison: comparison(PRIOR) });
  assert.equal(unflagged.drafts.length, 0);
  assert.equal(unflagged.skipped[0]?.reason, 'driver_not_flagged');

  const unready = draft({
    comparison: comparison([...CURRENT.slice(0, 9), 'pending']),
  });
  assert.equal(unready.drafts.length, 0);
  assert.equal(unready.skipped[0]?.reason, 'comparison_not_ready');

  const missingDriver = draftCoachingProposals({
    companyId: COMPANY,
    comparison: comparison(),
    disclosure: disclosure(caseId(0)),
    cases: [{ caseId: caseId(0), channel: 'web_chat', workflow: 'update_booking' }],
    definitions: { taxonomyId: 'support_topics', taxonomyVersion: '1.0.0' },
    pattern: PATTERN,
    feeDriverTopicId: 'refund_question',
  });
  assert.equal(missingDriver.drafts.length, 0);
  assert.equal(missingDriver.skipped[0]?.reason, 'driver_not_found');
});

test('a triple from outside the driver, or no triple at all, cannot become a draft', () => {
  const elsewhere = draft({ disclosure: disclosure(caseId(9)) });
  assert.equal(elsewhere.drafts.length, 0);
  assert.equal(elsewhere.skipped[0]?.reason, 'evidence_outside_driver');

  const noPattern = draft({ disclosure: disclosure(caseId(0), 'fee_present') });
  assert.equal(noPattern.drafts.length, 0);
  assert.equal(noPattern.skipped[0]?.reason, 'no_proven_pattern');

  const noQuestion = draft({ disclosure: disclosure(caseId(0), 'no_question') });
  assert.equal(noQuestion.skipped[0]?.reason, 'no_proven_pattern');
  assert.equal(noQuestion.drafts.length, 0);
});
