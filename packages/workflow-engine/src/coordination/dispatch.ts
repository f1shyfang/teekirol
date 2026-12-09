/**
 * Dispatch, reply ingestion and the maintenance sweep.
 *
 * These are functions rather than methods because they take the whole dependency object:
 * the same code runs from the API's periodic job and from an operator request, and a test
 * can drive it with fakes.
 *
 * The send boundary is the important part. In order:
 *
 * 1. claim the step (one conditional update under the case lock; a lost claim costs nothing);
 * 2. resolve the policy, directory release, entry, destination and authority outside every
 *    transaction, and evaluate `evaluateOutreachGate` on those values;
 * 3. take the specialist's approval, which may only approve or refuse the projection;
 * 4. in one transaction under the case lock: re-read the case, run, consent, task and
 *    intent, re-check the claim fence, re-evaluate the gate, write the send intent with its
 *    stable key and claim the delivery;
 * 5. call the transport outside every transaction;
 * 6. in one transaction: record the outcome fenced by the claim token and generation, accept
 *    the evidence held pending that acknowledgement, close the step and move the run.
 *
 * A claim that already won is treated as possibly in flight: its result is reconciled by
 * the same key, never by a second send. An ambiguous outcome is never read as a failure.
 */
import {
  OUTREACH_MESSAGE_SUBJECT,
  OUTREACH_PURPOSE,
  outreachConsentDigest,
  outreachDestinationDigest,
  sha256Hex,
  type CoordinationRun,
  type CoordinationTask,
  type OutreachConsent,
  type OutreachDelivery,
  type OutreachEvidence,
} from '@teekirol/shared-types';

import type { CoordinationDeps } from './deps.js';
import { evaluateOutreachGate, type OutreachGateBlockReason, type OutreachGateDecision } from './gate.js';
import type { TrustedOutreachCallback } from './ports.js';
import { outreachReplyHandleDigest } from './specialists.js';
import {
  acceptPendingForIntentInScope,
  appendCoordinationAudit,
  failTask,
  lockCase,
  openReview,
  openReviewInScope,
  publishResult,
  readEvidence,
  releaseTask,
  transitionRun,
  transitionRunInScope,
  type TaskFence,
} from './support.js';
import type {
  MaintenanceReport,
  OperatorReleaseInput,
  OperatorReleaseResult,
  ReplyIntakeResult,
} from './types.js';

/** The reply handle for one send. */
export function deriveReplyHandle(replyHandleKey: string, sendKey: string): string {
  return `r${sha256Hex(`${replyHandleKey}:${sendKey}`).slice(0, 40)}`;
}

/**
 * The provider conversation a reply must arrive on.
 *
 * Derived from the transport id, the company and the stable send key — the same immutable
 * values the provider derives it from — so a restarted process recognises the thread of a
 * send it did not itself perform, and the value carries no address. A reply on another
 * thread cannot be matched to the intent.
 */
export function outreachThreadRef(transportId: string, companyId: string, sendKey: string): string {
  return `thread.${transportId}.${sha256Hex(`${companyId}:${sendKey}`).slice(0, 24)}`;
}

function attemptBudget(intent: OutreachDelivery | null, maxAttempts: number): {
  acknowledged: boolean;
  attemptsMade: number;
  maxAttempts: number;
} {
  return intent === null
    ? { acknowledged: false, attemptsMade: 0, maxAttempts }
    : {
        acknowledged: intent.acknowledgedAt !== undefined,
        attemptsMade: intent.attempt,
        maxAttempts: intent.maxAttempts,
      };
}

/** Claim one step by key, under the case lock. */
async function claimStep(
  deps: CoordinationDeps,
  run: CoordinationRun,
  stepKey: string,
): Promise<{ task: CoordinationTask; fence: TaskFence } | null> {
  const now = deps.clock.now();
  return deps.store.transaction(run.companyId, async (scope) => {
    const caseState = await lockCase(scope, run.companyId, run.caseId);
    if (caseState === null) return null;
    const claim = await scope.coordination.tasks.claim({
      companyId: run.companyId,
      runId: run.runId,
      stepKey,
      claimedBy: `coordinator:${run.companyId}`,
      claimedAt: now,
      leaseMs: deps.leaseMs,
    });
    if (claim.kind !== 'claimed') return null;
    return {
      task: claim.task,
      fence: {
        companyId: run.companyId,
        taskId: claim.task.taskId,
        claimToken: claim.claimToken,
        leaseGeneration: claim.task.leaseGeneration,
      },
    };
  });
}

/**
 * Turn a gate refusal into a run transition, a released claim, or both.
 *
 * A revoked, expired, closed, changed-terms or already-acknowledged refusal is final: the
 * run stops and the step fails. An ownership, policy, directory or budget block only holds
 * the work — no attempt is spent and no result is invented.
 */
async function onGateBlocked(
  deps: CoordinationDeps,
  run: CoordinationRun,
  fence: TaskFence | null,
  decision: Extract<OutreachGateDecision, { kind: 'blocked' }>,
  now: string,
): Promise<void> {
  const terminal =
    decision.reason === 'consent_revoked' ||
    decision.reason === 'consent_expired' ||
    decision.reason === 'case_closed' ||
    decision.reason === 'run_closed' ||
    decision.reason === 'digest_mismatch' ||
    decision.reason === 'already_acknowledged';

  if (terminal) {
    const status = decision.reason === 'consent_revoked' ? 'cancelled' : 'needs_review';
    await transitionRun(deps, { companyId: run.companyId, caseId: run.caseId, runId: run.runId }, ['running', 'waiting'], status, now);
    if (fence !== null) await failTask(deps, fence, now);
    return;
  }

  if (fence !== null) await releaseTask(deps, fence, now);
}

interface DeliveryOutcomeWrite {
  readonly state: 'accepted' | 'failed' | 'unknown' | 'review';
  readonly requiresReconciliation: boolean;
  readonly providerReceiptRef?: string;
  readonly nextAttemptAt?: string;
}

/**
 * Record the send outcome and everything that follows from it in one transaction.
 *
 * An accepted send releases the evidence held pending its acknowledgement, closes the step
 * and moves the run to waiting. A definitive failure schedules a bounded retry or opens
 * review. An ambiguous outcome holds the run in review and never counts as a failure.
 */
