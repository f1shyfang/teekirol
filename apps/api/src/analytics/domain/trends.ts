/**
 * Two adjacent seven-day topic windows.
 *
 * The comparison is deliberately strict. Both windows are half-open UTC weeks, mapped by
 * one taxonomy version, reconciled at one as-of watermark, and closed before the
 * observation clock reaches them. Only then are drivers ranked; anything less shows the
 * counts it has and names what is still missing, because a partly indexed inventory
 * presented as a trend is a claim the data does not support.
 *
 * Readiness and ranking are separate questions. Terminal `unknown`, `ambiguous` and
 * `insufficient` assignments stay in the denominator — they are real answers about real
 * tickets — while pending, stale and missing work blocks ranking until it settles. A
 * positive denominator makes a topic's prior share a defined 0%, which is what separates
 * "0 of 0 tickets" (undefined) from "0 of 10, now 5 of 10" (a new, defined driver).
 */
import {
  analyticsWindowSchema,
  type AnalyticsWindow,
  type Channel,
  type TopicAssignmentState,
} from '@teekirol/shared-types';

import { domainInputDigest } from './input-digest.js';

// ---------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------

/** The topic mapping a window's assignments were produced under. */
export interface TrendMapping {
  readonly taxonomyId: string;
  readonly version: string;
  readonly digest: string;
}

export type TrendWorkState = 'terminal' | 'pending' | 'stale' | 'missing';

/** One ticket of a window, with the current topic result it holds under that mapping. */
export interface TrendTicketFacts {
  readonly caseId: string;
  /** When the ticket was created; the window selector, never an event time. */
  readonly createdAt: string;
  readonly primaryChannel: Channel;
  readonly work: TrendWorkState;
  readonly assignment?: {
    readonly state: TopicAssignmentState;
    readonly topicId?: string;
    readonly unknownReason?: string;
    readonly taxonomyId: string;
    readonly version: string;
  };
}

export interface TrendWindowFacts {
  readonly window: AnalyticsWindow;
  readonly mapping: TrendMapping;
  /** The watermark at which this window's inventory reconciled with its sources. */
  readonly reconciledAtWatermark: string;
  readonly inventoryReconciled: boolean;
  readonly scanned: 'complete' | 'partial';
  readonly tickets: readonly TrendTicketFacts[];
}

export interface TrendThresholds {
  readonly minCurrentCount: number;
  readonly minCountIncrease: number;
  readonly minShareGainPp: number;
}

/** The slice's flag: five current tickets, three more than before, ten points more of the mix. */
export const FIXTURE_TREND_THRESHOLDS: TrendThresholds = {
  minCurrentCount: 5,
  minCountIncrease: 3,
  minShareGainPp: 10,
};

export interface TrendComparisonInput {
  readonly companyId: string;
  /** The identical filter set both windows were read with. */
  readonly filtersKey: string;
  /** The as-of watermark the comparison is made at. */
  readonly watermark: string;
  /** The injected observation clock; a window that has not closed cannot be ranked. */
  readonly clock: string;
  readonly prior: TrendWindowFacts;
  readonly current: TrendWindowFacts;
  readonly thresholds?: TrendThresholds;
}

// ---------------------------------------------------------------------------
// Output
// ---------------------------------------------------------------------------

export type WindowBlocking =
  | 'window_open'
  | 'inventory_incomplete'
  | 'pending_work'
  | 'stale_work'
  | 'missing_work'
  | 'assignment_mapping_mismatch';

export interface WindowReadiness {
  readonly window: AnalyticsWindow;
  readonly closed: boolean;
  readonly inventoryComplete: boolean;
  readonly settled: boolean;
  readonly ready: boolean;
  readonly blocking: readonly WindowBlocking[];
}

export interface WindowSummary {
  readonly window: AnalyticsWindow;
  readonly mapping: TrendMapping;
  readonly total: number;
  readonly terminal: number;
  readonly pending: number;
  readonly stale: number;
  readonly missing: number;
  /** Additive primary counts: exactly one driver per assigned ticket. */
  readonly assignedByTopic: Readonly<Record<string, number>>;
  /** Bounded, sorted case ids behind each primary count. */
  readonly caseIdsByTopic: Readonly<Record<string, readonly string[]>>;
  readonly unknown: number;
  readonly ambiguous: number;
  readonly insufficient: number;
  /** Terminal results produced under another mapping; they cannot be compared. */
  readonly offMapping: number;
  /** Tickets whose share is defined: every terminal ticket, assigned or not. */
  readonly denominator: number;
  readonly empty: boolean;
}

