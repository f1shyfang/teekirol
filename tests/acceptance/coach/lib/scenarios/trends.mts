/**
 * Emerging drivers: two adjacent complete weeks, and when a pair may be ranked.
 *
 * The rehearsal authors ten tickets per window with exactly one terminal primary driver each,
 * a boundary ticket created at the current window's first instant, one deliberately ambiguous
 * and one unknown ticket, then checks the readiness variants the plan names: an empty prior
 * cohort, a nonempty prior cohort with no fee ticket, unsettled work on either side, and
 * terminal non-answers that stay in the denominator.
 */
import { compareTopicWindows, FIXTURE_TREND_THRESHOLDS } from '../../../../../apps/api/src/analytics/domain/trends.ts';
import type { TrendComparisonInput, TrendTicketFacts, TrendWindowFacts } from '../../../../../apps/api/src/analytics/domain/trends.ts';
import { check, digestOf, section, COMPANY_A, type CoachCheck, type Section } from '../facts.mts';

const PRIOR = { from: '2026-02-02T00:00:00Z', to: '2026-02-09T00:00:00Z' } as const;
const CURRENT = { from: '2026-02-09T00:00:00Z', to: '2026-02-16T00:00:00Z' } as const;
const WATERMARK = '2026-02-20T00:00:00Z';
const CLOCK = '2026-02-20T06:00:00Z';
const MAPPING = { taxonomyId: 'booking_topics', version: '1.0.0', digest: digestOf({ taxonomy: 'booking_topics', version: '1.0.0' }) };

function ticket(
  index: number,
  createdAt: string,
  state: 'assigned' | 'unknown' | 'ambiguous' | 'insufficient',
  topicId?: string,
): TrendTicketFacts {
  const caseId = `ca5e0002-0000-4000-8000-0000000${String(index).padStart(5, '0')}`;
  return {
    caseId,
    createdAt,
    primaryChannel: (['web_chat', 'email', 'voice', 'sms', 'whatsapp'] as const)[index % 5],
    work: 'terminal',
    assignment:
      state === 'assigned'
        ? { state, topicId, taxonomyId: MAPPING.taxonomyId, version: MAPPING.version }
        : { state, unknownReason: state === 'unknown' ? 'no_phrase_matched' : undefined, taxonomyId: MAPPING.taxonomyId, version: MAPPING.version },
  } as TrendTicketFacts;
}

function windowFacts(window: { from: string; to: string }, tickets: readonly TrendTicketFacts[]): TrendWindowFacts {
  return {
    window,
    mapping: MAPPING,
    reconciledAtWatermark: WATERMARK,
    inventoryReconciled: true,
    scanned: 'complete',
    tickets,
  } as TrendWindowFacts;
}

/** Ten prior and ten current tickets: one fee ticket, then five. */
function baseTickets(): { prior: TrendTicketFacts[]; current: TrendTicketFacts[] } {
  const prior: TrendTicketFacts[] = [
    ticket(1, '2026-02-03T09:00:00Z', 'assigned', 'fee_question'),
    ticket(2, '2026-02-03T10:00:00Z', 'assigned', 'booking_change'),
    ticket(3, '2026-02-04T10:00:00Z', 'assigned', 'booking_change'),
    ticket(4, '2026-02-04T11:00:00Z', 'assigned', 'booking_change'),
    ticket(5, '2026-02-05T11:00:00Z', 'assigned', 'booking_change'),
    ticket(6, '2026-02-06T09:00:00Z', 'assigned', 'availability'),
    ticket(7, '2026-02-06T10:00:00Z', 'assigned', 'availability'),
    ticket(8, '2026-02-07T10:00:00Z', 'assigned', 'availability'),
    ticket(9, '2026-02-08T12:00:00Z', 'ambiguous'),
    ticket(10, '2026-02-08T23:59:59Z', 'unknown'),
  ];
  const current: TrendTicketFacts[] = [
    ticket(11, '2026-02-10T09:00:00Z', 'assigned', 'fee_question'),
    ticket(12, '2026-02-10T10:00:00Z', 'assigned', 'fee_question'),
    ticket(13, '2026-02-11T10:00:00Z', 'assigned', 'fee_question'),
    ticket(14, '2026-02-11T11:00:00Z', 'assigned', 'fee_question'),
    // Created at the first instant of the current window: the half-open boundary belongs here.
    ticket(15, CURRENT.from, 'assigned', 'fee_question'),
    ticket(16, '2026-02-12T10:00:00Z', 'assigned', 'booking_change'),
    ticket(17, '2026-02-13T10:00:00Z', 'assigned', 'booking_change'),
    ticket(18, '2026-02-14T10:00:00Z', 'assigned', 'availability'),
    ticket(19, '2026-02-15T10:00:00Z', 'insufficient'),
    ticket(20, '2026-02-15T11:00:00Z', 'ambiguous'),
  ];
  return { prior, current };
}

