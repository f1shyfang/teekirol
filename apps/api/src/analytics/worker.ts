import { COACH_FIXTURE_EVALUATOR, COACH_TOPIC_RULES } from './reply-issuance.js';
/**
 * The analytics worker: claim, read, evaluate, publish.
 *
 * One pass owns one work item and nothing else. The transaction lifecycle is the whole
 * design, so it is spelled out in `runPass` rather than spread across helpers:
 *
 *   1. **claim** in a write transaction that commits immediately, so the lease exists before
 *      any evidence is read and two workers can never hold the same item;
 *   2. **read** one snapshot in a repeatable-read transaction that takes the ServiceCase lock
 *      and asks the coordination module for the case-wide merchant-effect check;
 *   3. **evaluate** outside every transaction — the reducers in `./domain` are pure, so this
 *      phase can take as long as it needs without holding a row or a connection;
 *   4. **publish** in a write transaction that settles the work item by compare-and-swap. A
 *      source change, a deletion epoch or a competing worker rolls the publication back and
 *      the pass reports that it lost, which is not a failure: the winner published.
 *
 * A failure that is not a lost lease takes the retry path — one, two and four minutes — and
 * the attempt after that labels the work exhausted. Exhausted work is unscored or unsettled,
 * never a guess, and it is reopened only by an audited redrive.
 *
 * What the worker does not do: it does not decide a score, a topic or an eligibility. It
 * builds the facts each reducer declares, hands them over with the injected clock, and
 * publishes what comes back. It cannot send, charge, change a policy or touch a case.
 */
import type {
  AnalyticsComponent,
  BookingAgreementVersion,
  QaAssessmentTotal,
  RubricVersion,
  TaxonomyVersion,
} from '@teekirol/shared-types';
import type { BookingFixtureStore } from '@teekirol/integrations';
import { analyticsReasonCodeSchema, computeAssessmentTotal } from '@teekirol/shared-types';

import {
  classifyTicketTopic,
  evaluateRubric,
  evaluateShadowEligibility,
  type CoachDraft,
  type ShadowEvaluation,
} from './domain/index.js';
import { bookingProofExpectationSchema, readBookingProof, type BookingProofExpectation } from './booking-proof.js';
import {
  buildRubricInput,
  buildShadowFacts,
  buildTopicInput,
  citationsOf,
  outcomeOperationOf,
  resolvedTransitionOf,
  selectDefinitionsInForce,
  workflowOf,
} from './worker-facts.js';
import type {
  AnalyticsWorkerRuntime,
  AnalyticsWorkerStore,
  WorkerAssessmentPublication,
  WorkerClaim,
  WorkerDecisionPublication,
  WorkerOperation,
  WorkerPatternEvidence,
  WorkerSnapshot,
  WorkerTopicPublication,
} from './worker-port.js';

// ---------------------------------------------------------------------------
// Options and results
// ---------------------------------------------------------------------------

/**
 * The one capability the worker holds over the booking fixture: read the last snapshot.
 *
 * `Pick<..., 'load'>` is the whole point — the fixture's `save` is not in reach, so the proof
 * reader cannot append an operation, a charge or a booking revision even by mistake.
 */
export type AnalyticsFixtureLedger = Pick<BookingFixtureStore, 'load'>;

export interface AnalyticsWorkerOptions {
  readonly companyId: string;
  readonly runtime: AnalyticsWorkerRuntime;
  /**
   * The read-only fixture ledger the independent booking proof is read from. Null holds
   * eligibility with `missing_corroboration`, because a slice without a ledger cannot prove
   * an effect and must not assume one.
   */
  readonly ledger: AnalyticsFixtureLedger | null;
  readonly clock: { now(): string };
  /** Written on every claim, so a report can name the worker that held an item. */
  readonly workerId: string;
  readonly language?: string;
  readonly leaseMs?: number;
  /** The scorer that produced the finding, pinned on the assessment. */
  readonly evaluator?: { readonly build: string; readonly rulesVersion: string; readonly projectionVersion?: string };
  /** The literal matcher's version, pinned on the assignment. */
  readonly topicRulesVersion?: string;
  /** The eligibility reducer's version and its configuration version. */
  readonly eligibilityRuleVersion?: string;
  readonly eligibilityConfigVersion?: string;
  readonly log?: (line: string) => void;
}

export type AnalyticsPassOutcome =
  | 'idle'
  | 'published'
  | 'unscored'
  | 'retrying'
  | 'exhausted'
  | 'lost';

