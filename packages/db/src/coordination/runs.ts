/**
 * Run and task storage for one coordination run.
 *
 * `claim` is the single decision point for concurrent workers: one conditional UPDATE
 * that matches only a ready task whose dependencies are complete, whose attempts remain,
 * and whose lease is absent or expired. The predicate is the gate, so a second claimant
 * gets `already_claimed` instead of a second dispatch. Result writes are conditional on
 * the claim token *and* the generation, so a worker that lost its lease cannot publish.
 */
import { randomUUID } from 'node:crypto';

import type {
  ClaimCoordinationTaskInput,
  CoordinationRun,
  CoordinationRunRepository,
  CoordinationRunStatus,
  CoordinationTask,
  CoordinationTaskClaim,
  CoordinationTaskRepository,
  FencedTaskOutcome,
  FencedTaskUpdateInput,
  RecordRunInput,
  RunTransition,
} from '@teekirol/shared-types';
import {
  coordinationRunSchema,
  coordinationTaskSchema,
  OUTREACH_PLAN_TEMPLATE,
  OUTREACH_STEP_GRAPH,
  TASK_LEASED_STATES,
  type CoordinationRunStatus as RunStatus,
} from '@teekirol/shared-types';

import { Prisma } from '@prisma/client';

import { assertCompany, type RepositoryContext } from '../context.js';
import { parseContract, toDate, toIso } from '../contract.js';
import { conflict, contractViolation, notFound } from '../errors.js';
import { translatePrismaError } from '../prisma-errors.js';
import { capabilityToDb, projectionToDb, toRun, toTask } from './rows.js';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A run in one of these statuses has decided its outcome and is never moved again. */
const FINAL_RUN_STATUSES: readonly RunStatus[] = ['answered', 'inconclusive', 'cancelled'];

/**
 * The only moves a run in review may still make.
 *
 * `needs_review` is not final: an operator cancels it, or releases it back to `running` once
 * the send outcome has been reconciled. It is only resumable, and only cancellable, while
 * nothing has been published for the run — a published result is the customer's answer.
 */
const REVIEW_TRANSITIONS: readonly RunStatus[] = ['running', 'cancelled'];

/** A send intent that may still have left: resuming a run in review over one would race it. */
const UNRESOLVED_DELIVERY_STATES = ['prepared', 'in_flight', 'unknown', 'review', 'failed'] as const;

/**
 * Reject a run that does not freeze the declared plan.
 *
 * A run is the durable copy of one template version: exactly the two declared steps, with
 * the declared key, role, capability, projection and dependencies, and no third step. A run
 * with another graph is refused before any row is written, so an undeclared child can never
 * be scheduled.
 */
function assertFrozenPlan(run: CoordinationRun, tasks: readonly CoordinationTask[]): void {
  if (run.templateId !== OUTREACH_PLAN_TEMPLATE.templateId || run.templateVersion !== OUTREACH_PLAN_TEMPLATE.version) {
    throw contractViolation('the run freezes a template this deployment cannot instantiate', {
      runId: run.runId,
      templateId: run.templateId,
      templateVersion: run.templateVersion,
    });
  }
  if (tasks.length !== OUTREACH_STEP_GRAPH.length) {
    throw contractViolation('the run must freeze exactly the declared steps', {
      runId: run.runId,
      expected: OUTREACH_STEP_GRAPH.length,
      received: tasks.length,
    });
  }
  for (const declared of OUTREACH_STEP_GRAPH) {
    const task = tasks.find((row) => row.stepKey === declared.stepKey);
    if (task === undefined) {
      throw contractViolation('the run omits a declared step', { runId: run.runId, stepKey: declared.stepKey });
    }
    if (task.role !== declared.role || task.maxAttempts !== declared.maxAttempts) {
      throw contractViolation('a step does not declare its role and attempt bound', { stepKey: declared.stepKey });
    }
    if (task.dependsOn.length !== declared.dependsOn.length || declared.dependsOn.some((key) => !task.dependsOn.includes(key))) {
      throw contractViolation('a step declares another dependency set', { stepKey: declared.stepKey });
    }
  }
}