async function recordSendOutcome(
  deps: CoordinationDeps,
  run: CoordinationRun,
  fence: TaskFence,
  intent: OutreachDelivery,
  claimToken: string,
  outcome: DeliveryOutcomeWrite,
  now: string,
): Promise<boolean> {
  return deps.store.transaction(run.companyId, async (scope) => {
    const caseState = await lockCase(scope, run.companyId, run.caseId);
    if (caseState === null) return false;

    const recorded = await scope.coordination.deliveries.recordResult({
      companyId: run.companyId,
      intentId: intent.intentId,
      claimToken,
      leaseGeneration: intent.leaseGeneration,
      state: outcome.state,
      recordedAt: now,
      requiresReconciliation: outcome.requiresReconciliation,
      ...(outcome.providerReceiptRef === undefined ? {} : { providerReceiptRef: outcome.providerReceiptRef }),
      ...(outcome.nextAttemptAt === undefined ? {} : { nextAttemptAt: outcome.nextAttemptAt }),
    });

    await appendCoordinationAudit(deps, scope, {
      companyId: run.companyId,
      caseId: run.caseId,
      runId: run.runId,
      taskId: intent.taskId,
      occurredAt: now,
      kind:
        outcome.state === 'accepted'
          ? 'send_acknowledged'
          : outcome.state === 'failed'
            ? 'send_failed'
            : 'send_unknown',
      actorKind: 'service',
      consentDigest: intent.consentDigest,
      sendKey: intent.sendKey,
      reason: `the transport reported ${outcome.state}`,
      ...(outcome.providerReceiptRef === undefined ? {} : { detail: { providerReceiptRef: outcome.providerReceiptRef } }),
    });

    if (recorded.kind !== 'recorded') {
      // The claim lost its lease: another worker owns the intent and its outcome. Nothing
      // else in this transaction may speak for that send.
      return false;
    }

    if (outcome.state === 'accepted') {
      await acceptPendingForIntentInScope(deps, scope, run.companyId, intent.intentId, now);
      await scope.coordination.tasks.complete({ ...fence, updatedAt: now });
      await transitionRunInScope(deps, scope, {
        companyId: run.companyId,
        caseId: run.caseId,
        runId: run.runId,
        expected: ['running'],
        status: 'waiting',
        now,
      });
      return true;
    }

    if (outcome.state === 'failed' && outcome.nextAttemptAt !== undefined) {
      await scope.coordination.tasks.fail({ ...fence, updatedAt: now, nextEligibleAt: outcome.nextAttemptAt });
      return true;
    }

    await scope.coordination.tasks.fail({ ...fence, updatedAt: now });
    await openReviewInScope(deps, scope, run, outcome.state === 'review' ? 'the send needs review' : 'the send outcome is unknown', now);
    return true;
  });
}

/** Persist the intent and its key before any provider call. */
function buildIntent(
  deps: CoordinationDeps,
  run: CoordinationRun,
  task: CoordinationTask,
  consent: OutreachConsent,
  now: string,
): OutreachDelivery {
  const sendKey = `outreach.send-${run.runId}`;
  const handle = deriveReplyHandle(deps.replyHandleKey, sendKey);
  return {
    contractVersion: '1.0',
    intentId: deps.ids.uuid(),
    companyId: run.companyId,
    caseId: run.caseId,
    runId: run.runId,
    taskId: task.taskId,
    grantId: consent.grantId,
    proposalId: consent.proposalId,
    sendKey,
    consentDigest: consent.consentDigest,
    directoryId: consent.terms.directoryId,
    directoryVersion: consent.terms.directoryVersion,
    merchantRef: consent.terms.merchantRef,
    destinationRef: consent.terms.destinationRef,
    channel: 'email',
    questionId: consent.terms.questionId,
    questionVersion: consent.terms.questionVersion,
    providerAccountRef: deps.providerAccountRef,
    threadRef: outreachThreadRef(deps.transport.transportId, run.companyId, sendKey),
    replyHandleDigest: outreachReplyHandleDigest(handle),
    attempt: 1,
    maxAttempts: Math.min(deps.maxSendAttempts, 5),
    state: 'prepared',
    leaseGeneration: 0,
    preparedAt: now,
    expiresAt: consent.terms.expiresAt,
    requiresReconciliation: false,
  };
}

type CommitOutcome =
  | { readonly kind: 'claimed'; readonly intent: OutreachDelivery; readonly claimToken: string }
  | { readonly kind: 'already_sent'; readonly intent: OutreachDelivery }
  | { readonly kind: 'requires_reconciliation'; readonly intent: OutreachDelivery }
  | { readonly kind: 'blocked'; readonly decision: Extract<OutreachGateDecision, { kind: 'blocked' }> }
  | { readonly kind: 'fence_lost' }
  | { readonly kind: 'aborted' };

/**
 * The send authorization commit.
 *
 * One transaction, under the case row's lock: re-read the case, the run, the consent, the
 * task and any intent; re-check the claim fence; re-evaluate the gate on those fresh rows;
 * write the intent if it does not exist; claim the delivery. The destination and the digest
 * were resolved before this commit, so nothing external is called while the locks are held.
 * The time is read here too, now that the case row is locked: the specialist, the directory
 * and the destination were resolved outside this transaction, and a claim lease that ran out
 * while they were resolved must not pass on the timestamp the sweep started with.
 */
