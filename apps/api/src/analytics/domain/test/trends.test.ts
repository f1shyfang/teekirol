import assert from 'node:assert/strict';
import test from 'node:test';

import { parametersDigest, type AnalyticsWindow } from '@teekirol/shared-types';

import {
  compareTopicWindows,
  FIXTURE_TREND_THRESHOLDS,
  type TrendTicketFacts,
  type TrendWindowFacts,
} from '../trends.js';
import { COMPANY, JANUARY_CURRENT, JANUARY_PRIOR, windowFrom } from './support.js';

/**
 * The two-window comparison: readiness before ranking, exact integer shares, and an
 * explicit non-answer where a cohort is empty or the mapping is not shared.
 */

const TAXONOMY = {
  taxonomyId: 'support_topics',
  version: '1.0.0',
  digest: parametersDigest({ taxonomy: 'support_topics', version: '1.0.0' }),
};
const WATERMARK = '2026-01-19T06:00:00.000Z';
const CLOCK = '2026-01-19T09:00:00.000Z';

function caseId(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
}

type TicketKind = 'move_fee_question' | 'booking_availability' | 'unknown' | 'ambiguous' | 'insufficient' | 'pending' | 'stale' | 'missing';

function ticket(index: number, window: AnalyticsWindow, kind: TicketKind): TrendTicketFacts {
  const createdAt = new Date(Date.parse(window.from) + index * 60 * 60 * 1000).toISOString();
  if (kind === 'pending' || kind === 'stale' || kind === 'missing') {
    return { caseId: caseId(index), createdAt, primaryChannel: 'web_chat', work: kind };
  }
  const assignment =
    kind === 'unknown' || kind === 'ambiguous' || kind === 'insufficient'
      ? { state: kind, ...(kind === 'unknown' ? { unknownReason: 'no_phrase_matched' } : {}), ...TAXONOMY }
      : { state: 'assigned' as const, topicId: kind, ...TAXONOMY };
  return { caseId: caseId(index), createdAt, primaryChannel: 'web_chat', work: 'terminal', assignment };
}

function windowFacts(
  window: AnalyticsWindow,
  kinds: readonly TicketKind[],
  overrides: Partial<TrendWindowFacts> = {},
): TrendWindowFacts {
  return {
    window,
    mapping: TAXONOMY,
    reconciledAtWatermark: WATERMARK,
    inventoryReconciled: true,
    scanned: 'complete',
    tickets: kinds.map((kind, index) => ticket(index, window, kind)),
    ...overrides,
  };
}

function compare(
  prior: TrendWindowFacts,
  current: TrendWindowFacts,
  overrides: Record<string, unknown> = {},
) {
  return compareTopicWindows({
    companyId: COMPANY,
    filtersKey: 'all-channels/update_booking',
    watermark: WATERMARK,
    clock: CLOCK,
    prior,
    current,
    ...overrides,
  });
}