export interface DriverComparison {
  readonly topicId: string;
  readonly priorCount: number;
  readonly currentCount: number;
  readonly countChange: number;
  /** Share of all tickets in the window, unassigned included; absent for an empty cohort. */
  readonly priorSharePp?: number;
  readonly currentSharePp?: number;
  readonly shareGainPp?: number;
  /** True when the topic had no prior ticket in a cohort that was not empty. */
  readonly isNew: boolean;
  readonly flagged: boolean;
  readonly supportingCaseIds: readonly string[];
}

export type TrendSuppression = 'mapping_version_mismatch' | 'watermark_mismatch';
export type RankingSuppression = 'not_comparable' | 'not_ready' | 'prior_cohort_empty' | 'current_cohort_empty';

export interface TrendComparison {
  readonly companyId: string;
  readonly filtersKey: string;
  readonly watermark: string;
  readonly clock: string;
  /** The mapping both windows share; the prior window's when they disagree, with no ranking. */
  readonly mapping: TrendMapping;
  readonly thresholds: TrendThresholds;
  readonly comparable: boolean;
  readonly suppressedBy?: TrendSuppression;
  readonly ready: boolean;
  readonly readiness: { readonly prior: WindowReadiness; readonly current: WindowReadiness };
  readonly prior: WindowSummary;
  readonly current: WindowSummary;
  readonly rankingAllowed: boolean;
  readonly rankingSuppressedBy?: RankingSuppression;
  /** Ranked when allowed, otherwise in stable id order with `flagged` false. */
  readonly drivers: readonly DriverComparison[];
  readonly flaggedDrivers: readonly DriverComparison[];
  readonly inputDigest: string;
}

// ---------------------------------------------------------------------------
// Comparison
// ---------------------------------------------------------------------------

export function compareTopicWindows(input: TrendComparisonInput): TrendComparison {
  const priorWindow = analyticsWindowSchema.parse(input.prior.window);
  const currentWindow = analyticsWindowSchema.parse(input.current.window);
  if (priorWindow.to !== currentWindow.from) {
    throw new TypeError('the two windows must be adjacent, so the prior window ends where the current one starts');
  }

  const thresholds = input.thresholds ?? FIXTURE_TREND_THRESHOLDS;
  const suppressedBy = suppressionOf(input);
  const comparable = suppressedBy === undefined;
  const prior = summarise(input.prior, priorWindow);
  const current = summarise(input.current, currentWindow);
  const readiness = {
    prior: readinessOf(input.prior, priorWindow, comparable, input.clock),
    current: readinessOf(input.current, currentWindow, comparable, input.clock),
  };
  const ready = comparable && readiness.prior.ready && readiness.current.ready;
  const rankingSuppressedBy = rankingSuppressionOf({ comparable, ready, prior, current });
  const drivers = buildDrivers({
    prior,
    current,
    rankingAllowed: rankingSuppressedBy === undefined,
    thresholds,
  });

  return {
    companyId: input.companyId,
    filtersKey: input.filtersKey,
    watermark: input.watermark,
    clock: input.clock,
    mapping: input.prior.mapping,
    thresholds,
    comparable,
    ...(suppressedBy === undefined ? {} : { suppressedBy }),
    ready,
    readiness,
    prior,
    current,
    rankingAllowed: rankingSuppressedBy === undefined,
    ...(rankingSuppressedBy === undefined ? {} : { rankingSuppressedBy }),
    drivers,
    flaggedDrivers: drivers.filter((driver) => driver.flagged),
    inputDigest: digestOf(input, thresholds),
  };
}

function suppressionOf(input: TrendComparisonInput): TrendSuppression | undefined {
  const { prior, current } = input;
  if (
    prior.mapping.taxonomyId !== current.mapping.taxonomyId ||
    prior.mapping.version !== current.mapping.version ||
    prior.mapping.digest !== current.mapping.digest
  ) {
    return 'mapping_version_mismatch';
  }
  if (prior.reconciledAtWatermark !== input.watermark || current.reconciledAtWatermark !== input.watermark) {
    return 'watermark_mismatch';
  }
  return undefined;
}

