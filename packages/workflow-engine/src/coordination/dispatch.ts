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
 *    the evidence held pending that acknowledgement, close the step and move the run — closing
 *    the step from the receipt if the step's own lease was lost while the send was in flight.
 *
 * A claim that already won is treated as possibly in flight: its result is reconciled by
 * the same key, never by a second send. An ambiguous outcome is never read as a failure, and
 * an absence is a statement about a send only when the transport accounts for every send. A
 * refusal the provider wrote down is neither of those: it is a fact with an identity, so it is
 * settled the way a receipt is — once, under the same fences — and its key is never presented
 * to the transport again.
 *
 * Recovery follows the same rule. One settlement, under one case lock, records the receipt — or
 * the refusal — and then advances only what that fact unblocks: a live run waits for its answer,
 * or goes to review when nothing was delivered; a run in review keeps its status while its step
 * and held answer are put in place for the operator's own resume; and a stopped run keeps its
 * fact and changes nothing else.
 */
import {
  OUTREACH_MESSAGE_SUBJECT,
  OUTREACH_PURPOSE,
  OUTREACH_STEP_GRAPH,
  RESUME_REVIEW_CAUSES,
  coordinationReviewCauses,
  deliveryMayHoldReply,
  outreachConsentDigest,
  outreachDestinationDigest,
  reviewCauseFromLegacyReason,
  sha256Hex,
  type CoordinationAuditEvent,
  type CoordinationCaseGateState,
  type CoordinationReviewCause,
  type CoordinationRun,
  type CoordinationScope,
  type CoordinationTask,
  type OutreachConsent,
  type OutreachDelivery,
  type OutreachEvidence,
} from '@teekirol/shared-types';

