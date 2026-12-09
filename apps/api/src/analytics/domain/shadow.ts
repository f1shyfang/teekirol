/**
 * The outcome-based billing decision, as data.
 *
 * This reducer screens one ticket against the agreement effective at ticket creation and
 * answers one question: does the case carry exactly one net shadow unit? It is pure: it
 * reads only the authoritative facts it is handed and an injected UTC clock, and it has no
 * QA, topic or message text in scope at all, so swapping a high, low or missing QA score
 * cannot change the answer.
 *
 * The rows are evaluated in the decision table's order and the trace records that order:
 *
 * 1. an established exclusion — historical escalation, a confirmed bad effect, a reversal,
 *    an upheld bad resolution, or a dispatch that was not the customer's authority. A hold an
 *    independent reviewer *excluded* for a transfer request or a confirmed wrong effect is
 *    that exclusion, never a cleared concern;
 * 2. a hold for evidence or review, or an outcome class the agreement does not cover. A
 *    decided hold whose disposition cannot be read holds rather than restoring a unit;
 * 3. an unresolved case, hand-off, reopen without a distinct verified re-resolution and a
 *    fresh operation transition, rejected attempt, unknown operation, or a send that may
 *    still reach the merchant;
 * 4. otherwise the positive path: matching confirmation, matching dispatch authority,
 *    matching effect — and then the observation period, which yields one unit only after
 *    the deadline and nothing before it.
 *
 * A unit that was already published is retracted, not re-decided, when a later fact
 * withdraws it; the reason is preserved and the entitlement key never changes.
 *
 * Nothing in these rows is inferred from a case status or from an authorization row merely
 * existing. A positive unit needs the confirmation, the verification revision with its
 * validity at *both* instants, the policy approval and the dispatch time, bound to the same
 * case, booking, workflow, operation key and digest, and none of those instants may be later
 * than the injected clock.
 */
import {
  agreementCovers,
  observationClockSchema,
  positiveShadowDecisionGates,
  shadowEntitlementKey,
  shadowGateSchema,
  shadowReasonIsValid,
  WORKFLOW_ACTION,
  WORKFLOW_RESOURCE_TYPE,
  type AnalyticsEvidencePointer,
  type AnalyticsReasonCode,
  type BookingAgreementVersion,
  type CaseStatus,
  type HoldDispositionKind,
  type ObservationClock,
  type OperationStatus,
  type ResolutionHold,
  type ShadowAuthority,
  type ShadowDecisionState,
  type ShadowGate,
  type Workflow,
} from '@teekirol/shared-types';

import { domainInputDigest } from './input-digest.js';

// ---------------------------------------------------------------------------
// Authoritative facts
// ---------------------------------------------------------------------------

export interface ShadowCaseFacts {
  readonly status: CaseStatus;
  readonly reopen:
    | { readonly kind: 'none' }
    | { readonly kind: 'reopened'; readonly at: string; readonly reResolvedAt?: string };
  /**
   * What the records prove about a hand-off. A routine human-authored turn is not
   * escalation; `not_distinguishable` is a history gap, not a clean answer.
   */
  readonly escalation:
    | { readonly kind: 'none' }
    | { readonly kind: 'routine_human_turn' }
    | { readonly kind: 'escalation'; readonly at: string; readonly evidence: readonly AnalyticsEvidencePointer[] }
    | { readonly kind: 'not_distinguishable' };
  /** An independently established wrong, unauthorized, duplicate or reversed effect. */
  readonly badEffect:
    | { readonly kind: 'none' }
    | {
        readonly kind: 'confirmed_wrong' | 'unauthorized' | 'duplicate' | 'reversed' | 'upheld_bad_resolution';
        readonly evidence: readonly AnalyticsEvidencePointer[];
      };
  readonly dispute: { readonly kind: 'none' } | { readonly kind: 'active' } | { readonly kind: 'resolved' };
  readonly reviewerDisagreement: boolean;
  /** Whether an independent record corroborates the effect, or only a manual outcome does. */
  readonly corroboration: 'independent' | 'manual_outcome_only' | 'missing';
  readonly sourceExpired: boolean;
  readonly correctionRecorded: boolean;
}

export interface ShadowHistoryFacts {
  /** `legacy_gap` is pre-capture history whose escalation/reopen continuity is unprovable. */
  readonly continuity: 'complete' | 'incomplete' | 'legacy_gap';
  readonly capturedFrom: string;
}

export type ShadowOperationFacts =
  | { readonly kind: 'none' }
  | { readonly kind: 'unresolved'; readonly operationId: string; readonly status: OperationStatus }
  | { readonly kind: 'rejected'; readonly operationId: string; readonly verifiedResolution: false }
  | {
      readonly kind: 'resolved';
      readonly operationId: string;
      readonly operationKey: string;
      readonly attemptNumber: number;
      /** The matching resolved transition; the later of the two clock instants. */
      readonly resolvedAt: string;
      readonly connector:
        | { readonly kind: 'success'; readonly reference: string; readonly lookupId: string; readonly at: string }
        | { readonly kind: 'missing' }
        | { readonly kind: 'failure' };
      readonly applied:
        | {
            readonly kind: 'applied';
            readonly appliedAt: string;
            readonly parametersDigest: string;
            readonly bookingId: string;
            readonly targetSlot: string;
            readonly reference: string;
          }
        | { readonly kind: 'not_applied' };
    };