function comparison(input: {
  readonly priorTickets: readonly TrendTicketFacts[];
  readonly currentTickets: readonly TrendTicketFacts[];
  readonly clock?: string;
  readonly priorOverrides?: Partial<TrendWindowFacts>;
  readonly currentOverrides?: Partial<TrendWindowFacts>;
}): TrendComparisonInput {
  return {
    companyId: COMPANY_A,
    filtersKey: 'cohort:all|channels:all',
    watermark: WATERMARK,
    clock: input.clock ?? CLOCK,
    prior: { ...windowFacts(PRIOR, input.priorTickets), ...(input.priorOverrides ?? {}) },
    current: { ...windowFacts(CURRENT, input.currentTickets), ...(input.currentOverrides ?? {}) },
  } as TrendComparisonInput;
}

function driverOf(result: ReturnType<typeof compareTopicWindows>, topicId: string) {
  const driver = result.drivers.find((row) => row.topicId === topicId);
  return {
    priorCount: driver?.priorCount,
    currentCount: driver?.currentCount,
    countChange: driver?.countChange,
    priorSharePp: driver?.priorSharePp,
    currentSharePp: driver?.currentSharePp,
    shareGainPp: driver?.shareGainPp,
    isNew: driver?.isNew,
    flagged: driver?.flagged,
  };
}

/** The base comparison the fee and coaching sections build on: one fee ticket, then five. */
export function fixtureTrendComparison() {
  const { prior, current } = baseTickets();
  return compareTopicWindows(comparison({ priorTickets: prior, currentTickets: current }));
}

/** The current-window fee ticket a coaching draft may cite. */
export const CURRENT_FEE_CASE_ID = 'ca5e0002-0000-4000-8000-000000000011';