export interface AnalyticsPassResult {
  readonly component: AnalyticsComponent;
  readonly outcome: AnalyticsPassOutcome;
  readonly workItemId?: string;
  readonly detail?: string;
}

export interface AnalyticsWorkerTick {
  readonly passes: readonly AnalyticsPassResult[];
  readonly leases: { readonly retrying: number; readonly exhausted: number };
  readonly deadlines: { readonly requeued: number };
}

const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_LANGUAGE = 'en';

const DEFAULT_ELIGIBILITY_RULE = '1.0.0';
const DEFAULT_ELIGIBILITY_CONFIG = '1.0.0';

/** One evaluation's answer: what to publish, or why nothing can be published. */
type EvaluationPlan =
  | { readonly kind: 'assessment'; readonly publication: WorkerAssessmentPublication }
  | { readonly kind: 'topic'; readonly publication: WorkerTopicPublication }
  | { readonly kind: 'decision'; readonly publication: WorkerDecisionPublication }
  /** Nothing can be published for this subject, and a retry would not change that. */
  | { readonly kind: 'unscored'; readonly reason: string }
  /** The input or the deployment was not ready; the retry policy decides what happens. */
  | { readonly kind: 'retry'; readonly reason: string };

export interface AnalyticsWorker {
  /** One claim of one component. The scheduler decides which component to ask for. */
  runPass(component: AnalyticsComponent): Promise<AnalyticsPassResult>;
  /** A whole maintenance tick: restart dead leases, wake due deadlines, then run one pass each. */
  runTick(): Promise<AnalyticsWorkerTick>;
  /** Reopen work that was labelled exhausted, with the reason recorded before the requeue. */
  redrive(input: { readonly workItemId: string; readonly actorId: string; readonly reason: string }): Promise<void>;
  /**
   * Persist the evidence for a proven fee-disclosure pattern.
   *
   * The draft is the coaching reducer's output; this only stores it. The pattern's own
   * detection needs the quote, offer and delivery facts, which no reader in this slice
   * supplies yet, so this method is the publication half of that pattern and is called by
   * whoever owns those facts.
   */
  recordPatternEvidence(input: {
    readonly draft: CoachDraft;
    readonly agreement: BookingAgreementVersion | null;
    readonly taxonomy?: TaxonomyVersion;
    readonly submitterActorId: string;
  }): Promise<{ proposalId: string; revision: number; created: boolean }>;
}