import type { CoordinationContentVerdict } from './content-guard.js';
import { REPLY_ENVELOPE_BYTES_CEILING } from './content-guard.js';
import type { CoordinationDeps } from './deps.js';
import {
  CLOSED_CASE_STATUSES,
  evaluateOutreachGate,
  evaluateResumeGate,
  type OutreachGateBlockReason,
  type OutreachGateDecision,
  type OutreachResumeGateInput,
} from './gate.js';
import type { TrustedOutreachCallback } from './ports.js';
import { outreachReplyHandleDigest } from './specialists.js';
import {
  ContentDecisionUnavailableError,
  acceptPendingForIntentInScope,
  appendCoordinationAudit,
  failTask,
  lockCase,
  openReviewInScope,
  publishResult,
  publishResultInScope,
  readEvidence,
  releaseTask,
  transitionRun,
  transitionRunInScope,
  type RunTarget,
  type TaskFence,
} from './support.js';
import type {
  CaseReconcileReport,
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
  /** What the audit says this outcome was; the caller knows which refusal it recorded. */
  readonly reason?: string;
  /** Why a review this outcome opens was caused, when the caller knows better than the default. */
  readonly reviewCause?: CoordinationReviewCause;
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

    if (recorded.kind !== 'recorded') {
      // The claim lost its lease: another worker owns the intent and its outcome. Nothing
      // else in this transaction may speak for that send — including the audit, which would
      // otherwise state an acknowledgement no row holds. The recovery path records it once
      // when it settles the effect.
      return false;
    }

    // The cancellation, answer or handoff that may have raced the transport call is answered
    // from the run as it stands now, read inside this transaction's case lock. The receipt is
    // a fact about an effect that already happened, so it is recorded and audited either way.
    const current = await scope.coordination.runs.findById(run.companyId, run.runId);
    // A run that has since been bound to another case is not the run this receipt was written
    // for, so it neither answers for this send nor has work the send can unblock.
    const bound = current !== null && current.caseId === run.caseId;
    const live = bound && (current.status === 'running' || current.status === 'waiting');
    const inReview = bound && current.status === 'needs_review';
    // A run in review is advanced only while it holds no result of its own: a publication
    // already written under that status is the operator's record, not a step to reopen.
    const published = inReview
      ? (await scope.coordination.publications.findForRun(run.companyId, run.runId)) !== null
      : false;
    const advanceable = live || (inReview && !published);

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
      // A known failure and an unknown outcome are not the same fact: one says the message
      // did not leave, the other says nobody knows yet.
      reason:
        outcome.reason ??
        (outcome.state === 'accepted'
          ? 'the transport accepted the send'
          : outcome.state === 'failed'
            ? 'the transport reported a definitive failure: the message did not leave and nothing is left to reconcile'
            : 'the transport reported an unknown outcome'),
      ...(outcome.providerReceiptRef === undefined && live
        ? {}
        : {
            detail: {
              ...(outcome.providerReceiptRef === undefined ? {} : { providerReceiptRef: outcome.providerReceiptRef }),
              ...(live
                ? {}
                : { run: current?.status ?? 'missing', effect: 'recorded; the inquiry is not resumed' }),
            },
          }),
    });

    if (outcome.state === 'accepted') {
      // Only a live run — or a run in review that an operator may still resume — has work this
      // receipt can legitimately unblock. A cancelled, answered or inconclusive run keeps its
      // fact, its audit, and every step, status and consent exactly as they were.
      if (!advanceable) return true;
      await acceptPendingForIntentInScope(deps, scope, run.companyId, intent.intentId, now);
      const completed = await scope.coordination.tasks.complete({ ...fence, updatedAt: now });
      if (completed.kind !== 'recorded') {
        // The send claim and the step claim are separate leases: this receipt won its own and
        // lost the step's. Close the step from the receipt, so a step that consumed its last
        // attempt is not left stranded over a message that demonstrably left.
        await scope.coordination.tasks.completeRecovered({
          companyId: run.companyId,
          runId: run.runId,
          stepKey: CONTACT_STEP_KEY,
          updatedAt: now,
        });
      }
      if (live) {
        await transitionRunInScope(deps, scope, {
          companyId: run.companyId,
          caseId: run.caseId,
          runId: run.runId,
          expected: ['running'],
          status: 'waiting',
          now,
        });
      }
      return true;
    }

    // A cancelled or otherwise terminal run keeps its steps as they are, for every kind of
    // outcome: the failure or the unknown outcome is recorded and audited above, and nothing
    // is spent, rescheduled or reopened behind the status the run already holds.
    if (!advanceable) return true;

    if (outcome.state === 'failed' && outcome.nextAttemptAt !== undefined) {
      await scope.coordination.tasks.fail({ ...fence, updatedAt: now, nextEligibleAt: outcome.nextAttemptAt });
      return true;
    }

    await scope.coordination.tasks.fail({ ...fence, updatedAt: now });
    await openReviewInScope(
      deps,
      scope,
      run,
      outcome.reviewCause ?? coordinationReviewCauses.sendUnsettled,
      outcome.state === 'review' ? 'the send needs review' : 'the send outcome is unknown',
      now,
    );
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
  /** The claim found a refusal the provider wrote down: the key is spent and nothing is sent. */
  | { readonly kind: 'rejected_terminal' }
  | { readonly kind: 'blocked'; readonly decision: Extract<OutreachGateDecision, { kind: 'blocked' }> }
  /**
   * The content guard could not decide the outgoing message.
   *
   * It is the absence of a decision, not a refusal: nothing is written, no key is spent and no
   * review is opened, so the step is released and an eligible restart asks again.
   */
  | { readonly kind: 'content_unavailable'; readonly detail: string }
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

    // The last content boundary before the claim: the exact subject and question the customer
    // consented to, decided inside this transaction, on the recipient, directory release and
    // consent read above. A guard that would change any of those words withholds, and the
    // block is recorded as the consent no longer describing a deliverable message — so the
    // run goes to review and a fresh decision is needed rather than the same message leaving.
    // The attempt number is the delivery attempt this claim would make, so a retry is decided
    // again under the settings in force now instead of replaying an older allow; the send key
    // is the stored one, so a retry is decided for the same key it would leave under.
    const attempt =
      existing === null ? 1 : existing.state === 'prepared' ? existing.attempt : existing.attempt + 1;
    const sendKey = existing?.sendKey ?? `outreach.send-${run.runId}`;
    const content = await deps.contentGuard.guardSendWithin(scope, {
      companyId: run.companyId,
      caseId: run.caseId,
      runId: run.runId,
      sendKey,
      ...(existing === null ? {} : { intentId: existing.intentId }),
      attempt,
      subject: consent.terms.subject,
      question: consent.terms.question,
      templateId: consent.terms.templateId,
      templateVersion: consent.terms.templateVersion,
      questionId: consent.terms.questionId,
      questionVersion: consent.terms.questionVersion,
      channel: consent.terms.channel,
      merchantPrincipalRef: consent.terms.merchantPrincipalRef,
      destinationRef: consent.terms.destinationRef,
      permittedFields: consent.terms.permittedFields,
      consentDigest: consent.consentDigest,
      policyVersion: consent.terms.policyVersion,
      expiresAt: consent.terms.expiresAt,
      now,
    });
    if (content.kind === 'unavailable') {
      // No decision was taken, so nothing is written: no intent, no attempt, no key and no
      // review. The caller gives the claim back, and an eligible restart decides this send
      // again once a guard can answer.
      return { kind: 'content_unavailable' as const, detail: content.detail };
    }
    if (content.kind === 'withhold') {
      // A substantive refusal is a durable decision about these words: the same message must
      // not leave, and the customer has to consent again before another one can. Nothing is
      // written and no key is spent, so the caller records the refusal and fails the step,
      // exactly as it does for a gate refusal whose consent no longer matches.
      return {
        kind: 'blocked' as const,
        decision: {
          kind: 'blocked',
          reason: 'digest_mismatch',
          detail: `the outgoing message was withheld: ${content.code}`,
        },
      };
    }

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
        detail: { decisionId: content.decisionId },
      });
      return { kind: 'claimed' as const, intent: claim.intent, claimToken: claim.claimToken };
    }
    if (claim.kind === 'already_sent') return { kind: 'already_sent' as const, intent: claim.intent };
    if (claim.kind === 'requires_reconciliation') {
      return { kind: 'requires_reconciliation' as const, intent: claim.intent };
    }
    if (claim.kind === 'blocked') {
      // A refusal the provider recorded is not a gate refusal: the send is settled, and the work
      // it unblocks is put in place from the row rather than released for another attempt.
      if (claim.reason === 'rejected_by_provider') return { kind: 'rejected_terminal' as const };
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
  const target: RunTarget = { companyId, caseId: run.caseId, runId: run.runId };

  // A stored receipt is not a new send. The result write and the step completion are two
  // fenced writes with two separate leases, so a receipt can commit while the step completion
  // is fenced: the step is then stranded over a send that demonstrably left. Finish it from
  // the receipt — before claiming the step, before spending an attempt and before the
  // transport is touched — because a step whose attempts are spent is never due work, so
  // nothing else would ever close it.
  const stored = await deps.store.transaction(companyId, (scope) =>
    scope.coordination.deliveries.findForRun(companyId, run.runId),
  );
  if (stored !== null && stored.acknowledgedAt !== undefined) {
    await settleReceipt(deps, target, { kind: 'stored', intentId: stored.intentId }, now);
    return false;
  }
  // A refusal the provider recorded is the same kind of already-known fact: the key can never
  // leave, so no attempt is spent and the transport is not called. What the run still needs —
  // a spent contact step and a person, or nothing at all — is put in place from the row.
  if (stored !== null && stored.state === 'failed' && stored.providerReceiptRef !== undefined) {
    await settleReceipt(deps, target, { kind: 'storedRejection', intentId: stored.intentId }, now);
    return false;
  }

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

  // The acknowledgement may have landed between the read above and this claim. That is still
  // a send that left: close the step from the receipt instead of dispatching it again.
  if (preflight.existing !== null && preflight.existing.acknowledgedAt !== undefined) {
    const settled = await settleReceipt(deps, target, { kind: 'stored', intentId: preflight.existing.intentId }, now);
    if (settled !== 'recorded' && settled !== 'already') await releaseTask(deps, fence, now);
    return false;
  }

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
  if (committed.kind === 'content_unavailable') {
    // The guard could not answer, so there is no decision to hold anyone to and nothing was
    // written: no attempt is spent and no review is opened. Releasing the claim leaves the
    // step eligible, so a restart asks again rather than failing the case on an outage.
    await releaseTask(deps, fence, now);
    return false;
  }
  if (committed.kind === 'blocked') {
    // The acknowledgement can land between the preflight and this commit. That is a send that
    // left, not a refusal: finish the step from the stored receipt instead of opening review.
    if (committed.decision.reason === 'already_acknowledged') {
      const settled = await settleStoredReceipt(deps, target, now);
      if (settled !== 'recorded' && settled !== 'already') await releaseTask(deps, fence, now);
      return false;
    }
    await onGateBlocked(deps, run, fence, committed.decision, now);
    return false;
  }
  if (committed.kind === 'already_sent') {
    // The claim found a stored acknowledgement: the message left, so nothing is sent again.
    const settled = await settleStoredReceipt(deps, target, now);
    if (settled !== 'recorded' && settled !== 'already') await releaseTask(deps, fence, now);
    return false;
  }
  if (committed.kind === 'rejected_terminal') {
    // Another worker settled the refusal between this dispatch's read and its claim. The fact is
    // already recorded, so only the work it unblocks is put in place — no attempt, no transport.
    const settled = await settleStoredRefusal(deps, target, now);
    if (settled !== 'recorded' && settled !== 'already') await releaseTask(deps, fence, now);
    return false;
  }
  if (committed.kind === 'requires_reconciliation') {
    await deps.store.transaction(companyId, async (scope) => {
      await lockCase(scope, companyId, run.caseId);
      await openReviewInScope(
        deps,
        scope,
        run,
        coordinationReviewCauses.sendUnsettled,
        'a previous send outcome is unknown',
        now,
      );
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
    // A provider refusal is definitive: nothing left the building, and when the transport
    // names the refusal it recorded, the row carries that identity — the same settled fact a
    // reconciliation writes, which the claim then refuses outright. A refusal with no recorded
    // identity is only a reason: the row itself stays what it was, but the step is spent and no
    // dispatch presents this key to the transport again. The step fails and a person reviews
    // what happened.
    await recordSendOutcome(
      deps,
      run,
      fence,
      intent,
      committed.claimToken,
      {
        state: 'failed',
        requiresReconciliation: false,
        ...(receipt.providerReceiptRef === undefined ? {} : { providerReceiptRef: receipt.providerReceiptRef }),
        reason:
          receipt.providerReceiptRef === undefined
            ? 'the transport refused the send before any effect: nothing left and the step is spent'
            : 'the provider recorded a refusal: nothing left and its key is spent',
        reviewCause: coordinationReviewCauses.sendRefused,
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
      // An empty ledger is an answer about non-delivery only when the transport accounts for
      // every send. Otherwise a retry could duplicate a message the provider simply has no
      // row for, so the outcome stays unresolved for a person.
      deps.transport.guarantees.absenceIsFinal === true &&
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
 * The ambiguity one run's own record already carries.
 *
 * Both reads are needed: the rows still in storage, and the audit rows that outlive them. A
 * conflict, an unread reply or a quarantined reply keeps saying a person decides, whether or not
 * the evidence behind it survived retention, so release and intake judge it from the same two
 * sources rather than from whichever review row happens to sort last.
 */
interface RecordedAmbiguity {
  readonly conflictingEvidence: boolean;
  readonly unsupportedEvidence: boolean;
  readonly quarantinedFacts: boolean;
}

function recordedAmbiguity(
  evidence: readonly OutreachEvidence[],
  audits: readonly CoordinationAuditEvent[],
): RecordedAmbiguity {
  return {
    conflictingEvidence:
      evidence.some((row) => row.state === 'conflicting') ||
      audits.some((row) => row.kind === 'evidence_conflicting'),
    unsupportedEvidence:
      evidence.some((row) => row.state === 'unsupported') ||
      audits.some((row) => row.kind === 'evidence_unsupported'),
    quarantinedFacts:
      evidence.some((row) => row.state === 'quarantined') ||
      audits.some(
        (row) =>
          row.kind === 'operator_review_opened' &&
          row.detail?.cause === coordinationReviewCauses.replyQuarantined,
      ),
  };
}

/**
 * Whether a run held in review may keep a timely answer, read under the case lock.
 *
 * The durable review cause is the narrow basis, read with the same reader and the same legacy
 * mapping an operator's resume uses, so intake and release can never disagree about which reviews
 * a settled send can clear. Only a send outcome nobody has accounted for is on that list. A
 * cancelled, answered or inconclusive run, a run that already published its result, a closed case
 * and a review opened for a conflict, an unread reply or a quarantine keep the conservative
 * disposition instead: intake then records a quarantine and opens the review a person has to read.
 *
 * The cause is not the only question, because a later review does not erase an earlier one. A run
 * whose record already carries a conflict, an unread reply or a quarantine is refused from those
 * facts, whichever review row sorts last: their timestamps can tie, and the ids that break the tie
 * are random. The send itself must also still be the one this inquiry dispatched and nobody has
 * settled — `deliveryMayHoldReply` — so a refusal, a proved absence or an intent no dispatcher
 * ever claimed answers exactly as it did before.
 */
async function reviewMayHoldReplyInScope(
  scope: CoordinationScope,
  caseState: CoordinationCaseGateState,
  run: CoordinationRun,
  intent: OutreachDelivery,
): Promise<boolean> {
  if (run.status !== 'needs_review') return false;
  if (CLOSED_CASE_STATUSES.has(caseState.status)) return false;
  const held = deliveryMayHoldReply(intent, {
    companyId: run.companyId,
    caseId: run.caseId,
    runId: run.runId,
    ...(run.grantId === undefined ? {} : { grantId: run.grantId }),
  });
  if (!held) return false;
  const publication = await scope.coordination.publications.findForRun(run.companyId, run.runId);
  if (publication !== null) return false;
  const audits = await scope.coordination.audit.listForRun(run.companyId, run.runId);
  const ambiguity = recordedAmbiguity(
    await scope.coordination.evidence.listForRun(run.companyId, run.runId),
    audits,
  );
  if (ambiguity.conflictingEvidence || ambiguity.unsupportedEvidence || ambiguity.quarantinedFacts) {
    return false;
  }
  const cause = reviewCause(audits);
  return cause !== null && RESUME_REVIEW_CAUSES.includes(cause);
}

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
/**
 * The longest authenticated body the reply boundary will hand to a guard.
 *
 * The callback schema already refuses a larger payload; this is the second, independent bound,
 * so a caller that bypasses the route cannot ask the guard to decide an unbounded string.
 */
const REPLY_BODY_CEILING_CODE_UNITS = 4000;

/**
 * Decide the authenticated reply body under the caller's case lock.
 *
 * The body never leaves this call: it is the candidate, and only its verdict survives. A body
 * that is absent or over the ceiling is withheld without a decision, and a guard that throws is
 * `unavailable` rather than an allow — a reply that cannot be checked must not become evidence.
 */
async function guardReplyBody(
  deps: CoordinationDeps,
  scope: CoordinationScope,
  input: {
    readonly caseId: string;
    readonly runId: string;
    readonly intent: OutreachDelivery;
    readonly callback: TrustedOutreachCallback;
    /** The authenticated body and the measured size of the envelope it arrived in. */
    readonly content: { readonly text: string; readonly envelopeBytes: number } | undefined;
    /** The display name of the directory entry the principal was verified against. */
    readonly merchantDisplayName: string;
    readonly now: string;
  },
): Promise<CoordinationContentVerdict> {
  const text = input.content?.text;
  if (text === undefined || text.length === 0) {
    return { kind: 'withhold', code: 'empty_text', detail: 'the reply carried no body to check' };
  }
  if (text.length > REPLY_BODY_CEILING_CODE_UNITS) {
    return { kind: 'withhold', code: 'body_too_large', detail: 'the reply exceeds the ceiling' };
  }
  const envelopeBytes = input.content?.envelopeBytes;
  if (
    envelopeBytes === undefined ||
    !Number.isSafeInteger(envelopeBytes) ||
    envelopeBytes <= 0 ||
    envelopeBytes > REPLY_ENVELOPE_BYTES_CEILING
  ) {
    return {
      kind: 'withhold',
      code: 'envelope_unmeasured',
      detail: 'the reply envelope was not measured within its ceiling',
    };
  }
  try {
    return await deps.contentGuard.guardReplyWithin(scope, {
      companyId: input.callback.companyId,
      caseId: input.caseId,
      runId: input.runId,
      intentId: input.intent.intentId,
      // The inbox key of this provider event: identity only, so a redelivery decides the same
      // candidate and a different body under the same event is a conflict, never a second read.
      eventKey: outreachEventDedupeKey(input.callback.providerAccountRef, input.callback.providerEventId),
      providerAccountRef: input.callback.providerAccountRef,
      merchantPrincipalRef: input.callback.merchantPrincipalRef,
      merchantDisplayName: input.merchantDisplayName,
      threadRef: input.callback.threadRef,
      replyHandleDigest: input.intent.replyHandleDigest,
      consentDigest: input.intent.consentDigest,
      text,
      envelopeBytes,
      receivedAt: input.callback.receivedAt,
      now: input.now,
    });
  } catch {
    return { kind: 'unavailable', detail: 'the guard could not decide the reply' };
  }
}

export async function ingestTrustedReply(
  deps: CoordinationDeps,
  callback: TrustedOutreachCallback,
  /**
   * The authenticated body and the measured size of the envelope it arrived in.
   *
   * Ephemeral: decided under the case lock once the reply is correlated to its send, and
   * dropped here. Neither field is stored, logged or returned.
   */
  content?: { readonly text: string; readonly envelopeBytes: number },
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

    // Set only when this reply is kept for a run held in review; it changes the evidence the store
    // may keep, never the run, the consent or the publication.
    let heldForReceipt = false;

    const intent = await scope.coordination.deliveries.findById(callback.companyId, located.intentId);
    if (intent === null) return { kind: 'unmatched' as const, reason: 'the reply names no send' };
    // The lock was taken on the case the reply handle resolved to before this re-read. The send
    // and its run must still describe that same case, or the reply would be written under a lock
    // that does not cover it.
    if (intent.caseId !== located.caseId) {
      return { kind: 'unmatched' as const, reason: 'the reply names a send that moved to another case' };
    }
    const run = await scope.coordination.runs.findById(callback.companyId, intent.runId);
    if (run === null) return { kind: 'unmatched' as const, reason: 'the reply names no run' };
    if (run.caseId !== located.caseId) {
      return { kind: 'unmatched' as const, reason: 'the reply names a run that moved to another case' };
    }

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
      await openReviewInScope(deps, scope, run, coordinationReviewCauses.replyQuarantined, reason, now);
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
      // A run held in review has stopped work, and a reply for it is quarantined by default. The
      // one exception is the review this answer belongs to: the send that really left and whose
      // outcome nobody has settled yet, under the same send-only causes an operator's resume may
      // release. The answer is then kept — pending the receipt the send never produced — and
      // nothing is reopened: intake never moves the run, interprets the answer or publishes it.
      if (!(await reviewMayHoldReplyInScope(scope, caseState, run, intent))) {
        return quarantine('a reply arrived after the inquiry closed');
      }
      heldForReceipt = true;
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

    // The content boundary of this inquiry: the exact authenticated body, decided under this
    // case row lock, after the account, conversation, principal, status and window were matched
    // and before any evidence row, task or publication exists — including before an unsupported
    // answer is written down, so a refused body is never materialized as a review item either.
    // The body is the candidate and it is dropped here: it is never stored. A refusal is a
    // durable quarantine with this inbox event linked to it and no evidence; an unavailable
    // guard throws, so the transaction rolls back and the delivery stays retryable. A redaction
    // is a refusal too, because a redacted answer would be read as a semantic yes or no that the
    // merchant never wrote.
    const verdict = await guardReplyBody(deps, scope, {
      caseId: run.caseId,
      runId: run.runId,
      intent,
      callback,
      content,
      merchantDisplayName: entry.displayName,
      now,
    });
    if (verdict.kind === 'unavailable') {
      // No decision exists, so nothing may commit. The throw rolls this transaction back: the
      // inbox event and its dedupe key are gone with it, so the provider's redelivery arrives
      // as a first delivery and can be decided again once a guard answers.
      throw new ContentDecisionUnavailableError(verdict.detail);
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
        detail: {
          disposition: 'review_required',
          nextStep: UNSUPPORTED_REPLY.nextStep,
          ...(verdict.decisionId === undefined ? {} : { decisionId: verdict.decisionId }),
        },
      });
      await openReviewInScope(
        deps,
        scope,
        run,
        coordinationReviewCauses.unsupportedReply,
        UNSUPPORTED_REPLY.reason,
        now,
      );
      return { kind: 'quarantined' as const, reason: UNSUPPORTED_REPLY.reason };
    }

    if (verdict.kind === 'withhold') {
      // A decision against these words is durable, and it writes no evidence: the answer the
      // guard refused must not survive as a row, and the fixed copy tells the customer only
      // that a person will follow up. The inbox event is linked to the review it opened.
      return quarantine(`the reply was withheld: ${verdict.code}`);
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
      ...(heldForReceipt ? { allowRunInReview: true } : {}),
    });

    // The store decides the disposition and re-reads the run inside its own transaction, so a run
    // that closed or a result that was published while this reply was being recorded answers for
    // it. A quarantine or an expiry reported back is therefore not an answer: it never becomes an
    // attached event, a timely receipt or work, and it is recorded as the review it is.
    if (recorded.evidence.state === 'quarantined' || recorded.evidence.state === 'expired') {
      return quarantine('the reply could not be kept for this inquiry');
    }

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
        decisionId: verdict.decisionId,
      },
    });

    if (recorded.evidence.state === 'conflicting') {
      await openReviewInScope(
        deps,
        scope,
        run,
        coordinationReviewCauses.evidenceConflict,
        'the merchant returned conflicting answers',
        now,
      );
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

/** A send the provider proved it received, as the reconciliation paths record it. */
/** What a settlement may assert about one send. */
type ReceiptSettlement =
  | {
      /** A receipt the provider named for this send, at the generation it was looked up at. */
      readonly kind: 'receipt';
      readonly intentId: string;
      readonly leaseGeneration: number;
      readonly providerReceiptRef: string;
    }
  | {
      /**
       * A refusal the provider wrote down for this send, at the generation it was looked up at.
       *
       * It is an effect-free fact with an identity: the receipt reference is the provider's own
       * record for the key, its effect count is zero, and the key can never be sent again. It
       * settles the case's effect exactly as a receipt does, but it advances the work the other
       * way: the contact step is spent rather than completed, no held answer becomes an answer,
       * and a live run goes to review because a person has to decide what to do next.
       */
      readonly kind: 'rejection';
      readonly intentId: string;
      readonly leaseGeneration: number;
      readonly providerReceiptRef: string;
    }
  | {
      /**
       * Repair from the run's own stored acknowledgement, without claiming any identity.
       *
       * A row acknowledged before receipt references were stored has no reference to compare,
       * so it can close its own contact step and release the answer held for it — but it is
       * never read as the same fact as a receipt the provider names now.
       */
      readonly kind: 'stored';
      readonly intentId: string;
    }
  | {
      /**
       * Repair from the run's own stored refusal. The provider's fact is already recorded, so
       * only the work it unblocks is put in place — and no key is presented again.
       */
      readonly kind: 'storedRejection';
      readonly intentId: string;
    };

/** What one settlement did: a newly recorded fact, a verified prior one, or nothing. */
type SettlementOutcome = 'recorded' | 'already' | 'fenced';

/** The declared send step. It is the only step a recovered receipt may close. */
const CONTACT_STEP_KEY = OUTREACH_STEP_GRAPH[0].stepKey;

/**
 * Settle one send under the case lock, and advance exactly what that fact unblocks.
 *
 * The intent, the run and the publication are read inside the lock, after any lookup: a
 * cancellation may have raced the provider while the caller was asking, and this settlement
 * must answer for the case as it stands now. The fact itself is a fenced compare-and-set
 * against the generation the lookup was made for; it needs no fresh consent, no active
 * automation flag and no claim, because the effect it describes has already happened — or
 * provably never will.
 *
 * What advances depends on the fact and on the run:
 *
 * - a receipt for a live run accepts the answer held for the intent, closes its contact step
 *   and waits for the answer; a refusal for a live run spends the contact step and opens review,
 *   because nothing left and a person has to decide what the case does next;
 * - a run in review is not resumed. Its step and its released answer are put in place so an
 *   operator's own resume finds them, and its status and authorization are untouched;
 * - a cancelled, answered or inconclusive run keeps its fact and its audit and changes
 *   nothing else: no run status, no step, no consent;
 * - a run that has published a result is finished, so its fact is recorded and nothing about
 *   it is reopened.
 *
 * A fenced write advances nothing, and the fact is audited once, after the write that recorded
 * it, rather than on every sweep.
 */
async function settleReceiptInScope(
  deps: CoordinationDeps,
  scope: CoordinationScope,
  run: RunTarget,
  claim: ReceiptSettlement,
  now: string,
): Promise<SettlementOutcome> {
  const intent = await scope.coordination.deliveries.findById(run.companyId, claim.intentId);
  // The intent must be the one this case and run own, whatever the caller believed.
  if (intent === null || intent.caseId !== run.caseId || intent.runId !== run.runId) return 'fenced';
  const current = await scope.coordination.runs.findById(run.companyId, run.runId);
  if (current === null || current.caseId !== run.caseId) return 'fenced';

  let outcome: SettlementOutcome;
  if (claim.kind === 'receipt') {
    const reconciled = await scope.coordination.deliveries.reconcile({
      companyId: run.companyId,
      caseId: run.caseId,
      runId: run.runId,
      intentId: intent.intentId,
      expectedLeaseGeneration: claim.leaseGeneration,
      state: 'accepted',
      recordedAt: now,
      providerReceiptRef: claim.providerReceiptRef,
    });
    if (reconciled.kind === 'fenced' || reconciled.intent === null) return 'fenced';
    if (reconciled.kind === 'already_recorded') {
      // The stored row already carries this exact receipt: nothing was written, so nothing is
      // acknowledged a second time.
      outcome = 'already';
    } else {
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
        reason: 'the provider receipt was recorded for the send it names',
        ...(current.status === 'running' || current.status === 'waiting'
          ? {}
          : { detail: { run: current.status, effect: 'recorded; the inquiry is not resumed' } }),
      });
      outcome = 'recorded';
    }
  } else if (claim.kind === 'rejection') {
    // A refusal is settled the same way a receipt is — same case, run, key and generation
    // fence, same once-only write, same identity — and it is audited as the failure it is.
    const settled = await scope.coordination.deliveries.reconcile({
      companyId: run.companyId,
      caseId: run.caseId,
      runId: run.runId,
      intentId: intent.intentId,
      expectedLeaseGeneration: claim.leaseGeneration,
      state: 'failed',
      recordedAt: now,
      providerReceiptRef: claim.providerReceiptRef,
      reason: 'the provider refused the send; nothing left and the key cannot be retried',
    });
    if (settled.kind === 'fenced' || settled.intent === null) return 'fenced';
    if (settled.kind === 'already_recorded') {
      outcome = 'already';
    } else {
      await appendCoordinationAudit(deps, scope, {
        companyId: run.companyId,
        caseId: run.caseId,
        runId: run.runId,
        taskId: intent.taskId,
        occurredAt: now,
        kind: 'send_failed',
        actorKind: 'service',
        consentDigest: intent.consentDigest,
        sendKey: intent.sendKey,
        reason: 'the provider refused the send: the message did not leave and its key is spent',
        detail: {
          providerReceiptRef: claim.providerReceiptRef,
          effect: 'none; the refusal is recorded and the key is never sent again',
          ...(current.status === 'running' || current.status === 'waiting'
            ? {}
            : { run: current.status }),
        },
      });
      outcome = 'recorded';
    }
  } else if (claim.kind === 'storedRejection') {
    // Only a stored refusal can be repaired from the row, and only as itself.
    if (intent.state !== 'failed' || intent.providerReceiptRef === undefined) return 'fenced';
    outcome = 'already';
  } else {
    // Only a stored acknowledgement can be repaired, and only as itself.
    if (intent.state !== 'accepted' || intent.acknowledgedAt === undefined) return 'fenced';
    outcome = 'already';
  }

  // A published result is the customer's answer: the fact is recorded, and a finished inquiry
  // is not reopened by a late receipt.
  const publication = await scope.coordination.publications.findForRun(run.companyId, run.runId);
  if (publication !== null) return outcome;

  // Only a live run — or a run in review that an operator may still resume — has work this
  // fact can legitimately advance. A cancelled, answered or inconclusive run keeps its fact,
  // its audit, and every step, status and consent exactly as they were.
  const live = current.status === 'running' || current.status === 'waiting';
  if (!live && current.status !== 'needs_review') return outcome;

  if (claim.kind === 'rejection' || claim.kind === 'storedRejection') {
    // Nothing left the building, so the contact step is spent rather than satisfied and no
    // held answer can be an answer to a question that was never asked. The step is failed from
    // the provider's own record, which also stops any dispatch presenting the key again.
    await scope.coordination.tasks.failRecovered({
      companyId: run.companyId,
      runId: run.runId,
      stepKey: CONTACT_STEP_KEY,
      updatedAt: now,
    });
    if (live) {
      await openReviewInScope(
        deps,
        scope,
        run,
        coordinationReviewCauses.sendRefused,
        'the provider refused the send, so nothing was delivered and the inquiry needs a person',
        now,
      );
    }
    return outcome;
  }

  await acceptPendingForIntentInScope(deps, scope, run.companyId, intent.intentId, now);
  await scope.coordination.tasks.completeRecovered({
    companyId: run.companyId,
    runId: run.runId,
    stepKey: CONTACT_STEP_KEY,
    updatedAt: now,
  });

  if (live) {
    await transitionRunInScope(deps, scope, {
      companyId: run.companyId,
      caseId: run.caseId,
      runId: run.runId,
      expected: ['running'],
      status: 'waiting',
      now,
    });
  }
  return outcome;
}