export interface ShadowEffectFacts {
  /** The agreement's outcome class this effect belongs to. */
  readonly outcomeClass: string;
  readonly operation: ShadowOperationFacts;
  readonly approval: { readonly required: boolean; readonly granted: boolean };
}

/** The binding the dispatch guard proved, and what it compared. */
export interface ShadowAuthorityFacts {
  readonly binding: 'present' | 'missing';
  readonly authorizationId?: string;
  readonly scope?: {
    readonly companyId: string;
    readonly caseId: string;
    readonly action: string;
    readonly workflow: Workflow;
    readonly resourceType: string;
    readonly resourceId: string;
    readonly operationId: string;
    readonly operationKey: string;
    readonly permittedActions: readonly string[];
  };
  readonly confirmer?: {
    readonly confirmationId: string;
    readonly actorId: string;
    /** The verified customer the confirmation was made for. */
    readonly subjectActorId: string;
    /** Who actually confirmed, when it was not that customer. */
    readonly confirmedByActorId: string;
    readonly kind: 'customer' | 'operator' | 'automation' | 'system' | 'service';
    readonly parametersDigest: string;
    readonly confirmedAt: string;
    readonly digest: string;
  };
  readonly verification?: {
    readonly confirmationAuthorized: boolean;
    readonly dispatchAuthorized: boolean;
    readonly revision: string;
    /** The verified subject the revision was issued for, when the binding retained it. */
    readonly subjectActorId?: string;
    /** The validity interval in force at the confirmation instant. */
    readonly confirmedValidFrom?: string;
    readonly confirmedValidUntil?: string;
    /** The validity interval in force at the dispatch instant. */
    readonly dispatchedValidFrom?: string;
    readonly dispatchedValidUntil?: string;
  };
  readonly policy?: {
    readonly decisionId: string;
    readonly policyId: string;
    readonly version: string;
    readonly approvalId?: string;
    readonly approved: boolean;
  };
  readonly dispatchAt?: string;
}

/**
 * What an authorized reviewer decided about one held customer turn.
 *
 * The hold row itself only records that a decision exists; the disposition names what it
 * was. A cleared hold needs it to restore anything, and a hold excluded for a transfer
 * request or a confirmed wrong effect is an exclusion rather than a cleared concern.
 */
export interface ShadowHoldDisposition {
  readonly holdId: string;
  readonly kind: HoldDispositionKind;
  readonly revision: number;
  readonly decidedAt: string;
}

/** The current eligible projection this evaluation replaces, if any. */
export interface ShadowPreviousAuthority {
  readonly decisionId: string;
  readonly state: ShadowDecisionState;
  readonly unitCount: 0 | 1;
  readonly observation?: { readonly startsAt: string; readonly deadline: string };
  /** Fingerprint of that decision, so an unchanged recompute publishes nothing. */
  readonly fingerprint?: string;
}

export interface ShadowFacts {
  readonly companyId: string;
  readonly caseId: string;
  readonly workflow: Workflow;
  /** The agreement pinned at ticket creation. */
  readonly agreement: BookingAgreementVersion;
  readonly ticketCreatedAt: string;
  readonly ruleVersion: string;
  readonly configVersion: string;
  /** The injected UTC clock; every comparison is against this instant. */
  readonly clock: string;
  readonly case: ShadowCaseFacts;
  readonly history: ShadowHistoryFacts;
  readonly effect: ShadowEffectFacts;
  readonly authority: ShadowAuthorityFacts;
  /** Holds already opened for post-resolution customer turns of this case. */
  readonly holds: readonly ResolutionHold[];
  /**
   * The dispositions of those holds, when the reader could supply them.
   *
   * A decided hold without its disposition cannot restore a unit: the reducer will not guess
   * whether a reviewer cleared a harmless follow-up or excluded a confirmed wrong effect.
   */
  readonly holdDispositions?: readonly ShadowHoldDisposition[];
  /** Potentially effective merchant sends on any run; `null` when unreadable. */
  readonly outstandingMerchantSends: number | null;
  readonly previous: ShadowPreviousAuthority | null;
}

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

export type ShadowRow = 'exclusion' | 'evidence_or_review' | 'unresolved' | 'positive';

export interface ShadowTraceStep {
  readonly row: ShadowRow;
  readonly gate: ShadowGate;
  /** True when this gate matched, so a reviewer can see the row that decided. */
  readonly matched: boolean;
}

