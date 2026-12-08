import type {
  ActionKind,
  Channel,
  HandoffReason,
  Money,
  PolicyDecision,
} from '@teekirol/shared-types';

/**
 * Company policy configuration model.
 *
 * A company publishes versioned policy documents. Each version carries the rules that
 * decide whether an action may run with the parameters the customer confirmed:
 *
 * - `action_enablement` — whether the company has turned the action on at all.
 * - `threshold` — above a money value the action needs approval from a named role.
 * - `limit` — above a money value the action is refused outright.
 * - `parameter_authorization` — standing approval for one exact parameter set, such as
 *   a waived fee or an agreed refund destination.
 * - `deny` — refusal for the matched proposals.
 *
 * Every rule names the action it covers and may narrow itself with conditions. A
 * proposal that matches no rule, or that matches rules that disagree, produces a
 * `review` decision: the evaluator never guesses and never falls back to allowing.
 *
 * The shapes here are configuration, not wire contracts. Decisions and approvals are
 * emitted as the shared contracts in `@teekirol/shared-types`, and are validated with
 * the shared zod schemas before they leave this package.
 */

/** Schema version of this configuration format. A breaking change bumps it. */
export const POLICY_DOCUMENT_FORMAT = 1;

/** Version recorded on a decision when no company rule could be resolved at all. */
export const UNRESOLVED_POLICY_VERSION = '0.0.0';

export type PolicyDocumentFormat = typeof POLICY_DOCUMENT_FORMAT;

/** The reason codes the shared policy-decision contract allows. */
export type PolicyReasonCode = PolicyDecision['reason']['code'];

/** Conditions that narrow which proposals a rule applies to. */
export interface RuleConditions {
  /** Region label the case is operating in, such as `AU`. Omitted means every region. */
  readonly region?: string;
  /**
   * Exact matches against top-level action parameters. Every listed key must be
   * present and deeply equal for the rule to apply.
   */
  readonly parameters?: Readonly<Record<string, unknown>>;
}

interface PolicyRuleBase {
  /** Unique within one policy version; used in decisions, conflicts and audit. */
  readonly ruleId: string;
  readonly action: ActionKind;
  /** Operator-facing summary; also the basis of the decision's reason detail. */
  readonly description: string;
  readonly conditions?: RuleConditions;
}

/** Whether the company has enabled the action. A proposal with no enablement rule fails closed. */
export interface ActionEnablementRule extends PolicyRuleBase {
  readonly kind: 'action_enablement';
  readonly enabled: boolean;
}

/**
 * Above `threshold` the action requires approval; at or below it the rule passes.
 * The threshold is compared in the currency of `currencyField`, which defaults to
 * `currency` in the action parameters.
 */
export interface ThresholdRule extends PolicyRuleBase {
  readonly kind: 'threshold';
  /** Integer money field in the action parameters, such as `amountMinor`. */
  readonly field: string;
  readonly currencyField?: string;
  readonly threshold: Money;
  readonly approverRole: string;
}

/** A hard ceiling: above `maximum` the action is refused. */
export interface LimitRule extends PolicyRuleBase {
  readonly kind: 'limit';
  readonly field: string;
  readonly currencyField?: string;
  readonly maximum: Money;
}

/**
 * Standing approval for exactly these parameters. The rule matches only when every
 * listed parameter is present and equal, so changing an amount or a destination stops
 * the authorization from applying.
 */
export interface ParameterAuthorizationRule extends PolicyRuleBase {
  readonly kind: 'parameter_authorization';
  readonly parameters: Readonly<Record<string, unknown>>;
  /** Operator or team who granted the standing authorization; recorded for audit. */
  readonly authorizedBy: string;
  /** After this instant the authorization no longer applies. */
  readonly expiresAt?: string;
}

/** Refusal for the matched proposals. */
export interface DenyRule extends PolicyRuleBase {
  readonly kind: 'deny';
  readonly reasonCode?: Extract<PolicyReasonCode, 'policy_denied' | 'ineligible_resource'>;
}

export type PolicyRule =
  | ActionEnablementRule
  | ThresholdRule
  | LimitRule
  | ParameterAuthorizationRule
  | DenyRule;

export type PolicyRuleKind = PolicyRule['kind'];

export type EscalationDestinationKind = 'approval_queue' | 'operator_queue' | 'escrow';

/**
 * Where an approval request, a review or a held action is sent.
 *
 * `approval_queue` routes to operators holding `approverRole`; `operator_queue` is a
 * general handoff queue; `escrow` holds the case and the pending amount until the
 * named role releases it. Destinations are part of the versioned policy, so routing
 * changes are auditable alongside the rules that triggered them.
 */
export interface EscalationDestination {
  readonly destinationId: string;
  readonly kind: EscalationDestinationKind;
  /** Queue or escrow identifier used by the operator tooling. */
  readonly queueId: string;
  /** Required for `approval_queue` and `escrow`. */
  readonly approverRole?: string;
  readonly handoffReason: HandoffReason;
  readonly notificationChannel?: Channel;
  /** Target response time for the receiving queue. */
  readonly slaMinutes?: number;
  readonly appliesTo: {
    readonly actions?: readonly ActionKind[];
    readonly reasonCodes?: readonly PolicyReasonCode[];
    readonly regions?: readonly string[];
  };
}

export interface PolicyVersion {
  /** Semantic `major.minor.patch`, independent of `POLICY_DOCUMENT_FORMAT`. */
  readonly version: string;
  readonly effectiveFrom: string;
  /** Exclusive. When omitted the version stays effective until a later one starts. */
  readonly effectiveUntil?: string;
  readonly rules: readonly PolicyRule[];
  readonly escalations: readonly EscalationDestination[];
  readonly notes?: string;
}

/** One company policy document, with every published version kept for audit. */
export interface CompanyPolicyDocument {
  readonly format: PolicyDocumentFormat;
  readonly companyId: string;
  /** Document identity, such as `refunds`. */
  readonly policyId: string;
  /** The actions this document governs. A company may publish more than one document. */
  readonly scope: {
    readonly actions: readonly ActionKind[];
  };
  readonly versions: readonly PolicyVersion[];
}

/** A rule that matched a proposal, with the version it came from. */
export interface MatchedRule {
  readonly policyId: string;
  readonly version: string;
  /** When the matched version started, recorded on the decision as evidence. */
  readonly effectiveFrom: string;
  readonly ruleId: string;
  readonly rule: PolicyRule;
}

/** One recorded disagreement that forced a `review` decision. */
export interface PolicyConflict {
  readonly ruleId: string;
  readonly description: string;
}
