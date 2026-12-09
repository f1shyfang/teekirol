/**
 * Coach draft data from a proven driver.
 *
 * A draft exists only when the comparison is ready *and* the driver is flagged *and* the
 * disclosure pattern has a proven triple behind it. Anything less is recorded as a skip
 * with its reason, because a suggestion built on an unflagged driver, an unfinished window
 * or an offer without delivery proof is a claim the evidence does not carry.
 *
 * The draft is data, not a message: it carries an observed pattern, an editable
 * recommendation, the trial metric, its limitations, the supporting cases, the cited
 * evidence and the controls that were *not* counted. It is not sent to anyone, and nothing
 * in the runtime reads it for prompts, routing, policy or staff action.
 */
import type {
  AnalyticsDefinitionPin,
  AnalyticsEvidencePointer,
  AnalyticsWindow,
  Channel,
  FeeDisclosurePattern,
  Workflow,
} from '@teekirol/shared-types';

import type { FeeDisclosureReduction } from './fee-disclosure.js';
import { domainInputDigest } from './input-digest.js';
import type { TrendComparison } from './trends.js';

export interface CoachCaseFact {
  readonly caseId: string;
  readonly channel: Channel;
  readonly workflow: Workflow;
}

export interface CoachingDraftInput {
  readonly companyId: string;
  readonly comparison: TrendComparison;
  /** The disclosure reduction for a case that belongs to the flagged driver. */
  readonly disclosure: FeeDisclosureReduction;
  /** All current-window reductions, including the control cases. */
  readonly cohort?: readonly FeeDisclosureReduction[];
  /** Channel and workflow mix for the cases a draft cites. */
  readonly cases: readonly CoachCaseFact[];
  readonly definitions: AnalyticsDefinitionPin;
  readonly pattern: FeeDisclosurePattern;
  /** The comparison driver this pattern explains, named explicitly by the caller. */
  readonly feeDriverTopicId: string;
  readonly proposedOwnerActorId?: string;
}

export interface CoachControl {
  readonly offerId: string;
  readonly kind: 'comparable_without_finding' | 'excluded';
  readonly detail: string;
}

export interface CoachDraft {
  /** One draft per pattern, window, driver and taxonomy version. */
  readonly dedupeKey: string;
  readonly patternId: string;
  readonly patternVersion: string;
  readonly reasonCode: string;
  readonly driverTopicId: string;
  readonly window: AnalyticsWindow;
  readonly taxonomyId: string;
  readonly taxonomyVersion: string;
  readonly observedPattern: string;
  readonly baseline: string;
  readonly recommendation: string;
  readonly trialMetric: string;
  readonly limitations: string;
  readonly supportingCases: readonly string[];
  readonly evidence: readonly AnalyticsEvidencePointer[];
  readonly channelMix: Readonly<Record<string, number>>;
  readonly workflowMix: Readonly<Record<string, number>>;
  readonly uncertainty: readonly string[];
  readonly proposedOwnerActorId?: string;
  /** Offers that were comparable or excluded and produced no finding. */
  readonly controls: readonly CoachControl[];
}

export type CoachSkipReason =
  | 'comparison_not_ready'
  | 'driver_not_found'
  | 'driver_not_flagged'
  | 'pattern_mismatch'
  | 'evidence_outside_driver'
  | 'no_proven_pattern';

export interface CoachingDraftSet {
  readonly companyId: string;
  readonly window: AnalyticsWindow;
  readonly drafts: readonly CoachDraft[];
  readonly skipped: readonly { readonly reason: CoachSkipReason; readonly detail: string }[];
  readonly inputDigest: string;
}

