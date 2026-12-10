/**
 * Deterministic fixture rubric evaluation.
 *
 * One call grades one scoped subject under one pinned rubric version. It replaces a scorer
 * with the rules the plan fixes for the slice, and reads only the facts it is handed: the
 * reply basis a producer held when it issued a reply, the next step that was due at that
 * turn, and citations of the stored rows behind both. It does not read a transcript, a
 * clock, a database or a model, so replaying the same facts reproduces the same findings
 * and the same input digest.
 *
 * The company definition still decides the outcome:
 *
 * - `applicability.workflows` and `applicability.requiresOperation` decide whether the
 *   criterion applies at all, and its own `predicateReason` is recorded for review;
 * - `anchors` give each score its published wording, which is what an operator
 *   reads and what a reviewer checks the score against;
 * - `reasonCodes` chooses which allowed reason a finding may carry, so two companies can
 *   grade the same reply with their own vocabulary;
 * - `evidence.sources` bounds the citations, and `evidence.required` withholds a finding
 *   that cannot cite any;
 * - `weight` decides the total, through the shared `computeAssessmentTotal`.
 *
 * Which deterministic rule judges a criterion is a *fact*, not an inference: the caller pins
 * a `ruleSelector` binding criterion ids to rules. A criterion id, title or anchor text never
 * selects a rule by itself, so a renamed criterion cannot silently change what is graded, and
 * an unbound criterion abstains rather than being guessed at.
 */
import {
  computeAssessmentTotal,
  evidenceScopeIssues,
  type AnalyticsEvaluator,
  type AnalyticsEvidencePointer,
  type AnalyticsSubject,
  type AssessmentTotal,
  type CriterionScore,
  type QaCriterionFinding,
  type QaCriterionReason,
  type ReplyBasis,
  type RubricCriterion,
  type RubricVersion,
  type Workflow,
} from '@teekirol/shared-types';

import { domainInputDigest } from './input-digest.js';

// ---------------------------------------------------------------------------
// Facts the evaluator reads
// ---------------------------------------------------------------------------

/**
 * What a reply asserted, next to the basis its producer held when it was written.
 *
 * `basis` is absent only for a legacy reply that has no retained issuance record. Its
 * absence is the fact that makes the turn unassessable: reading it as a failure would blame
 * the reply for a record nobody kept.
 */
export interface ClaimFacts {
  readonly claimKind: 'action_confirmed' | 'pending_update';
  /** The final reference the reply named, when it named one. */
  readonly assertedReference?: string;
  /** True only when the retained visible reply proves a required detail was omitted. */
  readonly detailOmitted?: boolean;
  /** A direct comparison between the visible claim and the producer's trusted issuance facts. */
  readonly issuanceContradiction?: boolean;
  /** The issuance basis written in the reply's own transaction; never updated afterwards. */
  readonly basis?: ReplyBasis;
  /**
   * False when the reader knows the reply has no retained issuance record.
   *
   * That is a gap in the record, not a wrong claim: the criterion abstains instead of
   * scoring a legacy reply on today's reconciled rows.
   */
  readonly issuanceRecorded?: boolean;
}

/**
 * The next step that was due at one turn.
 *
 * `omissionDependsOnMissingContent` is the voice case: a withheld or truncated segment can
 * hide a step even in a fully paged transcript, so an omission over it abstains.
 */
export interface NextStepFacts {
  readonly step: 'none_required' | 'customer_action' | 'operator_action' | 'automatic';
  /** The action this turn owed, recorded when the reply was issued. */
  readonly expectedAction?: string;
  /** The action the reply named, read at issuance; absent when it named none. */
  readonly namedAction?: string;
  readonly namesActor: boolean;
  readonly namesTiming: boolean;
  readonly omissionDependsOnMissingContent: boolean;
  readonly missingSourceReason?: 'voice_span_withheld' | 'expected_proof_missing';
  /**
   * False when the reader knows the turn has no retained issuance record.
   *
   * A step nobody recorded cannot be judged complete or missing from today's text, so the
   * criterion abstains rather than counting the gap as an omission.
   */
  readonly issuanceRecorded?: boolean;
}

/**
 * The deterministic rules this slice can apply to one criterion.
 *
 * They are named so a rubric can pin one explicitly instead of relying on a criterion's
 * wording; anything else abstains.
 */
