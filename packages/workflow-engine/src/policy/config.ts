import type { ActionKind, Money, PolicyDecision } from '@teekirol/shared-types';

import { deterministicUuid } from './deterministic.js';
import type {
  ActionEnablementRule,
  CompanyPolicyDocument,
  DenyRule,
  EscalationDestination,
  LimitRule,
  ParameterAuthorizationRule,
  PolicyRule,
  PolicyVersion,
  ThresholdRule,
} from './types.js';
import { assertValidPolicyDocument } from './validation.js';
import type { MutablePolicyRepository } from './registry.js';

/**
 * Configuration of company policies and escalation destinations.
 *
 * Published versions are never edited: every change publishes a new version that
 * starts after the newest one, so a decision recorded last month still names the rules
 * that were in effect then. The edit helpers copy the newest version, apply one change
 * and bump the patch version, which keeps rule ids stable across versions and makes
 * `git`-style diffs of two versions readable.
 *
 * All methods validate the resulting document before it is stored and throw
 * `PolicyDocumentError` with every issue found.
 */

export interface DefinePolicyInput {
  readonly companyId: string;
  readonly policyId: string;
  readonly actions: readonly ActionKind[];
}

export interface PublishVersionInput {
  readonly companyId: string;
  readonly policyId: string;
  readonly version: string;
  readonly effectiveFrom: string;
  readonly effectiveUntil?: string;
  readonly rules: readonly PolicyRule[];
  readonly escalations?: readonly EscalationDestination[];
  readonly notes?: string;
}

interface EditContext {
  readonly document: CompanyPolicyDocument;
  readonly effectiveFrom: string;
  readonly version: string;
  readonly rules: PolicyRule[];
  readonly escalations: EscalationDestination[];
  readonly notes?: string;
}

export class PolicyVersionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PolicyVersionError';
  }
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function bumpPatch(version: string): string {
  const [major, minor, patch] = version.split('.').map((part) => Number.parseInt(part, 10));
  return `${major}.${minor}.${patch + 1}`;
}

function latestVersion(document: CompanyPolicyDocument): PolicyVersion | null {
  if (document.versions.length === 0) return null;
  return document.versions
    .slice()
    .sort((left, right) => (left.effectiveFrom < right.effectiveFrom ? -1 : left.effectiveFrom > right.effectiveFrom ? 1 : 0))
    .at(-1) as PolicyVersion;
}

function upsertRule(rules: PolicyRule[], rule: PolicyRule): PolicyRule[] {
  const index = rules.findIndex((existing) => existing.ruleId === rule.ruleId);
  if (index === -1) rules.push(rule);
  else rules[index] = rule;
  return rules;
}

function upsertDestination(destinations: EscalationDestination[], destination: EscalationDestination): EscalationDestination[] {
  const index = destinations.findIndex((existing) => existing.destinationId === destination.destinationId);
  if (index === -1) destinations.push(destination);
  else destinations[index] = destination;
  return destinations;
}

export interface ActionToggleInput {
  readonly companyId: string;
  readonly policyId: string;
  readonly action: ActionKind;
  readonly effectiveFrom: string;
  readonly region?: string;
  readonly notes?: string;
}

export interface SetThresholdInput {
  readonly companyId: string;
  readonly policyId: string;
  readonly action: ActionKind;
  /** Integer money field in the action parameters, such as `amountMinor`. */
  readonly field: string;
  readonly currencyField?: string;
  readonly threshold: Money;
  readonly approverRole: string;
  readonly description: string;
  readonly effectiveFrom: string;
  readonly region?: string;
  readonly notes?: string;
}

export interface SetLimitInput {
  readonly companyId: string;
  readonly policyId: string;
  readonly action: ActionKind;
  readonly field: string;
  readonly currencyField?: string;
  readonly maximum: Money;
  readonly description: string;
  readonly effectiveFrom: string;
  readonly region?: string;
  readonly notes?: string;
}

export interface AuthorizeExactParametersInput {
  readonly companyId: string;
  readonly policyId: string;
  readonly action: ActionKind;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly authorizedBy: string;
  readonly description: string;
  readonly effectiveFrom: string;
  /** Stable rule id; generated from the parameters when omitted. */
  readonly ruleId?: string;
  readonly expiresAt?: string;
  readonly notes?: string;
}

export interface DenyRuleInput {
  readonly companyId: string;
  readonly policyId: string;
  readonly action: ActionKind;
  readonly description: string;
  readonly effectiveFrom: string;
  readonly ruleId?: string;
  readonly parameters?: Readonly<Record<string, unknown>>;
  readonly region?: string;
  readonly reasonCode?: DenyRule['reasonCode'];
  readonly notes?: string;
}

