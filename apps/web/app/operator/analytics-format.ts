/**
 * Wording and small derivations for the Coach views.
 *
 * Labels come from the analytics vocabulary, not from prose invented in a template, and
 * every state carries a visible word beside its colour as DESIGN.md asks. The functions
 * here are pure so the templates stay declarative and the wording can be tested without a
 * renderer.
 */
import type {
  CoverageCountView,
  CoverageView,
  DriverView,
  ProposalSummaryView,
  ReadinessView,
  ReportInterval,
  ShadowState,
  TopicState,
  TrendView,
  WindowView,
} from './analytics-api';
import type { Tone } from './format';
import { titleCase } from './format';

export const READINESS_LABELS: Readonly<Record<ReadinessView['state'], string>> = {
  ready: 'Index up to date',
  stale: 'Catching up',
  incomplete: 'Index incomplete',
  paused: 'Coach paused',
};

export const READINESS_TONES: Readonly<Record<ReadinessView['state'], Tone>> = {
  ready: 'success',
  stale: 'warning',
  incomplete: 'warning',
  paused: 'neutral',
};

export const READINESS_REASON_LABELS: Readonly<Record<string, string>> = {
  backfill_incomplete: 'The inventory scan has not finished',
  unconsumed_changes: 'Source changes are waiting to be read',
  pending_work: 'Assessments are still running',
  source_expired: 'Some source evidence has expired',
  worker_paused: 'The evaluator is switched off',
};

export const QA_STATE_LABELS: Readonly<Record<string, string>> = {
  scored: 'Scored',
  pending: 'Pending',
  unscored: 'Not scored',
};

export const UNSCORED_REASON_LABELS: Readonly<Record<string, string>> = {
  no_applicable_criterion: 'No criterion applied',
  criterion_unassessable: 'A criterion could not be assessed',
  rubric_weight_missing: 'The rubric has no weight for a criterion',
  insufficient_source_evidence: 'Not enough source evidence',
  source_expired: 'The source evidence expired',
  no_active_rubric: 'No rubric was active',
  evaluator_unavailable: 'The evaluator was unavailable',
  input_over_limit: 'The conversation was too large to assess',
  exhausted_retries: 'Retries were exhausted',
};

/** How one finding reads, distinct from the ticket-level QA state. */
export const CRITERION_STATE_LABELS: Readonly<Record<string, string>> = {
  unknown: 'Unknown',
  inapplicable: 'Not applicable',
};

export const CRITERION_REASON_LABELS: Readonly<Record<string, string>> = {
  claim_matches_observed_reference: 'The claim matches the reference the reply could see',
  claim_reference_mismatch: 'The claim does not match the operation reference',
  claim_operation_unresolved: 'The operation was unresolved when the reply was sent',
  premature_success: 'Success was claimed before the operation settled',
  pending_update_grounded: 'The pending update matches what was known at the time',
  pending_update_unsettled_unknown: 'The pending update was issued while the outcome was unknown',
  next_step_complete: 'The next step named the actor and the timing',
  next_step_partial: 'The next step named only one of actor or timing',
  next_step_missing: 'No next step was given',
  next_step_not_required: 'No next step was due',
  expected_proof_missing: 'The expected proof is missing',
  turn_ordering_unprovable: 'The order of the turns cannot be proved',
  no_applicable_turn: 'No turn applied',
  predicate_not_met: 'The criterion did not apply',
  insufficient_source_evidence: 'Not enough source evidence',
  unsupported_language: 'The language is not supported',
  source_expired: 'The source evidence expired',
  voice_span_withheld: 'Part of the voice turn was withheld',
};

export const TOPIC_STATE_LABELS: Readonly<Record<TopicState, string>> = {
  assigned: 'Assigned',
  unknown: 'Unknown',
  ambiguous: 'Ambiguous',
  insufficient: 'Not enough material',
};

export const TOPIC_STATE_TONES: Readonly<Record<TopicState, Tone>> = {
  assigned: 'info',
  unknown: 'neutral',
  ambiguous: 'warning',
  insufficient: 'warning',
};

export const TOPIC_UNKNOWN_REASON_LABELS: Readonly<Record<string, string>> = {
  no_phrase_matched: 'No topic phrase matched',
  phrase_ambiguity: 'Two topics matched the same turn',
  insufficient_material: 'The turn had too little to classify',
  source_expired: 'The source evidence expired',
  outside_supported_language: 'The language is not supported',
};

/** The shadow ledger has its own vocabulary, and it is never mixed with the QA result. */
export const SHADOW_STATE_LABELS: Readonly<Record<ShadowState, string>> = {
  excluded: 'Excluded',
  hold: 'Held for evidence',
  no_unit: 'No unit',
  pending: 'Observation running',
  eligible: 'Eligible (shadow)',
  retracted: 'Retracted',
};

export const SHADOW_STATE_TONES: Readonly<Record<ShadowState, Tone>> = {
  excluded: 'danger',
  hold: 'warning',
  no_unit: 'neutral',
  pending: 'info',
  eligible: 'success',
  retracted: 'danger',
};

