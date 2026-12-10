import { randomUUID, timingSafeEqual } from 'node:crypto';

import type { ConciergeStore } from '@teekirol/db';
import { isConciergePersistenceError, toApproval } from '@teekirol/db';
import type {
  Approval,
  AuditEvent,
  AuthenticatedActor,
  BookingMutationAuthority,
  CaseSnapshot,
  Operation,
  ServiceCase,
} from '@teekirol/shared-types';
import { authenticatedActorSchema, isTerminalOperationStatus } from '@teekirol/shared-types';
import type { MutablePolicyRepository } from '@teekirol/workflow-engine';

import { ApprovalService } from '../approvals/approval.service.js';
import type {
  ApprovalAuditPort,
  ApprovalCaseContext,
  ApprovalCaseStore,
  ApprovalStore,
  OperatorSession,
  OperatorSessionResolver,
  SetCaseStatusInput,
} from '../approvals/ports.js';
import { merchantEffectBlocker } from '../coordination/service.js';
import { HandoffIntakeService } from '../handoffs/handoff-intake.service.js';
import type {
  CaseQueueSource,
  CoordinationOperatorPort,
  CaseQueueStoreQuery,
  ClaimCaseInput,
  ClaimCaseResult,
  HandoffRecordPort,
  OperatorApprovalPort,
  OperatorAuditPort,
  OperatorAuthenticator,
  OperatorCaseStore,
  OperatorOwnershipPort,
  OperatorRuntime,
  OperatorTextGuard,
  OperationReviewPort,
  RecordManualOutcomeInput,
  ReleaseCaseInput,
  ReleaseCaseResult,
  RequestReconciliationInput,
  ApprovalDecisionResult,
} from '../handoffs/domain/ports.js';
import type { OperatorPrincipal } from '../handoffs/domain/operator.js';
import { bearerToken } from '../handoffs/http/operator-session.js';
import { OperationsService } from '../operations/operations.service.js';
import type { ConciergeConfig } from './config.js';
import type { ExecutionWiring } from './execution.js';
import type { ConciergeRepositories } from './repositories.js';

/**
 * Operator authentication and the operator-console ports.
 *
 * The pilot has no identity provider. Instead of a header bypass, the composition root
 * requires one long bearer token from configuration (`CONCIERGE_OPERATOR_TOKEN`) and maps it
 * to exactly one operator actor and role. The token is compared in constant time, the
 * company is fixed by configuration, and every port call is company-scoped. Without the
 * token, the operator routes answer 401 — the default resolver from the merged modules
 * authenticates nobody.
 *
 * This is a pilot decision, not a production identity design: the replacement is SSO with
 * per-operator sessions, recorded as an open gate.
 */

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export interface PilotOperatorDirectoryOptions {
  readonly config: ConciergeConfig;
  readonly clock: { now(): string };
}

export class PilotOperatorDirectory {
  private readonly config: ConciergeConfig;
  private readonly clock: { now(): string };

  constructor(options: PilotOperatorDirectoryOptions) {
    this.config = options.config;
    this.clock = options.clock;
  }

  /** The operator actor, or null. Never throws on a wrong token. */
  actorFor(token: string | null): AuthenticatedActor | null {
    if (token === null || token === '') return null;
    if (!safeEqual(token, this.config.operator.token)) return null;
    return authenticatedActorSchema.parse({
      contractVersion: '1.0',
      actorId: this.config.operator.actorId,
      companyId: this.config.companyId,
      kind: 'operator',
      displayName: this.config.operator.displayName,
      authenticatedAt: this.clock.now(),
      identityAssurance: 'operator_sso',
      authorities: [
        { resourceType: 'company', resourceId: this.config.companyId, permissions: ['read', 'write'] },
      ],
    });
  }

  principalFor(token: string | null): OperatorPrincipal | null {
    const actor = this.actorFor(token);
    if (actor === null) return null;
    return {
      actor,
      companyId: this.config.companyId,
      sessionId: `pilot-operator-session-${actor.actorId}`,
    };
  }

  sessionFor(token: string | null): OperatorSession | null {
    const actor = this.actorFor(token);
    if (actor === null) return null;
    return { actor, role: this.config.operator.role };
  }
}

function headerValue(
  headers: Readonly<Record<string, string | string[] | undefined>>,
  name: string,
): string | undefined {
  const value = headers[name] ?? headers[name.toLowerCase()];
  return Array.isArray(value) ? value[0] : value;
}