async function commitSend(
  deps: CoordinationDeps,
  run: CoordinationRun,
  stepKey: string,
  fence: TaskFence,
  destinationDigest: string,
): Promise<CommitOutcome> {
  return deps.store.transaction(run.companyId, async (scope) => {
    const caseState = await lockCase(scope, run.companyId, run.caseId);
    if (caseState === null) return { kind: 'aborted' as const };

    const now = deps.clock.now();

    const current = await scope.coordination.runs.findById(run.companyId, run.runId);
    const task = await scope.coordination.tasks.findById(run.companyId, fence.taskId);
    const consent =
      current?.grantId === undefined ? null : await scope.coordination.consents.findById(run.companyId, current.grantId);
    const existing = await scope.coordination.deliveries.findForRun(run.companyId, run.runId);

    if (current === null || consent === null) return { kind: 'aborted' as const };
    if (
      task === null ||
      task.stepKey !== stepKey ||
      task.state !== 'claimed' ||
      task.claimToken !== fence.claimToken ||
      task.leaseGeneration !== fence.leaseGeneration ||
      task.claimExpiresAt === undefined ||
      Date.parse(task.claimExpiresAt) <= Date.parse(now)
    ) {
      return { kind: 'fence_lost' as const };
    }

    const [policy, directoryRef, entry, authority] = await Promise.all([
      deps.policy.current({ companyId: run.companyId, purpose: OUTREACH_PURPOSE }),
      deps.directory.current({ companyId: run.companyId, directoryId: consent.terms.directoryId }),
      deps.directory.resolve({
        companyId: run.companyId,
        directoryId: consent.terms.directoryId,
        directoryVersion: consent.terms.directoryVersion,
        merchantRef: consent.terms.merchantRef,
      }),
      deps.authority.current({
        companyId: run.companyId,
        caseId: run.caseId,
        actorId: consent.grantedBy?.actorId ?? '',
        sessionBinding: consent.sessionBinding ?? '',
        verificationId: consent.verificationId ?? '',
        now,
      }),
    ]);

    const decision = evaluateOutreachGate({
      now,
      request: {
        companyId: run.companyId,
        caseId: run.caseId,
        actorId: consent.grantedBy?.actorId ?? '',
        sessionBinding: consent.sessionBinding ?? '',
        verificationId: consent.verificationId ?? '',
        consentDigest: existing?.consentDigest ?? consent.consentDigest,
        directoryId: consent.terms.directoryId,
        directoryVersion: consent.terms.directoryVersion,
        merchantRef: consent.terms.merchantRef,
        merchantPrincipalRef: consent.terms.merchantPrincipalRef,
        destinationRef: consent.terms.destinationRef,
        destinationDigest,
      },
      consent,
      directoryEntry: entry,
      currentDirectoryVersion: directoryRef?.version ?? null,
      policy,
      authority,
      serviceCase: caseState,
      run: { companyId: current.companyId, caseId: current.caseId, status: current.status, deadline: current.deadline },
      attempt: attemptBudget(existing, Math.min(deps.maxSendAttempts, 5)),
    });
    if (decision.kind === 'blocked') return { kind: 'blocked' as const, decision };

    const intent = existing ?? (await scope.coordination.deliveries.prepare(buildIntent(deps, current, task, consent, now)));

    const claim = await scope.coordination.deliveries.claim({
      companyId: run.companyId,
      intentId: intent.intentId,
      claimedBy: `coordinator:${run.companyId}`,
      claimedAt: now,
      leaseMs: deps.leaseMs,
      consentDigest: consent.consentDigest,
    });

    if (claim.kind === 'claimed') {
      await appendCoordinationAudit(deps, scope, {
        companyId: run.companyId,
        caseId: run.caseId,
        runId: run.runId,
        taskId: task.taskId,
        occurredAt: now,
        kind: existing === null ? 'send_intent_prepared' : 'send_dispatched',
        actorKind: 'service',
        consentDigest: consent.consentDigest,
        sendKey: intent.sendKey,
        reason:
          existing === null
            ? 'the send intent, its stable key and its attempt were stored before the provider call'
            : 'the retry re-used the stored intent and its stable key',
      });
      return { kind: 'claimed' as const, intent: claim.intent, claimToken: claim.claimToken };
    }
    if (claim.kind === 'already_sent') return { kind: 'already_sent' as const, intent: claim.intent };
    if (claim.kind === 'requires_reconciliation') {
      return { kind: 'requires_reconciliation' as const, intent: claim.intent };
    }
    if (claim.kind === 'blocked') {
      return {
        kind: 'blocked' as const,
        decision: { kind: 'blocked', reason: claim.reason as OutreachGateBlockReason, detail: claim.detail },
      };
    }
    return { kind: 'aborted' as const };
  });
}

/**
 * One outreach step: claim, gate, intent, send, record.
 *
 * Returns true when an external attempt was made (so the caller can report activity).
 */
