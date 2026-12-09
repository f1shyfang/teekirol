/**
 * The writes the coordinator repeats: the case lock, an append-only audit row, a run
 * transition, the once-only publication and the evidence held for an acknowledgement.
 *
 * Two shapes are deliberate. Every function that is called from inside a transaction takes
 * the `scope` and writes through it, so nothing nests a transaction inside another. The
 * functions that open their own transaction take the case lock first and then the run, the
 * intent and the task, in that order, which is the one order every coordination writer uses.
 */
import type {
  CoordinationAuditEvent,
  CoordinationAuditKind,
  CoordinationCaseGateState,
  CoordinationReviewCause,
  CoordinationRunStatus,
  CoordinationScope,
  CoordinationTask,
  OutreachEvidence,
  OutreachPublication,
} from '@teekirol/shared-types';

import type { CoordinationDeps } from './deps.js';

/** The run a write is about: the company and case it is scoped to, and its id. */
export interface RunTarget {
  readonly companyId: string;
  readonly caseId: string;
  readonly runId: string;
}

/**
 * Take the case row's write lock and read the gate summary.
 *
 * Must be called inside a transaction. Every coordination write that can race ownership,
 * cancellation, dispatch or publication begins here.
 */
export async function lockCase(
  scope: CoordinationScope,
  companyId: string,
  caseId: string,
): Promise<CoordinationCaseGateState | null> {
  return scope.coordination.cases.lock(companyId, caseId);
}

export interface AuditInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly occurredAt: string;
  readonly kind: CoordinationAuditKind;
  readonly actorId?: string;
  readonly actorKind: 'customer' | 'operator' | 'service';
  readonly consentDigest?: string;
  readonly sendKey?: string;
  readonly reason: string;
  readonly detail?: Record<string, string>;
}

/** Append one audit row. There is no update and no delete path for this table. */
export async function appendCoordinationAudit(
  deps: CoordinationDeps,
  scope: CoordinationScope,
  input: AuditInput,
): Promise<void> {
  const event: CoordinationAuditEvent = {
    contractVersion: '1.0',
    eventId: deps.ids.uuid(),
    companyId: input.companyId,
    caseId: input.caseId,
    ...(input.runId === undefined ? {} : { runId: input.runId }),
    ...(input.taskId === undefined ? {} : { taskId: input.taskId }),
    occurredAt: input.occurredAt,
    kind: input.kind,
    ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
    actorKind: input.actorKind,
    ...(input.consentDigest === undefined ? {} : { consentDigest: input.consentDigest }),
    ...(input.sendKey === undefined ? {} : { sendKey: input.sendKey }),
    reason: input.reason,
    ...(input.detail === undefined ? {} : { detail: input.detail }),
  };
  await scope.coordination.audit.append(event);
}

export interface RunTransitionInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly runId: string;
  readonly expected: readonly CoordinationRunStatus[];
  readonly status: CoordinationRunStatus;
  readonly now: string;
}

/**
 * Move a run only when it is still in one of `expected` at the revision read.
 *
 * Called inside a transaction that already holds the case lock. Returns false when the run
 * was not in an expected state or its revision moved, so the caller can refuse rather than
 * report a transition it did not make.
 */
export async function transitionRunInScope(
  deps: CoordinationDeps,
  scope: CoordinationScope,
  input: RunTransitionInput,
): Promise<boolean> {
  const run = await scope.coordination.runs.findById(input.companyId, input.runId);
  if (run === null) return false;
  const outcome = await scope.coordination.runs.transition({
    companyId: input.companyId,
    runId: input.runId,
    expectedStatus: input.expected,
    expectedRevision: run.revision,
    status: input.status,
    updatedAt: input.now,
  });
  return outcome.kind === 'updated';
}

/** Move a run in its own transaction, under the case lock. */
export async function transitionRun(
  deps: CoordinationDeps,
  target: RunTarget,
  expected: readonly CoordinationRunStatus[],
  status: CoordinationRunStatus,
  now: string,
): Promise<boolean> {
  return deps.store.transaction(target.companyId, async (scope) => {
    if ((await lockCase(scope, target.companyId, target.caseId)) === null) return false;
    return transitionRunInScope(deps, scope, {
      companyId: target.companyId,
      caseId: target.caseId,
      runId: target.runId,
      expected,
      status,
      now,
    });
  });
}

/**
 * Open operator review for a run, inside the caller's transaction.
 *
 * The cause is a fixed code and it goes into the audit row's detail, not into its reason. The
 * audit trail is append-only and is never purged, so the cause outlives the evidence, the send
 * row and the case's working state: an explicit operator resume reads it later instead of
 * inferring from whatever happens to be left. Only a cause whose open question is a send's
 * effect can be cleared by resuming.
 */