export interface ShadowEvaluation {
  readonly companyId: string;
  readonly caseId: string;
  readonly entitlementKey: string;
  readonly agreementId: string;
  readonly agreementVersion: string;
  readonly ruleVersion: string;
  readonly configVersion: string;
  readonly inputDigest: string;
  readonly state: ShadowDecisionState;
  /** At most one net current unit, whatever the facts say. */
  readonly unitCount: 0 | 1;
  readonly gates: readonly ShadowGate[];
  readonly reasons: readonly AnalyticsReasonCode[];
  readonly observation?: ObservationClock;
  readonly observationHours?: number;
  readonly authority?: ShadowAuthority;
  readonly retraction?: { readonly reason: AnalyticsReasonCode; readonly at: string };
  /** The gates examined, in the decision table's own order. */
  readonly trace: readonly ShadowTraceStep[];
  readonly supersedesDecisionId?: string;
  /** The digest of this decision, stored with it so the next run can detect a no-op. */
  readonly decisionFingerprint: string;
  /** True when the previous revision already says this, so the worker publishes nothing. */
  readonly unchangedFromPrevious: boolean;
  readonly asOf: string;
}

// ---------------------------------------------------------------------------
// Decision-table vocabulary
// ---------------------------------------------------------------------------

const CANONICAL_GATES: readonly ShadowGate[] = shadowGateSchema.options;

/** The gate a reason is recorded under, so `gates` and `reasons` cannot disagree. */
const GATE_FOR_REASON: Readonly<Record<string, ShadowGate>> = {
  historical_escalation: 'historical_escalation',
  confirmed_bad_effect: 'confirmed_bad_effect',
  unauthorized_effect: 'confirmed_bad_effect',
  reversed_effect: 'reversal',
  upheld_bad_resolution: 'upheld_bad_resolution',
  wrong_confirmer_subject: 'matching_dispatch_authority',
  operator_only_confirmation: 'matching_dispatch_authority',
  wrong_verified_booking: 'matching_dispatch_authority',
  noncovered_outcome_class: 'noncovered_class',
  undisposed_customer_contact: 'undisposed_customer_contact',
  active_dispute: 'active_dispute',
  reviewer_disagreement: 'reviewer_disagreement',
  contradictory_records: 'contradictory_records',
  incomplete_history: 'incomplete_history',
  missing_historical_binding: 'missing_corroboration',
  unreadable_delivery_history: 'outstanding_merchant_send',
  open_case: 'open_case',
  handed_off: 'handed_off',
  reopened_pending_re_resolution: 'reopened',
  rejected_attempt: 'rejected_attempt',
  unresolved_operation: 'unresolved_operation',
  outstanding_merchant_send: 'outstanding_merchant_send',
  observation_period_running: 'observation_period',
  verified_booking_change: 'observation_period',
  post_resolution_contact: 'undisposed_customer_contact',
  case_reopened: 'reopened',
  evidence_expired: 'incomplete_history',
  correction_recorded: 'contradictory_records',
};

const ROW_OF_GATE: Readonly<Record<ShadowGate, ShadowRow>> = buildRowIndex();