function readinessOf(
  window: TrendWindowFacts,
  parsed: AnalyticsWindow,
  comparable: boolean,
  clock: string,
): WindowReadiness {
  const closed = Date.parse(clock) >= Date.parse(parsed.to);
  const inventoryComplete = window.inventoryReconciled && window.scanned === 'complete';
  const blocking: WindowBlocking[] = [];
  if (!comparable) blocking.push('assignment_mapping_mismatch');
  if (!closed) blocking.push('window_open');
  if (!inventoryComplete) blocking.push('inventory_incomplete');
  if (window.tickets.some((ticket) => ticket.work === 'pending')) blocking.push('pending_work');
  if (window.tickets.some((ticket) => ticket.work === 'stale')) blocking.push('stale_work');
  if (window.tickets.some((ticket) => ticket.work === 'missing')) blocking.push('missing_work');
  const settled = !blocking.some(
    (entry) => entry === 'pending_work' || entry === 'stale_work' || entry === 'missing_work',
  );
  return {
    window: parsed,
    closed,
    inventoryComplete,
    settled,
    ready: blocking.length === 0,
    blocking: [...new Set(blocking)],
  };
}

function rankingSuppressionOf(input: {
  readonly comparable: boolean;
  readonly ready: boolean;
  readonly prior: WindowSummary;
  readonly current: WindowSummary;
}): RankingSuppression | undefined {
  if (!input.comparable) return 'not_comparable';
  if (!input.ready) return 'not_ready';
  if (input.prior.denominator === 0) return 'prior_cohort_empty';
  if (input.current.denominator === 0) return 'current_cohort_empty';
  return undefined;
}

function summarise(facts: TrendWindowFacts, window: AnalyticsWindow): WindowSummary {
  const seen = new Set<string>();
  const assigned = new Map<string, string[]>();
  let pending = 0;
  let stale = 0;
  let missing = 0;
  let unknown = 0;
  let ambiguous = 0;
  let insufficient = 0;
  let offMapping = 0;

  for (const ticket of facts.tickets) {
    if (!withinWindow(window, ticket.createdAt)) {
      throw new TypeError(`ticket ${ticket.caseId} was created outside its window`);
    }
    if (seen.has(ticket.caseId)) {
      throw new TypeError(`ticket ${ticket.caseId} appears twice in one window`);
    }
    seen.add(ticket.caseId);
    if (ticket.work === 'pending') {
      pending += 1;
      continue;
    }
    if (ticket.work === 'stale') {
      stale += 1;
      continue;
    }
    if (ticket.work === 'missing') {
      missing += 1;
      continue;
    }
    const assignment = ticket.assignment;
    if (assignment === undefined) {
      throw new TypeError(`ticket ${ticket.caseId} is terminal but holds no topic result`);
    }
    if (assignment.taxonomyId !== facts.mapping.taxonomyId || assignment.version !== facts.mapping.version) {
      offMapping += 1;
      continue;
    }
    if (assignment.state === 'assigned') {
      if (assignment.topicId === undefined) {
        throw new TypeError(`ticket ${ticket.caseId} is assigned but names no topic`);
      }
      const caseIds = assigned.get(assignment.topicId) ?? [];
      caseIds.push(ticket.caseId);
      assigned.set(assignment.topicId, caseIds);
      continue;
    }
    if (assignment.state === 'unknown') unknown += 1;
    else if (assignment.state === 'ambiguous') ambiguous += 1;
    else insufficient += 1;
  }

  const terminal = facts.tickets.length - pending - stale - missing;
  const assignedByTopic: Record<string, number> = {};
  const caseIdsByTopic: Record<string, readonly string[]> = {};
  for (const topicId of [...assigned.keys()].sort(compareCodepoints)) {
    const caseIds = [...(assigned.get(topicId) ?? [])].sort(compareCodepoints);
    assignedByTopic[topicId] = caseIds.length;
    caseIdsByTopic[topicId] = caseIds.slice(0, 20);
  }
  const denominator = terminal - offMapping;
  return {
    window,
    mapping: facts.mapping,
    total: facts.tickets.length,
    terminal,
    pending,
    stale,
    missing,
    assignedByTopic,
    caseIdsByTopic,
    unknown,
    ambiguous,
    insufficient,
    offMapping,
    denominator,
    empty: denominator === 0,
  };
}