/** Settle one send in its own transaction, under the case lock. */
async function settleReceipt(
  deps: CoordinationDeps,
  run: RunTarget,
  claim: ReceiptSettlement,
  now: string,
): Promise<SettlementOutcome | 'aborted'> {
  return deps.store.transaction(run.companyId, async (scope) => {
    if ((await lockCase(scope, run.companyId, run.caseId)) === null) return 'aborted';
    return settleReceiptInScope(deps, scope, run, claim, now);
  });
}

/** Repair the work a stored acknowledgement unblocks, reading that receipt under the lock. */
async function settleStoredReceipt(
  deps: CoordinationDeps,
  run: RunTarget,
  now: string,
): Promise<SettlementOutcome | 'aborted'> {
  const stored = await deps.store.transaction(run.companyId, (scope) =>
    scope.coordination.deliveries.findForRun(run.companyId, run.runId),
  );
  if (stored === null || stored.acknowledgedAt === undefined) return 'fenced';
  return settleReceipt(deps, run, { kind: 'stored', intentId: stored.intentId }, now);
}

/** Repair the work a stored refusal unblocks, reading that refusal under the lock. */
async function settleStoredRefusal(
  deps: CoordinationDeps,
  run: RunTarget,
  now: string,
): Promise<SettlementOutcome | 'aborted'> {
  const stored = await deps.store.transaction(run.companyId, (scope) =>
    scope.coordination.deliveries.findForRun(run.companyId, run.runId),
  );
  if (stored === null || stored.state !== 'failed' || stored.providerReceiptRef === undefined) {
    return 'fenced';
  }
  return settleReceipt(deps, run, { kind: 'storedRejection', intentId: stored.intentId }, now);
}