export interface OperatorWiring {
  readonly authenticator: OperatorAuthenticator;
  readonly sessions: OperatorSessionResolver;
  readonly directory: PilotOperatorDirectory;
  readonly ports: {
    readonly authenticator: OperatorAuthenticator;
    readonly caseStore: OperatorCaseStore;
    readonly ownership: OperatorOwnershipPort;
    readonly handoffRecords: HandoffRecordPort;
    readonly approvals: OperatorApprovalPort;
    readonly operationReview: OperationReviewPort;
    readonly audit: OperatorAuditPort;
    readonly textGuard: OperatorTextGuard;
    readonly runtime: OperatorRuntime;
  };
  readonly approvalsModule: {
    readonly approvals: ApprovalStore;
    readonly cases: ApprovalCaseStore;
    readonly audit: ApprovalAuditPort;
    readonly service: ApprovalService;
  };
  readonly handoffIntake: HandoffIntakeService;
  operations: OperationsService;
  operationsActorFor(token: string | null): AuthenticatedActor | null;
}

export interface OperatorWiringOptions {
  readonly config: ConciergeConfig;
  readonly repositories: ConciergeRepositories;
  readonly execution: ExecutionWiring;
  readonly policyRepository: MutablePolicyRepository;
  /**
   * The guard for operator free text. The console has no unchecked path: a deployment that
   * cannot supply the guard does not start with operator notes enabled.
   */
  readonly textGuard: OperatorTextGuard;
  readonly clock: { now(): string };
  /** The outreach inquiry, when this deployment has one. */
  readonly coordination?: CoordinationOperatorPort;
}

/**
 * The one refusal a manual outcome returns when the case origin does not admit the mutation.
 *
 * Deliberately fixed across API, ambiguous and below-ceiling origins: an operator learns that
 * the case cannot take a booking mutation and nothing else, so the refusal cannot be used to
 * probe how a case was classified.
 */
const MANUAL_OUTCOME_NOT_RECONCILABLE =
  'this case cannot take a booking mutation; the attempt was recorded and the operation was left unchanged';