function buildDrivers(input: {
  readonly prior: WindowSummary;
  readonly current: WindowSummary;
  readonly rankingAllowed: boolean;
  readonly thresholds: TrendThresholds;
}): DriverComparison[] {
  const topicIds = [
    ...new Set([...Object.keys(input.prior.assignedByTopic), ...Object.keys(input.current.assignedByTopic)]),
  ];
  const measurable = input.prior.denominator > 0 && input.current.denominator > 0;
  const gainDenominator = measurable ? input.prior.denominator * input.current.denominator : 0;

  const rows = topicIds.map((topicId) => {
    const priorCount = input.prior.assignedByTopic[topicId] ?? 0;
    const currentCount = input.current.assignedByTopic[topicId] ?? 0;
    const countChange = currentCount - priorCount;
    // Exact integer gain, shared by every topic of the comparison.
    const gainNumerator = measurable ? currentCount * input.prior.denominator - priorCount * input.current.denominator : 0;
    const flagged =
      input.rankingAllowed &&
      measurable &&
      currentCount >= input.thresholds.minCurrentCount &&
      countChange >= input.thresholds.minCountIncrease &&
      100 * gainNumerator >= input.thresholds.minShareGainPp * gainDenominator;
    return {
      topicId,
      priorCount,
      currentCount,
      countChange,
      gainNumerator,
      measurable,
      flagged,
      isNew: measurable && priorCount === 0 && currentCount > 0,
      supportingCaseIds: input.current.caseIdsByTopic[topicId] ?? [],
    };
  });

  rows.sort((left, right) =>
    input.rankingAllowed
      ? right.gainNumerator - left.gainNumerator ||
        right.countChange - left.countChange ||
        compareCodepoints(left.topicId, right.topicId)
      : compareCodepoints(left.topicId, right.topicId),
  );

  return rows.map((row) => {
    const priorSharePp = sharePp(row.priorCount, input.prior.denominator);
    const currentSharePp = sharePp(row.currentCount, input.current.denominator);
    return {
      topicId: row.topicId,
      priorCount: row.priorCount,
      currentCount: row.currentCount,
      countChange: row.countChange,
      ...(priorSharePp === undefined ? {} : { priorSharePp }),
      ...(currentSharePp === undefined ? {} : { currentSharePp }),
      ...(row.measurable ? { shareGainPp: Math.round((row.gainNumerator * 1000) / gainDenominator) / 10 } : {}),
      isNew: row.isNew,
      flagged: row.flagged,
      supportingCaseIds: [...row.supportingCaseIds],
    };
  });
}

/** One decimal place of `100 * count / denominator`, or nothing when the cohort is empty. */
function sharePp(count: number, denominator: number): number | undefined {
  if (denominator === 0) return undefined;
  return Math.round((count * 1000) / denominator) / 10;
}

function withinWindow(window: AnalyticsWindow, at: string): boolean {
  const instant = Date.parse(at);
  return instant >= Date.parse(window.from) && instant < Date.parse(window.to);
}

function compareCodepoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function digestOf(input: TrendComparisonInput, thresholds: TrendThresholds): string {
  // Arrival order is not one of the facts. The same window read again in another order has to
  // digest identically, or a replay cannot be recognised as one, so the tickets are hashed in
  // canonical case-id order. A ticket's own fields stay exactly as given.
  const windowFacts = (facts: TrendWindowFacts): unknown => ({
    window: facts.window,
    mapping: facts.mapping,
    reconciledAtWatermark: facts.reconciledAtWatermark,
    inventoryReconciled: facts.inventoryReconciled,
    scanned: facts.scanned,
    tickets: [...facts.tickets]
      .sort((left, right) => compareCodepoints(left.caseId, right.caseId))
      .map((ticket) => ({
        caseId: ticket.caseId,
        createdAt: ticket.createdAt,
        primaryChannel: ticket.primaryChannel,
        work: ticket.work,
        assignment: ticket.assignment,
      })),
  });
  return domainInputDigest({
    companyId: input.companyId,
    filtersKey: input.filtersKey,
    watermark: input.watermark,
    clock: input.clock,
    thresholds: { ...thresholds },
    prior: windowFacts(input.prior),
    current: windowFacts(input.current),
  });
}
