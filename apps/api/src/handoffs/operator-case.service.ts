import {
  CONTRACT_VERSION,
  auditEventSchema,
  isUnknownOutcome,
  type Approval,
  type AuditEvent,
  type CaseOwner,
  type CaseSnapshot,
  type CaseStatus,
  type Operation,
} from '@teekirol/shared-types';

import {
  buildApprovalView,
  buildCaseDetail,
  buildHandoffView,
  buildOperationView,
  type ApprovalView,
  type CaseDetailView,
  type HandoffView,
  type OperationView,
  type OperatorCapabilities,
} from './domain/detail.js';
import {
  isOperatorActor,
  operatorHasPermission,
  principalIsCompanyScoped,
  type OperatorPrincipal,
} from './domain/operator.js';
import type {
  CoordinationOperatorPort,
  OperatorApprovalPort,
  OperatorAuditPort,
  OperatorCaseStore,
  OperatorOwnershipPort,
  OperatorRuntime,
  OperationReviewPort,
} from './domain/ports.js';
import type { CoordinationOperatorView, CoordinationReconciledView } from '../coordination/ports.js';
import {
  buildQueueView,
  normalizeQueueLimit,
  type CaseQueueQuery,
  type CaseQueueView,
} from './domain/queue.js';
import { dispatchedOperationIds, evaluateReleaseInterlock } from './domain/release.js';
import { systemRuntime } from './domain/runtime.js';
import {
  blocked,
  conflict,
  errorDetail,
  fail,
  forbidden,
  notFound,
  ok,
  type OperatorFailure,
  type OperatorResult,
} from './domain/results.js';

export interface OperatorCaseServicePorts {
  readonly caseStore: OperatorCaseStore;
  readonly ownership: OperatorOwnershipPort;
  readonly approvals: OperatorApprovalPort;
  readonly operations: OperationReviewPort;
  readonly audit: OperatorAuditPort;
  /** Absent on a deployment without the team flow: the detail carries no coordination. */
  readonly coordination?: CoordinationOperatorPort;
}

/** Cases an operator queue shows unless a status filter asks for more. */
const DEFAULT_QUEUE_STATUSES: readonly CaseStatus[] = [
  'open',
  'awaiting_customer',
  'awaiting_operator',
  'awaiting_approval',
  'awaiting_backend',
  'handed_off',
];

export interface ClaimCaseCommand {
  /** The claim version the operator saw when opening the case. */
  readonly expectedClaimVersion: number;
}

export interface ReleaseCaseCommand {
  readonly expectedClaimVersion: number;
  readonly note?: string;
}

export interface DecideApprovalCommand {
  readonly decision: 'approved' | 'rejected';
  /** The digest the operator reviewed on screen; a mismatch means the form is stale. */
  readonly parametersDigest: string;
  readonly note?: string;
}

export interface ManualOutcomeCommand {
  readonly outcome: 'confirmed' | 'not_applied';
  readonly externalReference?: string;
  readonly note: string;
}

/** Ownership state after a claim or release, reported without re-reading the case. */
export interface CaseOwnershipState {
  readonly caseId: string;
  readonly companyId: string;
  readonly owner: CaseOwner;
  readonly claimVersion: number;
  readonly handoff: HandoffView | null;
  readonly automatedWritesPaused: boolean;
  /** True while an operator owns the case: E must not dispatch a new write. */
  readonly newDispatchBlocked: boolean;
  /** Operations already sent to a backend, left untouched by the claim or release. */
  readonly preservedDispatchIds: readonly string[];
  readonly changedAt: string;
}

/**
 * The operator console's use cases: queue, detail, ownership, approvals and review of an
 * uncertain operation.
 *
 * The service is framework-free and talks only to injected ports, so it runs against
 * fakes until B, D and E land. It never dispatches a write: taking a case pauses
 * automation and returns ownership explicitly, and an approval decision is handed to D
 * without releasing a payment instruction.
 */