export interface SetEscalationDestinationInput {
  readonly companyId: string;
  readonly policyId: string;
  readonly destination: EscalationDestination;
  readonly effectiveFrom: string;
  readonly notes?: string;
}

export interface RemoveRuleInput {
  readonly companyId: string;
  readonly policyId: string;
  readonly ruleId: string;
  readonly effectiveFrom: string;
  readonly notes?: string;
}

export class CompanyPolicyConfigurator {
  constructor(private readonly repository: MutablePolicyRepository) {}

  /** Create the first, empty policy document for a company and its actions. */
  async definePolicy(input: DefinePolicyInput): Promise<CompanyPolicyDocument> {
    const existing = await this.repository.getPolicy(input.companyId, input.policyId);
    if (existing !== null) {
      throw new PolicyVersionError(`policy ${input.policyId} already exists for this company`);
    }
    return this.repository.savePolicy({
      format: 1,
      companyId: input.companyId,
      policyId: input.policyId,
      scope: { actions: [...input.actions] },
      versions: [],
    });
  }

  /** Publish a complete version: the only way to introduce a new rule set. */
  async publishVersion(input: PublishVersionInput): Promise<CompanyPolicyDocument> {
    const document = await this.requireDocument(input.companyId, input.policyId);
    this.assertStartsAfterNewest(document, input.effectiveFrom);
    if (document.versions.some((version) => version.version === input.version)) {
      throw new PolicyVersionError(`version ${input.version} of ${input.policyId} is already published`);
    }
    const next: CompanyPolicyDocument = {
      ...document,
      versions: [
        ...document.versions,
        {
          version: input.version,
          effectiveFrom: input.effectiveFrom,
          ...(input.effectiveUntil === undefined ? {} : { effectiveUntil: input.effectiveUntil }),
          rules: clone([...input.rules]),
          escalations: clone([...(input.escalations ?? [])]),
          ...(input.notes === undefined ? {} : { notes: input.notes }),
        },
      ],
    };
    return this.repository.savePolicy(assertValidPolicyDocument(next));
  }

  async enableAction(input: ActionToggleInput): Promise<CompanyPolicyDocument> {
    return this.toggleAction(input, true);
  }

  async disableAction(input: ActionToggleInput): Promise<CompanyPolicyDocument> {
    return this.toggleAction(input, false);
  }

  async setThreshold(input: SetThresholdInput): Promise<CompanyPolicyDocument> {
    const context = await this.editContext(input);
    const rule: ThresholdRule = {
      kind: 'threshold',
      ruleId: `threshold:${input.action}:${input.field}`,
      action: input.action,
      description: input.description,
      field: input.field,
      threshold: input.threshold,
      approverRole: input.approverRole,
      ...(input.currencyField === undefined ? {} : { currencyField: input.currencyField }),
      ...(input.region === undefined ? {} : { conditions: { region: input.region } }),
    };
    return this.commit(context, upsertRule(context.rules, rule));
  }

  async setLimit(input: SetLimitInput): Promise<CompanyPolicyDocument> {
    const context = await this.editContext(input);
    const rule: LimitRule = {
      kind: 'limit',
      ruleId: `limit:${input.action}:${input.field}`,
      action: input.action,
      description: input.description,
      field: input.field,
      maximum: input.maximum,
      ...(input.currencyField === undefined ? {} : { currencyField: input.currencyField }),
      ...(input.region === undefined ? {} : { conditions: { region: input.region } }),
    };
    return this.commit(context, upsertRule(context.rules, rule));
  }

  /**
   * Pre-authorise one exact parameter set. The rule only applies while the parameters
   * match exactly, so a later change of amount or destination needs approval again.
   */
  async authorizeExactParameters(input: AuthorizeExactParametersInput): Promise<CompanyPolicyDocument> {
    const context = await this.editContext(input);
    const rule: ParameterAuthorizationRule = {
      kind: 'parameter_authorization',
      ruleId:
        input.ruleId ??
        `authorize:${input.action}:${deterministicUuid('policy-authorization', [JSON.stringify(input.parameters)]).slice(0, 8)}`,
      action: input.action,
      description: input.description,
      parameters: clone(input.parameters),
      authorizedBy: input.authorizedBy,
      ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
    };
    return this.commit(context, upsertRule(context.rules, rule));
  }

