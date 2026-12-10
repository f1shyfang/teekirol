/**
 * The one plan template this slice can instantiate.
 *
 * The template is frozen code: two steps at depth one, one recipient, one logical send,
 * bounded attempts and a finite deadline. The coordinator validates it, and re-checks it
 * against the declared graph, at construction and on every instantiation, so a code change
 * cannot quietly widen a plan and a run cannot be frozen with undeclared steps.
 */
import {
  COORDINATION_ROLE_CAPABILITY,
  COORDINATION_ROLE_OUTPUT,
  COORDINATION_ROLE_PROJECTION,
  OUTREACH_PLAN_TEMPLATE,
  OUTREACH_STEP_GRAPH,
  validateCoordinationPlan,
  type CoordinationPlanTemplate,
  type CoordinationTask,
} from '@teekirol/shared-types';

export const outreachPlanTemplate: CoordinationPlanTemplate = OUTREACH_PLAN_TEMPLATE;

export class PlanTemplateError extends Error {
  constructor(readonly violations: readonly string[]) {
    super(`the outreach plan template is not admissible: ${violations.join(', ')}`);
    this.name = 'PlanTemplateError';
  }
}

/**
 * The declared graph, checked against the template.
 *
 * A template is admissible only when every declared step exists once, with the declared
 * key, role, dependency set and attempt bound, and with the capability, projection and
 * output its role is allowed to produce. A caller that hands in a hand-written template
 * gets the same refusal as a drifted one.
 */
function declaredGraphViolations(template: CoordinationPlanTemplate): string[] {
  const violations: string[] = [];
  if (template.tasks.length !== OUTREACH_STEP_GRAPH.length) {
    violations.push('the template does not declare exactly the two frozen steps');
  }
  const byKey = new Map(template.tasks.map((step) => [step.stepKey, step]));
  for (const declared of OUTREACH_STEP_GRAPH) {
    const step = byKey.get(declared.stepKey);
    if (step === undefined) {
      violations.push(`the template omits the declared step ${declared.stepKey}`);
      continue;
    }
    if (step.role !== declared.role) violations.push(`${declared.stepKey} declares another role`);
    if (step.maxAttempts !== declared.maxAttempts) violations.push(`${declared.stepKey} widens its attempt bound`);
    if (step.dependsOn.length !== declared.dependsOn.length || declared.dependsOn.some((key) => !step.dependsOn.includes(key))) {
      violations.push(`${declared.stepKey} declares another dependency set`);
    }
    if (step.capability !== COORDINATION_ROLE_CAPABILITY[declared.role]) {
      violations.push(`${declared.stepKey} declares another capability`);
    }
    if (step.projection !== COORDINATION_ROLE_PROJECTION[declared.role]) {
      violations.push(`${declared.stepKey} declares another projection`);
    }
    if (step.output !== COORDINATION_ROLE_OUTPUT[declared.role]) {
      violations.push(`${declared.stepKey} declares another output`);
    }
  }
  return violations;
}

/** Throw when the frozen template no longer satisfies the plan rules. */
export function assertOutreachPlan(template: CoordinationPlanTemplate = outreachPlanTemplate): void {
  const check = validateCoordinationPlan(template);
  const violations = [...check.violations, ...declaredGraphViolations(template)];
  if (violations.length > 0) throw new PlanTemplateError(violations);
}

/** The step keys in dependency order, exactly as the template declares them. */
export const OUTREACH_STEP_KEYS = {
  contactMerchant: OUTREACH_STEP_GRAPH[0].stepKey,
  interpretReply: OUTREACH_STEP_GRAPH[1].stepKey,
} as const;

/** Identifier source, injected so a test can assert exact ids. */
export interface PlanIdSource {
  uuid(): string;
}

export interface PlanInstantiationInput {
  readonly companyId: string;
  readonly runId: string;
  readonly now: string;
  readonly ids: PlanIdSource;
  readonly template?: CoordinationPlanTemplate;
}

/**
 * Build the run's two steps.
 *
 * The outreach step starts ready and the evidence step starts pending: evidence cannot be
 * interpreted before the merchant has been contacted, and a pending step holds no
 * lease. `maxAttempts` comes from the template, never from the caller, and the run freezes
 * the declared step keys with the capability, projection and output pair of each role.
 */
export function instantiateOutreachTasks(input: PlanInstantiationInput): CoordinationTask[] {
  const template = input.template ?? outreachPlanTemplate;
  assertOutreachPlan(template);

  return template.tasks.map((step) => ({
    contractVersion: '1.0',
    taskId: input.ids.uuid(),
    companyId: input.companyId,
    runId: input.runId,
    stepKey: step.stepKey,
    role: step.role,
    capability: COORDINATION_ROLE_CAPABILITY[step.role],
    projection: COORDINATION_ROLE_PROJECTION[step.role],
    dependsOn: [...step.dependsOn],
    state: step.dependsOn.length === 0 ? 'ready' : 'pending',
    attemptCount: 0,
    maxAttempts: step.maxAttempts,
    leaseGeneration: 0,
    updatedAt: input.now,
  }));
}