export class OperatorCaseService {
  private readonly caseStore: OperatorCaseStore;
  private readonly ownership: OperatorOwnershipPort;
  private readonly approvals: OperatorApprovalPort;
  private readonly operations: OperationReviewPort;
  private readonly audit: OperatorAuditPort;
  private readonly coordination: CoordinationOperatorPort | null;
  private readonly runtime: OperatorRuntime;

  constructor(ports: OperatorCaseServicePorts, runtime: OperatorRuntime = systemRuntime) {
    this.caseStore = ports.caseStore;
    this.ownership = ports.ownership;
    this.approvals = ports.approvals;
    this.operations = ports.operations;
    this.audit = ports.audit;
    this.coordination = ports.coordination ?? null;
    this.runtime = runtime;
  }

  async listQueue(principal: OperatorPrincipal, query: CaseQueueQuery): Promise<OperatorResult<CaseQueueView>> {
    return this.run(async () => {
      const failure = this.principalFailure(principal);
      if (failure !== null) return fail(failure);

      const sources = await this.caseStore.listQueue({
        companyId: principal.companyId,
        statuses: query.statuses ?? DEFAULT_QUEUE_STATUSES,
        ...(query.workflow === undefined ? {} : { workflow: query.workflow }),
        limit: normalizeQueueLimit(query.limit),
      });
      const scoped = sources.filter((source) => source.case.companyId === principal.companyId);

      return ok(
        buildQueueView({
          companyId: principal.companyId,
          generatedAt: this.runtime.now(),
          sources: scoped,
          query,
          operatorId: principal.actor.actorId,
        }),
      );
    });
  }

  async getCase(principal: OperatorPrincipal, caseId: string): Promise<OperatorResult<CaseDetailView>> {
    return this.run(async () => {
      const snapshot = await this.loadSnapshot(principal, caseId);
      if (!snapshot.ok) return snapshot;
      if (!operatorHasPermission(principal, caseId, 'read')) {
        return forbidden('You do not have access to this case.');
      }
      const approvals = await this.caseStore.listApprovals(principal.companyId, caseId);
      const audit = await this.caseStore.listAudit(principal.companyId, caseId);
      const coordination = await this.readCoordination(principal, snapshot.value, caseId);
      const coordinationReleaseBlocker = await this.readReleaseBlocker(caseId);
      return ok(
        buildCaseDetail({
          snapshot: snapshot.value,
          approvals: approvals.filter((approval) => approval.companyId === principal.companyId),
          audit: audit.filter((event) => event.companyId === principal.companyId),
          operatorId: principal.actor.actorId,
          capabilities: this.capabilities(principal, snapshot.value, coordinationReleaseBlocker),
          now: this.runtime.now(),
          coordination,
          coordinationReleaseBlocker,
        }),
      );
    });
  }