function buildRowIndex(): Record<ShadowGate, ShadowRow> {
  const rows: ShadowRow[] = ['exclusion', 'evidence_or_review', 'unresolved', 'positive'];
  const starts = [
    CANONICAL_GATES.indexOf('historical_escalation'),
    CANONICAL_GATES.indexOf('undisposed_customer_contact'),
    CANONICAL_GATES.indexOf('open_case'),
    CANONICAL_GATES.indexOf('matching_confirmation'),
  ];
  const index: Partial<Record<ShadowGate, ShadowRow>> = {};
  rows.forEach((row, position) => {
    const from = starts[position];
    const to = position + 1 < starts.length ? starts[position + 1] : CANONICAL_GATES.length;
    for (const gate of CANONICAL_GATES.slice(from, to)) index[gate] = row;
  });
  return index as Record<ShadowGate, ShadowRow>;
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

export function evaluateShadowEligibility(facts: ShadowFacts): ShadowEvaluation {
  validate(facts);
  const clock = Date.parse(facts.clock);

  const exclusion = exclusionRow(facts);
  if (exclusion.length > 0) return decide(facts, 'excluded', exclusion, 0);

  if (!agreementCovers(facts.agreement, facts.effect.outcomeClass)) {
    return decide(facts, 'excluded', ['noncovered_outcome_class'], 1);
  }

  const holds = holdRow(facts);
  if (holds.length > 0) return decide(facts, 'hold', holds, 1);

  const blockers = blockerRow(facts);
  if (blockers.length > 0) return decide(facts, 'no_unit', blockers, 2);

  const positive = positiveRow(facts, clock);
  return decide(facts, positive.state, positive.reasons, 3, positive.observation);
}

/** Row 1: every established exclusion, with all of its applicable reasons. */
function exclusionRow(facts: ShadowFacts): AnalyticsReasonCode[] {
  const reasons: AnalyticsReasonCode[] = [];
  const add = (reason: AnalyticsReasonCode): void => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  const escalation = facts.case.escalation;
  if (escalation.kind === 'escalation') add('historical_escalation');
  // A persisted hand-off is escalation evidence even after the case returns to automation.
  if (facts.case.status === 'handed_off') add('historical_escalation');

  const badEffect = facts.case.badEffect;
  if (badEffect.kind === 'confirmed_wrong' || badEffect.kind === 'duplicate') add('confirmed_bad_effect');
  else if (badEffect.kind === 'unauthorized') add('unauthorized_effect');
  else if (badEffect.kind === 'reversed') add('reversed_effect');
  else if (badEffect.kind === 'upheld_bad_resolution') add('upheld_bad_resolution');

  if (facts.authority.binding === 'present') {
    const confirmer = facts.authority.confirmer;
    if (confirmer !== undefined) {
      if (confirmer.confirmedByActorId !== confirmer.subjectActorId) {
        // Confirmation by anyone other than the verified customer is not their authority.
        add(confirmer.confirmedByActorId === confirmer.actorId ? 'operator_only_confirmation' : 'wrong_confirmer_subject');
      }
    }
    const verification = facts.authority.verification;
    if (verification !== undefined) {
      if (!verification.confirmationAuthorized) add('unauthorized_effect');
      if (!verification.dispatchAuthorized) add('unauthorized_effect');
      // A revision issued for another verified subject is not this customer's authority.
      if (
        verification.subjectActorId !== undefined &&
        confirmer !== undefined &&
        verification.subjectActorId !== confirmer.subjectActorId
      ) {
        add('wrong_confirmer_subject');
      }
    }
    const applied = appliedOf(facts);
    const scope = facts.authority.scope;
    if (applied !== null && scope !== undefined && scope.resourceId !== applied.bookingId) {
      // The effect changed a different booking from the one the customer verified.
      add('wrong_verified_booking');
    }
  }

  // A reviewer who excluded a held turn for a transfer request or a confirmed wrong effect
  // established an exclusion; it does not become a clearance when the hold row is closed.
  for (const hold of facts.holds) {
    if (hold.state !== 'excluded') continue;
    const disposition = readDisposition(facts, hold);
    if (disposition === 'missing' || disposition === 'stale' || disposition === 'conflicting') continue;
    const reason = DISPOSITION_EXCLUSIONS[disposition.kind];
    if (reason !== undefined) add(reason);
  }

  return reasons;
}

/** The exclusions an authorized reviewer's hold disposition establishes. */
const DISPOSITION_EXCLUSIONS: Partial<Record<HoldDispositionKind, AnalyticsReasonCode>> = {
  exclude_transfer_request: 'historical_escalation',
  exclude_wrong_effect: 'confirmed_bad_effect',
};

/** Row 2: holds for evidence or review, and outcomes outside the agreement. */
function holdRow(facts: ShadowFacts): AnalyticsReasonCode[] {
  const reasons: AnalyticsReasonCode[] = [];
  const add = (reason: AnalyticsReasonCode): void => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  for (const reason of holdProblems(facts)) add(reason);
  if (facts.case.dispute.kind === 'active') add('active_dispute');
  if (facts.case.reviewerDisagreement) add('reviewer_disagreement');
  if (facts.case.escalation.kind === 'not_distinguishable') add('incomplete_history');
  if (facts.history.continuity !== 'complete') add('incomplete_history');
  // Expired or corrected proof cannot carry a positive unit; both wait for an authorized
  // recomputation rather than being read as a clean result.
  if (facts.case.sourceExpired) add('incomplete_history');
  if (facts.case.correctionRecorded) add('contradictory_records');
  if (facts.outstandingMerchantSends === null) add('unreadable_delivery_history');

  for (const reason of proofGaps(facts)) add(reason);
  return reasons;
}

/**
 * What each hold still means.
 *
 * An open hold is undisposed contact. A hold a reviewer closed is only as strong as its
 * disposition: a cleared hold that carries an exclusion, or a decided hold whose disposition
 * is missing, stale or contradicts the hold revision, holds for review instead of restoring
 * an eligible unit.
 */
function holdProblems(facts: ShadowFacts): AnalyticsReasonCode[] {
  const reasons: AnalyticsReasonCode[] = [];
  const add = (reason: AnalyticsReasonCode): void => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  for (const hold of facts.holds) {
    const disposition = readDisposition(facts, hold);
    const readable = disposition !== 'missing' && disposition !== 'stale' && disposition !== 'conflicting';
    if (hold.state === 'open') {
      add('undisposed_customer_contact');
      // An objection still under investigation is a dispute, not silence.
      if (readable && disposition.kind === 'remain_disputed') add('active_dispute');
      continue;
    }
    if (!readable) {
      add('contradictory_records');
      continue;
    }
    const excludes =
      disposition.kind === 'exclude_transfer_request' || disposition.kind === 'exclude_wrong_effect';
    if (hold.state === 'excluded' && !excludes) add('contradictory_records');
    if (hold.state === 'cleared' && (excludes || disposition.kind === 'remain_disputed')) {
      add('contradictory_records');
    }
  }
  return reasons;
}

/**
 * The disposition recorded for one hold, or why it cannot be read.
 *
 * A revision the hold does not name is stale, and two kinds recorded for one revision are
 * two answers to one question.
 */
function readDisposition(
  facts: ShadowFacts,
  hold: ResolutionHold,
): ShadowHoldDisposition | 'missing' | 'stale' | 'conflicting' {
  const candidates = (facts.holdDispositions ?? []).filter((entry) => entry.holdId === hold.holdId);
  if (candidates.length === 0) return 'missing';
  const latest = candidates.reduce((left, right) => (right.revision > left.revision ? right : left));
  if (candidates.some((entry) => entry.revision === latest.revision && entry.kind !== latest.kind)) {
    return 'conflicting';
  }
  if (latest.revision !== hold.dispositionRevision) return 'stale';
  return latest;
}

/**
 * The proof a positive unit needs, gathered as holds.
 *
 * These are evaluated as holds rather than failures: a missing binding, an uncorroborated
 * manual outcome or two records that disagree leave the question open for a reviewer.
 */
function proofGaps(facts: ShadowFacts): AnalyticsReasonCode[] {
  const operation = facts.effect.operation;
  if (operation.kind !== 'resolved') return [];
  const reasons: AnalyticsReasonCode[] = [];
  const hold = (reason: AnalyticsReasonCode): void => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  if (facts.case.corroboration !== 'independent') hold('missing_historical_binding');
  // A positive unit must cite the customer's own confirmation, so a missing binding holds
  // whether or not the agreement names historical authority as a requirement.
  if (facts.authority.binding === 'missing') hold('missing_historical_binding');
  if (operation.connector.kind !== 'success') hold('missing_historical_binding');
  if (operation.applied.kind !== 'applied') hold('missing_historical_binding');
  if (facts.effect.approval.required && !facts.effect.approval.granted) hold('missing_historical_binding');
  if (contradictoryRecords(facts)) hold('contradictory_records');
  for (const reason of authorityProofGaps(facts)) hold(reason);
  return reasons;
}

/**
 * Every gate the positive row names has to be proved by the binding, not assumed.
 *
 * An authorization row that exists is not an authorization: the verification revision has to
 * show success at *both* instants, its validity has to cover those instants, the subject it
 * was issued for has to be the confirming customer, the policy record has to say the
 * approval was granted, and the dispatch time has to be retained. With the fixture
 * agreement's historical-authority requirement all of that is mandatory; without it, each
 * proof that is present is still checked strictly, and nothing is read from a status.
 */
function authorityProofGaps(facts: ShadowFacts): AnalyticsReasonCode[] {
  const authority = facts.authority;
  if (authority.binding !== 'present') return [];
  const reasons: AnalyticsReasonCode[] = [];
  const hold = (reason: AnalyticsReasonCode): void => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };
  const required = facts.agreement.requiresHistoricalAuthority;

  const confirmer = authority.confirmer;
  const verification = authority.verification;
  const policy = authority.policy;
  const dispatchAt = authority.dispatchAt;

  if (confirmer === undefined || authority.scope === undefined) hold('missing_historical_binding');
  if (dispatchAt === undefined) hold('missing_historical_binding');

  if (verification === undefined) {
    if (required) hold('missing_historical_binding');
  } else {
    if (!verification.confirmationAuthorized || !verification.dispatchAuthorized) {
      hold('missing_historical_binding');
    }
    if (verification.subjectActorId === undefined && required) hold('missing_historical_binding');
    const intervals: readonly (readonly [string | undefined, string | undefined, string | undefined])[] = [
      [confirmer?.confirmedAt, verification.confirmedValidFrom, verification.confirmedValidUntil],
      [dispatchAt, verification.dispatchedValidFrom, verification.dispatchedValidUntil],
    ];
    for (const [instant, from, until] of intervals) {
      if (from === undefined && until === undefined) {
        if (required) hold('missing_historical_binding');
        continue;
      }
      if (!coversInstant(instant, from, until)) hold('missing_historical_binding');
    }
  }

  if (policy === undefined) {
    if (required) hold('missing_historical_binding');
  } else if (!policy.approved) {
    // An approval the policy did not grant cannot carry a unit, whatever else is present.
    hold('missing_historical_binding');
  }

  const operation = facts.effect.operation;
  if (operation.kind !== 'resolved') return reasons;
  const appliedAt = operation.applied.kind === 'applied' ? operation.applied.appliedAt : undefined;
  const clock = Date.parse(facts.clock);
  for (const at of [
    confirmer?.confirmedAt,
    dispatchAt,
    appliedAt,
    operation.resolvedAt,
    operation.connector.kind === 'success' ? operation.connector.at : undefined,
  ]) {
    // A record that only exists after the as-of instant cannot be read as proof.
    if (at !== undefined && Date.parse(at) > clock) hold('contradictory_records');
  }
  if (confirmer !== undefined && dispatchAt !== undefined && Date.parse(confirmer.confirmedAt) > Date.parse(dispatchAt)) {
    hold('contradictory_records');
  }
  if (confirmer !== undefined && appliedAt !== undefined && Date.parse(confirmer.confirmedAt) > Date.parse(appliedAt)) {
    hold('contradictory_records');
  }
  return reasons;
}