export function createAnalyticsWorker(options: AnalyticsWorkerOptions): AnalyticsWorker {
  const language = options.language ?? DEFAULT_LANGUAGE;
  const leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
  const evaluator = options.evaluator ?? COACH_FIXTURE_EVALUATOR;
  const topicRulesVersion = options.topicRulesVersion ?? COACH_TOPIC_RULES;
  const eligibilityRuleVersion = options.eligibilityRuleVersion ?? DEFAULT_ELIGIBILITY_RULE;
  const eligibilityConfigVersion = options.eligibilityConfigVersion ?? DEFAULT_ELIGIBILITY_CONFIG;
  const log = options.log ?? (() => undefined);
  const now = (): string => options.clock.now();

  // ------------------------------------------------------------------ claim
  async function claim(component: AnalyticsComponent): Promise<WorkerClaim | null> {
    return options.runtime.transaction((store) =>
      store.claim({ component, claimedBy: options.workerId, leaseMs }),
    );
  }

  // --------------------------------------------------------------- evaluate
  async function evaluate(
    component: AnalyticsComponent,
    claim: WorkerClaim,
    snapshot: WorkerSnapshot,
  ): Promise<EvaluationPlan> {
    const subject = snapshot.subject;
    if (subject.companyId !== options.companyId) {
      throw new TypeError('the snapshot belongs to another company');
    }

    // A snapshot that could not be read whole cannot support a positive answer. The retry
    // path re-reads it; the attempt budget bounds how often.
    if (snapshot.incomplete.includes('subject_moved_while_reading')) {
      return { kind: 'retry', reason: 'snapshot_unstable' };
    }
    if (snapshot.retired) {
      return { kind: 'unscored', reason: 'subject_retired' };
    }
    if (snapshot.incomplete.includes('transcript_truncated')) {
      // The transcript exceeded the safe page limit, so no omission finding can be made.
      if (component === 'qa') return { kind: 'unscored', reason: 'input_over_limit' };
      return { kind: 'retry', reason: 'transcript_truncated' };
    }

    if ((component === 'topic' && snapshot.incomplete.includes('source_expired')) ||
        (component === 'qa' && (snapshot.incomplete.includes('reply_source_expired') ||
          (snapshot.incomplete.includes('source_expired') && !snapshot.turns.some((turn) => turn.direction === 'outbound'))))) {
      return { kind: 'unscored', reason: 'source_expired' };
    }
    if (component === 'qa') return evaluateQa(claim, snapshot);
    if (component === 'topic') return evaluateTopic(claim, snapshot);
    return evaluateEligibility(claim, snapshot);
  }

  function evaluateQa(claim: WorkerClaim, snapshot: WorkerSnapshot): EvaluationPlan {
    const definitions = selectDefinitionsInForce(snapshot);
    const workflow = workflowOf(snapshot);
    if (snapshot.subject.kind !== 'case' || workflow === null) {
      // An unlinked ticket has no case and no workflow: a rubric that cannot say which
      // workflow applies cannot grade it, and the spec withholds case criteria from it.
      return { kind: 'unscored', reason: 'insufficient_source_evidence' };
    }
    const pin = snapshot.qaRubricPin;
    if (pin?.authorization?.kind === 'correction') {
      const result = pin.authorization.result;
      return {
        kind: 'assessment',
        publication: {
          ...result, claim, language: result.evaluator.language,
          asOf: snapshot.asOf, evaluatedAt: now(), citations: citationsOf(result.findings),
          audit: { authority: 'analytics_worker', reasonCode: 'correction_recorded' },
        },
      };
    }
    const rubric = pin === undefined ? definitions.rubric : snapshot.definitions.rubrics.find((version) =>
      version.companyId === snapshot.subject.companyId && version.status === 'published' &&
      version.rubricId === pin.id && version.version === pin.version && version.definitionDigest === pin.digest &&
      version.workflows.includes(workflow) && version.languages.includes(language),
    ) ?? null;
    if (rubric === null) return { kind: 'unscored', reason: 'no_active_rubric' };
    if (snapshot.retention === null) {
      // Citations cannot be given an expiry, so no finding may be stored. That is a
      // deployment gap; the bounded retry path reports it instead of writing round it.
      return { kind: 'retry', reason: 'retention_unscheduled' };
    }

    const evaluation = evaluateRubric(
      buildRubricInput({
        snapshot,
        rubric,
        workflow,
        language,
        evaluator: { ...evaluator, language },
      }),
    );
    return {
      kind: 'assessment',
      publication: {
        claim,
        language,
        evaluator: {
          ...evaluator,
          language,
        },
        definitions: rubricPin(rubric),
        weights: weightsOf(rubric),
        findings: [...evaluation.findings],
        total: totalOf(evaluation.total),
        inputDigest: evaluation.inputDigest,
        asOf: snapshot.asOf,
        evaluatedAt: now(),
        citations: citationsOf(evaluation.findings),
        audit: {
          authority: 'analytics_worker',
          reasonCode: pin?.authorization?.kind === 'regrade' ? 'regrade' : 'evaluation_completed',
          reason: `graded under ${rubric.rubricId}@${rubric.version}`,
        },
      },
    };
  }

  function evaluateTopic(claim: WorkerClaim, snapshot: WorkerSnapshot): EvaluationPlan {
    const { taxonomy } = selectDefinitionsInForce(snapshot);
    if (taxonomy === null) return { kind: 'unscored', reason: 'no_active_taxonomy' };
    if (snapshot.retention === null) return { kind: 'retry', reason: 'retention_unscheduled' };

    const classification = classifyTicketTopic(
      buildTopicInput({ snapshot, taxonomy, rulesVersion: topicRulesVersion, language }),
    );
    return {
      kind: 'topic',
      publication: {
        claim,
        definitions: taxonomyPin(taxonomy),
        rulesVersion: classification.rulesVersion,
        inputDigest: classification.inputDigest,
        state: classification.state,
        ...(classification.primaryTopicId === undefined
          ? {}
          : { primaryTopicId: classification.primaryTopicId }),
        ...(classification.unknownReason === undefined
          ? {}
          : { unknownReason: classification.unknownReason }),
        candidates: [...classification.candidates],
        secondaryTopicIds: classification.secondaryTopicIds.slice(0, 20),
        assignedAt: snapshot.asOf,
        citations: [...classification.evidence],
        audit: {
          authority: 'analytics_worker',
          reasonCode: 'classification_completed',
          reason: `${classification.state} under ${taxonomy.taxonomyId}@${taxonomy.version}`,
        },
      },
    };
  }

  function evaluateEligibility(claim: WorkerClaim, snapshot: WorkerSnapshot): EvaluationPlan {
    if (snapshot.subject.kind !== 'case' || snapshot.case === null) {
      return { kind: 'unscored', reason: 'insufficient_source_evidence' };
    }
    const { agreement } = selectDefinitionsInForce(snapshot);
    if (agreement === null) {
      // No agreement covers this ticket, so there is no entitlement to project: the case is
      // outside the decided population rather than held inside it.
      return { kind: 'unscored', reason: 'no_active_agreement' };
    }

    const operation = outcomeOperationOf(snapshot);
    const expectation = operation === null ? null : bookingExpectationOf(snapshot, operation);
    const proof =
      options.ledger === null || expectation === null
        ? null
        : readBookingProof({
            store: options.ledger,
            expectation,
            clock: () => new Date(now()),
          });

    const { facts, citations } = buildShadowFacts({
      snapshot,
      agreement,
      ruleVersion: eligibilityRuleVersion,
      configVersion: eligibilityConfigVersion,
      clock: now(),
      proof,
    });
    const evaluation: ShadowEvaluation = evaluateShadowEligibility(facts);
    const anchor = citations[0];
    return {
      kind: 'decision',
      publication: {
        claim,
        agreementId: evaluation.agreementId,
        agreementVersion: evaluation.agreementVersion,
        ruleVersion: evaluation.ruleVersion,
        configVersion: evaluation.configVersion,
        inputDigest: evaluation.inputDigest,
        state: evaluation.state,
        unitCount: evaluation.unitCount,
        gates: [...evaluation.gates],
        reasons: [...evaluation.reasons],
        ...(evaluation.observation === undefined ? {} : { observation: evaluation.observation }),
        ...(evaluation.observationHours === undefined
          ? {}
          : { observationHours: evaluation.observationHours }),
        ...(evaluation.authority === undefined ? {} : { authority: evaluation.authority }),
        asOf: evaluation.asOf,
        evaluatedAt: now(),
        recordedAt: now(),
        citations: [...citations],
        audit: {
          authority: 'analytics_worker',
          reasonCode: reasonCodeOf(evaluation.reasons[0] ?? 'incomplete_history'),
          reason: `shadow ${evaluation.state}${anchor === undefined ? '' : ` citing ${anchor.source}`}`,
        },
      },
    };
  }

  /**
   * The trusted facts the independent proof is compared against.
   *
   * They come from the persisted operation and proposal, never from the fixture: the
   * simulator can only corroborate a change the trusted records already describe. A proposal
   * whose parameters cannot be read, a quote that names no fee or currency, or an operation
   * with no captured resolution fact yields no expectation, which holds eligibility. None of
   * those gaps is filled in here: a zero-dollar change and an invented currency would be a
   * quote the customer never confirmed.
   */
  function bookingExpectationOf(
    snapshot: WorkerSnapshot,
    operation: WorkerOperation,
  ): BookingProofExpectation | null {
    const parameters = operation.proposalParameters;
    if (typeof parameters !== 'object' || parameters === null) return null;
    const record = parameters as {
      bookingId?: unknown;
      toSlot?: { date?: unknown; startTime?: unknown };
      feeMinor?: unknown;
      currency?: unknown;
    };
    // The resolved instant the observation clock starts from is the captured lifecycle fact,
    // not a mutable operation write: without it there is no proof to compare against.
    const resolvedTransitionAt = resolvedTransitionOf(snapshot, operation);
    if (resolvedTransitionAt === null) return null;
    // The effect's booking comes from the confirmed proposal. Historical verification is
    // compared independently by the rule, so a wrong verified resource cannot mask the effect.
    const bookingId = typeof record.bookingId === 'string' ? record.bookingId : undefined;
    const date = record.toSlot?.date;
    const startTime = record.toSlot?.startTime;
    if (bookingId === undefined || typeof date !== 'string' || typeof startTime !== 'string') return null;
    if (operation.externalReference === null) return null;
    const feeMinor = record.feeMinor;
    const currency = record.currency;
    if (typeof feeMinor !== 'number' || typeof currency !== 'string') return null;

    const parsed = bookingProofExpectationSchema.safeParse({
      companyId: options.companyId,
      operationKey: operation.operationKey,
      parametersDigest: operation.parametersDigest,
      bookingId,
      targetSlot: { date, startTime },
      fee: { amountMinor: feeMinor, currency },
      reference: operation.externalReference,
      resolvedTransitionAt,
    });
    return parsed.success ? parsed.data : null;
  }

  // ---------------------------------------------------------------- publish
  async function publish(plan: EvaluationPlan, claim: WorkerClaim): Promise<AnalyticsPassResult> {
    if (plan.kind === 'assessment') {
      return options.runtime.transaction(async (store) => {
        const published = await store.publishAssessment(plan.publication);
        return {
          component: claim.component,
          outcome: 'published' as const,
          workItemId: claim.workItemId,
          detail: `assessment ${published.assessmentId} revision ${published.revision}`,
        };
      });
    }
    if (plan.kind === 'topic') {
      return options.runtime.transaction(async (store) => {
        const published = await store.publishTopicAssignment(plan.publication);
        return {
          component: claim.component,
          outcome: 'published' as const,
          workItemId: claim.workItemId,
          detail: `assignment ${published.assignmentId} revision ${published.revision}`,
        };
      });
    }
    if (plan.kind === 'decision') {
      return options.runtime.transaction(async (store) => {
        const published = await store.publishShadowDecision(plan.publication);
        return {
          component: claim.component,
          outcome: 'published' as const,
          workItemId: claim.workItemId,
          detail: `decision ${published.decisionId} ${published.state} revision ${published.revision}`,
        };
      });
    }
    if (plan.kind === 'retry') return fail(claim, new Error(plan.reason));
    return options.runtime.transaction(async (store) => {
      await store.settleWithoutResult({ claim, outcome: 'unscored', reason: plan.reason });
      return {
        component: claim.component,
        outcome: 'unscored' as const,
        workItemId: claim.workItemId,
        detail: plan.reason,
      };
    });
  }

  // ------------------------------------------------------------------- pass
  async function runPass(component: AnalyticsComponent): Promise<AnalyticsPassResult> {
    // 1. Claim. It commits before the first read, so the lease is durable even if this
    //    process dies immediately afterwards: the sweep restarts the item.
    const claim = await claimWork(component);
    if (claim === null) return { component, outcome: 'idle' };

    try {
      // 2. Read one snapshot: ServiceCase lock, then the transcript, the operations, the
      //    holds, the merchant-effect answer and the definitions, all from one instant.
      const snapshot = await options.runtime.snapshot((store) => store.readSnapshot({ claim }));
      // 3. Evaluate outside every transaction.
      const plan = await evaluate(component, claim, snapshot);
      // 4. Publish under compare-and-swap.
      return await publish(plan, claim);
    } catch (error) {
      return fail(claim, error);
    }
  }

  async function claimWork(component: AnalyticsComponent): Promise<WorkerClaim | null> {
    try {
      return await claim(component);
    } catch (error) {
      // A claim that cannot be taken is not a pass: nothing was held, so nothing is settled.
      log(`analytics claim failed for ${component}: ${describe(error)}`);
      return null;
    }
  }

  /**
   * Record the failure and settle the item.
   *
   * A lost lease is not a failure: the row now belongs to another worker, whose publication
   * is the one that stands. Everything else takes the retry path, and the settle itself is
   * best effort — if it also loses the lease, the sweep will pick the item up.
   */
  async function fail(claim: WorkerClaim, error: unknown): Promise<AnalyticsPassResult> {
    if (isLostLease(error)) {
      const invalidAuthorization = claim.authorizationReviewId !== undefined &&
          typeof error === 'object' && error !== null && 'details' in error &&
          typeof error.details === 'object' && error.details !== null &&
          'qaAuthorizationReviewId' in error.details && error.details.qaAuthorizationReviewId === claim.authorizationReviewId;
      if (invalidAuthorization) {
        try {
          await options.runtime.transaction(async (store) => store.discardStaleQaAuthorization?.(claim));
        } catch (discardError) {
          if (!isLostLease(discardError)) throw discardError;
        }
      }
      return {
        component: claim.component,
        outcome: 'lost',
        workItemId: claim.workItemId,
        detail: invalidAuthorization ? 'the authorized review is no longer current' : 'another worker owns this input now',
      };
    }
    const detail = describe(error);
    log(`analytics ${claim.component} failed for ${claim.workItemId}: ${detail}`);
    try {
      const settled = await options.runtime.transaction((store) =>
        store.settleFailure({ claim, error: detail }),
      );
      return {
        component: claim.component,
        outcome: settled.state === 'exhausted' ? 'exhausted' : 'retrying',
        workItemId: claim.workItemId,
        detail,
      };
    } catch (nested) {
      if (isLostLease(nested)) {
        return {
          component: claim.component,
          outcome: 'lost',
          workItemId: claim.workItemId,
          detail: 'another worker owns this input now',
        };
      }
      throw nested;
    }
  }

  // ------------------------------------------------------------------- tick
  return {
    runPass,

    async runTick(): Promise<AnalyticsWorkerTick> {
      // Restart what a dead worker left behind before claiming anything fresh, then wake the
      // observation deadlines that have elapsed. Both are bounded sweeps per company.
      const leases = await options.runtime.transaction((store) => store.sweepExpiredLeases());
      const deadlines = await options.runtime.transaction((store) => store.sweepDueDeadlines());
      const passes: AnalyticsPassResult[] = [];
      for (const component of ['qa', 'topic', 'eligibility'] as const) {
        passes.push(await runPass(component));
      }
      return { passes, leases, deadlines };
    },

    async redrive(input): Promise<void> {
      await options.runtime.transaction((store) =>
        store.redrive({
          workItemId: input.workItemId,
          actorId: input.actorId,
          reason: input.reason,
          at: now(),
        }),
      );
    },

    async recordPatternEvidence(input) {
      const draft = input.draft;
      const publication: WorkerPatternEvidence = {
        companyId: options.companyId,
        patternId: draft.patternId,
        patternVersion: draft.patternVersion,
        reasonCode: reasonCodeOf(draft.reasonCode),
        window: { from: draft.window.from, to: draft.window.to },
        definitions: {
          taxonomyId: draft.taxonomyId,
          taxonomyVersion: draft.taxonomyVersion,
          ...(input.agreement === null
            ? {}
            : {
                agreementId: input.agreement.agreementId,
                agreementVersion: input.agreement.version,
                agreementDigest: input.agreement.definitionDigest,
              }),
        },
        submitterActorId: input.submitterActorId,
        revision: {
          observedPattern: draft.observedPattern,
          baseline: draft.baseline,
          recommendation: draft.recommendation,
          trialMetric: draft.trialMetric,
          limitations: draft.limitations,
          supportingCases: [...draft.supportingCases],
          evidence: [...draft.evidence],
          ...(draft.proposedOwnerActorId === undefined
            ? {}
            : { proposedOwnerActorId: draft.proposedOwnerActorId }),
          authorActorId: input.submitterActorId,
        },
        audit: {
          authority: 'analytics_worker',
          actorId: input.submitterActorId,
          reasonCode: reasonCodeOf(draft.reasonCode),
          reason: `draft for ${draft.patternId}@${draft.patternVersion}`,
        },
      };
      return options.runtime.transaction((store) => store.recordPatternEvidence(publication));
    },
  };
}