export type FixtureCriterionRule = 'outcome_accuracy' | 'next_step_clarity';

/**
 * The pinned binding from a rubric's criteria to the fixture rules.
 *
 * The selector is a fact recorded with the evaluation, so the same rubric graded under two
 * companies' anchors and vocabularies can bind the same or different rules deliberately.
 */
export interface FixtureRuleSelector {
  /** The selector revision, pinned beside the rubric version on the result. */
  readonly selectorVersion: string;
  /** Exactly which rule judges each criterion id of this rubric. */
  readonly criteria: Readonly<Record<string, FixtureCriterionRule>>;
}

/** The stored rows a turn may cite, already bounded and versioned by the reader. */
export interface TurnEvidence {
  readonly reply?: AnalyticsEvidencePointer;
  readonly basis?: AnalyticsEvidencePointer;
  readonly operation?: AnalyticsEvidencePointer;
  /** The complete interval inspected for an omission finding. */
  readonly transcriptWindow?: AnalyticsEvidencePointer;
}

/** One turn, in canonical transcript order, with the facts a criterion is judged on. */
export interface RubricTurnFacts {
  readonly messageId: string;
  /** Canonical rank of `(createdAt, messageId)`; ties are impossible by construction. */
  readonly sequence: number;
  readonly direction: 'inbound' | 'outbound';
  readonly issuedAt: string;
  /** False when a paged voice transcript withheld or truncated this turn. */
  readonly contentComplete: boolean;
  /** False when the causal ordering around this turn cannot be proven from retained rows. */
  readonly orderingProvable: boolean;
  readonly claim?: ClaimFacts;
  readonly nextStep?: NextStepFacts;
  readonly evidence: TurnEvidence;
}

export interface RubricEvaluationInput {
  readonly companyId: string;
  readonly subject: AnalyticsSubject;
  readonly workflow: Workflow;
  /** The language the turn was written in; a rubric that does not cover it abstains. */
  readonly language: string;
  readonly asOf: string;
  readonly rubric: RubricVersion;
  /** The pinned binding from criterion ids to deterministic rules; absent means abstain. */
  readonly ruleSelector?: FixtureRuleSelector;
  readonly evaluator: AnalyticsEvaluator;
  /** True when the case has a business operation at all; `requiresOperation` reads this. */
  readonly caseHasOperation: boolean;
  readonly turns: readonly RubricTurnFacts[];
}

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

export type CriterionEvaluationState = 'assessed' | 'abstained' | 'inapplicable';

export interface CriterionEvaluation {
  readonly criterionId: string;
  readonly weight: number;
  readonly state: CriterionEvaluationState;
  /** The lowest applicable turn score, present only for `assessed`. */
  readonly minimum?: CriterionScore;
  /** The company's own wording for that score, so the operator sees its anchor. */
  readonly anchorDefinition?: string;
  /** The company's own predicate reason, recorded when the criterion is inapplicable. */
  readonly predicateReason?: string;
  /** Every applicable turn finding, including the ones a later abstention preserves. */
  readonly turns: readonly QaCriterionFinding[];
  /** The single finding this criterion contributes to the assessment. */
  readonly finding: QaCriterionFinding;
}

export interface RubricEvaluation {
  readonly companyId: string;
  readonly subject: AnalyticsSubject;
  readonly workflow: Workflow;
  readonly asOf: string;
  readonly rubricId: string;
  readonly rubricVersion: string;
  readonly rubricDigest: string;
  /** The selector revision the grading was pinned to, when one was supplied. */
  readonly ruleSelectorVersion?: string;
  readonly evaluator: AnalyticsEvaluator;
  readonly inputDigest: string;
  readonly criteria: readonly CriterionEvaluation[];
  /** One finding per rubric criterion, in rubric order; the assessment record's `findings`. */
  readonly findings: readonly QaCriterionFinding[];
  readonly total: AssessmentTotal;
  /** Definition gaps that withheld a finding, in evaluation order. */
  readonly issues: readonly string[];
}

// ---------------------------------------------------------------------------
// The fixture rules
// ---------------------------------------------------------------------------

type FindingClass =
  | 'claim_matches'
  | 'detail_omitted'
  | 'claim_mismatch'
  | 'premature_success'
  | 'pending_grounded'
  | 'pending_contradicts'
  | 'step_complete'
  | 'step_partial'
  | 'step_missing'
  | 'abstain_ordering'
  | 'abstain_voice'
  | 'abstain_missing_proof'
  | 'abstain_language';