  async claimCase(
    principal: OperatorPrincipal,
    caseId: string,
    command: ClaimCaseCommand,
  ): Promise<OperatorResult<CaseOwnershipState>> {
    return this.run(async () => {
      const snapshot = await this.loadSnapshot(principal, caseId);
      if (!snapshot.ok) return snapshot;
      if (!operatorHasPermission(principal, caseId, 'write')) {
        return forbidden('You do not have permission to take ownership of this case.');
      }

      const now = this.runtime.now();
      const serviceCase = snapshot.value.case;
      const owner = serviceCase.owner;
      const handoff = snapshot.value.handoff ?? null;
      const operatorId = principal.actor.actorId;

      if (serviceCase.status === 'resolved' || serviceCase.status === 'closed') {
        return blocked(
          'case_not_awaiting_operator',
          'This case is already resolved.',
          'A resolved case has nothing to take over; start a new case for a new request.',
          owner,
        );
      }

      if (owner.kind === 'operator' && owner.ownerId === operatorId) {
        return ok(
          this.ownershipState(
            serviceCase.caseId,
            serviceCase.companyId,
            owner,
            handoff,
            snapshot.value.operations,
            now,
          ),
        );
      }
      if (owner.kind === 'operator' && owner.ownerId !== undefined) {
        return blocked(
          'already_owned_by_operator',
          'Another operator owns this case.',
          `The case is owned by operator ${owner.ownerId} at claim version ${owner.claimVersion}.`,
          owner,
        );
      }
      if (command.expectedClaimVersion !== owner.claimVersion) {
        return fail({
          code: 'stale_claim',
          message: 'The case changed since you opened it. Reload before taking ownership.',
          detail: `Expected claim version ${command.expectedClaimVersion}; the case is at ${owner.claimVersion}.`,
          currentOwner: owner,
        });
      }

      const result = await this.ownership.claim({
        companyId: principal.companyId,
        caseId,
        expectedClaimVersion: owner.claimVersion,
        operatorId,
        claimedAt: now,
        ...(handoff !== null && handoff.status === 'requested' ? { handoffId: handoff.handoffId } : {}),
      });

      if (result.kind === 'stale') {
        return fail({
          code: 'stale_claim',
          message: 'Another operator took this case first.',
          detail: `The case is now at claim version ${result.owner.claimVersion}.`,
          currentOwner: result.owner,
        });
      }
      if (result.kind === 'blocked') {
        return blocked(
          result.reason,
          'The case cannot be taken right now.',
          result.detail,
          owner,
        );
      }

      await this.recordAudit({
        companyId: principal.companyId,
        caseId,
        kind: 'handoff_started',
        actorId: operatorId,
        details: {
          operatorId,
          claimVersion: result.owner.claimVersion,
          expectedClaimVersion: owner.claimVersion,
          handoffId: result.handoff?.handoffId ?? null,
        },
      });

      return ok(
        this.ownershipState(
          caseId,
          principal.companyId,
          result.owner,
          result.handoff,
          snapshot.value.operations,
          now,
        ),
      );
    });
  }

  async releaseCase(
    principal: OperatorPrincipal,
    caseId: string,
    command: ReleaseCaseCommand,
  ): Promise<OperatorResult<CaseOwnershipState>> {
    return this.run(async () => {
      const snapshot = await this.loadSnapshot(principal, caseId);
      if (!snapshot.ok) return snapshot;
      if (!operatorHasPermission(principal, caseId, 'write')) {
        return forbidden('You do not have permission to return this case to automation.');
      }

      const serviceCase = snapshot.value.case;
      const operatorId = principal.actor.actorId;
      const coordinationReleaseBlocker = await this.readReleaseBlocker(caseId);
      const interlock = evaluateReleaseInterlock({
        owner: serviceCase.owner,
        handoff: snapshot.value.handoff ?? null,
        operations: snapshot.value.operations,
        operatorId,
        coordinationReleaseBlocker,
      });
      if (!interlock.allowed) {
        return blocked(
          interlock.reason ?? 'not_case_owner',
          'The case cannot be returned to automation yet.',
          interlock.detail ?? 'The case is not ready to be released.',
          serviceCase.owner,
        );
      }
      if (command.expectedClaimVersion !== serviceCase.owner.claimVersion) {
        return fail({
          code: 'stale_claim',
          message: 'The case changed since you opened it. Reload before returning it.',
          detail: `Expected claim version ${command.expectedClaimVersion}; the case is at ${serviceCase.owner.claimVersion}.`,
          currentOwner: serviceCase.owner,
        });
      }

      const now = this.runtime.now();
      const handoff = snapshot.value.handoff ?? null;
      const result = await this.ownership.release({
        companyId: principal.companyId,
        caseId,
        expectedClaimVersion: serviceCase.owner.claimVersion,
        operatorId,
        releasedAt: now,
        ...(handoff !== null && (handoff.status === 'accepted' || handoff.status === 'in_progress')
          ? { handoffId: handoff.handoffId }
          : {}),
      });

      if (result.kind === 'stale') {
        return fail({
          code: 'stale_claim',
          message: 'The case changed while you were returning it. Reload and check the owner.',
          detail: `The case is now at claim version ${result.owner.claimVersion}.`,
          currentOwner: result.owner,
        });
      }
      if (result.kind === 'blocked') {
        return blocked(
          result.reason,
          'The case could not be returned to automation.',
          result.detail,
          serviceCase.owner,
        );
      }

      await this.recordAudit({
        companyId: principal.companyId,
        caseId,
        kind: 'handoff_completed',
        actorId: operatorId,
        details: {
          operatorId,
          claimVersion: result.owner.claimVersion,
          note: command.note ?? null,
          handoffId: result.handoff?.handoffId ?? null,
        },
      });

      return ok(
        this.ownershipState(
          caseId,
          principal.companyId,
          result.owner,
          result.handoff,
          snapshot.value.operations,
          now,
        ),
      );
    });
  }

