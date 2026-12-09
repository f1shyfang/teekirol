import {
  findVerificationSecrets,
  parametersDigest,
  policyDecisionSchema,
  WORKFLOW_ACTION,
  type ActionProposal,
  type Money,
  type PolicyDecision,
} from '@teekirol/shared-types';

import { bookingChangeCeilingViolation } from './ceiling.js';
import { compareText, deterministicUuid, truncateExplanation } from './deterministic.js';
import { formatMoney, moneyAbove, parametersMatchSubset, readMoney } from './parameters.js';
import {
  type ActionEnablementRule,
  type CompanyPolicyDocument,
  type MatchedRule,
  type PolicyConflict,
  type PolicyReasonCode,
  type PolicyRule,
  type PolicyVersion,
  type ThresholdRule,
  UNRESOLVED_POLICY_VERSION,
} from './types.js';
import { orderedRules, resolveEffectiveVersion } from './validation.js';

/**
 * Deterministic policy evaluation.
 *
 * The evaluator is a pure function of the company's policy documents, the confirmed
 * action parameters and the evaluation instant. Nothing is read from the clock, the
 * environment or a random source, so replaying the same inputs yields the same
 * decision — including the same `decisionId` — and two channels evaluating the same
 * proposal cannot disagree.
 *
 * Outcomes are `allow`, `deny`, `require_approval` or `review`. Evaluation fails closed
 * in four situations, all of which produce `review`:
 *
 * - no rule covers the action (including an action the company has not enabled);
 * - no policy version is in effect, or two versions start at the same instant;
 * - matched rules disagree (a denial alongside an authorisation or an approval
 *   requirement, or two different approval requirements);
 * - a money rule cannot read the amount it needs from the parameters.
 *
 * Integrity errors in the proposal itself — a digest that does not match its own
 * parameters, an action that does not match its workflow, a verification secret in the
 * parameters, or a document from another company — throw instead of returning a
 * decision, because a decision recorded against a tampered proposal would be
 * misleading evidence.
 */

export type PolicyIntegrityCode =
  | 'proposal_digest_mismatch'
  | 'action_workflow_mismatch'
  | 'forbidden_verification_secrets'
  | 'company_mismatch';

export class PolicyIntegrityError extends Error {
  readonly code: PolicyIntegrityCode;

  constructor(code: PolicyIntegrityCode, detail: string) {
    super(`${code}: ${detail}`);
    this.name = 'PolicyIntegrityError';
    this.code = code;
  }
}

export interface PolicyEvaluationRequest {
  readonly proposal: ActionProposal;
  readonly documents: readonly CompanyPolicyDocument[];
  readonly now: string;
  /** Region label used by region-scoped rules and destinations, such as `AU`. */
  readonly region?: string;
}

interface Classified {
  readonly enablements: readonly MatchedRule[];
  readonly denials: readonly { readonly rule: MatchedRule; readonly code: PolicyReasonCode; readonly money: Money | null }[];
  readonly approvals: readonly { readonly rule: MatchedRule; readonly threshold: ThresholdRule; readonly money: Money }[];
  readonly exacts: readonly MatchedRule[];
  readonly baselines: readonly MatchedRule[];
  readonly unevaluable: readonly MatchedRule[];
}

function ruleApplies(
  rule: PolicyRule,
  parameters: Readonly<Record<string, unknown>>,
  now: string,
  region?: string,
): boolean {
  const conditions = rule.conditions;
  if (conditions?.region !== undefined) {
    if (region === undefined || conditions.region !== region) return false;
  }
  if (conditions?.parameters !== undefined && !parametersMatchSubset(parameters, conditions.parameters)) {
    return false;
  }
  if (rule.kind === 'parameter_authorization') {
    // A standing authorization covers exactly the parameters it records, and only
    // until it expires.
    if (!parametersMatchSubset(parameters, rule.parameters)) return false;
    if (rule.expiresAt !== undefined && rule.expiresAt < now) return false;
  }
  return true;
}