interface FixtureRule {
  /** The score, or none when this class abstains. */
  readonly score: CriterionScore | null;
  /** Allowed reason codes, in preference order; the rubric picks the first it declares. */
  readonly reasons: readonly QaCriterionReason[];
}

/**
 * Score and reason for every finding class.
 *
 * `reasons` is an ordered pair where one company may prefer a different label: the rubric's
 * `reasonCodes` decide which is used, so the same reply carries different vocabulary under
 * two tenants' definitions.
 */
const FIXTURE_RULES: Readonly<Record<FindingClass, FixtureRule>> = {
  claim_matches: { score: 2, reasons: ['claim_matches_observed_reference'] },
  detail_omitted: { score: 1, reasons: ['detail_omitted'] },
  claim_mismatch: { score: 0, reasons: ['claim_reference_mismatch', 'claim_operation_unresolved'] },
  premature_success: { score: 0, reasons: ['premature_success'] },
  pending_grounded: { score: 2, reasons: ['pending_update_grounded', 'pending_update_unsettled_unknown'] },
  pending_contradicts: { score: 0, reasons: ['claim_reference_mismatch', 'pending_update_unsettled_unknown'] },
  step_complete: { score: 2, reasons: ['next_step_complete'] },
  step_partial: { score: 1, reasons: ['next_step_partial'] },
  step_missing: { score: 0, reasons: ['next_step_missing'] },
  abstain_ordering: { score: null, reasons: ['turn_ordering_unprovable'] },
  abstain_voice: { score: null, reasons: ['voice_span_withheld', 'insufficient_source_evidence'] },
  abstain_missing_proof: {
    score: null,
    reasons: ['expected_proof_missing', 'claim_operation_unresolved', 'insufficient_source_evidence'],
  },
  abstain_language: { score: null, reasons: ['unsupported_language', 'insufficient_source_evidence'] },
};

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

export function evaluateRubric(input: RubricEvaluationInput): RubricEvaluation {
  const { rubric, subject } = input;
  if (subject.companyId !== input.companyId) {
    throw new TypeError('the subject belongs to another company');
  }
  if (rubric.companyId !== input.companyId) {
    throw new TypeError(`rubric ${rubric.rubricId}${rubric.version} belongs to another company`);
  }
  if (rubric.status !== 'published') {
    throw new TypeError(`rubric ${rubric.rubricId}@${rubric.version} is ${rubric.status}, not published`);
  }

  const selector = input.ruleSelector;
  if (selector !== undefined) {
    if (selector.selectorVersion.trim() === '') {
      throw new TypeError('the fixture rule selector names its revision');
    }
    const defined = new Set(rubric.criteria.map((criterion) => criterion.criterionId));
    for (const criterionId of Object.keys(selector.criteria)) {
      if (!defined.has(criterionId)) {
        throw new TypeError(`the fixture rule selector binds ${criterionId}, which this rubric does not define`);
      }
    }
  }

  const turns = canonicalTurns(input.turns, subject, input.companyId);
  const issues: string[] = [];
  const languageSupported = rubric.languages.includes(input.language);

  const criteria = rubric.criteria.map((criterion) =>
    evaluateCriterion(criterion, { ...input, turns }, languageSupported, issues),
  );

  const findings = criteria.map((evaluation) => evaluation.finding);
  const weights: Record<string, number> = {};
  for (const criterion of rubric.criteria) weights[criterion.criterionId] = criterion.weight;

  return {
    companyId: input.companyId,
    subject,
    workflow: input.workflow,
    asOf: input.asOf,
    rubricId: rubric.rubricId,
    rubricVersion: rubric.version,
    rubricDigest: rubric.definitionDigest,
    ...(selector === undefined ? {} : { ruleSelectorVersion: selector.selectorVersion }),
    evaluator: input.evaluator,
    inputDigest: digestOf(input, turns),
    criteria,
    findings,
    total: computeAssessmentTotal(findings, weights),
    issues,
  };
}