  async decideApproval(
    principal: OperatorPrincipal,
    caseId: string,
    approvalId: string,
    command: DecideApprovalCommand,
  ): Promise<OperatorResult<ApprovalView>> {
    return this.run(async () => {
      const snapshot = await this.loadSnapshot(principal, caseId);
      if (!snapshot.ok) return snapshot;
      if (!operatorHasPermission(principal, caseId, 'approve')) {
        return forbidden('You do not have permission to approve actions on this case.');
      }

      const approvals = await this.approvals.listForCase(principal.companyId, caseId);
      const approval = approvals.find((candidate) => candidate.approvalId === approvalId);
      if (approval === undefined || approval.companyId !== principal.companyId || approval.caseId !== caseId) {
        return notFound('Approval not found.');
      }

      const proposal = snapshot.value.proposal;
      if (proposal === undefined) {
        return conflict('No action proposal is recorded for this case.', 'An approval needs the proposal it authorises.');
      }
      if (approval.proposalId !== proposal.proposalId || approval.parametersDigest !== proposal.parametersDigest) {
        return conflict(
          'This approval is bound to different parameters.',
          `The approval covers ${approval.parametersDigest}; the current proposal is ${proposal.parametersDigest}. Nothing was approved.`,
        );
      }
      if (command.parametersDigest !== approval.parametersDigest) {
        return conflict(
          'The parameters changed since you opened this approval.',
          `You reviewed ${command.parametersDigest}; the approval is bound to ${approval.parametersDigest}.`,
        );
      }
      if (approval.status !== 'pending') {
        return conflict(`This approval is already ${approval.status}.`, 'Only a pending approval can be decided.');
      }

      const decidedAt = this.runtime.now();
      const result = await this.approvals.decide({
        companyId: principal.companyId,
        caseId,
        approvalId,
        proposalId: proposal.proposalId,
        parametersDigest: proposal.parametersDigest,
        actor: principal.actor,
        decision: command.decision,
        ...(command.note === undefined ? {} : { note: command.note }),
        decidedAt,
      });

      switch (result.kind) {
        case 'not_found':
          return notFound('Approval not found.');
        case 'stale':
          return conflict(
            'The approval no longer matches the current parameters.',
            result.detail,
          );
        case 'not_authorized':
          return forbidden('You are not authorised to decide this approval.', result.detail);
        case 'conflict':
          return conflict('The approval could not be decided.', result.detail);
        case 'recorded': {
          if (result.approval.companyId !== principal.companyId || result.approval.caseId !== caseId) {
            return conflict(
              'The recorded approval is outside this company.',
              'The approval record was refused, so nothing was authorised.',
            );
          }
          await this.recordAudit({
            companyId: principal.companyId,
            caseId,
            kind: 'approval_decided',
            actorId: principal.actor.actorId,
            details: {
              approvalId,
              decision: command.decision,
              parametersDigest: result.approval.parametersDigest,
              approvalStatus: result.approval.status,
            },
          });
          return ok(buildApprovalView(result.approval, snapshot.value));
        }
      }
    });
  }

  async reconcileOperation(
    principal: OperatorPrincipal,
    caseId: string,
    operationId: string,
  ): Promise<OperatorResult<OperationView>> {
    return this.run(async () => {
      const snapshot = await this.loadSnapshot(principal, caseId);
      if (!snapshot.ok) return snapshot;
      if (!operatorHasPermission(principal, caseId, 'write')) {
        return forbidden('You do not have permission to review operations on this case.');
      }
      const operation = snapshot.value.operations.find((candidate) => candidate.operationId === operationId);
      if (operation === undefined) return notFound('Operation not found.');
      if (!isUnknownOutcome(operation)) {
        return conflict(
          'Only an operation with an unknown outcome needs reconciliation.',
          `The operation is ${operation.status} (${operation.statusDetail}).`,
        );
      }

      const result = await this.operations.requestReconciliation({
        companyId: principal.companyId,
        caseId,
        operationId,
        actorId: principal.actor.actorId,
        requestedAt: this.runtime.now(),
      });

      return this.applyOperationReview(principal, caseId, result, 'operation_reconciled');
    });
  }