/** What one lookup proved about a send key. */
type SendLookupOutcome =
  | { readonly kind: 'settled'; readonly providerReceiptRef: string }
  | { readonly kind: 'refused'; readonly providerReceiptRef: string }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unresolved' };

/**
 * Ask the provider about one send key, and read the answer conservatively.
 *
 * This is the reconciliation rule the background sweep and the scoped operator action share:
 * a receipt that names the effect settles it, a refusal the provider recorded settles it the
 * other way — nothing left, and the key can never be sent again — an absence is an answer at
 * all only when the transport accounts for every send, and a lookup that throws, is
 * unsupported or answers "unknown" proves nothing. A found answer with no receipt reference is
 * not a receipt: it cannot be compared with anything stored, so it is treated as unresolved.
 * The same rule applies to a refusal: without the provider's reference it is only a reason, so
 * it stays unresolved rather than becoming a settled fact nobody can point at.
 */
async function lookupOutcome(deps: CoordinationDeps, companyId: string, sendKey: string): Promise<SendLookupOutcome> {
  if (!deps.transport.guarantees.lookupSupported) return { kind: 'unresolved' };
  try {
    const lookup = await deps.transport.lookup({ companyId, sendKey });
    if (lookup.kind === 'found') {
      return lookup.providerReceiptRef.trim() === ''
        ? { kind: 'unresolved' }
        : { kind: 'settled', providerReceiptRef: lookup.providerReceiptRef };
    }
    if (lookup.kind === 'rejected') {
      return lookup.providerReceiptRef.trim() === ''
        ? { kind: 'unresolved' }
        : { kind: 'refused', providerReceiptRef: lookup.providerReceiptRef };
    }
    if (lookup.kind === 'not_found') {
      return deps.transport.guarantees.absenceIsFinal === true ? { kind: 'absent' } : { kind: 'unresolved' };
    }
    return { kind: 'unresolved' };
  } catch {
    // A lookup that throws proves nothing: the effect stays uncertain and stays in review.
    return { kind: 'unresolved' };
  }
}