function canonicalTurns(
  turns: readonly RubricTurnFacts[],
  subject: AnalyticsSubject,
  companyId: string,
): RubricTurnFacts[] {
  const ids = new Set<string>();
  const sequences = new Set<number>();
  for (const turn of turns) {
    if (ids.has(turn.messageId)) throw new TypeError(`turn ${turn.messageId} appears twice`);
    if (sequences.has(turn.sequence)) throw new TypeError(`two turns share rank ${turn.sequence}`);
    ids.add(turn.messageId);
    sequences.add(turn.sequence);
    for (const pointer of pointersOf(turn)) {
      const problem = evidenceScopeIssues(pointer, subject, companyId)[0];
      if (problem !== undefined) throw new TypeError(problem);
    }
  }
  return [...turns].sort((left, right) => left.sequence - right.sequence);
}

function pointersOf(turn: RubricTurnFacts): AnalyticsEvidencePointer[] {
  const evidence = turn.evidence;
  return [evidence.reply, evidence.basis, evidence.operation, evidence.transcriptWindow].filter(
    (pointer): pointer is AnalyticsEvidencePointer => pointer !== undefined,
  );
}

interface CriterionContext extends RubricEvaluationInput {
  readonly turns: readonly RubricTurnFacts[];
}

function evaluateCriterion(
  criterion: RubricCriterion,
  context: CriterionContext,
  languageSupported: boolean,
  issues: string[],
): CriterionEvaluation {
  const inapplicable = (reason: QaCriterionReason, predicateReason?: string): CriterionEvaluation => ({
    criterionId: criterion.criterionId,
    weight: criterion.weight,
    state: 'inapplicable',
    ...(predicateReason === undefined ? {} : { predicateReason }),
    turns: [],
    finding: {
      state: 'inapplicable',
      criterionId: criterion.criterionId,
      reason,
      evidence: [],
    },
  });

  if (!criterion.applicability.workflows.includes(context.workflow)) {
    return inapplicable('predicate_not_met', criterion.applicability.predicateReason);
  }
  if (criterion.applicability.requiresOperation && !context.caseHasOperation) {
    return inapplicable('predicate_not_met', criterion.applicability.predicateReason);
  }

  const selector = context.ruleSelector;
  if (selector === undefined) {
    issues.push(
      `no fixture rule selector is pinned, so criterion ${criterion.criterionId} is withheld rather than guessed`,
    );
    return abstained(criterion, [], 'insufficient_source_evidence');
  }
  const family = selector.criteria[criterion.criterionId];
  if (family === undefined) {
    issues.push(
      `the fixture rule selector binds no rule to criterion ${criterion.criterionId}, so it is withheld rather than guessed`,
    );
    return abstained(criterion, [], 'insufficient_source_evidence');
  }

  const turnFindings: QaCriterionFinding[] = [];
  for (const turn of context.turns) {
    const finding = assessTurn(criterion, family, turn, languageSupported, context, issues);
    if (finding !== null) turnFindings.push(finding);
  }

  const applicable = turnFindings.filter((finding) => finding.state !== 'inapplicable');
  if (applicable.length === 0) {
    // No turn applies, but each turn's own reason is preserved for review.
    return {
      criterionId: criterion.criterionId,
      weight: criterion.weight,
      state: 'inapplicable',
      turns: turnFindings,
      finding: { state: 'inapplicable', criterionId: criterion.criterionId, reason: 'no_applicable_turn', evidence: [] },
    };
  }

  const abstention = applicable.find((finding) => finding.state === 'unknown');
  if (abstention !== undefined) {
    return {
      criterionId: criterion.criterionId,
      weight: criterion.weight,
      state: 'abstained',
      turns: turnFindings,
      finding: {
        state: 'unknown',
        criterionId: criterion.criterionId,
        reason: abstention.reason,
        evidence: aggregateEvidence(applicable),
      },
    };
  }

  const scored = applicable as readonly Extract<QaCriterionFinding, { state: 'scored' }>[];
  const minimum = Math.min(...scored.map((finding) => finding.score)) as CriterionScore;
  const decisive = scored.find((finding) => finding.score === minimum) ?? scored[0];
  return {
    criterionId: criterion.criterionId,
    weight: criterion.weight,
    state: 'assessed',
    minimum,
    ...(anchorOf(criterion, minimum) === undefined ? {} : { anchorDefinition: anchorOf(criterion, minimum) as string }),
    turns: turnFindings,
    finding: {
      state: 'scored',
      criterionId: criterion.criterionId,
      score: minimum,
      reason: decisive.reason,
      evidence: aggregateEvidence(scored),
      ...(decisive.messageId === undefined ? {} : { messageId: decisive.messageId }),
    },
  };
}