  async recordManualOutcome(
    principal: OperatorPrincipal,
    caseId: string,
    operationId: string,
    command: ManualOutcomeCommand,
  ): Promise<OperatorResult<OperationView>> {
    return this.run(async () => {
      const snapshot = await this.loadSnapshot(principal, caseId);
      if (!snapshot.ok) return snapshot;
      if (!operatorHasPermission(principal, caseId, 'write')) {
        return forbidden('You do not have permission to review operations on this case.');
      }
      const operation = snapshot.value.operations.find((candidate) => candidate.operationId === operationId);
      if (operation === undefined) return notFound('Operation not found.');
      if (!isUnknownOutcome(operation)) {
        return conflict(
          'Only an operation with an unknown outcome can be closed by review.',
          `The operation is ${operation.status} (${operation.statusDetail}).`,
        );
      }
      if (command.note.trim().length === 0 || command.note.length > 500) {
        return fail({
          code: 'invalid_request',
          message: 'Record what you checked before closing the operation.',
          detail: 'The review note must be between 1 and 500 characters.',
        });
      }
      if (command.outcome === 'confirmed' && (command.externalReference ?? '').trim().length === 0) {
        return fail({
          code: 'invalid_request',
          message: 'A confirmed outcome needs the backend reference.',
          detail: 'Check the backend record and enter the reference it returns.',
        });
      }

      const result = await this.operations.recordManualOutcome({
        companyId: principal.companyId,
        caseId,
        operationId,
        outcome: command.outcome,
        ...(command.externalReference === undefined ? {} : { externalReference: command.externalReference }),
        note: command.note,
        actorId: principal.actor.actorId,
        reviewedAt: this.runtime.now(),
      });

      return this.applyOperationReview(principal, caseId, result, 'operation_reconciled');
    });
  }

  private async applyOperationReview(
    principal: OperatorPrincipal,
    caseId: string,
    result: Awaited<ReturnType<OperationReviewPort['requestReconciliation']>>,
    auditKind: AuditEvent['kind'],
  ): Promise<OperatorResult<OperationView>> {
    switch (result.kind) {
      case 'not_found':
        return notFound('Operation not found.');
      case 'not_reconcilable':
        return conflict('The operation cannot be reviewed automatically.', result.detail);
      case 'conflict':
        return conflict('The operation changed while you were reviewing it.', result.detail);
      case 'updated': {
        if (result.operation.companyId !== principal.companyId || result.operation.caseId !== caseId) {
          return conflict('The reviewed operation is outside this company.', 'Nothing was recorded.');
        }
        await this.recordAudit({
          companyId: principal.companyId,
          caseId,
          kind: auditKind,
          actorId: principal.actor.actorId,
          operationId: result.operation.operationId,
          details: {
            operationKey: result.operation.operationKey,
            status: result.operation.status,
            statusDetail: result.operation.statusDetail,
            externalReference: result.operation.externalReference ?? null,
          },
        });
        return ok(buildOperationView(result.operation));
      }
    }
  }

