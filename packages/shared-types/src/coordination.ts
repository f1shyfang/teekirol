import { z } from 'zod';

import type { OutreachAnswer } from './outreach.js';
import { digestSchema, shortTextSchema, timestampSchema, uuidSchema } from './primitives.js';
import { contractVersionSchema } from './version.js';

/**
 * The fixed coordination plan: a run anchored to one service case, with exactly two
 * bounded specialist steps and a deterministic join.
 *
 * The shape is deliberately small. There is no generic task graph, no free-form step
 * definition and no caller-supplied recipient: the run names one frozen template version,
 * the template names its two steps, and the server assigns them. Free-form ticket text
 * cannot add a step, a tool or a destination.
 */

export const coordinationRoleSchema = z.enum(['outreach', 'evidence']);
export type CoordinationRole = z.infer<typeof coordinationRoleSchema>;

export const coordinationCapabilitySchema = z.enum(['outreach.send', 'evidence.interpret']);
export type CoordinationCapability = z.infer<typeof coordinationCapabilitySchema>;

/** Which capability one role may use. A role cannot borrow the other's. */
export const COORDINATION_ROLE_CAPABILITY: Readonly<Record<CoordinationRole, CoordinationCapability>> = {
  outreach: 'outreach.send',
  evidence: 'evidence.interpret',
};

/**
 * The least-privilege projection a step's handler may read. A task carries the name of
 * this projection, never a query the handler composes itself.
 */
export const coordinationProjectionSchema = z.enum(['task.outreach', 'task.evidence']);
export type CoordinationProjection = z.infer<typeof coordinationProjectionSchema>;

export const COORDINATION_ROLE_PROJECTION: Readonly<Record<CoordinationRole, CoordinationProjection>> = {
  outreach: 'task.outreach',
  evidence: 'task.evidence',
};

/**
 * The output contract each role may produce. A step declares one, and it must be the
 * output its role is allowed to return, so a later template cannot widen a role into
 * another role's result.
 */
export const COORDINATION_ROLE_OUTPUT: Readonly<Record<CoordinationRole, string>> = {
  outreach: 'outreach.delivery',
  evidence: 'outreach.publication',
};

export interface CoordinationPlanStep {
  readonly stepKey: string;
  readonly role: CoordinationRole;
  readonly capability: CoordinationCapability;
  readonly dependsOn: readonly string[];
  readonly maxAttempts: number;
  readonly projection: CoordinationProjection;
  readonly output: string;
}

export interface CoordinationPlanTemplate {
  readonly templateId: string;
  readonly version: string;
  readonly maxDepth: number;
  readonly maxRecipients: number;
  readonly maxSends: number;
  readonly tasks: readonly CoordinationPlanStep[];
  readonly completion: string;
}

export type PlanTemplateViolation =
  | 'template_id_shape'
  | 'template_version_shape'
  | 'depth_exceeded'
  | 'task_count'
  | 'duplicate_step_key'
  | 'duplicate_role'
  | 'unknown_dependency'
  | 'dependency_cycle'
  | 'unknown_role'
  | 'capability_role_mismatch'
  | 'projection_role_mismatch'
  | 'output_role_mismatch'
  | 'unbounded_attempts'
  | 'recipient_limit'
  | 'send_limit'
  | 'missing_completion_rule';

export interface PlanTemplateCheck {
  readonly ok: boolean;
  readonly violations: readonly PlanTemplateViolation[];
}

const TEMPLATE_ID = /^[A-Za-z0-9_.:-]{3,120}$/;
const TEMPLATE_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;
/** A step may be attempted at most this many times before it is exhausted. */
export const MAX_STEP_ATTEMPTS = 5;

/**
 * Validate a plan template before it is instantiated.
 *
 * This is the only place a plan shape is admitted. It rejects a cycle, a repeated role,
 * an unknown role, capability, projection or output, an unbounded retry, a dependency on
 * an undeclared step and any widening of the recipient, send or depth limits, so a later
 * template cannot expand scope silently.
 *
 * Nesting depth and acyclicity are separate checks. Depth is the number of dependency
 * edges between a step and the root it hangs off: a root is depth 0 and its direct child
 * is depth 1, so two sibling-capable steps at depth one are admissible even though the
 * dependency chain that reaches them is longer than one. A cycle is detected by its own
 * traversal and reported as `dependency_cycle`, never as a depth violation.
 */