export function createOperatorWiring(options: OperatorWiringOptions): OperatorWiring {
  const { config, repositories, execution, policyRepository, textGuard, clock } = options;
  const prisma = repositories.store.prisma;
  const directory = new PilotOperatorDirectory({ config, clock });

  const runtime: OperatorRuntime = { now: () => clock.now(), newId: () => randomUUID() };

  const authenticator: OperatorAuthenticator = {
    async authenticate(token: string): Promise<OperatorPrincipal | null> {
      return directory.principalFor(token);
    },
  };

  const sessions: OperatorSessionResolver = {
    async resolve(request): Promise<OperatorSession | null> {
      const header = headerValue(request.headers, 'authorization');
      return directory.sessionFor(bearerToken(header));
    },
  };

  const audit: OperatorAuditPort = {
    append: (event: AuditEvent) => repositories.audits.append(event),
  };

  const caseStore: OperatorCaseStore = {
    async listQueue(query: CaseQueueStoreQuery): Promise<readonly CaseQueueSource[]> {
      const cases = await repositories.listCases(query.companyId, {
        ...(query.statuses === undefined ? {} : { status: query.statuses[0] }),
        ...(query.workflow === undefined ? {} : { workflow: query.workflow }),
        limit: query.limit ?? 25,
      });
      const pendingApprovals = await prisma.approvalRecord.findMany({
        where: { companyId: query.companyId, status: 'pending' },
        select: { caseId: true },
      });
      const approvalsByCase = new Map<string, number>();
      for (const row of pendingApprovals) {
        approvalsByCase.set(row.caseId, (approvalsByCase.get(row.caseId) ?? 0) + 1);
      }

      const sources: CaseQueueSource[] = [];
      for (const serviceCase of cases) {
        const [handoff, operations] = await Promise.all([
          // The queue labels a case by the handoff it is waiting on, including one that has
          // only been requested: that is the case an operator has to pick up.
          repositories.handoffs
            .findActive(query.companyId, serviceCase.caseId)
            .then(async (active) => {
              if (active !== null) return active;
              const rows = await repositories.handoffs.listForCase(query.companyId, serviceCase.caseId);
              return (
                rows
                  .filter((row) => row.status === 'requested')
                  .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))[0] ??
                null
              );
            }),
          repositories.operations.listForCase(query.companyId, serviceCase.caseId),
        ]);
        const unresolved = operations.filter((operation) => !isTerminalOperationStatus(operation.status));
        sources.push({
          case: serviceCase,
          handoff,
          pendingOperationCount: unresolved.filter((operation) => operation.status === 'pending').length,
          inFlightOperationCount: unresolved.filter((operation) => operation.status === 'in_flight').length,
          uncertainOperationCount: unresolved.filter(
            (operation) => operation.status === 'unknown' || operation.requiresReconciliation,
          ).length,
          pendingApprovalCount: approvalsByCase.get(serviceCase.caseId) ?? 0,
        });
      }
      return sources;
    },

    async findSnapshot(companyId, caseId, snapshotAt): Promise<CaseSnapshot | null> {
      return repositories.readCaseSnapshot(companyId, caseId, snapshotAt);
    },

    async listApprovals(companyId, caseId): Promise<readonly Approval[]> {
      const rows = await prisma.approvalRecord.findMany({
        where: { companyId, caseId },
        orderBy: [{ requestedAt: 'asc' }],
      });
      return rows.map((row) => toApproval(row));
    },

    async listAudit(companyId, caseId): Promise<readonly AuditEvent[]> {
      return repositories.audits.listForCase(companyId, caseId);
    },
  };

  const ownership: OperatorOwnershipPort = {
    async claim(input: ClaimCaseInput): Promise<ClaimCaseResult> {
      return repositories.store.transaction(input.companyId, async (scope) => {
        const transition = await scope.ownership.claim({
          companyId: input.companyId,
          caseId: input.caseId,
          expectedClaimVersion: input.expectedClaimVersion,
          ownerId: input.operatorId,
          claimedAt: input.claimedAt,
        });
        if (transition.kind === 'stale') return { kind: 'stale', owner: transition.currentOwner };
        if (transition.kind === 'forbidden') {
          return { kind: 'blocked', reason: 'case_not_awaiting_operator', detail: transition.reason };
        }
        const handoff =
          input.handoffId === undefined
            ? await scope.handoffs.findActive(input.companyId, input.caseId)
            : await scope.handoffs.updateStatus({
                companyId: input.companyId,
                handoffId: input.handoffId,
                status: 'accepted',
                acceptedAt: input.claimedAt,
              });
        await scope.audit.append(
          auditEvent(input.companyId, input.caseId, input.claimedAt, input.operatorId, 'handoff_started', {
            claimedBy: input.operatorId,
            ...(input.handoffId === undefined ? {} : { handoffId: input.handoffId }),
          }),
        );
        return { kind: 'claimed', owner: transition.owner, handoff };
      });
    },

    async release(input: ReleaseCaseInput): Promise<ReleaseCaseResult> {
      return repositories.store.transaction(input.companyId, async (scope) => {
        const current = await scope.cases.findById(input.companyId, input.caseId);
        if (current === null) {
          return { kind: 'blocked', reason: 'company_mismatch', detail: 'the case is not in this company' };
        }
        if (current.owner.claimVersion !== input.expectedClaimVersion) {
          return { kind: 'stale', owner: current.owner };
        }
        // The merchant-effect interlock, in this transaction and under the ServiceCase row
        // lock the coordination writers take. A claim fences future sends but cannot recall
        // one that may already have left, and the decision is read from the coordination rows
        // rather than from the coordinator's configuration: a deployment whose team keys are
        // missing, or whose team flow is off, still cannot hand back a case whose send is
        // unresolved.
        await scope.coordination.cases.lock(input.companyId, input.caseId);
        const merchantEffect = await merchantEffectBlocker({
          companyId: input.companyId,
          caseId: input.caseId,
          coordination: scope.coordination,
        });
        if (merchantEffect !== null) {
          // The ownership result carries the closest existing block reason; the detail names
          // the merchant send and what resolves it.
          return { kind: 'blocked', reason: 'operation_in_flight', detail: merchantEffect };
        }
        if (input.handoffId !== undefined) {
          await scope.handoffs.updateStatus({
            companyId: input.companyId,
            handoffId: input.handoffId,
            status: 'completed',
            completedAt: input.releasedAt,
          });
        }
        const transition = await scope.ownership.release({
          companyId: input.companyId,
          caseId: input.caseId,
          expectedClaimVersion: input.expectedClaimVersion,
          releasedAt: input.releasedAt,
        });
        if (transition.kind === 'stale') return { kind: 'stale', owner: transition.currentOwner };
        if (transition.kind === 'forbidden') {
          return { kind: 'blocked', reason: 'case_not_awaiting_operator', detail: transition.reason };
        }
        const handoff = await scope.handoffs.findActive(input.companyId, input.caseId);
        await scope.audit.append(
          auditEvent(input.companyId, input.caseId, input.releasedAt, input.operatorId, 'handoff_completed', {
            releasedBy: input.operatorId,
            ...(input.handoffId === undefined ? {} : { handoffId: input.handoffId }),
          }),
        );
        return { kind: 'released', owner: transition.owner, handoff };
      });
    },
  };

  const handoffRecords: HandoffRecordPort = {
    create: (handoff) => repositories.cases.recordHandoff(handoff),
    findActive: (companyId, caseId) => repositories.handoffs.findActive(companyId, caseId),
  };

  const approvalsStore: ApprovalStore = {
    findById: (companyId, approvalId) =>
      repositories.store.transaction(companyId, (scope) => scope.approvals.findById(companyId, approvalId)),
    listPending: (companyId) =>
      repositories.store.transaction(companyId, (scope) => scope.approvals.listPending(companyId)),
    async save(approval) {
      if (approval.status === 'pending') {
        return repositories.cases.recordApproval(approval);
      }
      const decision = approval.decision;
      if (decision === undefined) {
        throw new Error('an approval saved without a decision cannot be recorded');
      }
      return repositories.store.transaction(approval.companyId, (scope) =>
        scope.approvals.decide({
          companyId: approval.companyId,
          approvalId: approval.approvalId,
          decision: approval.status === 'approved' ? 'approved' : 'rejected',
          decidedBy: decision.decidedBy,
          decidedAt: decision.decidedAt,
          ...(decision.note === undefined ? {} : { note: decision.note }),
          ...(approval.authorization?.validUntil === undefined
            ? {}
            : { authorizationValidUntil: approval.authorization.validUntil }),
          expectedParametersDigest: approval.parametersDigest,
        }),
      );
    },
  };

  const approvalCases: ApprovalCaseStore = {
    async readApprovalContext(input): Promise<ApprovalCaseContext | null> {
      const serviceCase = await repositories.readCase(input.companyId, input.caseId);
      if (serviceCase === null) return null;
      const proposals = await repositories.proposals.findForCase(input.companyId, input.caseId);
      const proposal = proposals[proposals.length - 1];
      if (proposal === undefined) return null;
      const decision = await repositories.latestDecision(input.companyId, proposal.proposalId);
      return {
        companyId: input.companyId,
        caseId: input.caseId,
        proposal,
        ...(decision === null ? {} : { recordedDecision: decision }),
        requestSummary: serviceCase.request.summary,
      };
    },
    async setStatus(input: SetCaseStatusInput): Promise<void> {
      await repositories.cases.updateStatus(input.companyId, input.caseId, input.status, input.updatedAt);
    },
  };

  const approvalService = new ApprovalService({
    policies: policyRepository,
    approvals: approvalsStore,
    cases: approvalCases,
    audit,
  });

  const operatorApprovals: OperatorApprovalPort = {
    listForCase: (companyId, caseId) => caseStore.listApprovals(companyId, caseId),
    async decide(input): Promise<ApprovalDecisionResult> {
      if (input.actor.companyId !== config.companyId) {
        return { kind: 'not_authorized', detail: 'the operator session is not scoped to this company' };
      }
      const outcome = await approvalService.decide({
        companyId: input.companyId,
        approvalId: input.approvalId,
        session: { actor: input.actor, role: config.operator.role },
        outcome: input.decision === 'approved' ? 'approve' : 'reject',
        ...(input.note === undefined ? {} : { note: input.note }),
        now: input.decidedAt,
      });
      switch (outcome.kind) {
        case 'approved':
        case 'rejected':
          return { kind: 'recorded', approval: outcome.approval };
        case 'refused':
          return {
            kind: 'not_authorized',
            detail: outcome.refusals.map((refusal) => refusal.code).join(', '),
          };
        case 'expired':
          return { kind: 'stale', approval: outcome.approval, detail: 'the approval expired' };
        case 'not_found':
          return { kind: 'not_found' };
        case 'blocked':
          return { kind: 'conflict', detail: outcome.detail };
      }
    },
  };

  const operationReview: OperationReviewPort = {
    async requestReconciliation(input: RequestReconciliationInput) {
      const outcome = await execution.execution.reconcile({
        companyId: input.companyId,
        operationId: input.operationId,
      });
      switch (outcome.kind) {
        case 'reconciled':
          return { kind: 'updated', operation: outcome.operation };
        case 'not_required':
          return { kind: 'updated', operation: outcome.operation };
        case 'pending_review':
          return {
            kind: 'not_reconcilable',
            detail:
              outcome.reason === 'lookup_unsupported'
                ? 'the provider cannot report this operation; record what the backend shows'
                : 'the provider could not be reached; try again or record what the backend shows',
          };
        case 'not_found':
          return { kind: 'not_found' };
      }
    },

    async recordManualOutcome(input: RecordManualOutcomeInput) {
      // The binding, the capability decision and the current operation state are all resolved
      // inside this one transaction, which is also the transaction that writes. A lookup taken
      // before it opened authorises nothing: the operation is re-resolved from the locked row.
      return repositories.store.transaction(input.companyId, async (scope) => {
        const binding = await scope.origin.lockOperation(input.companyId, input.operationId);
        if (binding === null || binding.caseId !== input.caseId) {
          // An operation in this company that is bound to another case, or to no case at all, is
          // answered as absent. Nothing is written: not the foreign case, not this one.
          return { kind: 'not_found' } as const;
        }

        let authority: BookingMutationAuthority;
        try {
          authority = await scope.origin.authorizeBookingMutation({
            companyId: input.companyId,
            caseId: input.caseId,
            purpose: 'reconciliation',
            operationId: input.operationId,
            // Stable per operation, so a repeated attempt reuses its quarantine row instead of
            // appending a second refusal for the same target.
            targetKey: input.operationId,
            detectedAt: input.reviewedAt,
          });
        } catch (error) {
          // The store throws only when the operation vanished or moved between the binding and
          // the decision. Both are answered as absent, and the throw is caught here so the
          // transaction can still return rather than roll back a quarantine it wrote.
          if (
            isConciergePersistenceError(error) &&
            (error.code === 'not_found' || error.code === 'conflict')
          ) {
            return { kind: 'not_found' } as const;
          }
          throw error;
        }
        if (!authority.allowed) {
          // The quarantine row was written in this transaction. Returning normally commits it,
          // so the refusal and its evidence survive; a throw would erase them. The lookup, the
          // reference, the reconciled audit and the case projection are all skipped.
          return { kind: 'not_reconcilable', detail: MANUAL_OUTCOME_NOT_RECONCILABLE } as const;
        }

        // The operation row was locked as part of the binding and the decision above, so this
        // read is the current row and the eligibility test is taken under that lock.
        const operation = await scope.operations.findById(input.companyId, input.operationId);
        if (operation === null) return { kind: 'not_found' } as const;
        if (isTerminalOperationStatus(operation.status) && !operation.requiresReconciliation) {
          return {
            kind: 'not_reconcilable',
            detail: `the operation is already ${operation.status}`,
          } as const;
        }
        if (operation.status !== 'unknown' && operation.status !== 'in_flight') {
          return { kind: 'not_reconcilable', detail: `the operation is ${operation.status}` } as const;
        }

        const recorded: Operation = await scope.operations.recordLookup({
          companyId: input.companyId,
          operationId: input.operationId,
          observedAt: input.reviewedAt,
          found: input.outcome === 'confirmed',
          status: input.outcome === 'confirmed' ? 'confirmed' : 'failed',
          ...(input.externalReference === undefined ? {} : { externalReference: input.externalReference }),
        });
        await scope.audit.append(
          auditEvent(input.companyId, operation.caseId, input.reviewedAt, input.actorId, 'operation_reconciled', {
            operationId: input.operationId,
            manual: true,
            outcome: input.outcome,
            note: input.note,
          }),
        );
        return { kind: 'updated', operation: recorded } as const;
      });
    },
  };

  const handoffIntake = new HandoffIntakeService(
    { caseStore, handoffRecords, audit },
    runtime,
  );

  const operations = new OperationsService({
    execution: execution.execution,
    recovery: execution.recovery,
    store: execution.store,
    clock: { now: () => clock.now() },
  });

  return {
    authenticator,
    sessions,
    directory,
    ports: {
      authenticator,
      caseStore,
      ownership,
      handoffRecords,
      approvals: operatorApprovals,
      operationReview,
      audit,
      textGuard,
      runtime,
      ...(options.coordination === undefined ? {} : { coordination: options.coordination }),
    },
    approvalsModule: { approvals: approvalsStore, cases: approvalCases, audit, service: approvalService },
    handoffIntake,
    operations,
    operationsActorFor: (token) => directory.actorFor(token),
  };
}

function auditEvent(
  companyId: string,
  caseId: string,
  occurredAt: string,
  actorId: string,
  kind: AuditEvent['kind'],
  details: Record<string, unknown>,
): AuditEvent {
  return {
    contractVersion: '1.0',
    eventId: randomUUID(),
    companyId,
    caseId,
    occurredAt,
    kind,
    actorId,
    details: details as AuditEvent['details'],
  };
}

export type { ConciergeStore, ServiceCase };