  private capabilities(
    principal: OperatorPrincipal,
    snapshot: CaseSnapshot,
    coordinationReleaseBlocker: string | null = null,
  ): OperatorCapabilities {
    const caseId = snapshot.case.caseId;
    const canWrite = operatorHasPermission(principal, caseId, 'write');
    const canApprove = operatorHasPermission(principal, caseId, 'approve');
    const isAssignedToYou =
      snapshot.case.owner.kind === 'operator' && snapshot.case.owner.ownerId === principal.actor.actorId;
    const uncertain = snapshot.operations.filter(isUnknownOutcome).length > 0;
    const release = evaluateReleaseInterlock({
      owner: snapshot.case.owner,
      handoff: snapshot.handoff ?? null,
      operations: snapshot.operations,
      operatorId: principal.actor.actorId,
      coordinationReleaseBlocker,
    });
    const ownedByAnotherOperator =
      snapshot.case.owner.kind === 'operator' && snapshot.case.owner.ownerId !== principal.actor.actorId;
    const caseIsActionable = snapshot.case.status !== 'resolved' && snapshot.case.status !== 'closed';

    return {
      canWrite,
      canApprove,
      isAssignedToYou,
      canClaim: canWrite && caseIsActionable && !isAssignedToYou && !ownedByAnotherOperator,
      canRelease: canWrite && isAssignedToYou && release.allowed,
      canReconcile: canWrite && uncertain,
      canRecordManualOutcome: canWrite && uncertain,
    };
  }

  /**
   * Cancel the outreach inquiry.
   *
   * Cancelling stops future sends; a message that may already have left stays visible as a
   * pending effect until it is reconciled. It is not a way to recall a send.
   */
  async cancelCoordination(
    principal: OperatorPrincipal,
    caseId: string,
    reason: string,
  ): Promise<OperatorResult<CoordinationOperatorView>> {
    return this.run(async () => {
      const snapshot = await this.loadSnapshot(principal, caseId);
      if (!snapshot.ok) return snapshot;
      if (!operatorHasPermission(principal, caseId, 'write')) {
        return forbidden('You do not have permission to change this case.');
      }
      if (this.coordination === null) {
        return conflict('No merchant inquiry is configured on this deployment.', 'Nothing was cancelled.');
      }
      const view = await this.coordination.cancel({
        caseId,
        actorId: principal.actor.actorId,
        reason: reason.trim().length === 0 ? 'an operator cancelled the inquiry' : reason.slice(0, 500),
      });
      if (view === null) return notFound('No merchant inquiry is recorded for this case.');
      // The cancellation is recorded in the coordination audit trail with the operator as the
      // actor. The case audit vocabulary has no cancel event, and inventing a near-match here
      // would misrepresent what happened.
      return ok(view);
    });
  }

  /**
   * Check this case's merchant send against the transport.
   *
   * The action names one authorized case, and the port settles nothing outside it: no
   * maintenance pass, no expiry, no dispatch and no other case's work rides along with an
   * operator's click. What the audit records is the pass this case actually had: the
   * settlement count is the coordinator's own, so a send a background sweep or another
   * operator's check settled first is recorded as that, not as this click's result.
   */
  async reconcileCoordination(
    principal: OperatorPrincipal,
    caseId: string,
  ): Promise<OperatorResult<CoordinationReconciledView>> {
    return this.run(async () => {
      const snapshot = await this.loadSnapshot(principal, caseId);
      if (!snapshot.ok) return snapshot;
      if (!operatorHasPermission(principal, caseId, 'write')) {
        return forbidden('You do not have permission to review this case.');
      }
      if (this.coordination === null) {
        return conflict('No merchant inquiry is configured on this deployment.', 'Nothing was changed.');
      }
      const result = await this.coordination.reconcile({ caseId, actorId: principal.actor.actorId });
      if (result === null) return notFound('No merchant inquiry is recorded for this case.');
      await this.recordAudit({
        companyId: principal.companyId,
        caseId,
        kind: 'operation_reconciled',
        actorId: principal.actor.actorId,
        details: {
          coordination: 'reconcile_requested',
          outstandingBefore: result.reconciliation.outstandingBefore,
          outstandingAfter: result.reconciliation.outstandingAfter,
          reconciled: result.reconciliation.reconciled,
          deliveryState: result.deliveryState,
          pendingEffect: result.pendingEffect,
        },
      });
      return ok(result);
    });
  }