export async function dispatchOutreachStep(
  deps: CoordinationDeps,
  run: CoordinationRun,
  stepKey: string,
  now: string,
): Promise<boolean> {
  const companyId = run.companyId;

  const claimed = await claimStep(deps, run, stepKey);
  if (claimed === null) return false;
  const { task, fence } = claimed;

  const preflight = await deps.store.transaction(companyId, async (scope) => ({
    current: await scope.coordination.runs.findById(companyId, run.runId),
    caseState: await scope.coordination.cases.gateState(companyId, run.caseId),
    consent:
      run.grantId === undefined ? null : await scope.coordination.consents.findById(companyId, run.grantId as string),
    existing: await scope.coordination.deliveries.findForRun(companyId, run.runId),
  }));
  if (preflight.current === null || preflight.caseState === null || preflight.consent === null) {
    await releaseTask(deps, fence, now);
    return false;
  }
  const consent = preflight.consent;

  const [policy, directoryRef, entry, destination, authority] = await Promise.all([
    deps.policy.current({ companyId, purpose: OUTREACH_PURPOSE }),
    deps.directory.current({ companyId, directoryId: consent.terms.directoryId }),
    deps.directory.resolve({
      companyId,
      directoryId: consent.terms.directoryId,
      directoryVersion: consent.terms.directoryVersion,
      merchantRef: consent.terms.merchantRef,
    }),
    deps.directory.destination({
      companyId,
      directoryId: consent.terms.directoryId,
      destinationRef: consent.terms.destinationRef,
    }),
    deps.authority.current({
      companyId,
      caseId: run.caseId,
      actorId: consent.grantedBy?.actorId ?? '',
      sessionBinding: consent.sessionBinding ?? '',
      verificationId: consent.verificationId ?? '',
      now,
    }),
  ]);

  const destinationDigest = destination === null ? '' : outreachDestinationDigest(destination);

  const decision = evaluateOutreachGate({
    now,
    request: {
      companyId,
      caseId: run.caseId,
      actorId: consent.grantedBy?.actorId ?? '',
      sessionBinding: consent.sessionBinding ?? '',
      verificationId: consent.verificationId ?? '',
      consentDigest: preflight.existing?.consentDigest ?? consent.consentDigest,
      directoryId: consent.terms.directoryId,
      directoryVersion: consent.terms.directoryVersion,
      merchantRef: consent.terms.merchantRef,
      merchantPrincipalRef: consent.terms.merchantPrincipalRef,
      destinationRef: consent.terms.destinationRef,
      destinationDigest,
    },
    consent,
    directoryEntry: entry,
    currentDirectoryVersion: directoryRef?.version ?? null,
    policy,
    authority,
    serviceCase: preflight.caseState,
    run: {
      companyId: preflight.current.companyId,
      caseId: preflight.current.caseId,
      status: preflight.current.status,
      deadline: preflight.current.deadline,
    },
    attempt: attemptBudget(preflight.existing, Math.min(deps.maxSendAttempts, 5)),
  });

  if (decision.kind === 'blocked') {
    await onGateBlocked(deps, preflight.current, fence, decision, now);
    return false;
  }

  const approval = await deps.outreach.requestSend({
    companyId,
    caseId: run.caseId,
    runId: run.runId,
    taskId: task.taskId,
    stepKey: task.stepKey,
    capability: 'outreach.send',
    subject: consent.terms.subject,
    question: consent.terms.question,
    questionId: consent.terms.questionId,
    questionVersion: consent.terms.questionVersion,
    directoryId: consent.terms.directoryId,
    directoryVersion: consent.terms.directoryVersion,
    merchantRef: consent.terms.merchantRef,
    merchantDisplayName: consent.terms.merchantDisplayName,
    merchantPrincipalRef: consent.terms.merchantPrincipalRef,
    destinationRef: consent.terms.destinationRef,
    consentDigest: consent.consentDigest,
    attemptsRemaining: Math.max(
      0,
      (preflight.existing?.maxAttempts ?? Math.min(deps.maxSendAttempts, 5)) - (preflight.existing?.attempt ?? 0),
    ),
    expiresAt: consent.terms.expiresAt,
  });
  if (approval.kind === 'refused') {
    await failTask(deps, fence, now);
    return false;
  }

  if (destination === null) {
    await releaseTask(deps, fence, now);
    return false;
  }

  const committed = await commitSend(deps, run, stepKey, fence, destinationDigest);
  if (committed.kind === 'fence_lost' || committed.kind === 'aborted') {
    await releaseTask(deps, fence, now);
    return false;
  }
  if (committed.kind === 'blocked') {
    await onGateBlocked(deps, run, fence, committed.decision, now);
    return false;
  }
  if (committed.kind === 'already_sent') {
    await deps.store.transaction(companyId, async (scope) => {
      await lockCase(scope, companyId, run.caseId);
      await acceptPendingForIntentInScope(deps, scope, companyId, committed.intent.intentId, now);
      await scope.coordination.tasks.complete({ ...fence, updatedAt: now });
      await transitionRunInScope(deps, scope, {
        companyId,
        caseId: run.caseId,
        runId: run.runId,
        expected: ['running'],
        status: 'waiting',
        now,
      });
    });
    return false;
  }
  if (committed.kind === 'requires_reconciliation') {
    await deps.store.transaction(companyId, async (scope) => {
      await lockCase(scope, companyId, run.caseId);
      await openReviewInScope(deps, scope, run, 'a previous send outcome is unknown', now);
      await scope.coordination.tasks.release({ ...fence, updatedAt: now });
    });
    return false;
  }

  const intent = committed.intent;
  const handle = deriveReplyHandle(deps.replyHandleKey, intent.sendKey);
  let receipt;
  try {
    receipt = await deps.transport.send({
      companyId,
      caseId: run.caseId,
      sendKey: intent.sendKey,
      channel: 'email',
      destination,
      subject: OUTREACH_MESSAGE_SUBJECT,
      body: consent.terms.question,
      replyHandle: handle,
      replyHandleDigest: intent.replyHandleDigest,
      expiresAt: intent.expiresAt,
    });
  } catch (error) {
    receipt = { kind: 'unknown' as const, detail: error instanceof Error ? error.message : String(error) };
  }

  // The outcome is written against the clock as it is after the transport call, not the
  // timestamp the sweep started with. The send held the claim for the whole call, so a lease
  // that expired while the provider was answering must not be recorded as still held.
  let completedAt = deps.clock.now();

  if (receipt.kind === 'accepted') {
    await recordSendOutcome(
      deps,
      run,
      fence,
      intent,
      committed.claimToken,
      { state: 'accepted', requiresReconciliation: false, providerReceiptRef: receipt.providerReceiptRef },
      completedAt,
    );
    return true;
  }

  if (receipt.kind === 'rejected') {
    const canRetry = intent.attempt < intent.maxAttempts;
    const nextAttemptAt = canRetry ? new Date(Date.parse(completedAt) + deps.retryBackoffMs).toISOString() : undefined;
    await recordSendOutcome(
      deps,
      run,
      fence,
      intent,
      committed.claimToken,
      {
        state: canRetry ? 'failed' : 'review',
        requiresReconciliation: !canRetry,
        ...(nextAttemptAt === undefined ? {} : { nextAttemptAt }),
      },
      completedAt,
    );
    return true;
  }

  // Ambiguous. Never infer non-delivery: look the original key up when the transport can,
  // and otherwise hold for review. A second key is never created.
  if (deps.transport.guarantees.lookupSupported) {
    const lookup = await deps.transport
      .lookup({ companyId, sendKey: intent.sendKey })
      .catch(() => ({ kind: 'unknown' as const }));
    completedAt = deps.clock.now();
    if (lookup.kind === 'found') {
      await recordSendOutcome(
        deps,
        run,
        fence,
        intent,
        committed.claimToken,
        { state: 'accepted', requiresReconciliation: false, providerReceiptRef: lookup.providerReceiptRef },
        completedAt,
      );
      return true;
    }
    if (
      lookup.kind === 'not_found' &&
      deps.transport.guarantees.idempotentSend &&
      intent.attempt < intent.maxAttempts
    ) {
      const nextAttemptAt = new Date(Date.parse(completedAt) + deps.retryBackoffMs).toISOString();
      await recordSendOutcome(
        deps,
        run,
        fence,
        intent,
        committed.claimToken,
        { state: 'failed', requiresReconciliation: false, nextAttemptAt },
        completedAt,
      );
      return true;
    }
  }

  await recordSendOutcome(
    deps,
    run,
    fence,
    intent,
    committed.claimToken,
    { state: 'unknown', requiresReconciliation: true },
    completedAt,
  );
  return true;
}

/**
 * One evidence step: interpret the accepted answer and publish one attributed update.
 *
 * The specialist runs outside every transaction. The publication transaction then re-reads
 * the run, the accepted evidence and the claim fence, so a specialist that answered after
 * the run closed publishes nothing.
 */