/** True when `at` falls inside the half-open validity interval that was retained. */
function coversInstant(at: string | undefined, from: string | undefined, until: string | undefined): boolean {
  if (at === undefined) return false;
  const instant = Date.parse(at);
  if (!Number.isFinite(instant)) return false;
  if (from !== undefined && instant < Date.parse(from)) return false;
  if (until !== undefined && instant >= Date.parse(until)) return false;
  return true;
}

/** Row 3: everything that means no eligible unit can exist yet. */
function blockerRow(facts: ShadowFacts): AnalyticsReasonCode[] {
  const reasons: AnalyticsReasonCode[] = [];
  const add = (reason: AnalyticsReasonCode): void => {
    if (!reasons.includes(reason)) reasons.push(reason);
  };

  const status = facts.case.status;
  if (status === 'handed_off') add('handed_off');
  else if (status !== 'resolved' && status !== 'closed') add('open_case');
  const operation = facts.effect.operation;
  if (facts.case.reopen.kind === 'reopened') {
    // A reopen needs a *distinct* verified re-resolution after it, and the operation proof it
    // rests on has to be the transition that came after the reopen — never the old effect.
    const reopenAt = Date.parse(facts.case.reopen.at);
    const reResolvedAt = facts.case.reopen.reResolvedAt;
    const distinct =
      reResolvedAt !== undefined &&
      Date.parse(reResolvedAt) > reopenAt &&
      Date.parse(reResolvedAt) <= Date.parse(facts.clock);
    const freshTransition = operation.kind === 'resolved' && Date.parse(operation.resolvedAt) > reopenAt;
    const freshEffect =
      operation.kind === 'resolved' &&
      operation.applied.kind === 'applied' &&
      Date.parse(operation.applied.appliedAt) > reopenAt;
    if (!distinct || !freshTransition || !freshEffect) add('reopened_pending_re_resolution');
  }
  if (operation.kind === 'none' || operation.kind === 'unresolved') add('unresolved_operation');
  if (operation.kind === 'rejected') add('rejected_attempt');
  if (facts.outstandingMerchantSends !== null && facts.outstandingMerchantSends > 0) {
    add('outstanding_merchant_send');
  }
  return reasons;
}