function taskRow(input: {
  companyId: string;
  task: CoordinationTask;
}): Prisma.CoordinationTaskUncheckedCreateInput {
  const { task, companyId } = input;
  return {
    taskId: task.taskId,
    companyId,
    runId: task.runId,
    stepKey: task.stepKey,
    role: task.role,
    capability: capabilityToDb(task.capability),
    projection: projectionToDb(task.projection),
    dependsOn: [...task.dependsOn],
    state: task.state,
    attemptCount: task.attemptCount,
    maxAttempts: task.maxAttempts,
    leaseGeneration: task.leaseGeneration,
    nextEligibleAt: task.nextEligibleAt === undefined ? null : toDate(task.nextEligibleAt),
    claimToken: task.claimToken ?? null,
    claimExpiresAt: task.claimExpiresAt === undefined ? null : toDate(task.claimExpiresAt),
    claimedBy: task.claimedBy ?? null,
    updatedAt: toDate(task.updatedAt),
  };
}

export function createCoordinationRunRepository(context: RepositoryContext): CoordinationRunRepository {
  const { tx, companyId } = context;

  async function requireRun(runId: string): Promise<CoordinationRun> {
    const row = await tx.coordinationRun.findFirst({ where: { companyId, runId } });
    if (row === null) throw notFound('the run does not exist in this company', { runId });
    return toRun(row);
  }

  return {
    async insert(input: RecordRunInput): Promise<CoordinationRun> {
      assertCompany(context, input.companyId);
      const run = parseContract(coordinationRunSchema, input.run, 'coordination run');
      const tasks = input.tasks.map((task) => parseContract(coordinationTaskSchema, task, 'coordination task'));
      if (run.companyId !== companyId) throw conflict('the run belongs to another company', { runId: run.runId });
      assertFrozenPlan(run, tasks);
      for (const task of tasks) {
        // A task's company is never rewritten from the transaction: a mismatched row is a
        // caller error, not something this repository may quietly repair.
        if (task.companyId !== run.companyId) {
          throw conflict('a task belongs to another company than its run', { taskId: task.taskId });
        }
        if (task.runId !== run.runId) {
          throw contractViolation('a task does not belong to the run it was inserted with', { taskId: task.taskId });
        }
      }

      // A conditional insert, not an insert inside a try/catch: a unique violation would
      // abort the surrounding transaction and make the follow-up read fail too.
      let inserted: number;
      try {
        inserted = await tx.$executeRaw`
          INSERT INTO "CoordinationRun" (
            "runId", "companyId", "caseId", "requestId", "requestDigest", "templateId",
            "templateVersion", "status", "revision", "deadline", "createdAt", "updatedAt",
            "grantId", "publicationId"
          ) VALUES (
            ${run.runId}::uuid, ${companyId}::uuid, ${run.caseId}::uuid, ${run.requestId},
            ${run.requestDigest}, ${run.templateId}, ${run.templateVersion},
            ${run.status}::"CoordinationRunStatus", ${run.revision},
            ${toDate(run.deadline)}::timestamptz, ${toDate(run.createdAt)}::timestamptz,
            ${toDate(run.updatedAt)}::timestamptz, ${run.grantId ?? null}::uuid,
            ${run.publicationId ?? null}::uuid
          )
        ON CONFLICT DO NOTHING
      `;
      } catch (error) {
        // A raw insert reports a foreign-key violation as a driver error, not a Prisma
        // code. Nothing else is attempted in this transaction, so translating it here is
        // safe and gives the caller the same typed failure as every other repository.
        throw conflict('the run could not be attached to this company\'s case', {
          runId: run.runId,
          caseId: run.caseId,
          cause: error instanceof Error ? error.message : String(error),
        });
      }

      if (inserted === 0) {
        // A repeated initiating request resolves to the stored run when its digest and
        // case match, and is a conflict when the same key names other parameters.
        const existingByRequest = await tx.coordinationRun.findFirst({ where: { companyId, requestId: run.requestId } });
        if (existingByRequest !== null) {
          if (existingByRequest.requestDigest === run.requestDigest && existingByRequest.caseId === run.caseId) {
            return toRun(existingByRequest);
          }
          throw conflict('the request id is already used for different parameters', { requestId: run.requestId });
        }
        throw conflict('the run id is already used', { runId: run.runId });
      }

      if (tasks.length > 0) {
        // A replay of the same request must not abort the transaction on the step keys it
        // already wrote, so the insert skips rows that are already there.
        await tx.coordinationTask.createMany({
          data: tasks.map((task) => taskRow({ companyId: task.companyId, task })),
          skipDuplicates: true,
        });
      }
      return requireRun(run.runId);
    },

    async findById(callCompanyId: string, runId: string): Promise<CoordinationRun | null> {
      assertCompany(context, callCompanyId);
      const row = await tx.coordinationRun.findFirst({ where: { companyId, runId } });
      return row === null ? null : toRun(row);
    },

    async findByRequest(callCompanyId: string, caseId: string, requestId: string): Promise<CoordinationRun | null> {
      assertCompany(context, callCompanyId);
      const row = await tx.coordinationRun.findFirst({ where: { companyId, caseId, requestId } });
      return row === null ? null : toRun(row);
    },

    async findByGrant(callCompanyId: string, grantId: string): Promise<CoordinationRun | null> {
      assertCompany(context, callCompanyId);
      const row = await tx.coordinationRun.findFirst({ where: { companyId, grantId } });
      return row === null ? null : toRun(row);
    },

    async findLatestForCase(callCompanyId: string, caseId: string): Promise<CoordinationRun | null> {
      assertCompany(context, callCompanyId);
      const row = await tx.coordinationRun.findFirst({
        where: { companyId, caseId },
        orderBy: [{ createdAt: 'desc' }, { runId: 'desc' }],
      });
      return row === null ? null : toRun(row);
    },

    async transition(input): Promise<RunTransition> {
      assertCompany(context, input.companyId);
      // A caller that names a decided status as the state to move from is asking to reopen
      // work that is final. That is a contract error whatever the row says.
      if (input.expectedStatus.some((status) => FINAL_RUN_STATUSES.includes(status))) {
        throw contractViolation('a terminal run status cannot be transitioned from', {
          runId: input.runId,
          expectedStatus: input.expectedStatus.join(','),
        });
      }

      const stored = await tx.coordinationRun.findFirst({ where: { companyId, runId: input.runId } });
      if (stored === null) return { kind: 'stale', run: null };
      const current = toRun(stored);

      // The exact state the caller checked, re-read here: a moved status or revision is
      // reported as `stale`, so a caller that raced a revoke, a send or a release refuses
      // instead of reporting a transition it did not make.
      if (current.revision !== input.expectedRevision || !input.expectedStatus.includes(current.status)) {
        return { kind: 'stale', run: current };
      }
      if (FINAL_RUN_STATUSES.includes(current.status)) {
        throw contractViolation('a terminal run status cannot be transitioned from', {
          runId: current.runId,
          status: current.status,
        });
      }
      if (current.status === 'needs_review') {
        // A published result is final, and a resume over a send that may still be in flight
        // would race the effect it is meant to reconcile.
        if (current.publicationId !== undefined) return { kind: 'stale', run: current };
        if (!REVIEW_TRANSITIONS.includes(input.status)) return { kind: 'stale', run: current };
        if (input.status === 'running') {
          const unresolved = await tx.outreachDelivery.findFirst({
            where: {
              companyId,
              runId: input.runId,
              acknowledgedAt: null,
              state: { in: [...UNRESOLVED_DELIVERY_STATES] },
            },
          });
          if (unresolved !== null) return { kind: 'stale', run: current };
        }
      }

      const result = await tx.coordinationRun.updateMany({
        where: {
          companyId,
          runId: input.runId,
          revision: current.revision,
          status: current.status,
        },
        data: {
          status: input.status,
          revision: { increment: 1 },
          updatedAt: toDate(input.updatedAt),
          ...(input.grantId === undefined ? {} : { grantId: input.grantId }),
          ...(input.publicationId === undefined ? {} : { publicationId: input.publicationId }),
        },
      });
      const row = await tx.coordinationRun.findFirst({ where: { companyId, runId: input.runId } });
      if (result.count === 0) {
        return { kind: 'stale', run: row === null ? null : toRun(row) };
      }
      if (row === null) throw notFound('the run disappeared during the transition', { runId: input.runId });
      return { kind: 'updated', run: toRun(row) };
    },

    async listOverdue(callCompanyId: string, now: string, limit = 25): Promise<CoordinationRun[]> {
      assertCompany(context, callCompanyId);
      const rows = await tx.coordinationRun.findMany({
        where: {
          companyId,
          status: { in: ['running', 'waiting'] },
          deadline: { lte: toDate(now) },
        },
        orderBy: [{ deadline: 'asc' }, { runId: 'asc' }],
        take: Math.min(limit, 200),
      });
      return rows.map(toRun);
    },
  };
}