const TEN_WITH_ONE_FEE: TicketKind[] = [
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

const TEN_WITH_FIVE_FEES: TicketKind[] = [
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

test('one of ten against five of ten is one flagged driver at +40 points', () => {
  const comparison = compare(
    windowFacts(JANUARY_PRIOR, TEN_WITH_ONE_FEE),
    windowFacts(JANUARY_CURRENT, TEN_WITH_FIVE_FEES),
  );

  assert.equal(comparison.comparable, true);
  assert.equal(comparison.ready, true);
  assert.equal(comparison.rankingAllowed, true);
  assert.deepEqual(comparison.readiness.prior.blocking, []);
  assert.equal(comparison.prior.denominator, 10);
  assert.equal(comparison.current.denominator, 10);
  assert.equal(comparison.flaggedDrivers.length, 1);

  const driver = comparison.flaggedDrivers[0];
  assert.equal(driver?.topicId, 'move_fee_question');
  assert.equal(driver?.priorCount, 1);
  assert.equal(driver?.currentCount, 5);
  assert.equal(driver?.countChange, 4);
  assert.equal(driver?.priorSharePp, 10);
  assert.equal(driver?.currentSharePp, 50);
  assert.equal(driver?.shareGainPp, 40);
  assert.equal(driver?.isNew, false);
  assert.equal(driver?.supportingCaseIds.length, 5);

  assert.equal(comparison.drivers[0]?.topicId, 'move_fee_question');
  assert.equal(comparison.drivers[1]?.flagged, false);
  assert.deepEqual(comparison.thresholds, FIXTURE_TREND_THRESHOLDS);
});

test('zero of ten against five of ten is a defined 0% and a new flagged driver', () => {
  const prior = windowFacts(JANUARY_PRIOR, TEN_WITH_ONE_FEE.map(() => 'booking_availability' as TicketKind));
  const comparison = compare(prior, windowFacts(JANUARY_CURRENT, TEN_WITH_FIVE_FEES));
  const driver = comparison.drivers.find((entry) => entry.topicId === 'move_fee_question');

  assert.equal(comparison.rankingSuppressedBy, undefined);
  assert.equal(driver?.priorCount, 0);
  assert.equal(driver?.priorSharePp, 0);
  assert.equal(driver?.shareGainPp, 50);
  assert.equal(driver?.isNew, true);
  assert.equal(driver?.flagged, true);
});

test('zero of zero leaves the prior share undefined and suppresses ranking', () => {
  const comparison = compare(windowFacts(JANUARY_PRIOR, []), windowFacts(JANUARY_CURRENT, TEN_WITH_FIVE_FEES));

  assert.equal(comparison.comparable, true);
  assert.equal(comparison.ready, true);
  assert.equal(comparison.prior.empty, true);
  assert.equal(comparison.prior.denominator, 0);
  assert.equal(comparison.rankingAllowed, false);
  assert.equal(comparison.rankingSuppressedBy, 'prior_cohort_empty');
  assert.equal(comparison.flaggedDrivers.length, 0);
  const driver = comparison.drivers.find((entry) => entry.topicId === 'move_fee_question');
  assert.equal(driver?.priorSharePp, undefined);
  assert.equal(driver?.shareGainPp, undefined);
  assert.equal(driver?.flagged, false);
});

test('pending or stale work shows the counts and withholds the ranking', () => {
  const current = windowFacts(JANUARY_CURRENT, [
    'move_fee_question',
    'move_fee_question',
    'move_fee_question',
    'move_fee_question',
    'booking_availability',
    'booking_availability',
    'booking_availability',
    'booking_availability',
    'booking_availability',
    'pending',
  ]);
  const comparison = compare(windowFacts(JANUARY_PRIOR, TEN_WITH_ONE_FEE), current);

  assert.equal(comparison.ready, false);
  assert.equal(comparison.rankingSuppressedBy, 'not_ready');
  assert.deepEqual(comparison.readiness.current.blocking, ['pending_work']);
  assert.equal(comparison.current.pending, 1);
  assert.equal(comparison.current.terminal, 9);
  assert.equal(comparison.current.denominator, 9);
  assert.equal(comparison.current.assignedByTopic.move_fee_question, 4);
  assert.equal(comparison.flaggedDrivers.length, 0);
  assert.ok(comparison.drivers.every((entry) => entry.flagged === false));
});

test('terminal non-answers stay in the denominator and still permit a ranking', () => {
  const current = windowFacts(JANUARY_CURRENT, [
    'move_fee_question',
    'move_fee_question',
    'move_fee_question',
    'move_fee_question',
    'move_fee_question',
    'unknown',
    'unknown',
    'ambiguous',
    'ambiguous',
    'insufficient',
  ]);
  const comparison = compare(windowFacts(JANUARY_PRIOR, TEN_WITH_ONE_FEE), current);

  assert.equal(comparison.ready, true);
  assert.equal(comparison.rankingAllowed, true);
  assert.equal(comparison.current.unknown, 2);
  assert.equal(comparison.current.ambiguous, 2);
  assert.equal(comparison.current.insufficient, 1);
  assert.equal(comparison.current.denominator, 10);
  assert.equal(comparison.flaggedDrivers[0]?.currentSharePp, 50);
});

test('a differently mapped or differently reconciled window suppresses the comparison', () => {
  const remapped = windowFacts(JANUARY_CURRENT, TEN_WITH_FIVE_FEES, {
    mapping: { ...TAXONOMY, version: '1.1.0' },
  });
  const mappingMismatch = compare(windowFacts(JANUARY_PRIOR, TEN_WITH_ONE_FEE), remapped);
  assert.equal(mappingMismatch.comparable, false);
  assert.equal(mappingMismatch.suppressedBy, 'mapping_version_mismatch');
  assert.equal(mappingMismatch.rankingSuppressedBy, 'not_comparable');
  assert.deepEqual(mappingMismatch.readiness.prior.blocking, ['assignment_mapping_mismatch']);

  const staleWatermark = windowFacts(JANUARY_CURRENT, TEN_WITH_FIVE_FEES, {
    reconciledAtWatermark: '2026-01-19T05:00:00.000Z',
  });
  const watermarkMismatch = compare(windowFacts(JANUARY_PRIOR, TEN_WITH_ONE_FEE), staleWatermark);
  assert.equal(watermarkMismatch.suppressedBy, 'watermark_mismatch');
  assert.equal(watermarkMismatch.comparable, false);
});

test('an open window or a partial inventory is not ready', () => {
  const openWindow = compare(windowFacts(JANUARY_PRIOR, TEN_WITH_ONE_FEE), windowFacts(JANUARY_CURRENT, TEN_WITH_FIVE_FEES), {
    clock: '2026-01-18T23:00:00.000Z',
  });
  assert.equal(openWindow.readiness.current.closed, false);
  assert.deepEqual(openWindow.readiness.current.blocking, ['window_open']);
  assert.equal(openWindow.rankingAllowed, false);

  const partial = compare(
    windowFacts(JANUARY_PRIOR, TEN_WITH_ONE_FEE, { inventoryReconciled: false }),
    windowFacts(JANUARY_CURRENT, TEN_WITH_FIVE_FEES),
  );
  assert.deepEqual(partial.readiness.prior.blocking, ['inventory_incomplete']);
  assert.equal(partial.ready, false);
});

test('equal gains fall back to the count increase and then the stable id', () => {
  const kinds = (a: number, b: number, rest: TicketKind[]): TicketKind[] => [
    ...Array.from({ length: a }, () => 'topic_a' as TicketKind),
    ...Array.from({ length: b }, () => 'topic_b' as TicketKind),
    ...rest,
  ];
  const priorKinds = kinds(1, 1, Array.from({ length: 8 }, () => 'booking_availability' as TicketKind));
  const currentKinds = kinds(4, 4, Array.from({ length: 2 }, () => 'booking_availability' as TicketKind));

  const comparison = compare(windowFacts(JANUARY_PRIOR, priorKinds), windowFacts(JANUARY_CURRENT, currentKinds));
  const ids = comparison.drivers.map((entry) => entry.topicId);
  assert.deepEqual(ids, ['topic_a', 'topic_b', 'booking_availability']);

  const sameCountCurrent = kinds(4, 3, Array.from({ length: 3 }, () => 'booking_availability' as TicketKind));
  const ordered = compare(windowFacts(JANUARY_PRIOR, priorKinds), windowFacts(JANUARY_CURRENT, sameCountCurrent));
  assert.deepEqual(
    ordered.drivers.map((entry) => entry.topicId),
    ['topic_a', 'topic_b', 'booking_availability'],
  );
});

/** The same window facts, handed over in another arrival order. */
function reordered(facts: TrendWindowFacts, order: readonly number[]): TrendWindowFacts {
  return { ...facts, tickets: order.map((index) => facts.tickets[index]!) };
}

test('the same windows in any arrival order give one digest and one comparison', () => {
  const prior = windowFacts(JANUARY_PRIOR, TEN_WITH_ONE_FEE);
  const current = windowFacts(JANUARY_CURRENT, TEN_WITH_FIVE_FEES);
  const base = compare(prior, current);

  const shuffles: readonly (readonly [readonly number[], readonly number[]])[] = [
    [[9, 8, 7, 6, 5, 4, 3, 2, 1, 0], [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]],
    [[0, 1, 2, 3, 4, 5, 6, 7, 8, 9], [9, 8, 7, 6, 5, 4, 3, 2, 1, 0]],
    [[4, 0, 9, 2, 7, 1, 5, 8, 3, 6], [1, 3, 5, 7, 9, 0, 2, 4, 6, 8]],
  ];
  for (const [priorOrder, currentOrder] of shuffles) {
    const shuffled = compare(reordered(prior, priorOrder), reordered(current, currentOrder));
    assert.equal(shuffled.inputDigest, base.inputDigest);
    assert.deepEqual(shuffled, base);
  }
});

test('unsettled work keeps its counts and its refusal under any arrival order', () => {
  const prior = windowFacts(JANUARY_PRIOR, [...TEN_WITH_ONE_FEE.slice(0, 8), 'stale', 'missing']);
  const current = windowFacts(JANUARY_CURRENT, [...TEN_WITH_FIVE_FEES.slice(0, 9), 'pending']);
  const base = compare(prior, current);
  assert.equal(base.rankingSuppressedBy, 'not_ready');

  const shuffled = compare(reordered(prior, [9, 4, 7, 0, 2, 8, 1, 6, 3, 5]), reordered(current, [3, 8, 1, 9, 0, 5, 2, 7, 4, 6]));
  assert.equal(shuffled.inputDigest, base.inputDigest);
  assert.deepEqual(shuffled, base);
  assert.equal(shuffled.prior.terminal, 8);
  assert.equal(shuffled.current.terminal, 9);
});

test('an empty prior cohort and a nonempty one without the topic keep different answers', () => {
  const current = windowFacts(JANUARY_CURRENT, TEN_WITH_FIVE_FEES);
  const emptyPrior = compare(windowFacts(JANUARY_PRIOR, []), current);
  const noFeePrior = compare(
    windowFacts(JANUARY_PRIOR, TEN_WITH_ONE_FEE.map(() => 'booking_availability' as TicketKind)),
    current,
  );

  const emptyDriver = emptyPrior.drivers.find((entry) => entry.topicId === 'move_fee_question');
  assert.equal(emptyPrior.prior.denominator, 0);
  assert.equal(emptyPrior.rankingAllowed, false);
  assert.equal(emptyPrior.rankingSuppressedBy, 'prior_cohort_empty');
  assert.equal(emptyDriver?.priorSharePp, undefined);
  assert.equal(emptyDriver?.shareGainPp, undefined);
  assert.equal(emptyDriver?.isNew, false);
  assert.equal(emptyDriver?.flagged, false);

  const noFeeDriver = noFeePrior.drivers.find((entry) => entry.topicId === 'move_fee_question');
  assert.equal(noFeePrior.prior.denominator, 10);
  assert.equal(noFeePrior.rankingAllowed, true);
  assert.equal(noFeeDriver?.priorSharePp, 0);
  assert.equal(noFeeDriver?.currentSharePp, 50);
  assert.equal(noFeeDriver?.shareGainPp, 50);
  assert.equal(noFeeDriver?.isNew, true);
  assert.equal(noFeeDriver?.flagged, true);
  assert.notEqual(emptyPrior.inputDigest, noFeePrior.inputDigest);
});

test('a structural snapshot is refused rather than silently reallocated', () => {
  assert.throws(
    () => compare(windowFacts(windowFrom('2026-01-06T00:00:00.000Z'), TEN_WITH_ONE_FEE), windowFacts(JANUARY_CURRENT, TEN_WITH_FIVE_FEES)),
    /must be adjacent/,
  );

  const outside = windowFacts(JANUARY_PRIOR, TEN_WITH_ONE_FEE);
  const moved = {
    ...outside,
    tickets: [{ ...outside.tickets[0]!, createdAt: JANUARY_CURRENT.from }, ...outside.tickets.slice(1)],
  };
  assert.throws(() => compare(moved, windowFacts(JANUARY_CURRENT, TEN_WITH_FIVE_FEES)), /outside its window/);

  const duplicated = windowFacts(JANUARY_PRIOR, TEN_WITH_ONE_FEE);
  const doubled = { ...duplicated, tickets: [...duplicated.tickets, duplicated.tickets[0]!] };
  assert.throws(() => compare(doubled, windowFacts(JANUARY_CURRENT, TEN_WITH_FIVE_FEES)), /appears twice/);

  assert.throws(
    () => compare(windowFacts(JANUARY_PRIOR, TEN_WITH_ONE_FEE), windowFacts(windowFrom('2026-01-06T00:00:00.000Z'), TEN_WITH_FIVE_FEES)),
    /must be adjacent/,
  );
});