/** Row 4: the gates every positive unit must still pass. */
function positiveRow(
  facts: ShadowFacts,
  clock: number,
): { readonly state: ShadowDecisionState; readonly reasons: AnalyticsReasonCode[]; readonly observation: ObservationClock } {
  const observation = observationOf(facts);
  if (clock < Date.parse(observation.deadline)) {
    return { state: 'pending', reasons: ['observation_period_running'], observation };
  }
  return { state: 'eligible', reasons: ['verified_booking_change'], observation };
}

/**
 * The observation clock: from the later of the verified applied time and the matching
 * resolved transition, for the agreement's hours. A re-resolution starts a new clock.
 */
function observationOf(facts: ShadowFacts): ObservationClock {
  const operation = facts.effect.operation;
  if (operation.kind !== 'resolved' || operation.applied.kind !== 'applied') {
    throw new TypeError('the observation clock needs a resolved operation and an applied effect');
  }
  const resolution = facts.case.reopen.kind === 'reopened' && facts.case.reopen.reResolvedAt !== undefined
    ? facts.case.reopen.reResolvedAt
    : operation.resolvedAt;
  const verifiedAppliedAt = operation.applied.appliedAt;
  const startsAt = Math.max(Date.parse(verifiedAppliedAt), Date.parse(resolution));
  return observationClockSchema.parse({
    verifiedAppliedAt,
    resolvedTransitionAt: resolution,
    startsAt: new Date(startsAt).toISOString(),
    deadline: new Date(startsAt + facts.agreement.observationHours * 60 * 60 * 1000).toISOString(),
  });
}

// ---------------------------------------------------------------------------
// Proof comparisons
// ---------------------------------------------------------------------------

function appliedOf(facts: ShadowFacts): { readonly bookingId: string } | null {
  const operation = facts.effect.operation;
  if (operation.kind !== 'resolved' || operation.applied.kind !== 'applied') return null;
  return { bookingId: operation.applied.bookingId };
}

/**
 * True when the retained records disagree with each other.
 *
 * A binding from another company, case, action, operation key or digest is not evidence of
 * this effect, and a reference that does not match the applied one is two facts that cannot
 * both be right. Both hold for review instead of passing.
 */