  async addDenyRule(input: DenyRuleInput): Promise<CompanyPolicyDocument> {
    const context = await this.editContext(input);
    const rule: DenyRule = {
      kind: 'deny',
      ruleId:
        input.ruleId ??
        `deny:${input.action}:${deterministicUuid('policy-deny', [
          input.description,
          JSON.stringify(input.parameters ?? {}),
          input.region ?? '',
        ]).slice(0, 8)}`,
      action: input.action,
      description: input.description,
      ...(input.reasonCode === undefined ? {} : { reasonCode: input.reasonCode }),
      ...(input.parameters === undefined && input.region === undefined
        ? {}
        : { conditions: { ...(input.region === undefined ? {} : { region: input.region }), ...(input.parameters === undefined ? {} : { parameters: clone(input.parameters) }) } }),
    };
    return this.commit(context, upsertRule(context.rules, rule));
  }

  /** Add or replace an escalation destination in the new version. */
  async setEscalationDestination(input: SetEscalationDestinationInput): Promise<CompanyPolicyDocument> {
    const context = await this.editContext(input);
    return this.commit(context, context.rules, upsertDestination(context.escalations, clone(input.destination)));
  }

  /** Remove a rule, which is how a standing authorisation is revoked. */
  async removeRule(input: RemoveRuleInput): Promise<CompanyPolicyDocument> {
    const context = await this.editContext(input);
    const remaining = context.rules.filter((rule) => rule.ruleId !== input.ruleId);
    if (remaining.length === context.rules.length) {
      throw new PolicyVersionError(`rule ${input.ruleId} is not part of the newest version of ${input.policyId}`);
    }
    return this.commit(context, remaining);
  }

  private async toggleAction(input: ActionToggleInput, enabled: boolean): Promise<CompanyPolicyDocument> {
    const context = await this.editContext(input);
    const rule: ActionEnablementRule = {
      kind: 'action_enablement',
      ruleId: `enable:${input.action}${input.region === undefined ? '' : `:${input.region}`}`,
      action: input.action,
      description: enabled
        ? `The company allows ${input.action} through the concierge.`
        : `The company does not allow ${input.action} through the concierge.`,
      enabled,
      ...(input.region === undefined ? {} : { conditions: { region: input.region } }),
    };
    return this.commit(context, upsertRule(context.rules, rule));
  }

  private async editContext(input: {
    readonly companyId: string;
    readonly policyId: string;
    readonly action?: ActionKind;
    readonly effectiveFrom: string;
    readonly notes?: string;
  }): Promise<EditContext> {
    const document = await this.requireDocument(input.companyId, input.policyId);
    if (input.action !== undefined && !document.scope.actions.includes(input.action)) {
      throw new PolicyVersionError(
        `${input.policyId} does not govern ${input.action}; add the action to the document scope first`,
      );
    }
    const newest = latestVersion(document);
    if (newest === null) {
      throw new PolicyVersionError(`${input.policyId} has no version to derive from; publish a version first`);
    }
    this.assertStartsAfterNewest(document, input.effectiveFrom);
    return {
      document,
      effectiveFrom: input.effectiveFrom,
      version: bumpPatch(newest.version),
      rules: clone([...newest.rules]),
      escalations: clone([...newest.escalations]),
      ...(input.notes === undefined ? {} : { notes: input.notes }),
    };
  }

  private async commit(
    context: EditContext,
    rules: readonly PolicyRule[],
    escalations: readonly EscalationDestination[] = context.escalations,
  ): Promise<CompanyPolicyDocument> {
    const next: CompanyPolicyDocument = {
      ...context.document,
      versions: [
        ...context.document.versions,
        {
          version: context.version,
          effectiveFrom: context.effectiveFrom,
          rules: clone([...rules]),
          escalations: clone([...escalations]),
          ...(context.notes === undefined ? {} : { notes: context.notes }),
        },
      ],
    };
    return this.repository.savePolicy(assertValidPolicyDocument(next));
  }

  private async requireDocument(companyId: string, policyId: string): Promise<CompanyPolicyDocument> {
    const document = await this.repository.getPolicy(companyId, policyId);
    if (document === null) throw new PolicyVersionError(`policy ${policyId} does not exist for this company`);
    return document;
  }

  /** A new version must start after the newest one, so two versions never apply at once. */
  private assertStartsAfterNewest(document: CompanyPolicyDocument, effectiveFrom: string): void {
    const newest = latestVersion(document);
    if (newest !== null && effectiveFrom <= newest.effectiveFrom) {
      throw new PolicyVersionError(
        `a new version of ${document.policyId} must start after ${newest.effectiveFrom}, the start of version ${newest.version}`,
      );
    }
  }
}

/** Convenience: the policy version a decision cites, for tests and operator views. */
export function decisionPolicyLabel(decision: PolicyDecision): string {
  return `${decision.policy.policyId} ${decision.policy.version}`;
}