export async function interpretAndPublishStep(
  deps: CoordinationDeps,
  run: CoordinationRun,
  stepKey: string,
  now: string,
): Promise<boolean> {
  const rows = await readEvidence(deps, run.companyId, run.runId);
  const accepted = rows.filter((row) => row.state === 'accepted');
  const conflicting = rows.filter((row) => row.state === 'conflicting');
  if (accepted.length === 0 && conflicting.length === 0) {
    await transitionRun(deps, { companyId: run.companyId, caseId: run.caseId, runId: run.runId }, ['running'], 'waiting', now);
    return false;
  }

  const claimed = await claimStep(deps, run, stepKey);
  if (claimed === null) return false;
  const { task, fence } = claimed;

  if (conflicting.length > 0) {
    const published = await publishResult(
      deps,
      { companyId: run.companyId, caseId: run.caseId, runId: run.runId },
      { outcome: 'needs_review', reason: 'the merchant returned conflicting answers', evidence: null },
      now,
      fence,
    );
    return published !== null;
  }

  const chosen = accepted[0] as OutreachEvidence;
  const interpretation = await deps.evidence.interpret({
    companyId: run.companyId,
    caseId: run.caseId,
    runId: run.runId,
    taskId: task.taskId,
    stepKey: task.stepKey,
    capability: 'evidence.interpret',
    evidenceId: chosen.evidenceId,
    answer: chosen.answer,
    directoryVersion: chosen.source.directoryVersion,
    merchantRef: chosen.source.merchantRef,
    receivedAt: chosen.receivedAt,
    expiresAt: chosen.expiresAt,
  });

  // The publication is fenced by the claim, so it is checked against the clock as it is
  // after the specialist ran, not the timestamp the sweep read before it did. A lease that
  // expired during the interpretation must not publish.
  const publishedAt = deps.clock.now();

  if (interpretation.kind === 'ambiguous') {
    await deps.store.transaction(run.companyId, async (scope) => {
      await lockCase(scope, run.companyId, run.caseId);
      await scope.coordination.evidence.markState({
        companyId: run.companyId,
        evidenceId: chosen.evidenceId,
        state: 'unsupported',
        recordedAt: now,
      });
      await appendCoordinationAudit(deps, scope, {
        companyId: run.companyId,
        caseId: run.caseId,
        runId: run.runId,
        taskId: task.taskId,
        occurredAt: now,
        kind: 'evidence_unsupported',
        actorKind: 'service',
        reason: interpretation.reason,
        detail: { evidenceId: chosen.evidenceId },
      });
    });
    const published = await publishResult(
      deps,
      { companyId: run.companyId, caseId: run.caseId, runId: run.runId },
      { outcome: 'needs_review', reason: interpretation.reason, evidence: chosen },
      publishedAt,
      fence,
    );
    return published !== null;
  }

  const published = await publishResult(
    deps,
    { companyId: run.companyId, caseId: run.caseId, runId: run.runId },
    { outcome: 'answered', reason: 'the merchant answered the approved question', evidence: chosen },
    publishedAt,
    fence,
  );
  return published !== null;
}

/**
 * How an authenticated reply that is not one of the allowed answers is recorded.
 *
 * The body itself never reached this process, so the reason is fixed rather than derived
 * from it, and the operator next step says what a reviewer has to do. Both are safe to
 * store, to show and to report to the provider.
 */
const UNSUPPORTED_REPLY = {
  reason: 'the merchant reply is not one of the allowed answers',
  nextStep: 'an operator must read the original message in the provider mailbox before answering',
} as const;

/**
 * Take one already-authenticated merchant reply.
 *
 * The signature and the merchant identity were verified by the caller. This function
 * matches the reply handle to the intent waiting for it, checks that the reply arrived on
 * the expected provider account and thread from the expected directory principal, that the
 * run and intent are still live, deduplicates the provider event and records the normalized
 * answer with its provenance. A reply that carries the opaque unsupported marker instead is
 * recorded as a durable review item in the same transaction — inbox event, audit and run
 * status — so an authenticated message can never be acknowledged and then forgotten, and
 * nothing downstream can interpret, relay or act on the text. Nothing here opens a second
 * transaction: the inbox event, the evidence or the review, and the next eligible step are
 * one write.
 */