  /**
   * Re-open this case's held merchant inquiry.
   *
   * The operator who may change this case is the one who may resume it, and the actor is the
   * authenticated session's, never a body field. The case has to be theirs first: another
   * operator's case is theirs, and a case automation still owns — or one with no owner
   * recorded — is taken with the ordinary claim, so the resume never stands in for taking it.
   * A case that is finished holds no inquiry work to resume.
   *
   * The record read decides only what is offered and whether this request reaches the
   * coordinator at all. The coordinator's own transition is what re-opens the run: it locks
   * the case, re-reads every send the case left, the run state and the owning actor, and
   * refuses while anything is uncertain. Its refusal is reported to the operator, and nothing
   * is resumed on its own.
   */
  async resumeCoordination(
    principal: OperatorPrincipal,
    caseId: string,
  ): Promise<OperatorResult<CoordinationOperatorView>> {
    return this.run(async () => {
      const snapshot = await this.loadSnapshot(principal, caseId);
      if (!snapshot.ok) return snapshot;
      if (!operatorHasPermission(principal, caseId, 'write')) {
        return forbidden('You do not have permission to change this case.');
      }
      if (this.coordination === null) {
        return conflict('No merchant inquiry is configured on this deployment.', 'Nothing was resumed.');
      }

      const serviceCase = snapshot.value.case;
      if (serviceCase.status === 'resolved' || serviceCase.status === 'closed') {
        return blocked(
          'case_not_awaiting_operator',
          'This case is already resolved.',
          'A resolved case holds no inquiry work to resume.',
          serviceCase.owner,
        );
      }
      const owner = serviceCase.owner;
      if (owner.kind === 'operator' && owner.ownerId !== undefined && owner.ownerId !== principal.actor.actorId) {
        return blocked(
          'already_owned_by_operator',
          'Another operator owns this case.',
          `The case is owned by operator ${owner.ownerId} at claim version ${owner.claimVersion}.`,
          owner,
        );
      }
      // Re-opening held work is the owning operator's decision. A case automation still owns,
      // or one whose owner is not recorded, is taken with the ordinary claim first, so the
      // resume never stands in for taking the case.
      if (owner.kind !== 'operator' || owner.ownerId !== principal.actor.actorId) {
        return blocked(
          'not_case_owner',
          'Claim this case before resuming its inquiry.',
          'Resuming re-opens held work under this case, so the operator who owns it decides. Claim it first.',
          owner,
        );
      }

      const view = await this.coordination.view(caseId);
      if (view === null) return notFound('No merchant inquiry is recorded for this case.');
      if (!view.canResume) {
        return conflict(
          'The inquiry cannot be resumed yet.',
          view.resumeBlockedReason ?? 'This case holds no inquiry work an operator may resume.',
        );
      }

      const result = await this.coordination.resume({
        caseId,
        actorId: principal.actor.actorId,
      });
      if (result.kind === 'not_found') return notFound('No merchant inquiry is recorded for this case.');
      if (result.kind === 'refused') {
        return conflict('The inquiry could not be resumed.', result.detail);
      }
      // Re-opening the inquiry is recorded in the coordination audit trail with this operator
      // as the actor, beside the run it moved. The case audit vocabulary has no resume event,
      // and a near-match here would misstate what happened.
      return ok(result.view);
    });
  }

  private async readCoordination(
    principal: OperatorPrincipal,
    snapshot: CaseSnapshot,
    caseId: string,
  ): Promise<CoordinationOperatorView | null> {
    if (this.coordination === null) return null;
    let view: CoordinationOperatorView | null;
    try {
      view = await this.coordination.view(caseId);
    } catch {
      // The case detail is still usable without the inquiry; the operator sees it as absent
      // rather than losing the whole page to one section.
      return null;
    }
    if (view === null) return null;
    return this.withOperatorResume(principal, snapshot, view);
  }