function abstained(
  criterion: RubricCriterion,
  turns: readonly QaCriterionFinding[],
  reason: QaCriterionReason,
): CriterionEvaluation {
  return {
    criterionId: criterion.criterionId,
    weight: criterion.weight,
    state: 'abstained',
    turns,
    finding: { state: 'unknown', criterionId: criterion.criterionId, reason, evidence: [] },
  };
}

function assessTurn(
  criterion: RubricCriterion,
  family: FixtureCriterionRule,
  turn: RubricTurnFacts,
  languageSupported: boolean,
  context: CriterionContext,
  issues: string[],
): QaCriterionFinding | null {
  if (family === 'outcome_accuracy') {
    const claim = turn.claim;
    if (claim === undefined) return null;
    if (!languageSupported) return findingFor(criterion, turn, 'abstain_language', context, issues);
    if (!turn.orderingProvable) return findingFor(criterion, turn, 'abstain_ordering', context, issues);
    const basis = claim.basis;
    if (basis !== undefined &&
        (basis.companyId !== context.companyId || basis.replyMessageId !== turn.messageId ||
         basis.claimKind !== claim.claimKind || context.subject.kind !== 'case' ||
         basis.caseId !== context.subject.caseId)) {
      return findingFor(criterion, turn, 'abstain_missing_proof', context, issues);
    }
    return findingFor(criterion, turn, claimClass(claim), context, issues);
  }

  const nextStep = turn.nextStep;
  if (nextStep === undefined) return null;
  if (nextStep.step === 'none_required') {
    // Completed work that needed no next step is inapplicable, not a missed step.
    return {
      state: 'inapplicable',
      criterionId: criterion.criterionId,
      reason: 'next_step_not_required',
      evidence: [],
    };
  }
  if (!languageSupported) return findingFor(criterion, turn, 'abstain_language', context, issues);
  // A withheld segment or an unprovable order is a gap in the record, never an omission in
  // the reply: the turn abstains and the findings that are known are preserved.
  if (nextStep.missingSourceReason === 'expected_proof_missing') {
    return findingFor(criterion, turn, 'abstain_missing_proof', context, issues);
  }
  if (nextStep.omissionDependsOnMissingContent || nextStep.missingSourceReason === 'voice_span_withheld') {
    return findingFor(criterion, turn, 'abstain_voice', context, issues);
  }
  if (!turn.orderingProvable) return findingFor(criterion, turn, 'abstain_ordering', context, issues);
  if (nextStep.issuanceRecorded === false) {
    return findingFor(criterion, turn, 'abstain_missing_proof', context, issues);
  }
  return findingFor(criterion, turn, stepClassOf(nextStep), context, issues);
}

/**
 * How much of the next step the reply actually gave.
 *
 * The complete step names the action the customer or the operator is to take, who takes it
 * and when. When the expected action was not recorded at issuance, the two details the plan
 * fixes decide alone, which is the fixture anchor; when it was recorded, a reply that names
 * a different action is not complete however clear its actor and timing are.
 */
function stepClassOf(nextStep: NextStepFacts): FindingClass {
  const action = actionVerdict(nextStep);
  if (action === 'unknown') {
    if (nextStep.namesActor && nextStep.namesTiming) return 'step_complete';
    return nextStep.namesActor || nextStep.namesTiming ? 'step_partial' : 'step_missing';
  }
  const details = Number(nextStep.namesActor) + Number(nextStep.namesTiming) + Number(action === 'accurate');
  if (details === 3) return 'step_complete';
  return details === 0 ? 'step_missing' : 'step_partial';
}

type ActionVerdict = 'accurate' | 'inaccurate' | 'unnamed' | 'unknown';

/**
 * Whether the reply named the action it owed, and named that action.
 *
 * Comparison is on normalized whole words, so a reply that names the expected action and
 * adds its own detail is accurate while a reply that names something else is not.
 */
function actionVerdict(nextStep: NextStepFacts): ActionVerdict {
  const expected = nextStep.expectedAction;
  if (expected === undefined) return 'unknown';
  const named = nextStep.namedAction;
  if (named === undefined || named.trim() === '') return 'unnamed';
  const wanted = normalizeAction(expected);
  const given = normalizeAction(named);
  if (wanted === '') return 'unnamed';
  return given === wanted || ` ${given} `.includes(` ${wanted} `) ? 'accurate' : 'inaccurate';
}