export async function ingestTrustedReply(
  deps: CoordinationDeps,
  callback: TrustedOutreachCallback,
): Promise<ReplyIntakeResult> {
  const now = deps.clock.now();
  const handleDigest = outreachReplyHandleDigest(callback.replyHandle);

  const located = await deps.store.transaction(callback.companyId, (scope) =>
    scope.coordination.deliveries.findByReplyHandleDigest(callback.companyId, handleDigest),
  );
  if (located === null) {
    return { kind: 'unmatched', reason: 'the reply handle does not belong to an open send' };
  }

  return deps.store.transaction(callback.companyId, async (scope) => {
    const caseState = await lockCase(scope, callback.companyId, located.caseId);
    if (caseState === null) return { kind: 'unmatched' as const, reason: 'the reply names no case' };

    const intent = await scope.coordination.deliveries.findById(callback.companyId, located.intentId);
    if (intent === null) return { kind: 'unmatched' as const, reason: 'the reply names no send' };
    const run = await scope.coordination.runs.findById(callback.companyId, intent.runId);
    if (run === null) return { kind: 'unmatched' as const, reason: 'the reply names no run' };

    const inbox = await scope.coordination.evidence.recordInboxEvent({
      companyId: callback.companyId,
      event: {
        companyId: callback.companyId,
        providerAccountRef: callback.providerAccountRef,
        eventId: callback.providerEventId,
        receivedAt: callback.receivedAt,
        payloadDigest: callback.payloadDigest,
        replyHandleDigest: handleDigest,
        merchantPrincipalRef: callback.merchantPrincipalRef,
        threadRef: callback.threadRef,
        state: 'recorded',
        recordedAt: now,
        intentId: intent.intentId,
      },
    });
    if (inbox.kind === 'duplicate') {
      return {
        kind: 'duplicate' as const,
        ...(inbox.event.evidenceId === undefined ? {} : { evidenceId: inbox.event.evidenceId }),
      };
    }

    const quarantine = async (reason: string): Promise<ReplyIntakeResult> => {
      await scope.coordination.evidence.linkInboxEvent({
        companyId: callback.companyId,
        providerAccountRef: callback.providerAccountRef,
        eventId: callback.providerEventId,
        intentId: intent.intentId,
        state: 'quarantined',
      });
      await appendCoordinationAudit(deps, scope, {
        companyId: callback.companyId,
        caseId: run.caseId,
        runId: run.runId,
        taskId: intent.taskId,
        occurredAt: now,
        kind: 'operator_review_opened',
        actorKind: 'service',
        sendKey: intent.sendKey,
        reason,
      });
      await openReviewInScope(deps, scope, run, reason, now);
      return { kind: 'quarantined' as const, reason };
    };

    // A reply is only matched against the account, thread and merchant principal the send
    // was written for. Anything else is a third party, and a third party cannot link an
    // account or record an answer.
    if (callback.providerAccountRef !== intent.providerAccountRef) {
      return quarantine('a reply arrived for an unexpected provider account');
    }
    if (callback.threadRef !== intent.threadRef) {
      return quarantine('a reply arrived on an unexpected conversation');
    }
    if (run.status !== 'running' && run.status !== 'waiting') {
      return quarantine('a reply arrived after the inquiry closed');
    }
    if (intent.state === 'cancelled') {
      return quarantine('a reply arrived for a cancelled send');
    }
    // The deadline is the earlier of the send's own window and the run's. The receipt time
    // is the later of the `at` time the payload claims and the moment this server accepted
    // the bytes, so a backdated event cannot buy itself a window the inquiry never had.
    const deadline = Math.min(Date.parse(intent.expiresAt), Date.parse(run.deadline));
    const receipt = Math.max(Date.parse(callback.receivedAt), Date.parse(callback.serverReceivedAt));
    if (deadline <= receipt) {
      return quarantine('a reply arrived after the reply retention window');
    }

    const entry = await deps.directory.resolve({
      companyId: callback.companyId,
      directoryId: intent.directoryId,
      directoryVersion: intent.directoryVersion,
      merchantRef: intent.merchantRef,
    });
    if (entry === null || entry.merchantPrincipalRef !== callback.merchantPrincipalRef) {
      return quarantine('a reply from an unexpected principal was quarantined');
    }

    // Authenticated, correlated and still live, but the body is not one of the allowed
    // answers. It becomes a durable review item in this same transaction, next to the inbox
    // event deduplicated above, and the answer path is never entered: no interpretation, no
    // publication and no wake-up for a body nobody has read yet.
    const reply = callback.answer;
    if (reply.kind === 'unsupported') {
      await scope.coordination.evidence.linkInboxEvent({
        companyId: callback.companyId,
        providerAccountRef: callback.providerAccountRef,
        eventId: callback.providerEventId,
        intentId: intent.intentId,
        state: 'quarantined',
      });
      await appendCoordinationAudit(deps, scope, {
        companyId: callback.companyId,
        caseId: run.caseId,
        runId: run.runId,
        taskId: intent.taskId,
        occurredAt: now,
        kind: 'evidence_unsupported',
        actorKind: 'service',
        consentDigest: intent.consentDigest,
        sendKey: intent.sendKey,
        reason: UNSUPPORTED_REPLY.reason,
        detail: { disposition: 'review_required', nextStep: UNSUPPORTED_REPLY.nextStep },
      });
      await openReviewInScope(deps, scope, run, UNSUPPORTED_REPLY.reason, now);
      return { kind: 'quarantined' as const, reason: UNSUPPORTED_REPLY.reason };
    }

    const evidenceTask = (await scope.coordination.tasks.listForRun(callback.companyId, run.runId)).find(
      (row) => row.role === 'evidence',
    );
    if (evidenceTask === undefined) {
      return quarantine('the run has no evidence step for this answer');
    }

    const recorded = await scope.coordination.evidence.recordEvidence({
      companyId: callback.companyId,
      evidence: {
        evidenceId: deps.ids.uuid(),
        companyId: callback.companyId,
        caseId: run.caseId,
        runId: run.runId,
        taskId: evidenceTask.taskId,
        intentId: intent.intentId,
        answer: reply.answer,
        source: {
          kind: 'merchant_email',
          providerAccountRef: callback.providerAccountRef,
          providerEventId: callback.providerEventId,
          directoryId: entry.directoryId,
          directoryVersion: entry.directoryVersion,
          merchantRef: entry.merchantRef,
          merchantDisplayName: entry.displayName,
          merchantPrincipalRef: callback.merchantPrincipalRef,
          replyHandleDigest: handleDigest,
          threadRef: callback.threadRef,
        },
        dedupeKey: outreachEventDedupeKey(callback.providerAccountRef, callback.providerEventId),
        receivedAt: callback.receivedAt,
        recordedAt: now,
        expiresAt: intent.expiresAt,
        state: 'accepted',
      },
    });

    await scope.coordination.evidence.linkInboxEvent({
      companyId: callback.companyId,
      providerAccountRef: callback.providerAccountRef,
      eventId: callback.providerEventId,
      intentId: intent.intentId,
      evidenceId: recorded.evidence.evidenceId,
      state: 'attached',
    });
    await appendCoordinationAudit(deps, scope, {
      companyId: callback.companyId,
      caseId: run.caseId,
      runId: run.runId,
      taskId: evidenceTask.taskId,
      occurredAt: now,
      kind:
        recorded.evidence.state === 'pending_acknowledgement'
          ? 'evidence_pending_acknowledgement'
          : recorded.evidence.state === 'conflicting'
            ? 'evidence_conflicting'
            : 'evidence_recorded',
      actorKind: 'service',
      consentDigest: intent.consentDigest,
      sendKey: intent.sendKey,
      reason:
        recorded.evidence.state === 'pending_acknowledgement'
          ? 'the reply arrived before the send acknowledgement and is held'
          : 'the merchant answer was recorded with its provenance',
      detail: {
        evidenceId: recorded.evidence.evidenceId,
        answer: recorded.evidence.answer,
        state: recorded.evidence.state,
      },
    });

    if (recorded.evidence.state === 'conflicting') {
      await openReviewInScope(deps, scope, run, 'the merchant returned conflicting answers', now);
      return { kind: 'recorded' as const, evidenceId: recorded.evidence.evidenceId, state: recorded.evidence.state };
    }
    return {
      kind: 'recorded' as const,
      evidenceId: recorded.evidence.evidenceId,
      state: recorded.evidence.state,
    };
  });
}

/** The scoped dedupe key of one provider event: a digest, not an unbounded concatenation. */
export function outreachEventDedupeKey(providerAccountRef: string, eventId: string): string {
  return `ev.${sha256Hex(`${providerAccountRef}:${eventId}`).slice(0, 60)}`;
}

/** The run state the sweep needs, read once per run. */
interface SweepRun {
  readonly companyId: string;
  readonly caseId: string;
  readonly runId: string;
  readonly status: CoordinationRun['status'];
  readonly deadline: string;
}