export function draftCoachingProposals(input: CoachingDraftInput): CoachingDraftSet {
  const { comparison, disclosure, pattern } = input;
  const cohort = input.cohort ?? [disclosure];
  if (cohort.some((entry) => entry.companyId !== input.companyId)) {
    throw new TypeError('fee cohort evidence must belong to the drafting company');
  }
  if (comparison.companyId !== input.companyId || disclosure.companyId !== input.companyId) {
    throw new TypeError('the comparison and the disclosure must belong to the drafting company');
  }
  if (Date.parse(disclosure.asOf) < Date.parse(comparison.current.window.to)) {
    throw new TypeError('the disclosure must be read at or after the current window closes');
  }

  const skipped: { reason: CoachSkipReason; detail: string }[] = [];
  const base = {
    companyId: input.companyId,
    window: comparison.current.window,
    inputDigest: domainInputDigest({
      companyId: input.companyId,
      comparisonDigest: comparison.inputDigest,
      disclosureDigests: cohort.map((entry) => entry.inputDigest).sort(),
      pattern: { ...pattern },
      feeDriverTopicId: input.feeDriverTopicId,
      definitions: input.definitions,
      cases: input.cases.map((fact) => ({ caseId: fact.caseId, channel: fact.channel, workflow: fact.workflow })),
    }),
  };

  if (!comparison.ready) {
    return {
      ...base,
      drafts: [],
      skipped: [
        {
          reason: 'comparison_not_ready',
          detail: `the comparison is blocked by ${comparison.readiness.prior.blocking.concat(comparison.readiness.current.blocking).join(', ') || comparison.suppressedBy || 'unknown work'}`,
        },
      ],
    };
  }

  const driver = comparison.drivers.find((entry) => entry.topicId === input.feeDriverTopicId);
  if (driver === undefined) {
    return {
      ...base,
      drafts: [],
      skipped: [{ reason: 'driver_not_found', detail: `${input.feeDriverTopicId} has no ticket in either window` }],
    };
  }
  if (!driver.flagged) {
    return {
      ...base,
      drafts: [],
      skipped: [
        {
          reason: 'driver_not_flagged',
          detail: `${input.feeDriverTopicId} is ${driver.currentCount} of ${comparison.current.denominator}, which does not meet the fixture thresholds`,
        },
      ],
    };
  }
  if (disclosure.reasonCode !== pattern.reasonCode || disclosure.patternVersion !== pattern.patternVersion) {
    return {
      ...base,
      drafts: [],
      skipped: [
        {
          reason: 'pattern_mismatch',
          detail: `the disclosure reports ${disclosure.patternId}@${disclosure.patternVersion} ${disclosure.reasonCode}`,
        },
      ],
    };
  }
  if (!driver.supportingCaseIds.includes(disclosure.caseId)) {
    return {
      ...base,
      drafts: [],
      skipped: [
        {
          reason: 'evidence_outside_driver',
          detail: `case ${disclosure.caseId} is not one of the ${input.feeDriverTopicId} tickets in the current window`,
        },
      ],
    };
  }
  if (disclosure.findings.length === 0) {
    return {
      ...base,
      drafts: [],
      skipped: [
        {
          reason: 'no_proven_pattern',
          detail: `no comparable offer of case ${disclosure.caseId} omitted the fee before the customer asked`,
        },
      ],
    };
  }

  const findingsInCohort = cohort.flatMap((entry) => entry.findings);
  const sources = [...new Set(cohort.filter((entry) => entry.findings.length > 0).map((entry) => entry.caseId))];
  if (
    new Set(cohort.map((entry) => entry.caseId)).size !== cohort.length ||
    cohort.some((entry) =>
      entry.reviewRequired || entry.reasonCode !== pattern.reasonCode ||
      entry.patternVersion !== pattern.patternVersion ||
      Date.parse(entry.asOf) < Date.parse(comparison.current.window.to),
    ) ||
    sources.some((caseId) => !driver.supportingCaseIds.includes(caseId)) ||
    findingsInCohort.length * 3 > 40
  ) {
    return {
      ...base, drafts: [],
      skipped: [{ reason: 'evidence_outside_driver', detail: 'The bounded cohort cannot publish a complete cited draft.' }],
    };
  }
  const supportingCases = sources.sort(compareCodepoints);
  const citedCases = input.cases.filter((fact) => supportingCases.includes(fact.caseId));
  const evidence = findingsInCohort
    .flatMap((finding) => [finding.offerEvidence, finding.deliveryEvidence, finding.followUpEvidence]);

  const priorCount = driver.priorCount;
  const priorDenominator = comparison.prior.denominator;
  const currentCount = driver.currentCount;
  const currentDenominator = comparison.current.denominator;
  const comparables = cohort.reduce((count, entry) => count + entry.metric.comparableOffers, 0);
  const feeQuestions = cohort.reduce((count, entry) => count + entry.metric.feeQuestionOffers, 0);
  const findings = findingsInCohort.length;
  const offers = cohort.flatMap((entry) => entry.comparables);
  const excludedOffers = cohort.flatMap((entry) => entry.excluded);

  const controls: CoachControl[] = [
    ...offers
      .filter((offer) => !findingsInCohort.some((finding) => finding.offerId === offer.offerId))
      .map((offer) => ({
        offerId: offer.offerId,
        kind: 'comparable_without_finding' as const,
        detail: offer.feePresent
          ? 'the delivered offer showed the quoted fee'
          : `the ${offer.followUp === 'none' ? 'observed interval closed with no customer turn' : 'first customer turn did not ask about the fee'}`,
      })),
    ...excludedOffers.map((offer) => ({
      offerId: offer.offerId,
      kind: 'excluded' as const,
      detail: `${offer.reason}: ${offer.detail}`,
    })),
  ].slice(0, 20);

  const uncertainty: string[] = ['association_not_causation'];
  if (excludedOffers.length > 0) uncertainty.push('offers_without_complete_proof_excluded');
  if (comparison.current.denominator < comparison.thresholds.minCurrentCount * 4) {
    uncertainty.push('small_current_cohort');
  }
  if (feeQuestions < comparables) {
    uncertainty.push('not_every_comparable_offer_asked');
  }

  const draft: CoachDraft = {
    dedupeKey: `${pattern.patternId}@${pattern.patternVersion}:${input.feeDriverTopicId}:${comparison.current.window.from}:${comparison.mapping.version}`,
    patternId: pattern.patternId,
    patternVersion: pattern.patternVersion,
    reasonCode: pattern.reasonCode,
    driverTopicId: input.feeDriverTopicId,
    window: comparison.current.window,
    taxonomyId: comparison.mapping.taxonomyId,
    taxonomyVersion: comparison.mapping.version,
    observedPattern: `${currentCount} of ${currentDenominator} tickets in ${comparison.current.window.from} to ${comparison.current.window.to} carried the ${input.feeDriverTopicId} driver, against ${priorCount} of ${priorDenominator} in the prior week. ${findings} of ${comparables} comparable offers omitted the quoted fee before the customer asked about it.`,
    baseline: `Prior week ${priorCount}/${priorDenominator}, current week ${currentCount}/${currentDenominator}; comparable offers ${comparables}, fee questions ${feeQuestions}, omissions ${findings}.`,
    recommendation:
      'State the quoted fee, with its amount and currency, in the booking offer before asking the customer to confirm the change.',
    trialMetric: `Comparable offers followed by a fee question divided by all comparable offers, measured over two adjacent seven-day windows with the omitted-fee subset reported separately. Baseline ${feeQuestions}/${comparables}. For each trial window, recheck that the quoted amount and currency are accurate against the in-force quote before comparing follow-up rates.`,
    limitations:
      `Of ${comparables} comparable offers, ${comparables - findings} had no omission finding. Controls include offers that displayed the in-force fee and offers where the first substantive response did not ask about it. ${excludedOffers.length} offers lacked comparable proof. Counts describe association. The trial includes quoted offers.`,
    supportingCases,
    evidence,
    channelMix: mixOf(citedCases.map((fact) => fact.channel)),
    workflowMix: mixOf(citedCases.map((fact) => fact.workflow)),
    uncertainty,
    ...(input.proposedOwnerActorId === undefined ? {} : { proposedOwnerActorId: input.proposedOwnerActorId }),
    controls,
  };

  return { ...base, drafts: [draft], skipped };
}

function mixOf(values: readonly string[]): Record<string, number> {
  const mix: Record<string, number> = {};
  for (const value of [...values].sort(compareCodepoints)) {
    mix[value] = (mix[value] ?? 0) + 1;
  }
  return mix;
}

function compareCodepoints(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