/**
 * Reconcile the outstanding sends of one case, and only those.
 *
 * This is the operation an operator's scoped reconcile action calls: it reads every effect
 * this case never accounted for — whichever run recorded it, including a cancelled or
 * superseded inquiry — asks the provider about each one by its original key, and records the
 * receipts it can prove. It dispatches nothing, expires nothing, purges nothing, touches no
 * other case and never re-enables a consent. The run and the intent are re-read inside the
 * case lock after the lookup, so a cancellation that raced the provider is answered rather
 * than overwritten: a receipt for a run that already stopped settles the fact and changes
 * nothing else, a receipt for a live run finishes the contact step, and a run in review keeps
 * its status while its held answer and contact step are put in place.
 *
 * Returns the number of the case's effects this call newly recorded, so the caller reports
 * what happened instead of reporting the sweep's aggregate. A receipt the row already held is
 * not counted: it settled nothing this call, even when the dependent state was repaired.
 */
export async function reconcileCaseEffects(
  deps: CoordinationDeps,
  companyId: string,
  caseId: string,
): Promise<CaseReconcileReport> {
  // The read runs under the case lock, so it serialises with a dispatch or cancellation of the
  // same case instead of reading beside them. The lookups happen outside the lock, because
  // they call the provider.
  const outstanding = await deps.store.transaction(companyId, async (scope) => {
    if ((await lockCase(scope, companyId, caseId)) === null) return null;
    return scope.coordination.deliveries.listOutstandingForCase(companyId, caseId);
  });
  if (outstanding === null) return { reconciled: 0 };

  let reconciled = 0;
  for (const intent of outstanding) {
    // Only this case's own effect is settled, whatever the read returned.
    if (intent.caseId !== caseId) continue;
    const outcome = await lookupOutcome(deps, companyId, intent.sendKey);
    // Only a proven fact is an effect: a receipt the provider named, or a refusal it recorded.
    // This operation does not dispatch, so a proven absence, an unsupported lookup and an
    // unresolvable one leave the effect as it is.
    if (outcome.kind !== 'settled' && outcome.kind !== 'refused') continue;

    // The clock is read here, after the lookup, so a settlement records the moment it happened
    // rather than the moment the caller started.
    const settled = await settleReceipt(
      deps,
      { companyId, caseId, runId: intent.runId },
      outcome.kind === 'settled'
        ? {
            kind: 'receipt',
            intentId: intent.intentId,
            leaseGeneration: intent.leaseGeneration,
            providerReceiptRef: outcome.providerReceiptRef,
          }
        : {
            kind: 'rejection',
            intentId: intent.intentId,
            leaseGeneration: intent.leaseGeneration,
            providerReceiptRef: outcome.providerReceiptRef,
          },
      deps.clock.now(),
    );
    if (settled === 'recorded') reconciled += 1;
  }
  return { reconciled };
}

/**
 * Whether a timely authenticated answer is durably recorded for one send.
 *
 * The inbox row is the minimal durable disposition: intake writes it in the same transaction
 * as the evidence, and retention keeps it when the evidence row is purged. An `attached` event
 * is a supported answer that passed every correlation and window check at intake, so it still
 * proves the merchant answered after the evidence behind it is gone. A `quarantined` or only
 * `recorded` event is not an answer. The read is an existence probe for one intent, so it is
 * safe to run inside the case lock that decides the publication.
 */
async function hasTimelyReceiptInScope(
  scope: CoordinationScope,
  companyId: string,
  intentId: string,
): Promise<boolean> {
  return scope.coordination.evidence.hasAttachedEvent(companyId, intentId);
}

/**
 * A send whose effect is not demonstrably accounted for, read from the row itself.
 *
 * A settled receipt, a cancelled send and a failure that has nothing left to reconcile are
 * excluded. An `unknown` or `review` row is outstanding because nobody knows yet. An
 * `in_flight` row whose claim lease ran out is outstanding too, even though it does not ask
 * for reconciliation: the message may have left and no lease is left to settle it.
 */