/** Validate that a proposal is internally consistent before anything is decided about it. */
/** Policy reference recorded when the platform ceiling, not a company rule, refused. */
const PLATFORM_POLICY_ID = 'platform:booking-ceiling';
const PLATFORM_CEILING_VERSION = 'platform-ceiling.v1';

export function assertProposalIntegrity(proposal: ActionProposal): void {
  const recomputed = parametersDigest(proposal.parameters);
  if (recomputed !== proposal.parametersDigest) {
    throw new PolicyIntegrityError(
      'proposal_digest_mismatch',
      'the proposal digest does not match its parameters, so its confirmation and approvals are not bound to what it carries',
    );
  }
  if (WORKFLOW_ACTION[proposal.workflow] !== proposal.action) {
    throw new PolicyIntegrityError(
      'action_workflow_mismatch',
      `workflow ${proposal.workflow} performs ${WORKFLOW_ACTION[proposal.workflow]}, not ${proposal.action}`,
    );
  }
  const secrets = findVerificationSecrets(proposal.parameters);
  if (secrets.length > 0) {
    throw new PolicyIntegrityError(
      'forbidden_verification_secrets',
      `action parameters must not carry verification secrets (${secrets.join(', ')})`,
    );
  }
}

export function evaluatePolicyDecision(request: PolicyEvaluationRequest): PolicyDecision {
  const { proposal, now, region } = request;
  assertProposalIntegrity(proposal);

  // The platform ceiling is settled before any company rule, so no policy document, approval
  // or standing authorization can admit an effect above it — including when no policy
  // document covers the action at all.
  const ceilingViolation = bookingChangeCeilingViolation(proposal);
  if (ceilingViolation !== null) {
    return buildDecision({
      proposal,
      now,
      policy: policyRef(PLATFORM_POLICY_ID, PLATFORM_CEILING_VERSION, undefined),
      outcome: 'deny',
      reasonCode: 'limit_exceeded',
      detail: ceilingViolation,
    });
  }

  const documents = request.documents
    .filter((document) => {
      if (document.companyId !== proposal.companyId) {
        throw new PolicyIntegrityError(
          'company_mismatch',
          `policy ${document.policyId} belongs to another company and cannot be applied`,
        );
      }
      return document.scope.actions.includes(proposal.action);
    })
    .slice()
    .sort((left, right) => compareText(left.policyId, right.policyId));

  if (documents.length === 0) {
    return buildDecision({
      proposal,
      now,
      policy: { policyId: `unconfigured:${proposal.action}`, version: UNRESOLVED_POLICY_VERSION },
      outcome: 'review',
      reasonCode: 'missing_rule',
      detail: `No company policy covers ${proposal.action}, so the request cannot be decided automatically.`,
      conflicts: [
        {
          ruleId: `policy:${proposal.action}`,
          description: `The company has no policy document scoped to ${proposal.action}.`,
        },
      ],
    });
  }

  const conflicts: PolicyConflict[] = [];
  const resolved: { readonly document: CompanyPolicyDocument; readonly version: PolicyVersion }[] = [];

  for (const document of documents) {
    const effective = resolveEffectiveVersion(document, now);
    if (effective === null) {
      conflicts.push({
        ruleId: `${document.policyId}:no_effective_version`,
        description: `No version of ${document.policyId} is in effect at ${now}.`,
      });
      continue;
    }
    if ('conflict' in effective) {
      for (const version of effective.conflict) {
        conflicts.push({
          ruleId: `${document.policyId}:${version.version}`,
          description: `Two versions of ${document.policyId} start at ${version.effectiveFrom}, so the applicable version is ambiguous.`,
        });
      }
      continue;
    }
    resolved.push({ document, version: effective.version });
  }

  if (conflicts.length > 0) {
    return buildDecision({
      proposal,
      now,
      policy: policyRef(documents[0].policyId, UNRESOLVED_POLICY_VERSION, undefined),
      outcome: 'review',
      reasonCode: 'missing_rule',
      detail: `The company policy version for ${proposal.action} could not be resolved, so a person must review the request.`,
      conflicts,
    });
  }

  const matched: MatchedRule[] = [];
  for (const { document, version } of resolved) {
    for (const rule of orderedRules(version)) {
      if (rule.action !== proposal.action) continue;
      if (!ruleApplies(rule, proposal.parameters, now, region)) continue;
      matched.push({
        policyId: document.policyId,
        version: version.version,
        effectiveFrom: version.effectiveFrom,
        ruleId: rule.ruleId,
        rule,
      });
    }
  }

  const classified = classify(matched, proposal.parameters);

  if (matched.length === 0) {
    return buildDecision({
      proposal,
      now,
      policy: policyRef(documents[0].policyId, resolved[0].version.version, resolved[0].version.effectiveFrom),
      outcome: 'review',
      reasonCode: 'missing_rule',
      detail: `No rule in ${documents.map((document) => document.policyId).join(', ')} applies to these parameters.`,
      conflicts: [
        {
          ruleId: `${documents[0].policyId}:missing_rule`,
          description: `No ${proposal.action} rule matches the confirmed parameters.`,
        },
      ],
    });
  }

  const conflictFor = (rule: MatchedRule): PolicyConflict => ({
    ruleId: rule.ruleId,
    description: truncateExplanation(`${rule.policyId} ${rule.version}: ${rule.rule.description}`),
  });

  if (classified.unevaluable.length > 0) {
    return buildDecision({
      proposal,
      now,
      policy: policyRefOf(classified.unevaluable[0]),
      outcome: 'review',
      reasonCode: 'missing_rule',
      detail: `A rule could not read the amount it needs from the parameters, so the request must be reviewed.`,
      conflicts: classified.unevaluable.map((rule) =>
        conflictFor({ ...rule, rule: { ...rule.rule, description: `${rule.rule.description} (the amount or currency could not be read)` } }),
      ),
    });
  }

  const enabledRules = classified.enablements.filter((entry) => (entry.rule as ActionEnablementRule).enabled);
  const disabledRules = classified.enablements.filter((entry) => !(entry.rule as ActionEnablementRule).enabled);

  if (enabledRules.length > 0 && disabledRules.length > 0) {
    return buildDecision({
      proposal,
      now,
      policy: policyRefOf(classified.enablements[0]),
      outcome: 'review',
      reasonCode: 'conflicting_rules',
      detail: `${proposal.action} is enabled by one rule and disabled by another, so a person must review the request.`,
      conflicts: classified.enablements.map(conflictFor),
    });
  }

  // A refusal dominates an approval requirement: an action that may not run at all
  // does not need a human to authorise it. Only an explicit standing authorization for
  // these exact parameters is a real disagreement, and that goes to review.
  if (disabledRules.length > 0) {
    if (classified.exacts.length > 0) {
      return buildDecision({
        proposal,
        now,
        policy: policyRefOf(disabledRules[0]),
        outcome: 'review',
        reasonCode: 'conflicting_rules',
        detail: `The company has disabled ${proposal.action}, but a standing authorization covers these exact parameters, so a person must review the request.`,
        conflicts: [...disabledRules.map(conflictFor), ...classified.exacts.map(conflictFor)],
      });
    }
    return buildDecision({
      proposal,
      now,
      policy: policyRefOf(disabledRules[0]),
      outcome: 'deny',
      reasonCode: 'policy_denied',
      detail: disabledRules[0].rule.description,
    });
  }

  if (classified.denials.length > 0) {
    if (classified.exacts.length > 0) {
      return buildDecision({
        proposal,
        now,
        policy: policyRefOf(classified.denials[0].rule),
        outcome: 'review',
        reasonCode: 'conflicting_rules',
        detail: `One rule refuses this ${proposal.action} and a standing authorization covers it, so a person must review the request.`,
        conflicts: [...classified.denials.map((entry) => conflictFor(entry.rule)), ...classified.exacts.map(conflictFor)],
      });
    }
    const denial = classified.denials[0];
    const detail =
      denial.code === 'limit_exceeded' && denial.money !== null && denial.rule.rule.kind === 'limit'
        ? `${denial.rule.rule.description} ${formatMoney(denial.money)} exceeds the maximum of ${formatMoney(denial.rule.rule.maximum)}.`
        : denial.rule.rule.description;
    return buildDecision({
      proposal,
      now,
      policy: policyRefOf(denial.rule),
      outcome: 'deny',
      reasonCode: denial.code,
      detail,
    });
  }

  const approvalRequirements = new Map(
    classified.approvals.map((entry) => [
      `${entry.threshold.approverRole}|${entry.threshold.threshold.currency}|${entry.threshold.threshold.amountMinor}`,
      entry,
    ]),
  );
  if (approvalRequirements.size > 1) {
    return buildDecision({
      proposal,
      now,
      policy: policyRefOf(classified.approvals[0].rule),
      outcome: 'review',
      reasonCode: 'conflicting_rules',
      detail: `Two approval requirements apply to this ${proposal.action} and they disagree about who must approve it, so a person must review the request.`,
      conflicts: classified.approvals.map((entry) => conflictFor(entry.rule)),
    });
  }

  if (enabledRules.length === 0) {
    const governing = matched[0];
    return buildDecision({
      proposal,
      now,
      policy: policyRefOf(governing),
      outcome: 'review',
      reasonCode: 'missing_rule',
      detail: `No rule of ${governing.policyId} enables ${proposal.action}, so a person must review the request.`,
      conflicts: [
        {
          ruleId: `${governing.policyId}:enablement_missing`,
          description: truncateExplanation(
            `${governing.policyId} ${governing.version} has no action_enablement rule for ${proposal.action}.`,
          ),
        },
      ],
    });
  }

  if (classified.approvals.length > 0 && classified.exacts.length === 0) {
    const approval = classified.approvals[0];
    const threshold = approval.threshold.threshold;
    return buildDecision({
      proposal,
      now,
      policy: policyRefOf(approval.rule),
      outcome: 'require_approval',
      reasonCode: 'approval_required',
      detail: truncateExplanation(
        `${approval.threshold.description} ${formatMoney(approval.money)} exceeds the ${formatMoney(threshold)} approval threshold for ${approval.threshold.approverRole}.`,
      ),
      requirement: { approverRole: approval.threshold.approverRole, threshold },
    });
  }

  const governing = classified.exacts[0] ?? classified.baselines[0] ?? enabledRules[0];
  const governedAmount =
    governing.rule.kind === 'threshold'
      ? readMoney(proposal.parameters, governing.rule.field, governing.rule.currencyField)
      : null;
  const allowDetail =
    governing.rule.kind === 'threshold' && governedAmount !== null
      ? `${governing.rule.description} ${formatMoney(governedAmount)} is at or below the ${formatMoney(governing.rule.threshold)} approval threshold for ${governing.rule.approverRole}.`
      : governing.rule.description;
  return buildDecision({
    proposal,
    now,
    policy: policyRefOf(governing),
    outcome: 'allow',
    reasonCode: 'policy_allowed',
    detail: truncateExplanation(allowDetail),
  });
}