  /**
   * The inquiry view, with the resume offered only to the operator who may take it.
   *
   * The coordinator answers what the records say about the inquiry; who may act on this case
   * is this layer's question, read from the same scoped snapshot every other control uses. The
   * resume is offered to an operator with write authority over a case they own right now, and
   * to nobody else: a read-only session is not offered a decision it cannot take, and an
   * operator looking at someone else's case, or at one automation still owns, is told to claim
   * it first. Nothing else about the view changes, so the check and the cancel keep their own
   * rules — the check settles a fact about a send and stays available to any writer.
   */
  private withOperatorResume(
    principal: OperatorPrincipal,
    snapshot: CaseSnapshot,
    view: CoordinationOperatorView,
  ): CoordinationOperatorView {
    const caseId = snapshot.case.caseId;
    const owner = snapshot.case.owner;
    const withheld = (reason: string): CoordinationOperatorView => ({
      ...view,
      canResume: false,
      resumeBlockedReason: reason,
    });
    if (snapshot.case.status === 'resolved' || snapshot.case.status === 'closed') {
      return withheld('This case is already resolved, so it holds no inquiry work to resume.');
    }
    if (!operatorHasPermission(principal, caseId, 'write')) {
      return withheld('You do not have permission to change this case.');
    }
    // Taking the case comes before the inquiry's own eligibility: while somebody else holds it,
    // the operator's next step is the ownership control, and the refusal at the action says the
    // same thing in the same order.
    if (owner.kind !== 'operator') return withheld('Claim this case before resuming its inquiry.');
    if (owner.ownerId !== principal.actor.actorId) return withheld('Another operator owns this case.');
    return view;
  }

  private async readReleaseBlocker(caseId: string): Promise<string | null> {
    if (this.coordination === null) return null;
    try {
      return await this.coordination.releaseBlocker(caseId);
    } catch {
      return 'The merchant inquiry could not be read, so an in-flight send cannot be ruled out.';
    }
  }

  private ownershipState(
    caseId: string,
    companyId: string,
    owner: CaseOwner,
    handoff: CaseSnapshot['handoff'] | null,
    operations: readonly Operation[],
    changedAt: string,
  ): CaseOwnershipState {
    return {
      caseId,
      companyId,
      owner,
      claimVersion: owner.claimVersion,
      handoff: handoff === null || handoff === undefined ? null : buildHandoffView(handoff),
      automatedWritesPaused: owner.automationPaused,
      newDispatchBlocked: owner.kind === 'operator' || owner.automationPaused,
      preservedDispatchIds: dispatchedOperationIds(operations),
      changedAt,
    };
  }

  private async loadSnapshot(
    principal: OperatorPrincipal,
    caseId: string,
  ): Promise<OperatorResult<CaseSnapshot>> {
    const failure = this.principalFailure(principal);
    if (failure !== null) return fail(failure);
    if (!UUID_PATTERN.test(caseId)) return notFound();

    const snapshot = await this.caseStore.findSnapshot(principal.companyId, caseId, this.runtime.now());
    if (snapshot === null || snapshot.case.companyId !== principal.companyId) return notFound();
    return ok(snapshot);
  }

  private principalFailure(principal: OperatorPrincipal): OperatorFailure | null {
    if (!isOperatorActor(principal.actor)) {
      return { code: 'unauthenticated', message: 'Sign in to the operator console.' };
    }
    if (!principalIsCompanyScoped(principal)) {
      return {
        code: 'forbidden',
        message: 'The operator session is not scoped to this company.',
      };
    }
    return null;
  }

  private async recordAudit(input: {
    readonly companyId: string;
    readonly caseId: string;
    readonly kind: AuditEvent['kind'];
    readonly actorId?: string;
    readonly operationId?: string;
    readonly details?: Record<string, unknown>;
  }): Promise<void> {
    const event = auditEventSchema.parse({
      contractVersion: CONTRACT_VERSION,
      eventId: this.runtime.newId(),
      companyId: input.companyId,
      caseId: input.caseId,
      occurredAt: this.runtime.now(),
      kind: input.kind,
      ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
      ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
      ...(input.details === undefined ? {} : { details: input.details }),
    });
    await this.audit.append(event);
  }

  /** Map a thrown port failure onto one reported failure, never a silent success. */
  private async run<T>(work: () => Promise<OperatorResult<T>>): Promise<OperatorResult<T>> {
    try {
      return await work();
    } catch (error) {
      return fail({
        code: 'upstream_unavailable',
        message: 'The operator console could not reach its records. Reload the case before trying again.',
        detail: errorDetail(error),
      });
    }
  }
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