/**
 * Follow a looked-up send.
 *
 * The lookup proved the message left, so this path needs no fresh consent, no active
 * automation flag and no claim: it is a fenced compare-and-set against the generation the
 * lookup was made for, followed in the same transaction by accepting the evidence held for
 * that intent, closing the outreach step and moving the run on. A crash after the
 * acknowledgement but before the task or run update is therefore repaired by the next sweep.
 */
async function followRecoveredSend(
  deps: CoordinationDeps,
  run: SweepRun,
  intentId: string,
  leaseGeneration: number,
  providerReceiptRef: string,
  now: string,
): Promise<boolean> {
  return deps.store.transaction(run.companyId, async (scope) => {
    const caseState = await lockCase(scope, run.companyId, run.caseId);
    if (caseState === null) return false;
    const reconciled = await scope.coordination.deliveries.reconcile({
      companyId: run.companyId,
      intentId,
      expectedLeaseGeneration: leaseGeneration,
      state: 'accepted',
      recordedAt: now,
      providerReceiptRef,
    });
    const intent = reconciled.intent;
    if (intent === null) return false;

    await appendCoordinationAudit(deps, scope, {
      companyId: run.companyId,
      caseId: run.caseId,
      runId: run.runId,
      taskId: intent.taskId,
      occurredAt: now,
      kind: 'send_acknowledged',
      actorKind: 'service',
      consentDigest: intent.consentDigest,
      sendKey: intent.sendKey,
      reason: 'the sweep resolved the send by its original key',
    });
    await acceptPendingForIntentInScope(deps, scope, run.companyId, intentId, now);
    await scope.coordination.tasks.completeRecovered({
      companyId: run.companyId,
      runId: run.runId,
      stepKey: 'contact-merchant',
      updatedAt: now,
    });
    await transitionRunInScope(deps, scope, {
      companyId: run.companyId,
      caseId: run.caseId,
      runId: run.runId,
      expected: ['running'],
      status: 'waiting',
      now,
    });
    return true;
  });
}

/**
 * One maintenance pass: expiry, retention, reconciliation, overdue runs and due work.
 *
 * Every write is conditional and every ambiguous send is looked up by its original key, so
 * concurrent sweeps converge on one effect rather than racing to create a second. The
 * reconciliation path deliberately ignores the feature flag and the consent status: the
 * effect it records has already happened, and a deployment that has stopped new work must
 * still be able to say so.
 */
export async function runMaintenance(deps: CoordinationDeps, companyId: string): Promise<MaintenanceReport> {
  const now = deps.clock.now();

  const expiredConsents = await deps.store.transaction(companyId, (scope) =>
    scope.coordination.consents.expire({ companyId, now }),
  );

  // Retention: evidence past its window is deleted in bounded batches, while the
  // publication keeps the attributed answer and the time it was received.
  let purgedEvidence = 0;
  for (let pass = 0; pass < 5; pass += 1) {
    const purged = await deps.store.transaction(companyId, (scope) =>
      scope.coordination.evidence.purgeExpired({ companyId, now, limit: 100 }),
    );
    purgedEvidence += purged;
    if (purged < 100) break;
  }

  const pending = await deps.store.transaction(companyId, (scope) =>
    scope.coordination.evidence.listPending(companyId),
  );
  let acceptedPendingEvidence = 0;
  for (const row of pending) {
    const accepted = await deps.store.transaction(companyId, (scope) =>
      scope.coordination.evidence.acceptPending({ companyId, evidenceId: row.evidenceId, acceptedAt: now }),
    );
    if (accepted !== null && accepted.state === 'accepted') acceptedPendingEvidence += 1;
  }

  const unresolved = await deps.store.transaction(companyId, (scope) =>
    scope.coordination.deliveries.listUnresolved(companyId, now),
  );
  let reconciled = 0;
  for (const intent of unresolved) {
    const run = await deps.store.transaction(companyId, (scope) =>
      scope.coordination.runs.findById(companyId, intent.runId),
    );
    if (run === null) continue;
    const sweepRun: SweepRun = {
      companyId: run.companyId,
      caseId: run.caseId,
      runId: run.runId,
      status: run.status,
      deadline: run.deadline,
    };

    if (!deps.transport.guarantees.lookupSupported) {
      if (intent.acknowledgedAt === undefined) {
        await deps.store.transaction(companyId, (scope) =>
          scope.coordination.deliveries.markReview({
            companyId,
            intentId: intent.intentId,
            recordedAt: now,
            reason: 'unresolved',
          }),
        );
        await openReview(deps, sweepRun, 'an unacknowledged send needs review', now);
      }
      continue;
    }

    let lookup;
    try {
      lookup = await deps.transport.lookup({ companyId, sendKey: intent.sendKey });
    } catch {
      // A lookup that throws proves nothing: the effect stays uncertain and stays in review.
      lookup = { kind: 'unknown' as const };
    }

    if (lookup.kind === 'found') {
      if (await followRecoveredSend(deps, sweepRun, intent.intentId, intent.leaseGeneration, lookup.providerReceiptRef, now)) {
        reconciled += 1;
      }
      continue;
    }

    if (lookup.kind === 'not_found') {
      if (intent.acknowledgedAt !== undefined) continue;
      if (!deps.transport.guarantees.idempotentSend) {
        await openReview(deps, sweepRun, 'the provider cannot deduplicate a retry, so the outcome needs review', now);
        continue;
      }
      if (intent.attempt >= intent.maxAttempts) {
        await deps.store.transaction(companyId, (scope) =>
          scope.coordination.deliveries.markReview({
            companyId,
            intentId: intent.intentId,
            recordedAt: now,
            reason: 'attempts exhausted',
          }),
        );
        await openReview(deps, sweepRun, 'the send was not delivered and its attempts are spent', now);
        continue;
      }
      // A retry needs a fresh gate, a fresh claim and a due not-before time; the sweep only
      // records the proof of absence and the delay, and the next dispatch decides.
      await deps.store.transaction(companyId, (scope) =>
        scope.coordination.deliveries.reconcile({
          companyId,
          intentId: intent.intentId,
          expectedLeaseGeneration: intent.leaseGeneration,
          state: 'review',
          recordedAt: now,
          reason: 'lookup proved no effect; a fresh gate decides whether to retry',
        }),
      );
      await openReview(deps, sweepRun, 'the send was not delivered, so the inquiry waits for a fresh decision', now);
      continue;
    }

    if (intent.state !== 'review' && intent.acknowledgedAt === undefined) {
      await openReview(deps, sweepRun, 'the send outcome could not be resolved', now);
    }
  }

  const overdue = await deps.store.transaction(companyId, (scope) => scope.coordination.runs.listOverdue(companyId, now));
  let overdueRuns = 0;
  for (const run of overdue) {
    const publication = await deps.store.transaction(companyId, (scope) =>
      scope.coordination.publications.findForRun(companyId, run.runId),
    );
    if (publication !== null) {
      await transitionRun(
        deps,
        { companyId, caseId: run.caseId, runId: run.runId },
        ['running', 'waiting'],
        'inconclusive',
        now,
      );
      continue;
    }
    const intent = await deps.store.transaction(companyId, (scope) =>
      scope.coordination.deliveries.findForRun(companyId, run.runId),
    );
    const effectPending = intent !== null && intent.acknowledgedAt === undefined && intent.state !== 'cancelled';
    if (effectPending) {
      await publishResult(
        deps,
        { companyId, caseId: run.caseId, runId: run.runId },
        { outcome: 'needs_review', reason: 'the send was never acknowledged before the deadline', evidence: null },
        now,
      );
    } else {
      await publishResult(
        deps,
        { companyId, caseId: run.caseId, runId: run.runId },
        { outcome: 'inconclusive', reason: 'the merchant did not answer before the deadline', evidence: null },
        now,
      );
    }
    overdueRuns += 1;
  }

  const dispatched = await runAllDueWork(deps, companyId, now);
  return {
    expiredConsents,
    purgedEvidence,
    dispatched,
    reconciled,
    overdueRuns,
    acceptedPendingEvidence,
  };
}