function classify(matched: readonly MatchedRule[], parameters: Readonly<Record<string, unknown>>): Classified {
  const enablements: MatchedRule[] = [];
  const denials: { rule: MatchedRule; code: PolicyReasonCode; money: Money | null }[] = [];
  const approvals: { rule: MatchedRule; threshold: ThresholdRule; money: Money }[] = [];
  const exacts: MatchedRule[] = [];
  const baselines: MatchedRule[] = [];
  const unevaluable: MatchedRule[] = [];

  for (const entry of matched) {
    const rule = entry.rule;
    switch (rule.kind) {
      case 'action_enablement':
        enablements.push(entry);
        break;
      case 'deny':
        denials.push({ rule: entry, code: rule.reasonCode ?? 'policy_denied', money: null });
        break;
      case 'limit': {
        const value = readMoney(parameters, rule.field, rule.currencyField);
        if (value === null) {
          unevaluable.push(entry);
          break;
        }
        if (value.currency !== rule.maximum.currency) {
          unevaluable.push(entry);
          break;
        }
        if (moneyAbove(value, rule.maximum)) {
          denials.push({ rule: entry, code: 'limit_exceeded', money: value });
        } else {
          baselines.push(entry);
        }
        break;
      }
      case 'threshold': {
        const value = readMoney(parameters, rule.field, rule.currencyField);
        if (value === null || value.currency !== rule.threshold.currency) {
          unevaluable.push(entry);
          break;
        }
        if (moneyAbove(value, rule.threshold)) {
          approvals.push({ rule: entry, threshold: rule, money: value });
        } else {
          baselines.push(entry);
        }
        break;
      }
      case 'parameter_authorization':
        exacts.push(entry);
        break;
    }
  }

  return { enablements, denials, approvals, exacts, baselines, unevaluable };
}