export function validateCoordinationPlan(
  template: CoordinationPlanTemplate,
  limits: { readonly maxDepth: number; readonly maxTasks: number; readonly maxRecipients: number; readonly maxSends: number } = {
    maxDepth: 1,
    maxTasks: 2,
    maxRecipients: 1,
    maxSends: 1,
  },
): PlanTemplateCheck {
  const violations: PlanTemplateViolation[] = [];
  if (!TEMPLATE_ID.test(template.templateId)) violations.push('template_id_shape');
  if (!TEMPLATE_VERSION.test(template.version)) violations.push('template_version_shape');
  if (!Number.isInteger(template.maxDepth) || template.maxDepth < 1 || template.maxDepth > limits.maxDepth) {
    violations.push('depth_exceeded');
  }
  if (template.tasks.length !== limits.maxTasks) violations.push('task_count');
  if (!Number.isInteger(template.maxRecipients) || template.maxRecipients < 1 || template.maxRecipients > limits.maxRecipients) {
    violations.push('recipient_limit');
  }
  if (!Number.isInteger(template.maxSends) || template.maxSends < 1 || template.maxSends > limits.maxSends) {
    violations.push('send_limit');
  }
  if (typeof template.completion !== 'string' || template.completion.trim() === '') {
    violations.push('missing_completion_rule');
  }

  const keys = new Set<string>();
  const roles = new Set<string>();
  for (const step of template.tasks) {
    if (keys.has(step.stepKey)) violations.push('duplicate_step_key');
    keys.add(step.stepKey);
    if (roles.has(step.role)) violations.push('duplicate_role');
    roles.add(step.role);
  }

  for (const step of template.tasks) {
    if (!(step.role in COORDINATION_ROLE_CAPABILITY)) violations.push('unknown_role');
    else if (COORDINATION_ROLE_CAPABILITY[step.role] !== step.capability) {
      violations.push('capability_role_mismatch');
    }
    if (COORDINATION_ROLE_PROJECTION[step.role] !== step.projection) {
      violations.push('projection_role_mismatch');
    }
    if (COORDINATION_ROLE_OUTPUT[step.role] !== step.output) {
      violations.push('output_role_mismatch');
    }
    if (!Number.isInteger(step.maxAttempts) || step.maxAttempts < 1 || step.maxAttempts > MAX_STEP_ATTEMPTS) {
      violations.push('unbounded_attempts');
    }
    for (const dependency of step.dependsOn) {
      if (dependency === step.stepKey || !keys.has(dependency)) violations.push('unknown_dependency');
    }
  }

  const byKey = new Map(template.tasks.map((step) => [step.stepKey, step]));

  // Acyclicity on its own: a three-colour traversal of the declared graph.
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const cyclic = new Set<string>();
  const visit = (stepKey: string): void => {
    if (visited.has(stepKey) || cyclic.has(stepKey)) return;
    if (visiting.has(stepKey)) {
      cyclic.add(stepKey);
      return;
    }
    visiting.add(stepKey);
    for (const dependency of byKey.get(stepKey)?.dependsOn ?? []) visit(dependency);
    visiting.delete(stepKey);
    visited.add(stepKey);
  };
  for (const stepKey of byKey.keys()) visit(stepKey);
  if (cyclic.size > 0) violations.push('dependency_cycle');

  // Nesting depth, only meaningful on an acyclic graph: edges between a step and a root.
  if (cyclic.size === 0) {
    const depths = new Map<string, number>();
    const depthOf = (stepKey: string): number => {
      const cached = depths.get(stepKey);
      if (cached !== undefined) return cached;
      const step = byKey.get(stepKey);
      const value =
        step === undefined
          ? Number.POSITIVE_INFINITY
          : step.dependsOn.length === 0
            ? 0
            : 1 + Math.max(...step.dependsOn.map(depthOf));
      depths.set(stepKey, value);
      return value;
    };
    for (const stepKey of byKey.keys()) {
      if (depthOf(stepKey) > limits.maxDepth) violations.push('depth_exceeded');
    }
  }

  return { ok: violations.length === 0, violations: [...new Set(violations)] };
}

export const coordinationRunStatusSchema = z.enum([
  'running',
  'waiting',
  'answered',
  'inconclusive',
  'needs_review',
  'cancelled',
]);

export type CoordinationRunStatus = z.infer<typeof coordinationRunStatusSchema>;

export const coordinationTaskStateSchema = z.enum([
  'pending',
  'ready',
  'claimed',
  'completed',
  'failed',
  'cancelled',
  'blocked',
]);

export type CoordinationTaskState = z.infer<typeof coordinationTaskStateSchema>;

/** States in which a task may hold a lease. Waiting and terminal states never do. */
export const TASK_LEASED_STATES: readonly CoordinationTaskState[] = ['claimed'];

/**
 * One run: the durable record the coordinator rebuilds after a restart.
 *
 * `requestId` is the initiating customer request. A repeated request with the same id and
 * digest resolves to this run; the same id with different parameters is rejected, so an
 * idempotency key cannot be replayed against a different question or recipient.
 */