/** Dispatch every due step for one company. */
export async function runAllDueWork(deps: CoordinationDeps, companyId: string, now: string): Promise<number> {
  const due = await deps.store.transaction(companyId, (scope) => scope.coordination.tasks.listDue(companyId, now));
  let dispatched = 0;
  for (const task of due) {
    const run = await deps.store.transaction(companyId, (scope) =>
      scope.coordination.runs.findById(companyId, task.runId),
    );
    if (run === null) continue;
    if (run.status !== 'running' && run.status !== 'waiting') continue;
    const worked =
      task.role === 'outreach'
        ? await dispatchOutreachStep(deps, run, task.stepKey, now)
        : await interpretAndPublishStep(deps, run, task.stepKey, now);
    if (worked) dispatched += 1;
  }
  return dispatched;
}

/**
 * Operator release: cancel the inquiry, or resume it after reconciling the effect.
 *
 * The whole decision happens under the case row's lock, in one transaction: the uncertain
 * intent is read in the same critical section that would move the run, so a release cannot
 * race a send. A claim alone grants no approval, and resuming requires that no send is
 * still unresolved — an uncertain effect is looked up by its key and refused when it cannot
 * be resolved. A resumed run still needs a fresh consent, ownership and policy at dispatch,
 * so release never restarts a send on its own.
 */
export async function releaseByOperator(
  deps: CoordinationDeps,
  input: OperatorReleaseInput,
): Promise<OperatorReleaseResult> {
  const now = input.releasedAt ?? deps.clock.now();

  const decided = await deps.store.transaction(input.companyId, async (scope) => {
    const caseState = await lockCase(scope, input.companyId, input.caseId);
    if (caseState === null) return { kind: 'not_found' as const };

    const run = await scope.coordination.runs.findLatestForCase(input.companyId, input.caseId);
    if (run === null) return { kind: 'not_found' as const };

    const intent = await scope.coordination.deliveries.findForRun(input.companyId, run.runId);
    const uncertain =
      intent !== null &&
      intent.acknowledgedAt === undefined &&
      (intent.state === 'unknown' || intent.state === 'in_flight' || intent.state === 'review' || intent.state === 'prepared' || intent.state === 'failed');

    if (!input.resume) {
      const consent =
        run.grantId === undefined
          ? null
          : await scope.coordination.consents.findById(input.companyId, run.grantId);
      if (consent !== null) {
        await scope.coordination.consents.revoke({
          companyId: input.companyId,
          proposalId: consent.proposalId,
          revokedAt: now,
          reason: 'operator cancelled the inquiry',
        });
      }
      await transitionRunInScope(deps, scope, {
        companyId: input.companyId,
        caseId: input.caseId,
        runId: run.runId,
        expected: ['running', 'waiting', 'needs_review'],
        status: 'cancelled',
        now,
      });
      await appendCoordinationAudit(deps, scope, {
        companyId: input.companyId,
        caseId: input.caseId,
        runId: run.runId,
        occurredAt: now,
        kind: 'operator_review_released',
        actorId: input.operatorId,
        actorKind: 'operator',
        reason: 'the operator cancelled the inquiry; any dispatched message stands and is not recalled',
      });
      return { kind: 'released' as const, runId: run.runId, state: 'cancelled' as const, uncertainIntent: intent };
    }

    if (uncertain) {
      return { kind: 'refused' as const, reason: 'the send outcome is still unknown; reconcile it before resuming', intent };
    }

    const transitioned = await transitionRunInScope(deps, scope, {
      companyId: input.companyId,
      caseId: input.caseId,
      runId: run.runId,
      expected: ['needs_review'],
      status: 'running',
      now,
    });
    if (!transitioned) return { kind: 'refused' as const, reason: 'the run changed while the release was decided' };

    await appendCoordinationAudit(deps, scope, {
      companyId: input.companyId,
      caseId: input.caseId,
      runId: run.runId,
      occurredAt: now,
      kind: 'operator_review_released',
      actorId: input.operatorId,
      actorKind: 'operator',
      reason: 'the operator released the inquiry after reconciliation',
    });
    return { kind: 'released' as const, runId: run.runId, state: 'running' as const, uncertainIntent: intent };
  });

  if (decided.kind === 'not_found') return { kind: 'not_found' };
  if (decided.kind === 'refused') return { kind: 'refused', reason: decided.reason };
  if (decided.state === 'running') return { kind: 'released', runId: decided.runId, state: 'running' };

  // A cancel that leaves an effect possibly in flight is still a cancel: the send was
  // recorded before the operator acted and cannot be recalled. The sweep keeps looking it up.
  return { kind: 'released', runId: decided.runId, state: 'cancelled' };
}