function contradictoryRecords(facts: ShadowFacts): boolean {
  const operation = facts.effect.operation;
  if (operation.kind !== 'resolved') return false;
  const authority = facts.authority;
  if (authority.binding === 'missing') return false;

  const scope = authority.scope;
  const confirmer = authority.confirmer;
  if (scope === undefined || confirmer === undefined) return true;
  if (scope.companyId !== facts.companyId) return true;
  if (scope.caseId !== facts.caseId) return true;
  if (scope.operationId !== operation.operationId) return true;
  if (scope.operationKey !== operation.operationKey) return true;
  if (scope.workflow !== facts.workflow) return true;
  if (scope.action !== WORKFLOW_ACTION[facts.workflow]) return true;
  if (scope.resourceType !== WORKFLOW_RESOURCE_TYPE[facts.workflow]) return true;
  if (!scope.permittedActions.includes(scope.action)) return true;

  if (operation.applied.kind !== 'applied') return false;
  if (confirmer.parametersDigest !== operation.applied.parametersDigest) return true;
  if (operation.connector.kind === 'success' && operation.connector.reference !== operation.applied.reference) {
    return true;
  }
  if (facts.authority.dispatchAt !== undefined && Date.parse(facts.authority.dispatchAt) > Date.parse(operation.applied.appliedAt)) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

function decide(
  facts: ShadowFacts,
  state: ShadowDecisionState,
  reasons: readonly AnalyticsReasonCode[],
  rowIndex: number,
  observation?: ObservationClock,
): ShadowEvaluation {
  // A positive path names every gate it passed, not only the last one it examined.
  const positive = state === 'pending' || state === 'eligible';
  const gates = positive ? [...positiveShadowDecisionGates()] : gatesOf(reasons);
  const row = (['exclusion', 'evidence_or_review', 'unresolved', 'positive'] as const)[rowIndex];
  const retraction = state !== 'eligible' ? retractionOf(facts) : undefined;
  const finalState: ShadowDecisionState = retraction === undefined ? state : 'retracted';
  const finalReasons = retraction === undefined ? [...reasons] : [retraction.reason];
  const finalGates = retraction === undefined ? gates : gatesOf(finalReasons);

  if (finalState === 'eligible') {
    if (finalReasons.length !== 1 || finalGates.length === 0) {
      throw new TypeError('an eligible decision carries exactly one reason and its gates');
    }
    if (observation === undefined) throw new TypeError('an eligible decision carries its observation clock');
  }
  for (const reason of finalReasons) {
    if (!shadowReasonIsValid(finalState, reason)) {
      throw new TypeError(`the reason ${reason} does not belong to the ${finalState} state`);
    }
  }

  const unitCount: 0 | 1 = finalState === 'eligible' ? 1 : 0;
  const authority = finalState === 'eligible' ? authorityOf(facts) : undefined;
  const fingerprint = domainInputDigest({
    state: finalState,
    unitCount,
    reasons: finalReasons,
    gates: finalGates,
    observation,
    authority,
  });

  return {
    companyId: facts.companyId,
    caseId: facts.caseId,
    entitlementKey: shadowEntitlementKey(facts.companyId, facts.caseId),
    agreementId: facts.agreement.agreementId,
    agreementVersion: facts.agreement.version,
    ruleVersion: facts.ruleVersion,
    configVersion: facts.configVersion,
    inputDigest: digestOf(facts),
    state: finalState,
    unitCount,
    gates: finalGates,
    reasons: finalReasons,
    ...(finalState === 'pending' || finalState === 'eligible' ? { observation } : {}),
    ...(observation === undefined || finalState === 'excluded' || finalState === 'hold' || finalState === 'no_unit'
      ? {}
      : { observationHours: facts.agreement.observationHours }),
    ...(authority === undefined ? {} : { authority }),
    ...(retraction === undefined ? {} : { retraction }),
    trace: traceOf(rowIndex, finalGates),
    ...(facts.previous === null ? {} : { supersedesDecisionId: facts.previous.decisionId }),
    decisionFingerprint: fingerprint,
    unchangedFromPrevious: facts.previous !== null && facts.previous.fingerprint === fingerprint,
    asOf: facts.clock,
  };
}

function gatesOf(reasons: readonly AnalyticsReasonCode[]): ShadowGate[] {
  const gates: ShadowGate[] = [];
  for (const reason of reasons) {
    const gate = GATE_FOR_REASON[reason];
    if (gate === undefined) throw new TypeError(`the reason ${reason} has no gate in the decision table`);
    if (!gates.includes(gate)) gates.push(gate);
  }
  const order = new Map<ShadowGate, number>(CANONICAL_GATES.map((gate, index) => [gate, index]));
  return gates.sort((left, right) => (order.get(left) ?? 0) - (order.get(right) ?? 0));
}

/** A published unit withdrawn by a later fact; the reason is preserved, never re-decided. */
function retractionOf(facts: ShadowFacts): { readonly reason: AnalyticsReasonCode; readonly at: string } | undefined {
  if (facts.previous === null || facts.previous.state !== 'eligible' || facts.previous.unitCount !== 1) return undefined;
  if (facts.holds.some((hold) => hold.state === 'open')) {
    return { reason: 'post_resolution_contact', at: facts.clock };
  }
  if (facts.case.reopen.kind === 'reopened') return { reason: 'case_reopened', at: facts.case.reopen.at };
  if (facts.case.sourceExpired) return { reason: 'evidence_expired', at: facts.clock };
  if (facts.case.correctionRecorded) return { reason: 'correction_recorded', at: facts.clock };
  return undefined;
}

function authorityOf(facts: ShadowFacts): ShadowAuthority {
  const operation = facts.effect.operation;
  const authority = facts.authority;
  if (operation.kind !== 'resolved' || operation.applied.kind !== 'applied') {
    throw new TypeError('a positive unit needs an applied effect');
  }
  if (authority.binding !== 'present' || authority.scope === undefined || authority.confirmer === undefined) {
    throw new TypeError('a positive unit needs the dispatch binding that authorised it');
  }
  if (operation.connector.kind !== 'success') {
    throw new TypeError('a positive unit needs the connector reference it cites');
  }
  return {
    dispatchAuthorizationId: authority.authorizationId ?? '',
    operationId: operation.operationId,
    operationKey: operation.operationKey,
    confirmationId: authority.confirmer.confirmationId,
    parametersDigest: authority.confirmer.parametersDigest,
    reference: operation.connector.reference,
    resourceType: authority.scope.resourceType,
    resourceId: authority.scope.resourceId,
  };
}

/** The gates examined, up to and including the row that decided, in canonical order. */
function traceOf(decidedRowIndex: number, gates: readonly ShadowGate[]): ShadowTraceStep[] {
  const steps: ShadowTraceStep[] = [];
  for (const gate of CANONICAL_GATES) {
    const row = ROW_OF_GATE[gate];
    const rowIndex = (['exclusion', 'evidence_or_review', 'unresolved', 'positive'] as const).indexOf(row);
    if (rowIndex > decidedRowIndex) break;
    steps.push({ row, gate, matched: gates.includes(gate) });
  }
  return steps;
}

function digestOf(facts: ShadowFacts): string {
  return domainInputDigest({
    companyId: facts.companyId,
    caseId: facts.caseId,
    workflow: facts.workflow,
    agreement: {
      agreementId: facts.agreement.agreementId,
      version: facts.agreement.version,
      definitionDigest: facts.agreement.definitionDigest,
      observationHours: facts.agreement.observationHours,
      requiresHistoricalAuthority: facts.agreement.requiresHistoricalAuthority,
      coveredOutcomes: [...facts.agreement.coveredOutcomes],
    },
    ticketCreatedAt: facts.ticketCreatedAt,
    ruleVersion: facts.ruleVersion,
    configVersion: facts.configVersion,
    clock: facts.clock,
    case: {
      status: facts.case.status,
      reopen: facts.case.reopen,
      escalation: facts.case.escalation.kind,
      badEffect: facts.case.badEffect.kind,
      dispute: facts.case.dispute.kind,
      reviewerDisagreement: facts.case.reviewerDisagreement,
      corroboration: facts.case.corroboration,
      sourceExpired: facts.case.sourceExpired,
      correctionRecorded: facts.case.correctionRecorded,
    },
    history: facts.history,
    effect: facts.effect,
    authority: {
      binding: facts.authority.binding,
      scope: facts.authority.scope,
      confirmer: facts.authority.confirmer,
      verification: facts.authority.verification,
      policy: facts.authority.policy,
      dispatchAt: facts.authority.dispatchAt,
    },
    holds: facts.holds.map((hold) => ({
      holdId: hold.holdId,
      messageId: hold.messageId,
      state: hold.state,
      dispositionRevision: hold.dispositionRevision,
    })),
    holdDispositions: (facts.holdDispositions ?? []).map((disposition) => ({
      holdId: disposition.holdId,
      kind: disposition.kind,
      revision: disposition.revision,
      decidedAt: disposition.decidedAt,
    })),
    outstandingMerchantSends: facts.outstandingMerchantSends,
  });
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function validate(facts: ShadowFacts): void {
  if (!Number.isFinite(Date.parse(facts.clock))) throw new TypeError('the shadow clock is not an instant');
  if (facts.agreement.companyId !== facts.companyId) {
    throw new TypeError('the agreement belongs to another company');
  }
  if (facts.agreement.status !== 'published') {
    throw new TypeError(`agreement ${facts.agreement.agreementId}@${facts.agreement.version} is ${facts.agreement.status}`);
  }
  const created = Date.parse(facts.ticketCreatedAt);
  if (Date.parse(facts.agreement.effectiveFrom) > created) {
    throw new TypeError('the pinned agreement was not in force at ticket creation');
  }
  if (facts.agreement.effectiveTo !== undefined && created >= Date.parse(facts.agreement.effectiveTo)) {
    throw new TypeError('the pinned agreement had ended before ticket creation');
  }
  for (const hold of facts.holds) {
    if (hold.companyId !== facts.companyId || hold.caseId !== facts.caseId) {
      throw new TypeError(`hold ${hold.holdId} belongs to another company or case`);
    }
  }
  if (Date.parse(facts.clock) < Date.parse(facts.ticketCreatedAt)) {
    throw new TypeError('the shadow clock cannot precede the ticket the entitlement is keyed to');
  }
  const holdIds = new Set(facts.holds.map((hold) => hold.holdId));
  for (const disposition of facts.holdDispositions ?? []) {
    if (!holdIds.has(disposition.holdId)) {
      throw new TypeError(`a disposition for hold ${disposition.holdId} names no hold of this case`);
    }
    if (!Number.isInteger(disposition.revision) || disposition.revision < 1) {
      throw new TypeError('a hold disposition names a positive revision');
    }
    if (Date.parse(disposition.decidedAt) > Date.parse(facts.clock)) {
      throw new TypeError('a hold disposition cannot be recorded after the as-of instant');
    }
  }
  if (facts.outstandingMerchantSends !== null && facts.outstandingMerchantSends < 0) {
    throw new TypeError('an outstanding send count cannot be negative');
  }
  if (facts.previous !== null && facts.previous.unitCount === 1 && facts.previous.state !== 'eligible') {
    throw new TypeError('a previous authority with a unit must be eligible');
  }
}
