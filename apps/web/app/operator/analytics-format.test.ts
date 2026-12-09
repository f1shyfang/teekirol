import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type {
  CoverageCountView,
  CoverageView,
  DriverView,
  ProposalSummaryView,
  ReadinessView,
  TrendView,
  WindowView,
} from './analytics-api';
import {
  combinedWorkload,
  coverageLine,
  defaultReportInterval,
  driverThresholdNote,
  gateLabels,
  intervalLabel,
  isStale,
  proposalReviewNote,
  rankingNote,
  readinessLine,
  scoreText,
  shareChange,
  shiftReportInterval,
  unscoredBreakdown,
  windowLine,
  withheldNote,
} from './analytics-format';

/**
 * The template wording, checked without a renderer.
 *
 * These are the sentences a reviewer reads before deciding something, so each test asserts
 * what the text says and what it refuses to say: no score when there is no total, no named
 * case behind a withheld example, and no ranking sentence when the comparison is suppressed.
 */

function counts(overrides: Partial<CoverageCountView> = {}): CoverageCountView {
  return {
    total: 12,
    scored: 6,
    pending: 2,
    unscored: [
      { reason: 'insufficient_source_evidence', count: 1 },
      { reason: 'exhausted_retries', count: 3 },
    ],
    ...overrides,
  };
}

function windowView(overrides: Partial<WindowView> = {}): WindowView {
  return {
    label: 'prior',
    window: { from: '2026-11-24T00:00:00.000Z', to: '2026-12-01T00:00:00.000Z' },
    total: 10,
    terminal: 8,
    pending: 2,
    stale: 0,
    missing: 0,
    unknown: 1,
    ambiguous: 0,
    insufficient: 0,
    denominator: 8,
    empty: false,
    ready: false,
    blocking: ['pending_work'],
    mapping: { taxonomyId: 'taxonomy-booking', version: '1.0.0' },
    ...overrides,
  };
}

function trend(overrides: Partial<TrendView> = {}): TrendView {
  return {
    comparable: true,
    ready: true,
    rankingAllowed: true,
    watermark: '2026-12-08T00:00:00.000Z',
    cohortRevision: `sha256:${'1'.repeat(64)}`,
    thresholds: { minCurrentCount: 5, minCountIncrease: 3, minShareGainPp: 10 },
    mapping: { taxonomyId: 'taxonomy-booking', version: '1.0.0' },
    prior: windowView(),
    current: windowView({ label: 'current', total: 10, terminal: 10, pending: 0 }),
    ...overrides,
  };
}

function driver(overrides: Partial<DriverView> = {}): DriverView {
  return {
    topicId: 'fee-question',
    observation: 'Five of ten booking tickets asked about the move fee.',
    investigation: 'Compare the offers sent before each question.',
    uncertainty: [],
    priorCount: 1,
    currentCount: 5,
    countChange: 4,
    priorSharePp: 10,
    currentSharePp: 50,
    shareGainPp: 40,
    isNew: false,
    flagged: true,
    examples: [],
    withheldExamples: 0,
    controls: [],
    withheldControls: 0,
    ...overrides,
  };
}

function readiness(overrides: Partial<ReadinessView> = {}): ReadinessView {
  return {
    asOf: '2026-12-08T00:00:00.000Z',
    state: 'ready',
    reasons: [],
    inventoryComplete: true,
    counts: { cases: 10, provisional: 2, pendingWork: 0, unconsumedChanges: 0 },
    ...overrides,
  };
}

describe('coach report interval', () => {
  it('asks for two complete weeks ending at the previous UTC midnight', () => {
    const interval = defaultReportInterval(new Date('2026-12-08T13:45:00.000Z'));
    assert.deepEqual(interval, { from: '2026-11-24T00:00:00.000Z', to: '2026-12-08T00:00:00.000Z' });
    assert.equal(intervalLabel(interval), '2026-11-24T00:00:00.000Z to 2026-12-08T00:00:00.000Z');
  });

  it('pages by whole weeks without drifting off midnight', () => {
    const interval = { from: '2026-11-24T00:00:00.000Z', to: '2026-12-08T00:00:00.000Z' };
    const back = shiftReportInterval(interval, -2);
    assert.deepEqual(back, { from: '2026-11-10T00:00:00.000Z', to: '2026-11-24T00:00:00.000Z' });
    assert.deepEqual(shiftReportInterval(back, 2), interval);
  });
});