export const coordinationRunSchema = z
  .object({
    contractVersion: contractVersionSchema,
    runId: uuidSchema,
    companyId: uuidSchema,
    caseId: uuidSchema,
    requestId: shortTextSchema,
    requestDigest: digestSchema,
    templateId: shortTextSchema,
    templateVersion: shortTextSchema,
    status: coordinationRunStatusSchema,
    /** Incremented by every accepted transition; used to fence concurrent writers. */
    revision: z.number().int().min(1),
    deadline: timestampSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    grantId: uuidSchema.optional(),
    publicationId: uuidSchema.optional(),
  })
  .strict();

export type CoordinationRun = z.infer<typeof coordinationRunSchema>;

/**
 * One step of a run. `leaseGeneration` increases on every claim, and a result write must
 * carry the generation and token of the claim that produced it.
 */
export const coordinationTaskSchema = z
  .object({
    contractVersion: contractVersionSchema,
    taskId: uuidSchema,
    companyId: uuidSchema,
    runId: uuidSchema,
    stepKey: shortTextSchema,
    role: coordinationRoleSchema,
    capability: coordinationCapabilitySchema,
    projection: coordinationProjectionSchema,
    dependsOn: z.array(shortTextSchema).max(2),
    state: coordinationTaskStateSchema,
    attemptCount: z.number().int().min(0),
    maxAttempts: z.number().int().min(1).max(MAX_STEP_ATTEMPTS),
    leaseGeneration: z.number().int().min(0),
    nextEligibleAt: timestampSchema.optional(),
    claimToken: uuidSchema.optional(),
    claimExpiresAt: timestampSchema.optional(),
    claimedBy: shortTextSchema.optional(),
    updatedAt: timestampSchema,
  })
  .strict();

export type CoordinationTask = z.infer<typeof coordinationTaskSchema>;

/** What the customer-facing projection reports, never invented success. */
export const coordinationCaseStateSchema = z.enum([
  'pending',
  'waiting_on_merchant',
  'answered',
  'cancelled',
  'needs_review',
]);

export type CoordinationCaseState = z.infer<typeof coordinationCaseStateSchema>;

export interface CoordinationCaseProjection {
  readonly caseState: CoordinationCaseState;
  readonly reason: string;
  readonly proposalId?: string;
  readonly runId?: string;
  readonly consentExpiresAt?: string;
  readonly question?: string;
  readonly merchantDisplayName?: string;
  readonly answer?: OutreachAnswer;
  /** When the merchant's answer was received, kept with the publication it belongs to. */
  readonly answeredAt?: string;
  readonly attribution?: { readonly merchantRef: string; readonly directoryVersion: string; readonly displayName: string };
  readonly evidenceId?: string;
  readonly publicationId?: string;
  /**
   * True when a send may have happened and is not acknowledged yet, read across every run of
   * the case rather than from the latest one, and never cleared by the fact that some result
   * was published. A caller must not read this as a state; it is the case's outstanding
   * effect.
   */
  readonly pendingEffect: boolean;
  /**
   * True when the case keeps a durable record that the merchant's answer arrived and nothing
   * has turned it into a result yet.
   *
   * The inbox event is that record: it survives retention, so this stays true after the
   * evidence behind it is purged and after a reconnect. It lets a caller describe a received
   * answer without reading an internal reason string, and lets a needs-review state that has
   * no such record say so neutrally instead of implying a reply.
   */
  readonly receivedButUnprocessed?: boolean;
}

export interface RecordRunInput {
  readonly companyId: string;
  readonly run: CoordinationRun;
  readonly tasks: readonly CoordinationTask[];
}

export type RunTransition =
  | { readonly kind: 'updated'; readonly run: CoordinationRun }
  | { readonly kind: 'stale'; readonly run: CoordinationRun | null };

/**
 * Run storage.
 *
 * `insert` is unique on (companyId, caseId, requestId) and on (companyId, runId): one case
 * has one run per initiating request, a repeated request resolves to the stored run and a
 * digest mismatch is a conflict. The case is part of the key because the same customer
 * request cannot mean two inquiries on two cases. `transition` is conditional on the
 * expected status and revision and bumps both, so two workers cannot both decide the run's
 * outcome, and a terminal status is never left again.
 */