// ---------------------------------------------------------------------------
// Mapping helpers
// ---------------------------------------------------------------------------

function rubricPin(rubric: RubricVersion) {
  return {
    rubricId: rubric.rubricId,
    rubricVersion: rubric.version,
    rubricDigest: rubric.definitionDigest,
  };
}

function taxonomyPin(taxonomy: TaxonomyVersion) {
  return {
    taxonomyId: taxonomy.taxonomyId,
    taxonomyVersion: taxonomy.version,
    taxonomyDigest: taxonomy.definitionDigest,
  };
}

function weightsOf(rubric: RubricVersion): Record<string, number> {
  const weights: Record<string, number> = {};
  for (const criterion of rubric.criteria) weights[criterion.criterionId] = criterion.weight;
  return weights;
}

/** The published total, in the shape the assessment stores. */
function totalOf(total: ReturnType<typeof computeAssessmentTotal>): QaAssessmentTotal {
  return total.kind === 'scored'
    ? { kind: 'scored', score: total.score, weight: total.weight }
    : { kind: 'unscored', reason: total.reason };
}

/** A reason the audit vocabulary accepts, or the fallback the publication always allows. */
function reasonCodeOf(reason: string): string {
  const parsed = analyticsReasonCodeSchema.safeParse(reason);
  return parsed.success ? parsed.data : 'incomplete_history';
}

/** A lost lease is a state, not a fault: the winner's publication stands. */
function isLostLease(error: unknown): boolean {
  return isPersistenceError(error) && (error.code === 'stale' || error.code === 'claim_lost');
}

function isPersistenceError(error: unknown): error is { readonly code: string } {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof (error as { code: unknown }).code === 'string'
  );
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 300);
  return String(error).slice(0, 300);
}
