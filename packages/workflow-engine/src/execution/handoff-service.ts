import { CONTRACT_VERSION, handoffSchema } from '@teekirol/shared-types';
import type { Handoff, ServiceCase, VerificationStatus } from '@teekirol/shared-types';

import { appendAudit } from './audit.js';
import type { ExecutionClock, ExecutionStorePort, IdSource } from './ports.js';
import type {
  CloseHandoffRequest,
  HandoffOutcome,
  HandoffSummaryInput,
  OpenHandoffRequest,
} from './types.js';

export interface HandoffServiceDependencies {
  readonly store: ExecutionStorePort;
  readonly clock: ExecutionClock;
  readonly ids: IdSource;
}

type HandoffVerificationStatus = Handoff['summary']['verificationStatus'];

/** Map the case's verification summary onto the vocabulary the operator sees. */
export function handoffVerificationStatus(status: VerificationStatus): HandoffVerificationStatus {
  switch (status) {
    case 'succeeded':
      return 'verified';
    case 'pending':
      return 'pending';
    case 'failed':
    case 'locked':
      return 'failed';
    case 'expired':
      return 'expired';
    case 'abandoned':
      return 'not_started';
  }
}

/**
 * The handoff interlock.
 *
 * `open` moves ownership to the operator in the same conditional transition that pauses
 * automation, cancels any live dispatch lease, records the handoff and writes the audit
 * trail. From that point `evaluateDispatchGuard` refuses every automated write on the case,
 * and recovery refuses to redispatch a cancelled lease. `close` releases ownership back to
 * automation explicitly, so the operator's last action is never ambiguous.
 *
 * The summary is derived from the case, not from the caller: the verification status and
 * the attempted operations are what the operator needs to see, including an uncertain one.
 */
export class HandoffService {
  private readonly store: ExecutionStorePort;
  private readonly clock: ExecutionClock;
  private readonly ids: IdSource;

  constructor(dependencies: HandoffServiceDependencies) {
    this.store = dependencies.store;
    this.clock = dependencies.clock;
    this.ids = dependencies.ids;
  }

  async open(request: OpenHandoffRequest): Promise<HandoffOutcome> {
    const now = this.clock.now();

    return this.store.transaction<HandoffOutcome>(request.companyId, async (scope) => {
      const current = await scope.cases.findById(request.companyId, request.caseId);
      if (current === null) return { kind: 'not_found', caseId: request.caseId };

      const transition = await scope.ownership.claim({
        companyId: request.companyId,
        caseId: request.caseId,
        expectedClaimVersion: request.expectedClaimVersion,
        ownerId: request.operatorId,
        claimedAt: now,
      });
      if (transition.kind === 'stale') return { kind: 'conflict', currentOwner: transition.currentOwner };
      if (transition.kind === 'forbidden') return { kind: 'forbidden', reason: transition.reason };

      // No new dispatch may start once the operator owns the case. A request that was
      // already issued still records its result: losing it would lose a real write.
      const cancelledOperationIds: string[] = [];
      for (const pending of current.pendingActions) {
        if (pending.status !== 'in_flight') continue;
        await scope.operations.cancelLease({
          companyId: request.companyId,
          operationId: pending.operationId,
          reason: 'operator_handoff',
          cancelledAt: now,
          handoffId: request.handoffId,
        });
        cancelledOperationIds.push(pending.operationId);
      }

      const handoff = handoffSchema.parse({
        contractVersion: CONTRACT_VERSION,
        handoffId: request.handoffId,
        companyId: request.companyId,
        caseId: request.caseId,
        createdAt: now,
        reason: request.reason,
        status: 'accepted',
        requestedBy: request.requestedBy,
        assignedTo: {
          operatorId: request.operatorId,
          ...(request.queueId === undefined ? {} : { queueId: request.queueId }),
        },
        summary: this.summaryFor(current, request.summary, cancelledOperationIds),
        automationPaused: true,
        acceptedAt: now,
      });

      await scope.cases.recordHandoff(handoff);
      await scope.cases.updateStatus(request.companyId, request.caseId, 'handed_off', now);
      const updated = await scope.cases.recordConfirmedStep({
        companyId: request.companyId,
        caseId: request.caseId,
        stepId: `handoff-${handoff.handoffId}`,
        step: 'handoff',
        recordedAt: now,
        ...(cancelledOperationIds.length === 0 ? {} : { operationId: cancelledOperationIds[0] }),
      });
      await appendAudit(scope.audit, this.ids, this.clock, {
        companyId: request.companyId,
        caseId: request.caseId,
        kind: 'handoff_started',
        occurredAt: now,
        ...(request.requestedBy.actorId === undefined ? {} : { actorId: request.requestedBy.actorId }),
        details: {
          handoffId: handoff.handoffId,
          reason: handoff.reason,
          operatorId: request.operatorId,
          automationPaused: true,
          cancelledOperationIds,
          verificationStatus: handoff.summary.verificationStatus,
        },
      });

      return { kind: 'handed_off', handoff, serviceCase: updated, cancelledOperationIds };
    });
  }