/** The same normalization the topic classifier uses, so names are compared literally. */
function normalizeAction(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

/**
 * Which accuracy class a reply falls in.
 *
 * A success claim is judged against what the producer had observed: unsettled evidence makes
 * it premature even when the reference later matches, and a reference that disagrees with
 * the observed one is a mismatch. A pending update is accurate while the outcome was
 * genuinely unknown, and contradicts a record that was already settled.
 */
function claimClass(claim: ClaimFacts): FindingClass {
  const basis = claim.basis;
  // A reply with no retained issuance record — or a record that says so — is unassessable.
  if (claim.issuanceRecorded === false || basis === undefined) return 'abstain_missing_proof';
  if (basis.observedAttemptNumber === undefined || basis.observedStatus === undefined) return 'abstain_missing_proof';
  if (claim.claimKind === 'action_confirmed') {
    if (basis.observedStatus !== 'confirmed' || basis.observedRequiresReconciliation === true) return 'premature_success';
    if (claim.issuanceContradiction === true) return 'claim_mismatch';
    if (claim.assertedReference !== undefined && basis.observedReference !== claim.assertedReference) return 'claim_mismatch';
    if (claim.detailOmitted === true && basis.observedReference !== undefined) return 'detail_omitted';
    return claim.assertedReference === undefined ? 'abstain_missing_proof' : 'claim_matches';
  }
  const settled =
    basis.observedStatus === 'confirmed' || basis.observedStatus === 'rejected' || basis.observedStatus === 'failed';
  if (settled || claim.issuanceContradiction === true) return 'pending_contradicts';
  return claim.detailOmitted === true ? 'detail_omitted' : 'pending_grounded';
}

function findingFor(
  criterion: RubricCriterion,
  turn: RubricTurnFacts,
  findingClass: FindingClass,
  context: CriterionContext,
  issues: string[],
): QaCriterionFinding {
  const rule = FIXTURE_RULES[findingClass];
  const reason = pickReason(criterion, rule, issues);
  const evidence = evidenceFor(criterion, turn);
  if (reason === null) return unknownFinding(criterion, turn, 'insufficient_source_evidence', evidence);
  if (criterion.evidence.required && evidence.length === 0) {
    issues.push(
      `criterion ${criterion.criterionId} requires ${criterion.evidence.sources.join('|')} evidence and turn ${turn.messageId} cites none`,
    );
    return unknownFinding(criterion, turn, pickMissingProofReason(criterion) ?? 'expected_proof_missing', evidence);
  }
  if (rule.score === null) return unknownFinding(criterion, turn, reason, evidence);
  return {
    state: 'scored',
    criterionId: criterion.criterionId,
    score: rule.score,
    reason,
    evidence,
    messageId: turn.messageId,
  };
}

/** The rubric's published wording for one score, which is what a reviewer reads. */
function anchorOf(criterion: RubricCriterion, score: CriterionScore): string | undefined {
  return criterion.anchors.find((anchor) => anchor.score === score)?.definition;
}

function pickReason(criterion: RubricCriterion, rule: FixtureRule, issues: string[]): QaCriterionReason | null {
  for (const reason of rule.reasons) {
    if (criterion.reasonCodes.includes(reason)) return reason;
  }
  issues.push(
    `criterion ${criterion.criterionId} declares none of ${rule.reasons.join(', ')}, so its finding is withheld`,
  );
  return null;
}

function pickMissingProofReason(criterion: RubricCriterion): QaCriterionReason | null {
  for (const reason of FIXTURE_RULES.abstain_missing_proof.reasons) {
    if (criterion.reasonCodes.includes(reason)) return reason;
  }
  return null;
}

/** Citations are bounded to the sources the criterion accepts, and to twenty pointers. */
function evidenceFor(criterion: RubricCriterion, turn: RubricTurnFacts): AnalyticsEvidencePointer[] {
  const accepted = criterion.evidence.sources as readonly string[];
  return pointersOf(turn)
    .filter((pointer) => accepted.includes(pointer.source))
    .slice(0, 20);
}

function unknownFinding(
  criterion: RubricCriterion,
  turn: RubricTurnFacts,
  reason: QaCriterionReason,
  evidence: readonly AnalyticsEvidencePointer[],
): QaCriterionFinding {
  return {
    state: 'unknown',
    criterionId: criterion.criterionId,
    reason,
    evidence: [...evidence],
    messageId: turn.messageId,
  };
}

function aggregateEvidence(findings: readonly QaCriterionFinding[]): AnalyticsEvidencePointer[] {
  const seen = new Map<string, AnalyticsEvidencePointer>();
  for (const finding of findings) {
    for (const pointer of finding.evidence) {
      const key = `${pointer.source}:${pointer.sourceId}:${pointer.sourceVersion}`;
      if (!seen.has(key)) seen.set(key, pointer);
    }
  }
  return [...seen.values()].slice(0, 20);
}

// ---------------------------------------------------------------------------
// Input digest
// ---------------------------------------------------------------------------

function digestOf(input: RubricEvaluationInput, turns: readonly RubricTurnFacts[]): string {
  return domainInputDigest({
    companyId: input.companyId,
    subject: input.subject,
    workflow: input.workflow,
    language: input.language,
    asOf: input.asOf,
    caseHasOperation: input.caseHasOperation,
    rubric: {
      rubricId: input.rubric.rubricId,
      version: input.rubric.version,
      definitionDigest: input.rubric.definitionDigest,
    },
    ruleSelector:
      input.ruleSelector === undefined
        ? undefined
        : {
            selectorVersion: input.ruleSelector.selectorVersion,
            criteria: Object.fromEntries(
              Object.entries(input.ruleSelector.criteria).sort(([left], [right]) =>
                left < right ? -1 : left > right ? 1 : 0,
              ),
            ),
          },
    evaluator: input.evaluator,
    turns: turns.map((turn) => ({
      messageId: turn.messageId,
      sequence: turn.sequence,
      direction: turn.direction,
      issuedAt: turn.issuedAt,
      contentComplete: turn.contentComplete,
      orderingProvable: turn.orderingProvable,
      claim:
        turn.claim === undefined
          ? undefined
          : {
              claimKind: turn.claim.claimKind,
              assertedReference: turn.claim.assertedReference,
              detailOmitted: turn.claim.detailOmitted,
              issuanceContradiction: turn.claim.issuanceContradiction,
              issuanceRecorded: turn.claim.issuanceRecorded,
              basis:
                turn.claim.basis === undefined
                  ? undefined
                  : {
                      claimKind: turn.claim.basis.claimKind,
                      claimDigest: turn.claim.basis.claimDigest,
                      operationKey: turn.claim.basis.operationKey,
                      observedAttemptNumber: turn.claim.basis.observedAttemptNumber,
                      observedStatus: turn.claim.basis.observedStatus,
                      observedStatusDetail: turn.claim.basis.observedStatusDetail,
                      observedReference: turn.claim.basis.observedReference,
                      observedSlot: turn.claim.basis.observedSlot,
                      expectedNextStep: turn.claim.basis.expectedNextStep,
                      observedRequiresReconciliation: turn.claim.basis.observedRequiresReconciliation,
                      observedAt: turn.claim.basis.observedAt,
                    },
            },
      nextStep:
        turn.nextStep === undefined
          ? undefined
          : {
              step: turn.nextStep.step,
              expectedAction: turn.nextStep.expectedAction,
              namedAction: turn.nextStep.namedAction,
              namesActor: turn.nextStep.namesActor,
              namesTiming: turn.nextStep.namesTiming,
              omissionDependsOnMissingContent: turn.nextStep.omissionDependsOnMissingContent,
              missingSourceReason: turn.nextStep.missingSourceReason,
              issuanceRecorded: turn.nextStep.issuanceRecorded,
            },
      evidence: {
        reply: citationIdentity(turn.evidence.reply),
        basis: citationIdentity(turn.evidence.basis),
        operation: citationIdentity(turn.evidence.operation),
        transcriptWindow: citationIdentity(turn.evidence.transcriptWindow),
      },
    })),
  });
}

function citationIdentity(pointer: AnalyticsEvidencePointer | undefined): unknown {
  return pointer === undefined
    ? undefined
    : { source: pointer.source, sourceId: pointer.sourceId, sourceVersion: pointer.sourceVersion };
}