export function createCoordinationTaskRepository(context: RepositoryContext): CoordinationTaskRepository {
  const { tx, companyId } = context;

  async function readTask(taskId: string): Promise<CoordinationTask | null> {
    const row = await tx.coordinationTask.findFirst({ where: { companyId, taskId } });
    return row === null ? null : toTask(row);
  }

  async function fenced(
    input: FencedTaskUpdateInput,
    data: Prisma.CoordinationTaskUpdateManyMutationInput,
  ): Promise<FencedTaskOutcome> {
    assertCompany(context, input.companyId);
    const result = await tx.coordinationTask.updateMany({
      where: {
        companyId,
        taskId: input.taskId,
        claimToken: input.claimToken,
        leaseGeneration: input.leaseGeneration,
        state: 'claimed',
        // A worker whose lease already expired no longer speaks for the step.
        claimExpiresAt: { gt: toDate(input.updatedAt) },
      },
      data: { ...data, updatedAt: toDate(input.updatedAt) },
    });
    const task = await readTask(input.taskId);
    if (result.count === 0) return { kind: 'fenced', task };
    if (task === null) throw notFound('the task disappeared during the update', { taskId: input.taskId });
    return { kind: 'recorded', task };
  }

  return {
    async insertMany(tasks) {
      for (const task of tasks) {
        if (task.companyId !== companyId) {
          throw conflict('the task belongs to another company', { taskId: task.taskId });
        }
      }
      if (tasks.length === 0) return [];
      await tx.coordinationTask.createMany({
        data: tasks.map((task) => taskRow({ companyId, task: parseContract(coordinationTaskSchema, task, 'coordination task') })),
      });
      const rows = await tx.coordinationTask.findMany({
        where: { companyId, runId: tasks[0]!.runId },
        orderBy: [{ stepKey: 'asc' }],
      });
      return rows.map(toTask);
    },

    async listForRun(callCompanyId: string, runId: string): Promise<readonly CoordinationTask[]> {
      assertCompany(context, callCompanyId);
      const rows = await tx.coordinationTask.findMany({
        where: { companyId, runId },
        orderBy: [{ stepKey: 'asc' }],
      });
      return rows.map(toTask);
    },

    async findById(callCompanyId: string, taskId: string): Promise<CoordinationTask | null> {
      assertCompany(context, callCompanyId);
      return readTask(taskId);
    },

    async claim(input: ClaimCoordinationTaskInput): Promise<CoordinationTaskClaim> {
      assertCompany(context, input.companyId);
      if (!UUID_PATTERN.test(input.runId)) {
        throw contractViolation('a task claim needs the run uuid', { runId: input.runId });
      }
      if (!Number.isInteger(input.leaseMs) || input.leaseMs <= 0) {
        throw contractViolation('a task claim needs a positive lease', { leaseMs: input.leaseMs });
      }

      const claimedAt = toDate(input.claimedAt);
      const expiresAt = new Date(claimedAt.getTime() + input.leaseMs);
      const token = randomUUID();

      const claimed = await tx.$queryRaw<{ taskId: string }[]>`
        WITH candidate AS (
          SELECT t."taskId" AS "taskId"
          FROM "CoordinationTask" t
          JOIN "CoordinationRun" r
            ON r."companyId" = t."companyId" AND r."runId" = t."runId"
          JOIN "ServiceCase" c
            ON c."companyId" = t."companyId" AND c."caseId" = r."caseId"
          WHERE t."companyId" = ${companyId}::uuid
            AND t."runId" = ${input.runId}::uuid
            AND t."stepKey" = ${input.stepKey}
            AND r."status" IN ('running', 'waiting')
            AND r."deadline" > ${claimedAt}::timestamptz
            AND c."status" NOT IN ('closed', 'resolved')
            AND c."ownerKind" = 'automation'
            AND c."automationPaused" = false
            AND NOT EXISTS (
              SELECT 1 FROM "HandoffRecord" h
              WHERE h."companyId" = c."companyId"
                AND h."caseId" = c."caseId"
                AND h."status" IN ('accepted', 'in_progress')
            )
            AND t."capability" = CASE t."role"
              WHEN 'outreach' THEN 'outreach.send'::"CoordinationCapability"
              ELSE 'evidence.interpret'::"CoordinationCapability"
            END
            AND t."projection" = CASE t."role"
              WHEN 'outreach' THEN 'task.outreach'::"CoordinationProjection"
              ELSE 'task.evidence'::"CoordinationProjection"
            END
            AND t."state" IN ('ready', 'claimed')
            AND t."attemptCount" < t."maxAttempts"
            AND (t."nextEligibleAt" IS NULL OR t."nextEligibleAt" <= ${claimedAt}::timestamptz)
            AND (
              t."state" <> 'claimed'
              OR (t."claimExpiresAt" IS NOT NULL AND t."claimExpiresAt" <= ${claimedAt}::timestamptz)
            )
            -- every declared dependency must exist, not merely none may be incomplete
            AND CARDINALITY(t."dependsOn") = (
              SELECT count(*) FROM "CoordinationTask" d
              WHERE d."companyId" = t."companyId"
                AND d."runId" = t."runId"
                AND d."stepKey" = ANY(t."dependsOn")
            )
            AND NOT EXISTS (
              SELECT 1 FROM "CoordinationTask" d
              WHERE d."companyId" = t."companyId"
                AND d."runId" = t."runId"
                AND d."stepKey" = ANY(t."dependsOn")
                AND d."state" <> 'completed'
            )
          FOR UPDATE OF t
        )
        UPDATE "CoordinationTask" t
        SET "state" = 'claimed',
            "claimToken" = ${token}::uuid,
            "claimExpiresAt" = ${expiresAt}::timestamptz,
            "claimedBy" = ${input.claimedBy},
            "attemptCount" = t."attemptCount" + 1,
            "leaseGeneration" = t."leaseGeneration" + 1,
            "updatedAt" = ${claimedAt}::timestamptz
        FROM candidate
        WHERE t."taskId" = candidate."taskId"
        RETURNING t."taskId"
      `;

      const row = await tx.coordinationTask.findFirst({
        where: { companyId, runId: input.runId, stepKey: input.stepKey },
      });
      if (claimed.length === 1) {
        if (row === null) throw notFound('the task disappeared during the claim', { stepKey: input.stepKey });
        return {
          kind: 'claimed',
          task: toTask(row),
          claimToken: token,
          claimExpiresAt: toIso(expiresAt),
        };
      }
      if (row === null) return { kind: 'not_found' };
      const task = toTask(row);
      if (task.state === 'claimed' && TASK_LEASED_STATES.includes(task.state)) {
        return { kind: 'already_claimed', task };
      }
      if (task.attemptCount >= task.maxAttempts) return { kind: 'exhausted', task };
      return { kind: 'not_ready', task };
    },

    async complete(input: FencedTaskUpdateInput): Promise<FencedTaskOutcome> {
      return fenced(input, {
        state: 'completed',
        claimToken: null,
        claimExpiresAt: null,
        claimedBy: null,
        nextEligibleAt: null,
      });
    },

    async fail(input: FencedTaskUpdateInput & { readonly nextEligibleAt?: string }): Promise<FencedTaskOutcome> {
      const next = input.nextEligibleAt;
      return fenced(input, {
        state: next === undefined ? 'failed' : 'ready',
        claimToken: null,
        claimExpiresAt: null,
        claimedBy: null,
        nextEligibleAt: next === undefined ? null : toDate(next),
      });
    },

    async release(input: FencedTaskUpdateInput): Promise<FencedTaskOutcome> {
      // Releasing a claim does not consume an attempt: the work was fenced to wait for
      // an effect that had not happened yet, not because the step failed.
      assertCompany(context, input.companyId);
      const result = await tx.coordinationTask.updateMany({
        where: {
          companyId,
          taskId: input.taskId,
          claimToken: input.claimToken,
          leaseGeneration: input.leaseGeneration,
          state: 'claimed',
          attemptCount: { gte: 1 },
        },
        data: {
          state: 'ready',
          claimToken: null,
          claimExpiresAt: null,
          claimedBy: null,
          attemptCount: { decrement: 1 },
          updatedAt: toDate(input.updatedAt),
        },
      });
      const task = await readTask(input.taskId);
      if (result.count === 0) return { kind: 'fenced', task };
      if (task === null) throw notFound('the task disappeared during the release', { taskId: input.taskId });
      return { kind: 'recorded', task };
    },

    async completeRecovered(input): Promise<FencedTaskOutcome> {
      assertCompany(context, input.companyId);
      // Only the send step may be closed from the reconciliation path, and only when it is
      // still the step that the recorded send belongs to.
      const result = await tx.coordinationTask.updateMany({
        where: {
          companyId,
          runId: input.runId,
          stepKey: input.stepKey,
          role: 'outreach',
          state: { in: ['ready', 'claimed', 'failed'] },
        },
        data: {
          state: 'completed',
          claimToken: null,
          claimExpiresAt: null,
          claimedBy: null,
          nextEligibleAt: null,
          updatedAt: toDate(input.updatedAt),
        },
      });
      const row = await tx.coordinationTask.findFirst({
        where: { companyId, runId: input.runId, stepKey: input.stepKey },
      });
      if (row === null) return { kind: 'fenced', task: null };
      return result.count === 0 ? { kind: 'fenced', task: toTask(row) } : { kind: 'recorded', task: toTask(row) };
    },

    async failRecovered(input): Promise<FencedTaskOutcome> {
      assertCompany(context, input.companyId);
      // The send step is spent from the provider's own record when that record says nothing
      // left and never will. Only a step that has not already finished is moved: the dispatch
      // path may have failed it, and a completed step is a send that demonstrably left.
      const result = await tx.coordinationTask.updateMany({
        where: {
          companyId,
          runId: input.runId,
          stepKey: input.stepKey,
          role: 'outreach',
          state: { in: ['ready', 'claimed'] },
        },
        data: {
          state: 'failed',
          claimToken: null,
          claimExpiresAt: null,
          claimedBy: null,
          // No next eligible time: the step is not waiting for a retry, it is spent.
          nextEligibleAt: null,
          updatedAt: toDate(input.updatedAt),
        },
      });
      const row = await tx.coordinationTask.findFirst({
        where: { companyId, runId: input.runId, stepKey: input.stepKey },
      });
      if (row === null) return { kind: 'fenced', task: null };
      return result.count === 0 ? { kind: 'fenced', task: toTask(row) } : { kind: 'recorded', task: toTask(row) };
    },

    async listDue(callCompanyId: string, now: string, limit = 25): Promise<readonly CoordinationTask[]> {
      assertCompany(context, callCompanyId);
      const instant = toDate(now);
      const page = Math.min(limit, 200);
      // The eligibility a claim re-checks is applied before the page is cut. A terminal run,
      // a handed-off case or a step whose attempts or dependencies are spent is not work a
      // sweep can do, so letting those rows occupy the page would starve newer inquiries for
      // as long as the older rows exist.
      const candidates = await tx.$queryRaw<{ taskId: string }[]>`
        SELECT t."taskId" AS "taskId"
        FROM "CoordinationTask" t
        JOIN "CoordinationRun" r
          ON r."companyId" = t."companyId" AND r."runId" = t."runId"
        JOIN "ServiceCase" c
          ON c."companyId" = t."companyId" AND c."caseId" = r."caseId"
        WHERE t."companyId" = ${companyId}::uuid
          AND (
            (
              t."state" = 'ready'
              AND (t."nextEligibleAt" IS NULL OR t."nextEligibleAt" <= ${instant}::timestamptz)
            )
            OR (
              t."state" = 'claimed'
              AND t."claimExpiresAt" IS NOT NULL
              AND t."claimExpiresAt" <= ${instant}::timestamptz
            )
          )
          AND t."attemptCount" < t."maxAttempts"
          AND t."capability" = CASE t."role"
            WHEN 'outreach' THEN 'outreach.send'::"CoordinationCapability"
            ELSE 'evidence.interpret'::"CoordinationCapability"
          END
          AND t."projection" = CASE t."role"
            WHEN 'outreach' THEN 'task.outreach'::"CoordinationProjection"
            ELSE 'task.evidence'::"CoordinationProjection"
          END
          AND r."status" IN ('running', 'waiting')
          AND r."deadline" > ${instant}::timestamptz
          AND c."status" NOT IN ('closed', 'resolved')
          AND c."ownerKind" = 'automation'
          AND c."automationPaused" = false
          AND NOT EXISTS (
            SELECT 1 FROM "HandoffRecord" h
            WHERE h."companyId" = c."companyId"
              AND h."caseId" = c."caseId"
              AND h."status" IN ('accepted', 'in_progress')
          )
          -- every declared dependency must exist, not merely none may be incomplete
          AND CARDINALITY(t."dependsOn") = (
            SELECT count(*) FROM "CoordinationTask" d
            WHERE d."companyId" = t."companyId"
              AND d."runId" = t."runId"
              AND d."stepKey" = ANY(t."dependsOn")
          )
          AND NOT EXISTS (
            SELECT 1 FROM "CoordinationTask" d
            WHERE d."companyId" = t."companyId"
              AND d."runId" = t."runId"
              AND d."stepKey" = ANY(t."dependsOn")
              AND d."state" <> 'completed'
          )
        ORDER BY t."updatedAt" ASC, t."taskId" ASC
        LIMIT ${page}
      `;
      if (candidates.length === 0) return [];
      // The selected page is read back through the same mapper every other read uses, in the
      // order the query decided.
      const position = new Map(candidates.map((row, index) => [row.taskId, index]));
      const rows = await tx.coordinationTask.findMany({
        where: { companyId, taskId: { in: candidates.map((row) => row.taskId) } },
      });
      return rows
        .sort((left, right) => (position.get(left.taskId) ?? 0) - (position.get(right.taskId) ?? 0))
        .map(toTask);
    },
  };
}

export type { CoordinationRunStatus };