function isOutstandingSend(delivery: OutreachDelivery, now: string): boolean {
  if (delivery.acknowledgedAt !== undefined) return false;
  if (delivery.state === 'accepted' || delivery.state === 'cancelled') return false;
  if (delivery.requiresReconciliation) return true;
  if (delivery.state === 'unknown' || delivery.state === 'review') return true;
  if (delivery.state !== 'in_flight') return false;
  return delivery.claimExpiresAt === undefined || Date.parse(delivery.claimExpiresAt) <= Date.parse(now);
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

  // A split pair of leases can leave a stored receipt whose contact step was never closed:
  // the receipt won its own lease and lost the step's, and if the step spent its last attempt
  // no dispatch will ever see it again. Close those steps from the receipt before claiming any
  // task and before the transport is touched.
  const stranded = await deps.store.transaction(companyId, (scope) =>
    scope.coordination.deliveries.listStrandedContacts(companyId),
  );
  for (const intent of stranded) {
    await settleReceipt(
      deps,
      { companyId, caseId: intent.caseId, runId: intent.runId },
      { kind: 'stored', intentId: intent.intentId },
      now,
    );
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
    // Stamp the attempt before asking the provider, fenced by this company, the generation and the
    // cursor the page was read under, so the page is a fair rotation: a key no lookup can settle
    // moves behind the rows nobody has tried yet instead of holding the head of the queue for ever.
    // Only the sweep's own cursor moves — never the send's attempt time, the state or the
    // not-before time — and a stamp that loses its fence leaves the row to whoever settled it.
    const stamped = await deps.store.transaction(companyId, (scope) =>
      scope.coordination.deliveries.markReconciliationAttempt({
        companyId,
        intentId: intent.intentId,
        expectedLeaseGeneration: intent.leaseGeneration,
        ...(intent.reconciliationAttemptedAt === undefined
          ? {}
          : { expectedReconciliationAttemptedAt: intent.reconciliationAttemptedAt }),
        attemptedAt: now,
      }),
    );
    // The stamp is the sweep's claim on this key. Losing it means another sweep moved the row, or
    // it was settled, claimed or cancelled since the page was read: the answer is theirs, so no
    // lookup is made and nothing is written over it.
    if (!stamped) continue;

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
    const target: RunTarget = { companyId: run.companyId, caseId: run.caseId, runId: run.runId };

    if (!deps.transport.guarantees.lookupSupported) {
      // No lookup is available, so this row's outcome stays unknown and a person decides. The
      // write is taken under the case lock and against the generation this sweep read: a
      // dispatch, a cancellation, a callback or a settlement that moved the row in the
      // meantime answers for it, rather than being overwritten by a stale sweep.
      await deps.store.transaction(companyId, async (scope) => {
        if ((await lockCase(scope, companyId, intent.caseId)) === null) return;
        const current = await scope.coordination.runs.findById(companyId, intent.runId);
        if (current === null || current.caseId !== intent.caseId) return;
        // A cancelled run, a published run or an earlier sweep that already opened review has
        // answered for this row: it is not marked or audited a second time.
        if (current.status !== 'running' && current.status !== 'waiting') return;
        const delivery = await scope.coordination.deliveries.findById(companyId, intent.intentId);
        if (delivery === null) return;
        if (delivery.caseId !== intent.caseId || delivery.runId !== intent.runId) return;
        if (delivery.leaseGeneration !== intent.leaseGeneration) return;
        // A known failure is a settled fact, not an unknown outcome: it asks for no
        // reconciliation and is kept as the definitive record it is. An expired in-flight
        // claim is outstanding all the same, because its message may already have left.
        if (!isOutstandingSend(delivery, now)) return;
        if (delivery.state !== 'review') {
          await scope.coordination.deliveries.markReview({
            companyId,
            intentId: delivery.intentId,
            recordedAt: now,
            reason: 'unresolved',
          });
        }
        await openReviewInScope(
          deps,
          scope,
          sweepRun,
          coordinationReviewCauses.sendUnacknowledged,
          'an unacknowledged send needs review',
          now,
        );
      });
      continue;
    }

    const lookup = await lookupOutcome(deps, companyId, intent.sendKey);

    if (lookup.kind === 'settled') {
      // The run is re-read inside the settlement's case lock, so a cancellation that raced
      // the provider is answered rather than overwritten.
      const settled = await settleReceipt(
        deps,
        target,
        {
          kind: 'receipt',
          intentId: intent.intentId,
          leaseGeneration: intent.leaseGeneration,
          providerReceiptRef: lookup.providerReceiptRef,
        },
        now,
      );
      if (settled === 'recorded') reconciled += 1;
      continue;
    }

    if (lookup.kind === 'refused') {
      // The provider wrote down a refusal for this key: nothing left, nothing will, and the
      // same key can never be sent again. It settles the case's effect exactly as a receipt
      // does, so the case is not held by a message that provably did not leave — and it is
      // never retried, because presenting the key again would only replay the refusal.
      const settled = await settleReceipt(
        deps,
        target,
        {
          kind: 'rejection',
          intentId: intent.intentId,
          leaseGeneration: intent.leaseGeneration,
          providerReceiptRef: lookup.providerReceiptRef,
        },
        now,
      );
      if (settled === 'recorded') reconciled += 1;
      continue;
    }

    if (lookup.kind === 'absent') {
      if (intent.acknowledgedAt !== undefined) continue;
      // The transport accounts for every send and has no row for this key, so the message did
      // not leave. That settles the case's effect — the row stops asking for reconciliation
      // and no longer holds a fresh inquiry — rather than leaving an unresolved blocker.
      const canRetry = deps.transport.guarantees.idempotentSend && intent.attempt < intent.maxAttempts;
      const nextAttemptAt = canRetry
        ? new Date(Date.parse(now) + deps.retryBackoffMs).toISOString()
        : undefined;
      // The settlement is written under the case lock and against the row this lookup was made
      // for, so a send another worker settled while the lookup ran keeps that settlement. Only
      // the record this sweep writes here is reacted to: a settlement it did not make, and a
      // cancelled run, are left exactly as they are.
      await deps.store.transaction(companyId, async (scope) => {
        if ((await lockCase(scope, companyId, intent.caseId)) === null) return;
        const delivery = await scope.coordination.deliveries.findById(companyId, intent.intentId);
        if (delivery === null) return;
        if (delivery.caseId !== intent.caseId || delivery.runId !== intent.runId) return;
        if (delivery.leaseGeneration !== intent.leaseGeneration) return;
        if (!isOutstandingSend(delivery, now)) return;
        const settled = await scope.coordination.deliveries.reconcile({
          companyId,
          caseId: intent.caseId,
          runId: intent.runId,
          intentId: intent.intentId,
          expectedLeaseGeneration: intent.leaseGeneration,
          state: 'failed',
          recordedAt: now,
          ...(nextAttemptAt === undefined ? {} : { nextAttemptAt }),
          reason: canRetry
            ? 'lookup proved the send did not leave; the bounded retry is due later'
            : 'lookup proved the send did not leave and the bounded attempts cannot be retried',
        });
        if (settled.kind !== 'recorded') return;
        // A retry needs a fresh gate, a fresh claim and a due not-before time, so the next
        // dispatch decides. Without that option a person does.
        if (canRetry) return;
        const current = await scope.coordination.runs.findById(companyId, intent.runId);
        if (current === null || current.caseId !== intent.caseId) return;
        if (current.status !== 'running' && current.status !== 'waiting') return;
        await openReviewInScope(
          deps,
          scope,
          sweepRun,
          coordinationReviewCauses.sendAbsent,
          'the send was not delivered and its attempts are spent',
          now,
        );
      });
      continue;
    }

    // The lookup named no outcome. A person decides, but only for a send that is still the
    // one this sweep read: under the case lock the run, the row and its generation are
    // re-read, so a send another worker has just accepted, a cancelled run, and a sweep that
    // already opened this review are each answered by the state they hold, not audited again.
    await deps.store.transaction(companyId, async (scope) => {
      if ((await lockCase(scope, companyId, intent.caseId)) === null) return;
      const current = await scope.coordination.runs.findById(companyId, intent.runId);
      if (current === null || current.caseId !== intent.caseId) return;
      if (current.status !== 'running' && current.status !== 'waiting') return;
      const delivery = await scope.coordination.deliveries.findById(companyId, intent.intentId);
      if (delivery === null) return;
      if (delivery.caseId !== intent.caseId || delivery.runId !== intent.runId) return;
      if (delivery.leaseGeneration !== intent.leaseGeneration) return;
      if (delivery.state === 'review') return;
      if (!isOutstandingSend(delivery, now)) return;
      await openReviewInScope(
        deps,
        scope,
        sweepRun,
        coordinationReviewCauses.sendUnsettled,
        'the send outcome could not be resolved',
        now,
      );
    });
  }

  const overdue = await deps.store.transaction(companyId, (scope) => scope.coordination.runs.listOverdue(companyId, now));
  let overdueRuns = 0;
  for (const run of overdue) {
    const target: RunTarget = { companyId, caseId: run.caseId, runId: run.runId };
    // One critical section per run: the receipt, the durable timely answer and the result are
    // read and written under the case lock, so a callback, a purge or a recovery cannot insert
    // a fact between the read and the write and be reported as silence.
    const decided = await deps.store.transaction(companyId, async (scope) => {
      if ((await lockCase(scope, companyId, run.caseId)) === null) return false;
      const current = await scope.coordination.runs.findById(companyId, run.runId);
      if (current === null || current.caseId !== run.caseId) return false;
      if (current.status !== 'running' && current.status !== 'waiting') return false;

      const publication = await scope.coordination.publications.findForRun(companyId, run.runId);
      if (publication !== null) {
        await transitionRunInScope(deps, scope, {
          ...target,
          expected: ['running', 'waiting'],
          status: 'inconclusive',
          now,
        });
        return true;
      }

      const intent = await scope.coordination.deliveries.findForRun(companyId, run.runId);
      // A refusal the provider recorded is a settled fact, not a pending effect: saying the
      // send "was never acknowledged" would describe a message nobody knows about. The result
      // says what the record says instead.
      if (intent !== null && intent.state === 'failed' && intent.providerReceiptRef !== undefined) {
        await publishResultInScope(
          deps,
          scope,
          target,
          {
            outcome: 'needs_review',
            reason: 'the provider refused the send, so nothing was delivered and the inquiry needs a person',
            evidence: null,
          },
          now,
        );
        return true;
      }
      const effectPending = intent !== null && intent.acknowledgedAt === undefined && intent.state !== 'cancelled';
      if (effectPending) {
        // Only a committed result is an effect: a result the guard withheld, or one an
        // unavailable guard left unpublished, returns null and is not counted.
        const published = await publishResultInScope(
          deps,
          scope,
          target,
          { outcome: 'needs_review', reason: 'the send was never acknowledged before the deadline', evidence: null },
          now,
        );
        return published !== null;
      }
      if (intent !== null && (await hasTimelyReceiptInScope(scope, companyId, intent.intentId))) {
        // A timely authenticated answer is a durable fact, independent of whether its evidence
        // survived retention or was ever interpreted. Reporting a silent merchant here would
        // contradict the record, so the outcome says the answer arrived and needs a person.
        const published = await publishResultInScope(
          deps,
          scope,
          target,
          {
            outcome: 'needs_review',
            reason: 'the merchant answered before the deadline; the answer has not been interpreted',
            evidence: null,
          },
          now,
        );
        return published !== null;
      }
      const published = await publishResultInScope(
        deps,
        scope,
        target,
        { outcome: 'inconclusive', reason: 'the merchant did not answer before the deadline', evidence: null },
        now,
      );
      return published !== null;
    });
    if (decided) overdueRuns += 1;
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
/**
 * What an operator release reads about one case, inside the case lock.
 *
 * The whole record a release decides on: the case summary, the latest run, its grant, its
 * publication, the send that run made, every effect the case never accounted for, the evidence
 * it stored and why its review was opened. Reading it under the lock is what keeps a release
 * from racing a send, a callback or a cancellation.
 */
interface ReleaseFacts {
  readonly caseState: CoordinationCaseGateState;
  readonly run: CoordinationRun;
  readonly consent: OutreachConsent | null;
  readonly publication: boolean;
  readonly delivery: OutreachDelivery | null;
  readonly outstanding: readonly OutreachDelivery[];
  readonly conflictingEvidence: boolean;
  readonly unsupportedEvidence: boolean;
  readonly quarantinedFacts: boolean;
  readonly reviewCause: CoordinationReviewCause | null;
}

async function readReleaseFactsInScope(
  scope: CoordinationScope,
  companyId: string,
  caseId: string,
): Promise<ReleaseFacts | null> {
  const caseState = await lockCase(scope, companyId, caseId);
  if (caseState === null) return null;
  const run = await scope.coordination.runs.findLatestForCase(companyId, caseId);
  if (run === null) return null;

  const consent =
    run.grantId === undefined ? null : await scope.coordination.consents.findById(companyId, run.grantId);
  const publication = await scope.coordination.publications.findForRun(companyId, run.runId);
  const delivery = await scope.coordination.deliveries.findForRun(companyId, run.runId);
  // The case's own effects, not the latest run's: a cancelled or superseded inquiry keeps the
  // message it may have sent, and resuming beside it would re-open work over a message that can
  // still land.
  const outstanding = await scope.coordination.deliveries.listOutstandingForCase(companyId, caseId);
  const evidence = await scope.coordination.evidence.listForRun(companyId, run.runId);
  // The review's cause and the quarantine it may have opened are read from the audit trail, which
  // retention never touches. The stored evidence is not enough: a conflict, an unread reply or a
  // quarantined reply that has since been purged still says a person, not a receipt, decides.
  const audits = await scope.coordination.audit.listForRun(companyId, run.runId);
  const ambiguity = recordedAmbiguity(evidence, audits);
  return {
    caseState,
    run,
    consent,
    publication: publication !== null,
    delivery,
    outstanding,
    conflictingEvidence: ambiguity.conflictingEvidence,
    unsupportedEvidence: ambiguity.unsupportedEvidence,
    quarantinedFacts: ambiguity.quarantinedFacts,
    reviewCause: reviewCause(audits),
  };
}

/**
 * Why the run was put into review, from the row that outlives everything else.
 *
 * The latest review opened for the run decides, because a later review is the one still holding
 * it. A row written after causes existed carries the fixed code in its detail; a row written by
 * the previous schema carries only its sentence, and the two send-only sentences it used are read
 * as the causes they named. Anything else is null, and null refuses: a record that does not say
 * why the review opened is not evidence that a settled send can clear it.
 */
function reviewCause(audits: readonly CoordinationAuditEvent[]): CoordinationReviewCause | null {
  const opened = audits.filter((row) => row.kind === 'operator_review_opened');
  const latest = opened[opened.length - 1];
  if (latest === undefined) return null;
  const recorded = latest.detail?.cause;
  if (typeof recorded === 'string') return recorded as CoordinationReviewCause;
  return reviewCauseFromLegacyReason(latest.reason);
}

/**
 * The external releases and the current authority a resume is decided against.
 *
 * They are read outside every transaction, because they call out of the process, and the
 * decision is then taken again inside the lock against the facts as they stand. The durable half
 * is assembled once here, so the two evaluations read the same case facts and only `now` differs.
 */
async function resumeGateInput(
  deps: CoordinationDeps,
  facts: ReleaseFacts,
  now: string,
  operatorId?: string,
): Promise<OutreachResumeGateInput> {
  const { run } = facts;
  const durable = {
    now,
    request: { companyId: run.companyId, caseId: run.caseId, ...(operatorId === undefined ? {} : { operatorId }) },
    serviceCase: facts.caseState,
    run: { companyId: run.companyId, caseId: run.caseId, status: run.status, deadline: run.deadline },
    effects: {
      outstanding: facts.outstanding.length,
      published: facts.publication,
      conflictingEvidence: facts.conflictingEvidence,
      unsupportedEvidence: facts.unsupportedEvidence,
    },
    delivery: facts.delivery,
    quarantinedFacts: facts.quarantinedFacts,
    reviewCause: facts.reviewCause,
  };

  const consent = facts.consent;
  if (consent === null) {
    // Nothing to resolve, and nothing a grant could authorise: the gate refuses on the grant.
    return {
      ...durable,
      consent: null,
      directoryEntry: null,
      currentDirectoryVersion: null,
      destinationDigest: '',
      policy: await deps.policy.current({ companyId: run.companyId, purpose: OUTREACH_PURPOSE }),
      authority: { kind: 'not_verified', reason: 'no consent was recorded for this case' },
    };
  }

  const [policy, directoryRef, entry, destination, authority] = await Promise.all([
    deps.policy.current({ companyId: run.companyId, purpose: OUTREACH_PURPOSE }),
    deps.directory.current({ companyId: run.companyId, directoryId: consent.terms.directoryId }),
    deps.directory.resolve({
      companyId: run.companyId,
      directoryId: consent.terms.directoryId,
      directoryVersion: consent.terms.directoryVersion,
      merchantRef: consent.terms.merchantRef,
    }),
    deps.directory.destination({
      companyId: run.companyId,
      directoryId: consent.terms.directoryId,
      destinationRef: consent.terms.destinationRef,
    }),
    // The grant's own customer, session binding and verification are re-checked: the operator
    // acts, but the authority a resume needs is the one the customer's consent was bound to.
    deps.authority.current({
      companyId: run.companyId,
      caseId: run.caseId,
      actorId: consent.grantedBy?.actorId ?? '',
      sessionBinding: consent.sessionBinding ?? '',
      verificationId: consent.verificationId ?? '',
      now,
    }),
  ]);

  return {
    ...durable,
    consent,
    directoryEntry: entry,
    currentDirectoryVersion: directoryRef?.version ?? null,
    destinationDigest: destination === null ? '' : outreachDestinationDigest(destination),
    policy,
    authority,
  };
}

/**
 * Cancel one inquiry, or resume it after reconciling the effect.
 *
 * Cancelling is one decision under the case lock: the grant is revoked, the run is stopped and
 * the intent is left where the sweep can keep reconciling it.
 *
 * Resuming re-opens automated work, so it is a gated decision rather than a status write:
 *
 * - the case row's lock is taken and the case's facts are read in the same critical section
 *   that would move the run, so a release cannot race a send, a callback or a cancellation;
 * - the current policy release, directory release, directory entry, destination and the
 *   grant's own authority are resolved outside every transaction, then the whole gate is
 *   evaluated again inside the lock against the facts as they stand;
 * - the case that is released must be the case that was decided on: the same run at the same
 *   revision, the same grant and digest, the same case verification, and the same operator owner
 *   at the same claim version. A case that moved while the releases were resolved is refused
 *   rather than released on facts that describe something else;
 * - resuming requires that the *case* holds no unresolved effect — one left by a cancelled or
 *   superseded run counts exactly as the live run's does — and that the inquiry holds an
 *   acknowledged delivery. A refused or absent send is settled the other way, so its case can be
 *   handed back but not resumed: there is no reply to wait for;
 * - a stored conflict, an unread reply or a quarantined reply holds the review, whether or not
 *   the evidence that recorded it still exists, because the audit row that named it does;
 * - the review must have been opened for a send outcome a receipt can settle. That is the
 *   durable, narrow basis for resumability.
 *
 * The run moves only when all of that holds, and the audit records the operator and the basis.
 * A resumed run is not free to work either: dispatch, the claim predicate and publication all
 * refuse to act while an operator or a handoff owns the case, so the run waits for the handoff —
 * a safe handback. Release never restarts a send on its own: a resumed inquiry still needs a
 * fresh consent, ownership and policy at dispatch.
 */
export async function releaseByOperator(
  deps: CoordinationDeps,
  input: OperatorReleaseInput,
): Promise<OperatorReleaseResult> {
  const now = input.releasedAt ?? deps.clock.now();

  if (!input.resume) {
    const decided = await deps.store.transaction(input.companyId, async (scope) => {
      const facts = await readReleaseFactsInScope(scope, input.companyId, input.caseId);
      if (facts === null) return { kind: 'not_found' as const };
      const { run, consent } = facts;
      // The transition is the eligibility test. An inquiry that already published, answered or
      // was cancelled has nothing left to stop, so nothing is revoked and nothing is audited: a
      // cancellation that did both anyway would say the inquiry was stopped twice.
      const stopped = await transitionRunInScope(deps, scope, {
        companyId: input.companyId,
        caseId: input.caseId,
        runId: run.runId,
        expected: ['running', 'waiting', 'needs_review'],
        status: 'cancelled',
        now,
      });
      if (!stopped) {
        return { kind: 'refused' as const, reason: 'the inquiry is not running, so nothing was cancelled' };
      }
      if (consent !== null) {
        await scope.coordination.consents.revoke({
          companyId: input.companyId,
          proposalId: consent.proposalId,
          revokedAt: now,
          reason: 'operator cancelled the inquiry',
        });
      }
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
      return { kind: 'released' as const, runId: run.runId, state: 'cancelled' as const };
    });
    if (decided.kind === 'not_found') return { kind: 'not_found' };
    if (decided.kind === 'refused') return { kind: 'refused', reason: decided.reason };
    // A cancel that leaves an effect possibly in flight is still a cancel: the send was
    // recorded before the operator acted and cannot be recalled. The sweep keeps looking it up.
    return { kind: 'released', runId: decided.runId, state: 'cancelled' };
  }

  // 1. The durable facts, under the case lock.
  const first = await deps.store.transaction(input.companyId, (scope) =>
    readReleaseFactsInScope(scope, input.companyId, input.caseId),
  );
  if (first === null) return { kind: 'not_found' };

  // 2. The external releases and the current authority, outside every transaction.
  const resolved = await resumeGateInput(deps, first, now, input.operatorId);
  const decision = evaluateResumeGate(resolved);
  if (decision.kind === 'blocked') {
    return { kind: 'refused', reason: `${decision.reason}: ${decision.detail}` };
  }

  // 3. The same decision again, inside the lock, against the facts as they stand now — then the
  //    transition it authorizes. A callback, a settlement or a cancellation that landed while
  //    the external releases were resolved is answered here rather than overwritten.
  const committed = await deps.store.transaction(input.companyId, async (scope) => {
    const facts = await readReleaseFactsInScope(scope, input.companyId, input.caseId);
    if (facts === null) return { kind: 'not_found' as const };
    // The time is read here, now that the case row is locked: the releases were resolved before
    // it, and a grant, deadline or verification that expired while they were resolved must not
    // pass on the timestamp this decision started with.
    const decidedAt = deps.clock.now();
    const drifted = releaseDrift(first, facts);
    if (drifted !== null) return { kind: 'refused' as const, reason: drifted };
    const recheck = evaluateResumeGate({ ...resolved, ...factsInput(facts), now: decidedAt });
    if (recheck.kind === 'blocked') {
      return { kind: 'refused' as const, reason: `${recheck.reason}: ${recheck.detail}` };
    }
    const moved = await transitionRunInScope(deps, scope, {
      companyId: input.companyId,
      caseId: input.caseId,
      runId: facts.run.runId,
      expected: ['needs_review'],
      status: 'running',
      now: decidedAt,
    });
    if (!moved) return { kind: 'refused' as const, reason: 'the run changed while the release was decided' };

    await appendCoordinationAudit(deps, scope, {
      companyId: input.companyId,
      caseId: input.caseId,
      runId: facts.run.runId,
      occurredAt: decidedAt,
      kind: 'operator_review_released',
      actorId: input.operatorId,
      actorKind: 'operator',
      ...(facts.consent === null ? {} : { consentDigest: facts.consent.consentDigest }),
      reason: 'the operator released the inquiry: every gate holds and the case holds no unresolved effect',
      detail: { basis: facts.reviewCause ?? 'unrecorded', controlledBy: 'operator' },
    });
    return { kind: 'released' as const, runId: facts.run.runId };
  });

  if (committed.kind === 'not_found') return { kind: 'not_found' };
  if (committed.kind === 'refused') return { kind: 'refused', reason: committed.reason };
  return { kind: 'released', runId: committed.runId, state: 'running' };
}

/**
 * Whether an operator may resume this case's held inquiry, as one line, or nothing at all.
 *
 * This is the console's read-only preview, and it takes exactly the decision the transition
 * takes: the same facts under the same case lock, the same external releases resolved outside it,
 * and the same gate. It names no actor — who may act on the case is the caller's question, already
 * answered before it asks — and it writes nothing, dispatches nothing and moves no run, so a
 * preview can never be what resumes work.
 */
export async function resumeBlocker(
  deps: CoordinationDeps,
  input: { readonly companyId: string; readonly caseId: string },
): Promise<string | null> {
  const facts = await deps.store.transaction(input.companyId, (scope) =>
    readReleaseFactsInScope(scope, input.companyId, input.caseId),
  );
  if (facts === null) return 'not_found: no inquiry is recorded for this case';
  const decision = evaluateResumeGate(await resumeGateInput(deps, facts, deps.clock.now()));
  return decision.kind === 'blocked' ? `${decision.reason}: ${decision.detail}` : null;
}

/**
 * The equality fence between the facts a resume was decided on and the facts it commits on.
 *
 * The external releases — the policy, the directory release, the entry, the destination and the
 * grant's own authority — were resolved for one run and one grant, and the decision was taken on
 * that snapshot. If the case moved to another run, or the run to another revision, another grant,
 * another digest or another verification, those values describe terms a resume would no longer
 * re-open. A case that changed owners is the same kind of drift: the operator who asked is not the
 * one it would be released for.
 */
function releaseDrift(before: ReleaseFacts, after: ReleaseFacts): string | null {
  if (after.run.runId !== before.run.runId) return 'the inquiry changed while the release was decided';
  if (after.run.revision !== before.run.revision) return 'the inquiry moved while the release was decided';
  if ((after.consent?.grantId ?? null) !== (before.consent?.grantId ?? null)) {
    return 'the approval changed while the release was decided';
  }
  if ((after.consent?.consentDigest ?? null) !== (before.consent?.consentDigest ?? null)) {
    return 'the approved terms changed while the release was decided';
  }
  if (after.caseState.verificationId !== before.caseState.verificationId) {
    return 'the case verification changed while the release was decided';
  }
  if (
    after.caseState.ownerKind !== before.caseState.ownerKind ||
    (after.caseState.ownerId ?? null) !== (before.caseState.ownerId ?? null) ||
    (after.caseState.claimVersion ?? null) !== (before.caseState.claimVersion ?? null)
  ) {
    return 'the case ownership changed while the release was decided';
  }
  return null;
}

/** The durable half of the gate input, re-read inside the decision transaction. */
function factsInput(
  facts: ReleaseFacts,
): Pick<
  OutreachResumeGateInput,
  'consent' | 'serviceCase' | 'run' | 'effects' | 'delivery' | 'quarantinedFacts' | 'reviewCause'
> {
  return {
    consent: facts.consent,
    serviceCase: facts.caseState,
    run: {
      companyId: facts.run.companyId,
      caseId: facts.run.caseId,
      status: facts.run.status,
      deadline: facts.run.deadline,
    },
    effects: {
      outstanding: facts.outstanding.length,
      published: facts.publication,
      conflictingEvidence: facts.conflictingEvidence,
      unsupportedEvidence: facts.unsupportedEvidence,
    },
    delivery: facts.delivery,
    quarantinedFacts: facts.quarantinedFacts,
    reviewCause: facts.reviewCause,
  };
}