function policyRef(policyId: string, version: string, effectiveFrom: string | undefined) {
  return effectiveFrom === undefined ? { policyId, version } : { policyId, version, effectiveFrom };
}

function policyRefOf(rule: MatchedRule) {
  const version = typeof rule.version === 'string' ? rule.version : UNRESOLVED_POLICY_VERSION;
  return policyRef(rule.policyId, version, rule.effectiveFrom);
}

interface BuildDecisionInput {
  readonly proposal: ActionProposal;
  readonly now: string;
  readonly policy: { readonly policyId: string; readonly version: string; readonly effectiveFrom?: string };
  readonly outcome: PolicyDecision['outcome'];
  readonly reasonCode: PolicyReasonCode;
  readonly detail: string;
  readonly requirement?: { readonly approverRole: string; readonly threshold?: Money };
  readonly conflicts?: readonly PolicyConflict[];
}

function buildDecision(input: BuildDecisionInput): PolicyDecision {
  const { proposal, now, policy, outcome, reasonCode } = input;
  const conflicts =
    outcome === 'review' && (input.conflicts ?? []).length === 0
      ? [
          {
            ruleId: `${policy.policyId}:review`,
            description: truncateExplanation(`The request for ${proposal.action} requires a person to review the company rules.`),
          },
        ]
      : dedupeConflicts(input.conflicts ?? []);
  const requirement =
    input.requirement === undefined
      ? undefined
      : input.requirement.threshold === undefined
        ? { approverRole: input.requirement.approverRole }
        : { approverRole: input.requirement.approverRole, threshold: input.requirement.threshold };

  const decisionId = deterministicUuid('policy-decision', [
    proposal.companyId,
    proposal.caseId,
    proposal.proposalId,
    proposal.action,
    policy.policyId,
    policy.version,
    proposal.parametersDigest,
    outcome,
    reasonCode,
    conflicts.map((conflict) => conflict.ruleId).join(','),
    requirement === undefined
      ? ''
      : `${requirement.approverRole}:${requirement.threshold?.currency ?? ''}:${String(requirement.threshold?.amountMinor ?? '')}`,
  ]);

  return policyDecisionSchema.parse({
    contractVersion: '1.0',
    decisionId,
    companyId: proposal.companyId,
    caseId: proposal.caseId,
    proposalId: proposal.proposalId,
    action: proposal.action,
    evaluatedAt: now,
    policy,
    outcome,
    reason: { code: reasonCode, detail: truncateExplanation(input.detail) },
    parametersDigest: proposal.parametersDigest,
    ...(requirement === undefined ? {} : { approvalRequirement: requirement }),
    ...(conflicts.length === 0 ? {} : { conflicts }),
  });
}

function dedupeConflicts(conflicts: readonly PolicyConflict[]): PolicyConflict[] {
  const seen = new Set<string>();
  const ordered: PolicyConflict[] = [];
  for (const conflict of conflicts.slice().sort((left, right) => compareText(left.ruleId, right.ruleId))) {
    const key = `${conflict.ruleId}\u001f${conflict.description}`;
    if (seen.has(key)) continue;
    seen.add(key);
    ordered.push({ ruleId: conflict.ruleId, description: truncateExplanation(conflict.description) });
  }
  return ordered.slice(0, 20);
}