export const SHADOW_GATE_LABELS: Readonly<Record<string, string>> = {
  historical_escalation: 'Any escalation on the ticket',
  confirmed_bad_effect: 'A confirmed wrong or unauthorised effect',
  reversal: 'A reversed effect',
  upheld_bad_resolution: 'An upheld bad-resolution finding',
  undisposed_customer_contact: 'Customer contact after resolution',
  active_dispute: 'An open dispute',
  reviewer_disagreement: 'Reviewers disagree',
  contradictory_records: 'Contradictory records',
  incomplete_history: 'Incomplete history',
  missing_corroboration: 'Missing corroboration',
  noncovered_class: 'Outcome class outside the agreement',
  open_case: 'The case is open',
  awaiting_counterparty: 'Waiting on a counterparty',
  handed_off: 'Handed off',
  reopened: 'Reopened',
  rejected_attempt: 'A rejected attempt',
  unresolved_operation: 'An unresolved operation',
  outstanding_merchant_send: 'A merchant send that may still land',
  matching_confirmation: 'One matching confirmation',
  matching_dispatch_authority: 'Authority at confirmation and dispatch',
  matching_effect: 'A matching final effect',
  observation_period: 'The observation period',
};

export const HOLD_STATE_LABELS: Readonly<Record<'open' | 'cleared' | 'excluded', string>> = {
  open: 'Open',
  cleared: 'Cleared',
  excluded: 'Excluded',
};

export const HOLD_STATE_TONES: Readonly<Record<'open' | 'cleared' | 'excluded', Tone>> = {
  open: 'warning',
  cleared: 'success',
  excluded: 'danger',
};

export const HANDLING_LABELS: Readonly<Record<string, string>> = {
  ai_only: 'AI only',
  human_only: 'Person only',
  mixed: 'AI and person',
  unknown: 'Author unknown',
};

export const PROPOSAL_STATE_LABELS: Readonly<Record<string, string>> = {
  draft: 'Draft',
  submitted: 'Submitted',
  edits_requested: 'Edits requested',
  accepted: 'Accepted for a trial',
  rejected: 'Rejected',
  superseded: 'Superseded',
};

export const PROPOSAL_STATE_TONES: Readonly<Record<string, Tone>> = {
  draft: 'neutral',
  submitted: 'info',
  edits_requested: 'warning',
  accepted: 'success',
  rejected: 'danger',
  superseded: 'neutral',
};

export const DISPOSITION_LABELS: Readonly<Record<string, string>> = {
  disputed: 'Disputed',
  regrade_requested: 'Versioned regrade queued',
  affirmed: 'Affirmed',
  corrected: 'Corrected',
  insufficient_evidence: 'Insufficient evidence',
  accept: 'Accept for a trial',
  reject: 'Reject',
  request_edits: 'Request edits',
  clear_harmless: 'Clear: harmless follow-up',
  clear_corroborated: 'Clear: independently corroborated',
  exclude_transfer_request: 'Exclude: the customer asked for a person',
  exclude_wrong_effect: 'Exclude: the effect was wrong',
  remain_disputed: 'Remain disputed',
};

export const RANKING_SUPPRESSION_LABELS: Readonly<Record<string, string>> = {
  not_comparable: 'The two windows were classified under different taxonomy versions',
  not_ready: 'Both inventories have not settled',
  prior_cohort_empty: 'The prior week had no tickets',
  current_cohort_empty: 'This week has no tickets',
};

export const WINDOW_BLOCKING_LABELS: Readonly<Record<string, string>> = {
  window_open: 'The window has not closed',
  inventory_incomplete: 'The inventory has not reconciled',
  pending_work: 'Assessments are still running',
  stale_work: 'Some assignments are stale',
  missing_work: 'Some tickets have no assignment',
  assignment_mapping_mismatch: 'An assignment used another taxonomy version',
};

/**
 * The last two complete UTC weeks, up to the previous midnight.
 *
 * The console asks for an interval explicitly rather than letting the API guess, and two
 * complete weeks are the shortest span that contains a full comparison.
 */
export function defaultReportInterval(now: Date): ReportInterval {
  const midnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const to = new Date(midnight).toISOString();
  const from = new Date(midnight - 14 * 24 * 60 * 60 * 1000).toISOString();
  return { from, to };
}

/** Move a report interval by whole weeks, so the console can page between fixed windows. */
export function shiftReportInterval(interval: ReportInterval, weeks: number): ReportInterval {
  const shift = weeks * 7 * 24 * 60 * 60 * 1000;
  return {
    from: new Date(Date.parse(interval.from) + shift).toISOString(),
    to: new Date(Date.parse(interval.to) + shift).toISOString(),
  };
}

/** The half-open interval, said once so every panel shows the same bounds. */
export function intervalLabel(interval: ReportInterval): string {
  return `${interval.from} to ${interval.to}`;
}

/** `83.3` for a scored total, and the reason when there is none. */
export function scoreText(total: { readonly kind: 'scored'; readonly score: number } | { readonly kind: 'unscored'; readonly reason: string }): string {
  return total.kind === 'scored'
    ? total.score.toFixed(1)
    : `Not scored — ${UNSCORED_REASON_LABELS[total.reason] ?? titleCase(total.reason)}`;
}