export async function openReviewInScope(
  deps: CoordinationDeps,
  scope: CoordinationScope,
  run: RunTarget,
  cause: CoordinationReviewCause,
  reason: string,
  now: string,
): Promise<void> {
  await transitionRunInScope(deps, scope, {
    companyId: run.companyId,
    caseId: run.caseId,
    runId: run.runId,
    expected: ['running', 'waiting'],
    status: 'needs_review',
    now,
  });
  await appendCoordinationAudit(deps, scope, {
    companyId: run.companyId,
    caseId: run.caseId,
    runId: run.runId,
    occurredAt: now,
    kind: 'operator_review_opened',
    actorKind: 'service',
    reason,
    detail: { cause },
  });
}

/** Open operator review for a run in its own transaction, under the case lock. */
export async function openReview(
  deps: CoordinationDeps,
  run: RunTarget,
  cause: CoordinationReviewCause,
  reason: string,
  now: string,
): Promise<void> {
  await deps.store.transaction(run.companyId, async (scope) => {
    if ((await lockCase(scope, run.companyId, run.caseId)) === null) return;
    await openReviewInScope(deps, scope, run, cause, reason, now);
  });
}

export interface PublishInput {
  readonly outcome: OutreachPublication['outcome'];
  readonly reason: string;
  readonly evidence: OutreachEvidence | null;
}

/** The claim a fenced task write must present. */
export interface TaskFence {
  readonly companyId: string;
  readonly taskId: string;
  readonly claimToken: string;
  readonly leaseGeneration: number;
}

const PUBLISHED_STATUS: Readonly<Record<OutreachPublication['outcome'], CoordinationRunStatus>> = {
  answered: 'answered',
  inconclusive: 'inconclusive',
  needs_review: 'needs_review',
  cancelled: 'cancelled',
};

/**
 * Write the one customer-facing result and close the step that produced it.
 *
 * One transaction under the case lock: the run must still be running or waiting, the
 * publication is inserted once per run and result id, the run transition is a conditional
 * update against the revision read here, and the claim fence — when one is presented — is
 * re-checked. A lost fence or a lost transition throws, so nothing is published against a
 * run that moved: a cancelled or terminal run cannot be re-opened by a late join, and a
 * retried join projects the stored update instead of posting a second answer.
 */
export async function publishResult(
  deps: CoordinationDeps,
  run: RunTarget,
  input: PublishInput,
  now: string,
  fence?: TaskFence,
): Promise<OutreachPublication | null> {
  return deps.store.transaction(run.companyId, async (scope) => {
    if ((await lockCase(scope, run.companyId, run.caseId)) === null) return null;
    return publishResultInScope(deps, scope, run, input, now, fence);
  });
}

/**
 * The same publication decision, inside a transaction that already holds the case lock.
 *
 * A caller that must read a fact and publish on it — the overdue pass, which asks whether a
 * timely answer was durably received and then writes the result that fact supports — decides
 * and writes in one critical section, so a callback, a purge or a recovery cannot slip
 * between the read and the write and be reported as silence.
 */