  async close(request: CloseHandoffRequest): Promise<HandoffOutcome> {
    const now = this.clock.now();
    const { handoff } = request;

    return this.store.transaction<HandoffOutcome>(handoff.companyId, async (scope) => {
      const current = await scope.cases.findById(handoff.companyId, handoff.caseId);
      if (current === null) return { kind: 'not_found', caseId: handoff.caseId };
      if (current.companyId !== handoff.companyId) {
        return { kind: 'forbidden', reason: 'the handoff belongs to another company' };
      }

      const transition = await scope.ownership.release({
        companyId: handoff.companyId,
        caseId: handoff.caseId,
        expectedClaimVersion: request.expectedClaimVersion,
        releasedAt: now,
      });
      if (transition.kind === 'stale') return { kind: 'conflict', currentOwner: transition.currentOwner };
      if (transition.kind === 'forbidden') return { kind: 'forbidden', reason: transition.reason };

      const closed = handoffSchema.parse({
        ...handoff,
        status: request.outcome ?? 'completed',
        automationPaused: false,
        completedAt: now,
        summary: {
          ...handoff.summary,
          verificationStatus: handoffVerificationStatus(current.verification.status),
        },
        assignedTo: handoff.assignedTo ?? { operatorId: request.operatorId },
      });

      await scope.cases.recordHandoff(closed);
      const updated = await scope.cases.updateStatus(
        handoff.companyId,
        handoff.caseId,
        request.resumeStatus ?? 'open',
        now,
      );
      await appendAudit(scope.audit, this.ids, this.clock, {
        companyId: handoff.companyId,
        caseId: handoff.caseId,
        kind: 'handoff_completed',
        occurredAt: now,
        details: {
          handoffId: closed.handoffId,
          operatorId: request.operatorId,
          status: closed.status,
          resumedStatus: updated.status,
        },
      });

      return { kind: 'returned', handoff: closed, serviceCase: updated };
    });
  }

  private summaryFor(
    serviceCase: ServiceCase,
    requested: HandoffSummaryInput,
    cancelledOperationIds: readonly string[],
  ): Handoff['summary'] {
    const attempted = requested.attemptedOperationIds ?? [
      ...serviceCase.pendingActions.map((pending) => pending.operationId),
      ...cancelledOperationIds,
    ];
    const unique = [...new Set(attempted)].slice(0, 20);
    return {
      request: requested.request,
      verificationStatus: handoffVerificationStatus(serviceCase.verification.status),
      ...(requested.policyDecisionId === undefined
        ? serviceCase.decisions.length === 0
          ? {}
          : { policyDecisionId: serviceCase.decisions[serviceCase.decisions.length - 1]?.decisionId }
        : { policyDecisionId: requested.policyDecisionId }),
      attemptedOperationIds: unique,
      nextStep: requested.nextStep,
    };
  }
}