/** The three coverage counts, which always sum to the cohort size. */
export function coverageLine(counts: CoverageCountView): string {
  const base = `${counts.scored} scored · ${counts.pending} pending · ${counts.unscored.reduce((sum, entry) => sum + entry.count, 0)} not scored`;
  return `${base} of ${counts.total}`;
}

/** The unscored reasons, largest first, as the plan asks to report them. */
export function unscoredBreakdown(counts: CoverageCountView): readonly string[] {
  return [...counts.unscored]
    .sort((left, right) => right.count - left.count)
    .map((entry) => `${UNSCORED_REASON_LABELS[entry.reason] ?? titleCase(entry.reason)}: ${entry.count}`);
}

/** The combined workload, stated as numerator and denominator rather than a percentage. */
export function combinedWorkload(coverage: CoverageView): string {
  return `${coverage.combined.numerator} of ${coverage.combined.denominator}`;
}

/** A signed percentage-point change, or a dash when the share is undefined. */
export function shareChange(value: number | undefined): string {
  if (value === undefined) return '—';
  const rounded = Math.round(value * 10) / 10;
  return `${rounded > 0 ? '+' : ''}${rounded} pp`;
}

export function countChange(value: number): string {
  return `${value > 0 ? '+' : ''}${value}`;
}

/** The window's own line: volume, terminal assignments and work still outstanding. */
export function windowLine(view: WindowView): string {
  return `${view.total} tickets · ${view.terminal} settled · ${view.pending} pending`;
}

/**
 * Why a driver has no ranking, or null when it is ranked.
 *
 * A suppressed comparison still shows its counts; only the ranking is withheld, so the
 * sentence names what is missing rather than hiding the panel.
 */
export function rankingNote(trend: TrendView): string | null {
  if (trend.rankingAllowed) return null;
  const reason = trend.rankingSuppressedBy ?? trend.suppressedBy;
  if (reason === undefined) return 'The comparison is not ranked.';
  return RANKING_SUPPRESSION_LABELS[reason] ?? titleCase(reason);
}

/** The sentence a flagged driver needs, with both windows and the threshold beside it. */
export function driverThresholdNote(thresholds: TrendView['thresholds'], driver: DriverView): string {
  const { minCurrentCount, minCountIncrease, minShareGainPp } = thresholds;
  const share =
    driver.shareGainPp === undefined ? 'share undefined' : `${shareChange(driver.shareGainPp)} share`;
  return `${driver.currentCount} this week against ${driver.priorCount} last week (${countChange(driver.countChange)} tickets, ${share}); flagged at ${minCurrentCount}+ tickets, +${minCountIncrease} and +${minShareGainPp} pp.`;
}

/** What the reader is not seeing, said plainly and without naming a case. */
export function withheldNote(driver: DriverView): string | null {
  const parts: string[] = [];
  if (driver.withheldExamples > 0) {
    parts.push(
      `${driver.withheldExamples} ${driver.withheldExamples === 1 ? 'example is' : 'examples are'} withheld because you cannot read ${driver.withheldExamples === 1 ? 'that case' : 'those cases'}`,
    );
  }
  if (driver.withheldControls > 0) {
    parts.push(
      `${driver.withheldControls} ${driver.withheldControls === 1 ? 'control is' : 'controls are'} withheld for the same reason`,
    );
  }
  if (driver.withheldExamples > 0 || driver.withheldControls > 0) {
    parts.push('The description above is withheld when it cites any of them');
  }
  return parts.length === 0 ? null : `${parts.join('. ')}.`;
}

/** A proposal the viewer cannot review, and why. */
export function proposalReviewNote(proposal: ProposalSummaryView): string | null {
  if (proposal.withheldSupportingCases > 0) {
    return `${proposal.withheldSupportingCases} of ${proposal.withheldSupportingCases + proposal.supportingCaseIds.length} supporting cases are outside your case access, so the draft is withheld.`;
  }
  if (proposal.state === 'accepted' || proposal.state === 'rejected') return null;
  if (!proposal.reviewable) return 'Reviewing needs the coaching review grant.';
  return null;
}

/** Readiness in one sentence, with the counts that make it checkable. */
export function readinessLine(readiness: ReadinessView): string {
  const reasons = readiness.reasons.map((reason) => READINESS_REASON_LABELS[reason] ?? titleCase(reason));
  const counts = `${readiness.counts.cases} cases, ${readiness.counts.provisional} unclaimed messages, ${readiness.counts.pendingWork} items in progress`;
  return reasons.length === 0 ? counts : `${counts}. ${reasons.join('; ')}.`;
}

/** True when the report must carry a warning rather than present itself as current. */
export function isStale(readiness: ReadinessView): boolean {
  return readiness.state !== 'ready' || !readiness.inventoryComplete;
}

/** A gate list for the shadow ledger, in the decision table's order. */
export function gateLabels(gates: readonly string[]): string {
  return gates.map((gate) => SHADOW_GATE_LABELS[gate] ?? titleCase(gate)).join(' → ');
}