export interface CoordinationRunRepository {
  insert(input: RecordRunInput): Promise<CoordinationRun>;
  findById(companyId: string, runId: string): Promise<CoordinationRun | null>;
  findByRequest(companyId: string, caseId: string, requestId: string): Promise<CoordinationRun | null>;
  /** The run the grant authorised; a cancel acts on this run and no other. */
  findByGrant(companyId: string, grantId: string): Promise<CoordinationRun | null>;
  /** The most recent run for a case, newest first. */
  findLatestForCase(companyId: string, caseId: string): Promise<CoordinationRun | null>;
  transition(input: {
    readonly companyId: string;
    readonly runId: string;
    readonly expectedStatus: readonly CoordinationRunStatus[];
    readonly expectedRevision: number;
    readonly status: CoordinationRunStatus;
    readonly updatedAt: string;
    readonly grantId?: string;
    readonly publicationId?: string;
  }): Promise<RunTransition>;
  /** Runs whose deadline passed while work was outstanding, for the maintenance sweep. */
  listOverdue(companyId: string, now: string, limit?: number): Promise<CoordinationRun[]>;
}

export interface ClaimCoordinationTaskInput {
  readonly companyId: string;
  readonly runId: string;
  readonly stepKey: string;
  readonly claimedBy: string;
  readonly claimedAt: string;
  /** How long the claim is honoured before another worker may reclaim it. */
  readonly leaseMs: number;
}

export type CoordinationTaskClaim =
  | {
      readonly kind: 'claimed';
      readonly task: CoordinationTask;
      readonly claimToken: string;
      readonly claimExpiresAt: string;
    }
  | { readonly kind: 'not_ready'; readonly task: CoordinationTask }
  | { readonly kind: 'already_claimed'; readonly task: CoordinationTask }
  | { readonly kind: 'exhausted'; readonly task: CoordinationTask }
  | { readonly kind: 'not_found' };

export interface FencedTaskUpdateInput {
  readonly companyId: string;
  readonly taskId: string;
  readonly claimToken: string;
  readonly leaseGeneration: number;
  readonly updatedAt: string;
}

export type FencedTaskOutcome =
  | { readonly kind: 'recorded'; readonly task: CoordinationTask }
  | { readonly kind: 'fenced'; readonly task: CoordinationTask | null };

/**
 * Task storage.
 *
 * `claim` is one conditional update: it matches only a ready task at a non-terminal run
 * whose deadline has not passed, on a case that is still automated and owned by nobody
 * else, whose dependencies are declared and complete, whose capability is the one its role
 * grants, whose attempts remain, and whose lease is absent or expired. It then writes the
 * token and increments the generation. Result writes are conditional on that token, that
 * generation *and* a lease that has not expired, so a stale worker cannot publish. A
 * waiting reply holds no lease at all.
 */
export interface CoordinationTaskRepository {
  insertMany(tasks: readonly CoordinationTask[]): Promise<readonly CoordinationTask[]>;
  listForRun(companyId: string, runId: string): Promise<readonly CoordinationTask[]>;
  findById(companyId: string, taskId: string): Promise<CoordinationTask | null>;
  claim(input: ClaimCoordinationTaskInput): Promise<CoordinationTaskClaim>;
  complete(input: FencedTaskUpdateInput): Promise<FencedTaskOutcome>;
  fail(input: FencedTaskUpdateInput & { readonly nextEligibleAt?: string }): Promise<FencedTaskOutcome>;
  /** Release a claim without consuming an attempt, e.g. the effect is waiting on evidence. */
  release(input: FencedTaskUpdateInput): Promise<FencedTaskOutcome>;
  /**
   * Close a step from the reconciliation path, which owns no claim token. Only a step that
   * is running for a run that still exists can be closed, and only by the maintenance sweep:
   * a recovered acknowledgement must be able to advance the work it unblocked.
   */
  completeRecovered(input: { readonly companyId: string; readonly runId: string; readonly stepKey: string; readonly updatedAt: string }): Promise<FencedTaskOutcome>;
  /**
   * Fail a step from the reconciliation path, which owns no claim token.
   *
   * A send step is failed from the provider's own record when that record says nothing left
   * the building and never will: the step is spent, the bounded retry is not offered, and no
   * dispatch may present the same key to the transport again. Only a ready or claimed send
   * step is moved; a step that already failed (the dispatch path failed it) or completed is
   * left alone.
   */
  failRecovered(input: { readonly companyId: string; readonly runId: string; readonly stepKey: string; readonly updatedAt: string }): Promise<FencedTaskOutcome>;
  /**
   * Tasks a sweep must look at: ready now, or claimed with an expired lease — and only those
   * a claim could actually take.
   *
   * The run, case, ownership, attempt and dependency eligibility the claim re-checks is
   * applied here too, before the page is cut. Otherwise a page of older work for closed runs
   * or handed-off cases fills every sweep and newer work never becomes visible.
   */
  listDue(companyId: string, now: string, limit?: number): Promise<readonly CoordinationTask[]>;
}