export async function publishResultInScope(
  deps: CoordinationDeps,
  scope: CoordinationScope,
  run: RunTarget,
  input: PublishInput,
  now: string,
  fence?: TaskFence,
): Promise<OutreachPublication | null> {
  const current = await scope.coordination.runs.findById(run.companyId, run.runId);
  if (current === null || current.caseId !== run.caseId) return null;

  const existing = await scope.coordination.publications.findForRun(run.companyId, run.runId);
  if (existing !== null) {
    // Already published: the same result id is idempotent, anything else is not ours to post.
    if (existing.resultId !== `outreach.result-${run.runId}`) return null;
    if (fence !== undefined) {
      await scope.coordination.tasks.complete({ ...fence, updatedAt: now });
    }
    return existing;
  }

  if (current.status !== 'running' && current.status !== 'waiting') return null;

  if (fence !== undefined) {
    const task = await scope.coordination.tasks.findById(fence.companyId, fence.taskId);
    if (
      task === null ||
      task.state !== 'claimed' ||
      task.claimToken !== fence.claimToken ||
      task.leaseGeneration !== fence.leaseGeneration ||
      task.claimExpiresAt === undefined ||
      Date.parse(task.claimExpiresAt) <= Date.parse(now)
    ) {
      return null;
    }
  }

  const resultId = `outreach.result-${run.runId}`;
  // Only an answered result carries the merchant's answer, so only an answered result
  // carries the time it was received.
  const answered = input.outcome === 'answered' ? input.evidence : null;
  const publication: OutreachPublication = {
    contractVersion: '1.0',
    publicationId: deps.ids.uuid(),
    resultId,
    companyId: run.companyId,
    caseId: current.caseId,
    runId: current.runId,
    outcome: input.outcome,
    ...(answered === null ? {} : { answer: answered.answer }),
    ...(answered === null
      ? {}
      : {
          attribution: {
            merchantRef: answered.source.merchantRef,
            directoryVersion: answered.source.directoryVersion,
            displayName: answered.source.merchantDisplayName,
          },
        }),
    ...(input.evidence === null ? {} : { evidenceId: input.evidence.evidenceId }),
    // The received time travels with the answer, so the result keeps it once retention
    // purges the evidence row this publication points at.
    ...(answered === null ? {} : { answeredAt: answered.receivedAt }),
    reason: input.reason.slice(0, 500),
    publishedAt: now,
  };

  const outcome = await scope.coordination.publications.publish(publication);
  const transitioned = await scope.coordination.runs.transition({
    companyId: run.companyId,
    runId: current.runId,
    expectedStatus: ['running', 'waiting'],
    expectedRevision: current.revision,
    status: PUBLISHED_STATUS[input.outcome],
    updatedAt: now,
    publicationId: outcome.publication.publicationId,
  });
  if (transitioned.kind !== 'updated') {
    // Roll back: a publication that the run did not accept is not a result.
    throw new IllegalStateError('the run moved while the result was being written');
  }
  if (fence !== undefined) {
    const completed = await scope.coordination.tasks.complete({ ...fence, updatedAt: now });
    if (completed.kind !== 'recorded') {
      throw new IllegalStateError('the step lost its claim while the result was being written');
    }
  }
  await appendCoordinationAudit(deps, scope, {
    companyId: run.companyId,
    caseId: current.caseId,
    runId: current.runId,
    occurredAt: now,
    kind: input.outcome === 'inconclusive' ? 'run_inconclusive' : 'publication_recorded',
    actorKind: 'service',
    reason: input.reason,
    detail: { outcome: input.outcome, publicationId: outcome.publication.publicationId, resultId },
  });
  return outcome.publication;
}

/** A write lost against a concurrent transition; the surrounding transaction rolls back. */
export class IllegalStateError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = 'IllegalStateError';
  }
}

/**
 * Accept the evidence held for one intent, inside the caller's transaction.
 *
 * The delivery must already be acknowledged in the stored row; the repository refuses
 * otherwise, so a reply can never be promoted ahead of the receipt. Runs inside the same
 * transaction that recorded the acknowledgement, so the answer cannot be lost between the
 * two writes.
 *
 * The read is scoped to this intent: a page of the tenant's pending rows, filtered down to
 * one intent afterwards, lets another case's backlog push the right answer out of the page
 * and delay its acceptance indefinitely. Only a row this acceptance actually moved is
 * counted.
 */
export async function acceptPendingForIntentInScope(
  deps: CoordinationDeps,
  scope: CoordinationScope,
  companyId: string,
  intentId: string,
  now: string,
): Promise<number> {
  const pending = await scope.coordination.evidence.listPendingForIntent(companyId, intentId);
  let accepted = 0;
  for (const row of pending) {
    const next = await scope.coordination.evidence.acceptPending({
      companyId,
      evidenceId: row.evidenceId,
      acceptedAt: now,
    });
    if (next !== null && next.state === 'accepted') accepted += 1;
  }
  return accepted;
}

export async function completeTask(deps: CoordinationDeps, fence: TaskFence, now: string): Promise<void> {
  await deps.store.transaction(fence.companyId, (scope) =>
    scope.coordination.tasks.complete({ ...fence, updatedAt: now }),
  );
}

export async function failTask(
  deps: CoordinationDeps,
  fence: TaskFence,
  now: string,
  nextEligibleAt?: string,
): Promise<void> {
  await deps.store.transaction(fence.companyId, (scope) =>
    scope.coordination.tasks.fail({
      ...fence,
      updatedAt: now,
      ...(nextEligibleAt === undefined ? {} : { nextEligibleAt }),
    }),
  );
}

/** Give the claim back without consuming an attempt: the work is waiting, not failing. */
export async function releaseTask(deps: CoordinationDeps, fence: TaskFence, now: string): Promise<void> {
  await deps.store.transaction(fence.companyId, (scope) =>
    scope.coordination.tasks.release({ ...fence, updatedAt: now }),
  );
}

/** Read the accepted and conflicting evidence for one run. */
export async function readEvidence(
  deps: CoordinationDeps,
  companyId: string,
  runId: string,
): Promise<readonly OutreachEvidence[]> {
  return deps.store.transaction(companyId, (scope) => scope.coordination.evidence.listForRun(companyId, runId));
}

/** Read one task, used to short-circuit a step that already finished. */
export async function readTask(
  deps: CoordinationDeps,
  companyId: string,
  taskId: string,
): Promise<CoordinationTask | null> {
  return deps.store.transaction(companyId, (scope) => scope.coordination.tasks.findById(companyId, taskId));
}