describe('coverage wording', () => {
  it('states the three QA counts against the cohort size', () => {
    assert.equal(coverageLine(counts()), '6 scored · 2 pending · 4 not scored of 12');
  });

  it('orders the unscored reasons by count so the largest gap reads first', () => {
    assert.deepEqual(unscoredBreakdown(counts()), [
      'Retries were exhausted: 3',
      'Not enough source evidence: 1',
    ]);
  });

  it('combines the two populations as an explicit numerator and denominator', () => {
    const coverage = {
      combined: { numerator: 6, denominator: 12 },
    } as CoverageView;
    assert.equal(combinedWorkload(coverage), '6 of 12');
  });

  it('reads the index state with its counts and outstanding reasons', () => {
    assert.equal(isStale(readiness()), false);
    assert.equal(
      readinessLine(readiness()),
      '10 cases, 2 unclaimed messages, 0 items in progress',
    );
    const catchingUp = readiness({ state: 'stale', reasons: ['pending_work'] });
    assert.equal(isStale(catchingUp), true);
    assert.match(readinessLine(catchingUp), /Assessments are still running/);
    assert.equal(isStale(readiness({ inventoryComplete: false })), true);
  });
});

describe('quality result wording', () => {
  it('shows a scored total to one decimal place', () => {
    assert.equal(scoreText({ kind: 'scored', score: 83.3 }), '83.3');
  });

  it('names the reason instead of showing a zero for an unscored result', () => {
    const text = scoreText({ kind: 'unscored', reason: 'criterion_unassessable' });
    assert.equal(text, 'Not scored — A criterion could not be assessed');
    assert.equal(text.includes('0.0'), false);
  });
});

describe('comparison wording', () => {
  it('states each window with its terminal and pending work', () => {
    assert.equal(windowLine(windowView()), '10 tickets · 8 settled · 2 pending');
    assert.equal(windowLine(windowView({ total: 0, terminal: 0, pending: 0 })), '0 tickets · 0 settled · 0 pending');
  });

  it('has no ranking sentence when the comparison is ranked', () => {
    assert.equal(rankingNote(trend()), null);
  });

  it('names what suppresses an unranked comparison', () => {
    const note = rankingNote(trend({ rankingAllowed: false, rankingSuppressedBy: 'not_ready' }));
    assert.equal(note, 'Both inventories have not settled');
    assert.equal(rankingNote(trend({ rankingAllowed: false, rankingSuppressedBy: 'prior_cohort_empty' })), 'The prior week had no tickets');
  });

  it('carries both windows, the change and the threshold for a flagged driver', () => {
    const note = driverThresholdNote(trend().thresholds, driver());
    assert.match(note, /5 this week against 1 last week/);
    assert.match(note, /\+4 tickets/);
    assert.match(note, /\+40 pp share/);
    assert.match(note, /flagged at 5\+ tickets, \+3 and \+10 pp/);
  });

  it('leaves an undefined share as a dash rather than a number', () => {
    assert.equal(shareChange(undefined), '—');
    assert.equal(shareChange(0), '0 pp');
    assert.equal(shareChange(12.5), '+12.5 pp');
  });
});

describe('withheld evidence wording', () => {
  it('says nothing when every example is readable', () => {
    assert.equal(withheldNote(driver()), null);
  });

  it('counts what was withheld without naming a case', () => {
    const note = withheldNote(driver({ withheldExamples: 2, withheldControls: 1 }));
    assert.match(note ?? '', /2 examples are withheld/);
    assert.match(note ?? '', /1 control is withheld/);
    assert.equal((note ?? '').includes('case-'), false);
  });

  it('explains why a draft cannot be reviewed', () => {
    const summary: ProposalSummaryView = {
      proposalId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      state: 'draft',
      patternId: 'fee_disclosure',
      patternVersion: '1.0.0',
      reasonCode: 'quoted_fee_omitted_before_question',
      driverTopicId: 'fee-question',
      window: { from: '2026-12-01T00:00:00.000Z', to: '2026-12-08T00:00:00.000Z' },
      revision: 2,
      updatedAt: '2026-12-08T00:10:00.000Z',
      supportingCaseIds: ['66666666-6666-4666-8666-666666666666'],
      withheldSupportingCases: 2,
      reviewable: false,
    };
    assert.match(proposalReviewNote(summary) ?? '', /2 of 3 supporting cases are outside your case access/);

    const ungranted = { ...summary, withheldSupportingCases: 0, reviewable: false };
    assert.equal(proposalReviewNote(ungranted), 'Reviewing needs the coaching review grant.');

    const decided = { ...summary, state: 'accepted', withheldSupportingCases: 0, reviewable: false };
    assert.equal(proposalReviewNote(decided), null);
  });
});

describe('shadow ledger wording', () => {
  it('walks the gates in the order they were evaluated', () => {
    assert.equal(
      gateLabels(['historical_escalation', 'matching_confirmation', 'observation_period']),
      'Any escalation on the ticket → One matching confirmation → The observation period',
    );
  });

  it('falls back to the reason code rather than dropping an unknown gate', () => {
    assert.equal(gateLabels(['some_new_gate']), 'some new gate');
  });
});