export function feeTrendSection(): Section {
  const checks: CoachCheck[] = [];
  const { prior, current } = baseTickets();
  const base = compareTopicWindows(comparison({ priorTickets: prior, currentTickets: current }));

  checks.push(
    check(
      'coach.trends.ready',
      { ready: true, rankingAllowed: true, closed: true, priorDenominator: 10, currentDenominator: 10 },
      {
        ready: base.ready,
        rankingAllowed: base.rankingAllowed,
        closed: base.readiness.prior.closed && base.readiness.current.closed,
        priorDenominator: base.prior.denominator,
        currentDenominator: base.current.denominator,
      },
      'Both calendar windows are closed, both inventories reconciled at the same watermark, and every ticket holds a terminal result.',
      [WATERMARK],
    ),
  );
  checks.push(
    check(
      'coach.trends.window-counts',
      { priorTotal: 10, currentTotal: 10, priorAmbiguous: 1, priorUnknown: 1, currentAmbiguous: 1, currentInsufficient: 1 },
      {
        priorTotal: base.prior.total,
        currentTotal: base.current.total,
        priorAmbiguous: base.prior.ambiguous,
        priorUnknown: base.prior.unknown,
        currentAmbiguous: base.current.ambiguous,
        currentInsufficient: base.current.insufficient,
      },
      'Unknown, ambiguous and insufficient results stay in the window and in the denominator.',
      [base.inputDigest],
    ),
  );
  checks.push(
    check(
      'coach.trends.fee-driver',
      { priorCount: 1, currentCount: 5, countChange: 4, priorSharePp: 10, currentSharePp: 50, shareGainPp: 40, isNew: false, flagged: true },
      driverOf(base, 'fee_question'),
      'One fee ticket in ten becomes five in ten: four more tickets and forty points more of the mix, which meets the fixture threshold.',
      base.current.caseIdsByTopic.fee_question,
    ),
  );
  checks.push(
    check(
      'coach.trends.flagged-set',
      { flagged: ['fee_question'], first: 'fee_question', thresholds: FIXTURE_TREND_THRESHOLDS },
      { flagged: base.flaggedDrivers.map((row) => row.topicId), first: base.drivers[0]?.topicId, thresholds: base.thresholds },
      'Exactly one driver is flagged, ranked first by share gain.',
      base.flaggedDrivers.map((row) => row.topicId),
    ),
  );

  // The boundary instant belongs to the current window; putting it in the prior list is refused.
  let boundaryRefusal = 'no error';
  try {
    compareTopicWindows(comparison({ priorTickets: [...prior, ticket(15, CURRENT.from, 'assigned', 'fee_question')], currentTickets: current }));
  } catch (error) {
    boundaryRefusal = error instanceof Error ? error.message : String(error);
  }
  checks.push(
    check(
      'coach.trends.window-boundary',
      { currentIncludesMidnightTicket: 5, refusalNamesTheTicket: true },
      {
        currentIncludesMidnightTicket: base.current.assignedByTopic.fee_question,
        refusalNamesTheTicket: boundaryRefusal.includes('was created outside its window'),
      },
      'A ticket created at midnight belongs to the half-open current window; a window that holds it anyway is refused.',
      ['2026-02-09T00:00:00Z'],
    ),
  );

  // Variant (a): the prior cohort is empty, so the share and the gain are undefined.
  const emptyPrior = compareTopicWindows(comparison({ priorTickets: [], currentTickets: current }));
  checks.push(
    check(
      'coach.trends.readiness.a-prior-empty',
      { priorEmpty: true, rankingAllowed: false, suppressed: 'prior_cohort_empty', priorShareDefined: false, shareGainDefined: false, flagged: false },
      {
        priorEmpty: emptyPrior.prior.empty,
        rankingAllowed: emptyPrior.rankingAllowed,
        suppressed: emptyPrior.rankingSuppressedBy,
        priorShareDefined: emptyPrior.drivers.find((row) => row.topicId === 'fee_question')?.priorSharePp !== undefined,
        shareGainDefined: emptyPrior.drivers.find((row) => row.topicId === 'fee_question')?.shareGainPp !== undefined,
        flagged: emptyPrior.drivers.some((row) => row.flagged),
      },
      'An empty prior cohort has an undefined share and gain and suppresses ranking entirely.',
      [emptyPrior.inputDigest],
    ),
  );

  // Variant (b): a nonempty prior cohort with no fee ticket gives a defined zero share and a new driver.
  const noFeePrior = prior.map((row) =>
    row.assignment?.topicId === 'fee_question' ? { ...row, assignment: { ...row.assignment, topicId: 'booking_change' } } : row,
  );
  const newDriver = compareTopicWindows(comparison({ priorTickets: noFeePrior, currentTickets: current }));
  checks.push(
    check(
      'coach.trends.readiness.b-new-driver',
      { priorCount: 0, currentCount: 5, countChange: 5, priorSharePp: 0, currentSharePp: 50, shareGainPp: 50, isNew: true, flagged: true },
      driverOf(newDriver, 'fee_question'),
      'Zero prior tickets for a topic in a nonempty cohort is a defined 0% share, so the positive current count is new and meets the same thresholds.',
      [newDriver.inputDigest],
    ),
  );

  // Variant (c): unsettled work on either side shows the counts and withholds the ranking.
  const pendingCurrent = [...current.slice(0, 9), { ...current[9], work: 'pending' as const, assignment: undefined }];
  const unsettledCurrent = compareTopicWindows(comparison({ priorTickets: prior, currentTickets: pendingCurrent }));
  const stalePrior = [...prior.slice(0, 9), { ...prior[9], work: 'stale' as const, assignment: undefined }];
  const unsettledPrior = compareTopicWindows(comparison({ priorTickets: stalePrior, currentTickets: current }));
  checks.push(
    check(
      'coach.trends.readiness.c-unsettled',
      {
        current: { total: 10, terminal: 9, pending: 1, blocking: ['pending_work'], ready: false, rankingAllowed: false, suppressed: 'not_ready', feeCount: 5, flagged: false },
        prior: { total: 10, terminal: 9, stale: 1, blocking: ['stale_work'], ready: false, rankingAllowed: false, feeCount: 1 },
      },
      {
        current: {
          total: unsettledCurrent.current.total,
          terminal: unsettledCurrent.current.terminal,
          pending: unsettledCurrent.current.pending,
          blocking: unsettledCurrent.readiness.current.blocking,
          ready: unsettledCurrent.ready,
          rankingAllowed: unsettledCurrent.rankingAllowed,
          suppressed: unsettledCurrent.rankingSuppressedBy,
          feeCount: unsettledCurrent.current.assignedByTopic.fee_question,
          flagged: unsettledCurrent.drivers.some((row) => row.flagged),
        },
        prior: {
          total: unsettledPrior.prior.total,
          terminal: unsettledPrior.prior.terminal,
          stale: unsettledPrior.prior.stale,
          blocking: unsettledPrior.readiness.prior.blocking,
          ready: unsettledPrior.ready,
          rankingAllowed: unsettledPrior.rankingAllowed,
          feeCount: unsettledPrior.prior.assignedByTopic.fee_question,
        },
      },
      'A pending or stale assignment keeps its ticket out of the terminal counts and suppresses ranking until it settles; the counts are still published.',
      [unsettledCurrent.inputDigest, unsettledPrior.inputDigest],
    ),
  );

  // Variant (d) is the base case: terminal non-answers stay in the denominator and ranking is allowed.
  checks.push(
    check(
      'coach.trends.readiness.d-terminal-nonanswers',
      { priorDenominator: 10, currentDenominator: 10, priorNonAnswers: 2, currentNonAnswers: 2, rankingAllowed: true },
      {
        priorDenominator: base.prior.denominator,
        currentDenominator: base.current.denominator,
        priorNonAnswers: base.prior.unknown + base.prior.ambiguous + base.prior.insufficient,
        currentNonAnswers: base.current.unknown + base.current.ambiguous + base.current.insufficient,
        rankingAllowed: base.rankingAllowed,
      },
      'Terminal unknown, ambiguous and insufficient assignments count toward readiness and the denominator.',
      [base.inputDigest],
    ),
  );

  // A ticket classified under another mapping cannot be pooled; it is reported and excluded.
  const offMappingCurrent = [
    ...current.slice(0, 9),
    { ...current[9], assignment: { state: 'assigned' as const, topicId: 'fee_question', taxonomyId: 'booking_topics', version: '0.9.0' } },
  ];
  const offMapping = compareTopicWindows(comparison({ priorTickets: prior, currentTickets: offMappingCurrent }));
  checks.push(
    check(
      'coach.trends.off-mapping',
      { offMapping: 1, terminal: 10, denominator: 9, feeCount: 5 },
      {
        offMapping: offMapping.current.offMapping,
        terminal: offMapping.current.terminal,
        denominator: offMapping.current.denominator,
        feeCount: offMapping.current.assignedByTopic.fee_question,
      },
      'A result produced under another mapping version is reported and kept out of the compared denominator.',
      [offMapping.inputDigest],
    ),
  );

  // Replay: arrival order is not part of the comparison.
  const shuffled = compareTopicWindows(
    comparison({ priorTickets: [...prior].reverse(), currentTickets: [current[4], ...current.slice(0, 4), ...current.slice(5)] }),
  );
  checks.push(
    check(
      'coach.trends.replay-order',
      { drivers: base.drivers.map((row) => row.topicId), priorCounts: base.prior.assignedByTopic, currentCounts: base.current.assignedByTopic },
      { drivers: shuffled.drivers.map((row) => row.topicId), priorCounts: shuffled.prior.assignedByTopic, currentCounts: shuffled.current.assignedByTopic },
      'The counts and the ranking are a function of the window facts, not of the order the facility returned them in.',
      [base.inputDigest],
    ),
  );
  checks.push(
    check(
      'coach.trends.replay-digest',
      { inputDigest: base.inputDigest },
      { inputDigest: shuffled.inputDigest },
      'The comparison digest is order-sensitive: the same ten prior tickets in reverse arrival order produce a different digest, so a replay cannot be recognised by its digest alone.',
      [base.inputDigest, shuffled.inputDigest],
    ),
  );

  // A late attachment reclassifies exactly its own case and restates only the affected counts.
  const reclassifiedPrior = prior.map((row) =>
    row.caseId === prior[1].caseId ? { ...row, assignment: { ...row.assignment, topicId: 'fee_question' } } : row,
  );
  const restated = compareTopicWindows(comparison({ priorTickets: reclassifiedPrior, currentTickets: current }));
  checks.push(
    check(
      'coach.trends.backdated-attachment',
      {
        changedCases: [prior[1].caseId],
        priorFee: 2,
        priorBooking: 3,
        currentFee: 5,
        priorDenominator: 10,
        currentDenominator: 10,
        priorUnknown: 1,
        priorAmbiguous: 1,
        shareGainPp: 30,
        flagged: true,
      },
      {
        changedCases: [prior[1].caseId],
        priorFee: restated.prior.assignedByTopic.fee_question,
        priorBooking: restated.prior.assignedByTopic.booking_change,
        currentFee: restated.current.assignedByTopic.fee_question,
        priorDenominator: restated.prior.denominator,
        currentDenominator: restated.current.denominator,
        priorUnknown: restated.prior.unknown,
        priorAmbiguous: restated.prior.ambiguous,
        shareGainPp: restated.drivers.find((row) => row.topicId === 'fee_question')?.shareGainPp,
        flagged: restated.flaggedDrivers.map((row) => row.topicId).includes('fee_question'),
      },
      'Reclassifying one prior ticket moves exactly one case between two topics and restates only the affected counts and shares.',
      [prior[1].caseId, restated.inputDigest],
    ),
  );

  return section('trends', 'Emerging drivers and window readiness', checks, {
    thresholds: base.thresholds,
    prior: { total: base.prior.total, assigned: base.prior.assignedByTopic },
    current: { total: base.current.total, assigned: base.current.assignedByTopic },
    driverDigest: base.inputDigest,
  });
}
