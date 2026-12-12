import {
  approvalSchema,
  caseOriginRecordSchema,
  caseSchema,
  capabilityForOrigin,
  CASE_ORIGIN_WRITER_GENERATION,
  CONTRACT_VERSION,
  guardDecisionSchema,
  GUARD_RULESET_RELEASE,
  GUARD_SCHEMA_VERSION,
  handoffSchema,
  isTerminalOperationStatus,
  operationSchema,
  policyDecisionSchema,
  reconcileOperation,
  verificationSchema,
  actionProposalSchema,
} from '@teekirol/shared-types';
import type {
  ActionProposal,
  Approval,
  AuditEvent,
  AuthenticatedActor,
  CaseOwner,
  CaseOriginRecord,
  CaseOriginRepository,
  CaseStatus,
  ChannelAddress,
  ClaimOperationDispatchInput,
  ConnectorExecutionResult,
  ConnectorGuarantees,
  ConnectorLookupResult,
  DeliveryOutcome,
  DispatchClaim,
  DispatchContext,
  GuardDecision,
  Handoff,
  InboundDeliveryRepository,
  Operation,
  PolicyDecision,
  RecordAttemptResultInput,
  RecordLookupInput,
  ServiceCase,
  Verification,
} from '@teekirol/shared-types';

import type {
  CurrentPolicyRecord,
  DispatchRefusalAppend,
  DispatchRefusalInput,
  EffectGuardScope,
  ExecutionCall,
  ExecutionCaseRepository,
  ExecutionClock,
  ExecutionConnectorPort,
  ExecutionScope,
  ExecutionStorePort,
  IdSource,
  LeaseState,
  PolicyRegistryPort,
} from '../index.js';

/**
 * The writer the engine fakes' cases are declared by.
 *
 * The fakes insert cases directly rather than through a delivery or an intake guard, so the only
 * origin they can honestly claim is the legacy assisted booking path declaring itself. The
 * declaration names this fixture, so the evidence stays a reference a suite can look up instead of
 * free text.
 */
const FAKE_ORIGIN_WRITER = 'workflow-engine-fake-writer';

/** A deterministic clock. Tests advance it explicitly. */
export class FixedClock implements ExecutionClock {
  constructor(private current: string) {}
  now(): string {
    return this.current;
  }
  advance(milliseconds: number): void {
    this.current = new Date(Date.parse(this.current) + milliseconds).toISOString();
  }
  set(timestamp: string): void {
    this.current = timestamp;
  }
}

/** Deterministic UUIDs, so a test failure prints stable identifiers. */
export class SequentialIds implements IdSource {
  private counter = 0;
  uuid(): string {
    this.counter += 1;
    const suffix = String(this.counter).padStart(12, '0');
    return `00000000-0000-4000-8000-${suffix}`;
  }
}

/** The process died. Nothing after this line ran. */
export class SimulatedCrash extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SimulatedCrash';
  }
}

export interface FakeLease {
  claimToken: string;
  claimedBy: string;
  claimedAt: string;
  expiresAt: string;
  cancelledAt?: string;
  cancelReason?: string;
  handoffId?: string;
}

interface FakeState {
  actors: Map<string, AuthenticatedActor>;
  cases: Map<string, ServiceCase>;
  proposals: Map<string, ActionProposal>;
  verifications: Map<string, Verification>;
  decisions: Map<string, PolicyDecision>;
  approvals: Map<string, Approval>;
  handoffs: Map<string, Handoff>;
  operations: Map<string, Operation>;
  leases: Map<string, FakeLease>;
  audits: AuditEvent[];
  deliveries: Set<string>;
  guardDecisions: GuardDecision[];
}

function emptyState(): FakeState {
  return {
    actors: new Map(),
    cases: new Map(),
    proposals: new Map(),
    verifications: new Map(),
    decisions: new Map(),
    approvals: new Map(),
    handoffs: new Map(),
    operations: new Map(),
    leases: new Map(),
    audits: [],
    deliveries: new Set(),
    guardDecisions: [],
  };
}

function cloneState(state: FakeState): FakeState {
  return {
    actors: new Map([...state.actors].map(([key, value]) => [key, structuredClone(value)])),
    cases: new Map([...state.cases].map(([key, value]) => [key, structuredClone(value)])),
    proposals: new Map([...state.proposals].map(([key, value]) => [key, structuredClone(value)])),
    verifications: new Map([...state.verifications].map(([key, value]) => [key, structuredClone(value)])),
    decisions: new Map([...state.decisions].map(([key, value]) => [key, structuredClone(value)])),
    approvals: new Map([...state.approvals].map(([key, value]) => [key, structuredClone(value)])),
    handoffs: new Map([...state.handoffs].map(([key, value]) => [key, structuredClone(value)])),
    operations: new Map([...state.operations].map(([key, value]) => [key, structuredClone(value)])),
    leases: new Map([...state.leases].map(([key, value]) => [key, structuredClone(value)])),
    audits: state.audits.map((event) => structuredClone(event)),
    deliveries: new Set(state.deliveries),
    guardDecisions: state.guardDecisions.map((decision) => structuredClone(decision)),
  };
}

/**
 * In-memory durable store.
 *
 * It enforces the properties the execution layer relies on: one company per transaction,
 * a conditional dispatch claim with a lease, a claim-token check when a result is
 * recorded, and ownership transitions conditional on `claimVersion`. It also offers the
 * failure injection the crash tests need.
 *
 * Every fault names the durable boundary it happens at, in the engine's own vocabulary, so a
 * test never counts transactions: the engine is free to open another read — a durability
 * preflight, a lease re-read — without moving a test's cut. Each armed fault is one-shot.
 *
 * - `crashAfterNextClaimCommit` dies once the transaction that won the operation claim has
 *   committed: the claim, its lease and the case projection are durable, and the provider was
 *   never asked;
 * - `crashBeforeRecordingResult` dies inside the transaction that would record the provider's
 *   answer, before the attempt row is written: the provider's write may be durable and nothing
 *   about it is stored here;
 * - `hookAfterNextClaimCommit` runs a competing action (a handoff) in the window between the
 *   committed claim and the execution's own lease precheck, which is when an operator can take
 *   the case away from the worker.
 */
export class FakeExecutionStore implements ExecutionStorePort {
  private state = emptyState();
  private depth = 0;
  /** Die once the transaction that won the next dispatch claim has committed. */
  crashAfterNextClaimCommit = false;
  /** Die at `recordAttemptResult`, before the provider's answer is written. */
  crashBeforeRecordingResult = false;
  /** Refuse every decision append, as an unavailable ledger would. */
  guardLedgerUnavailable = false;
  /**
   * Claims this store has durably committed, which is what makes the claim cut exact: a claim
   * that rolled back with its transaction never counts as one.
   */
  private committedClaims = 0;
  private afterClaimCommit: (() => Promise<void>) | undefined;

  /** Run `run` once, after the next claim commits and before the execution re-reads the lease. */
  hookAfterNextClaimCommit(run: () => Promise<void>): void {
    this.afterClaimCommit = run;
  }

  /** Disarm every fault, so a suite can settle a world before it injects one. */
  resetFaults(): void {
    this.crashAfterNextClaimCommit = false;
    this.crashBeforeRecordingResult = false;
    this.afterClaimCommit = undefined;
  }

  constructor(
    private readonly clock: ExecutionClock,
    private readonly ids: IdSource,
  ) {}

  seed(records: {
    actors?: readonly AuthenticatedActor[];
    cases?: readonly ServiceCase[];
    proposals?: readonly ActionProposal[];
    verifications?: readonly Verification[];
    decisions?: readonly PolicyDecision[];
    approvals?: readonly Approval[];
    handoffs?: readonly Handoff[];
    operations?: readonly Operation[];
  }): void {
    for (const actor of records.actors ?? []) this.state.actors.set(actor.actorId, structuredClone(actor));
    for (const serviceCase of records.cases ?? []) this.state.cases.set(serviceCase.caseId, structuredClone(serviceCase));
    for (const proposal of records.proposals ?? []) this.state.proposals.set(proposal.proposalId, structuredClone(proposal));
    for (const verification of records.verifications ?? []) {
      this.state.verifications.set(verification.verificationId, structuredClone(verification));
    }
    for (const decision of records.decisions ?? []) this.state.decisions.set(decision.proposalId, structuredClone(decision));
    for (const approval of records.approvals ?? []) this.state.approvals.set(approval.proposalId, structuredClone(approval));
    for (const handoff of records.handoffs ?? []) this.state.handoffs.set(handoff.caseId, structuredClone(handoff));
    for (const operation of records.operations ?? []) {
      this.state.operations.set(operation.operationId, structuredClone(operation));
    }
  }

  // Read-only views for assertions.
  operation(operationId: string): Operation | undefined {
    return this.state.operations.get(operationId);
  }
  serviceCase(caseId: string): ServiceCase | undefined {
    return this.state.cases.get(caseId);
  }
  lease(operationId: string): FakeLease | undefined {
    return this.state.leases.get(operationId);
  }
  audits(): readonly AuditEvent[] {
    return this.state.audits;
  }
  auditKinds(): string[] {
    return this.state.audits.map((event) => event.kind);
  }
  operations(): readonly Operation[] {
    return [...this.state.operations.values()];
  }
  handoff(caseId: string): Handoff | undefined {
    return this.state.handoffs.get(caseId);
  }
  /** The decisions the guard ledger holds, in append order. */
  guardDecisions(): readonly GuardDecision[] {
    return this.state.guardDecisions;
  }

  async transaction<T>(companyId: string, work: (scope: ExecutionScope) => Promise<T>): Promise<T> {
    const snapshot = cloneState(this.state);
    const outermost = this.depth === 0;
    const claimsBefore = this.committedClaims;
    this.depth += 1;

    let result: T;
    try {
      result = await work(this.scopeFor(companyId));
    } catch (error) {
      this.depth -= 1;
      if (outermost) this.state = snapshot;
      // The claim count is durable state too: a claim written by a transaction that rolled back is
      // not a committed claim, so it must not count as one here.
      this.committedClaims = claimsBefore;
      throw error;
    }
    this.depth -= 1;

    // The claim boundary, read from what this store now holds rather than from an ordinal: the
    // cut fires for the transaction that committed the claim and for no other.
    if (outermost && this.committedClaims !== claimsBefore) {
      const afterCommit = this.afterClaimCommit;
      const crashAfterClaim = this.crashAfterNextClaimCommit;
      this.afterClaimCommit = undefined;
      this.crashAfterNextClaimCommit = false;
      if (afterCommit !== undefined) await afterCommit();
      if (crashAfterClaim) {
        throw new SimulatedCrash('the process died after committing the dispatch claim');
      }
    }
    return result;
  }

  async listRecoverableOperations(input: {
    companyId: string;
    staleBefore: string;
    limit?: number;
  }): Promise<Operation[]> {
    const recoverable: Operation[] = [];
    for (const operation of this.state.operations.values()) {
      if (operation.companyId !== input.companyId) continue;
      if (operation.status === 'unknown' || operation.requiresReconciliation) {
        recoverable.push(structuredClone(operation));
        continue;
      }
      if (isTerminalOperationStatus(operation.status)) continue;
      const lease = this.state.leases.get(operation.operationId);
      if (lease === undefined || lease.cancelledAt !== undefined) continue;
      if (Date.parse(lease.expiresAt) > Date.parse(input.staleBefore)) continue;
      recoverable.push(structuredClone(operation));
    }
    return recoverable.slice(0, input.limit ?? 50);
  }

  private requireCompany(companyId: string, recordCompanyId: string, what: string): void {
    if (recordCompanyId !== companyId) {
      throw new Error(`${what} belongs to another company`);
    }
  }

  private scopeFor(companyId: string): ExecutionScope {
    const state = this.state;
    const clock = this.clock;
    const ids = this.ids;
    const store = this;
    const requireCompany = this.requireCompany.bind(this);

    const cases: ExecutionCaseRepository = {
      async findById(caseCompanyId, caseId) {
        const serviceCase = state.cases.get(caseId);
        if (serviceCase === undefined) return null;
        requireCompany(caseCompanyId, serviceCase.companyId, `case ${caseId}`);
        return structuredClone(serviceCase);
      },
      async insert(serviceCase) {
        state.cases.set(serviceCase.caseId, caseSchema.parse(serviceCase));
        return serviceCase;
      },
      async updateStatus(caseCompanyId, caseId, status: CaseStatus, updatedAt) {
        const serviceCase = state.cases.get(caseId);
        if (serviceCase === undefined) throw new Error(`unknown case ${caseId}`);
        requireCompany(caseCompanyId, serviceCase.companyId, `case ${caseId}`);
        const updated = caseSchema.parse({ ...serviceCase, status, updatedAt });
        state.cases.set(caseId, updated);
        return updated;
      },
      async linkChannel(input) {
        const serviceCase = state.cases.get(input.caseId);
        if (serviceCase === undefined) throw new Error(`unknown case ${input.caseId}`);
        requireCompany(input.companyId, serviceCase.companyId, `case ${input.caseId}`);
        const channelAddress: ChannelAddress = input.channelAddress;
        const updated = caseSchema.parse({
          ...serviceCase,
          linkedChannels: [
            ...serviceCase.linkedChannels,
            { channelAddress, linkedAt: input.linkedAt, verificationId: input.verificationId },
          ],
          updatedAt: input.linkedAt,
        });
        state.cases.set(input.caseId, updated);
        return updated;
      },
      async recordProposal(proposal) {
        state.proposals.set(proposal.proposalId, actionProposalSchema.parse(proposal));
        return proposal;
      },
      async recordConfirmation(confirmation) {
        const proposal = state.proposals.get(confirmation.proposalId);
        if (proposal === undefined) throw new Error(`unknown proposal ${confirmation.proposalId}`);
        const updated = actionProposalSchema.parse({ ...proposal, confirmation, status: 'confirmed' });
        state.proposals.set(proposal.proposalId, updated);
        return confirmation;
      },
      async recordDecision(decision) {
        state.decisions.set(decision.proposalId, policyDecisionSchema.parse(decision));
        return decision;
      },
      async recordApproval(approval) {
        state.approvals.set(approval.proposalId, approvalSchema.parse(approval));
        return approval;
      },
      async recordHandoff(handoff) {
        state.handoffs.set(handoff.caseId, handoffSchema.parse(handoff));
        return handoff;
      },
      async recordConfirmedStep(input) {
        const serviceCase = state.cases.get(input.caseId);
        if (serviceCase === undefined) throw new Error(`unknown case ${input.caseId}`);
        requireCompany(input.companyId, serviceCase.companyId, `case ${input.caseId}`);
        const updated = caseSchema.parse({
          ...serviceCase,
          lastConfirmedStep: {
            stepId: input.stepId,
            step: input.step,
            recordedAt: input.recordedAt,
            ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
          },
          updatedAt: input.recordedAt,
        });
        state.cases.set(input.caseId, updated);
        return updated;
      },
      async findProposal(proposalCompanyId, caseId, proposalId) {
        const proposal = state.proposals.get(proposalId);
        if (proposal === undefined || proposal.caseId !== caseId) return null;
        requireCompany(proposalCompanyId, proposal.companyId, `proposal ${proposalId}`);
        return structuredClone(proposal);
      },
      async recordPendingAction(input) {
        const serviceCase = state.cases.get(input.caseId);
        if (serviceCase === undefined) throw new Error(`unknown case ${input.caseId}`);
        requireCompany(input.companyId, serviceCase.companyId, `case ${input.caseId}`);
        const pending = {
          operationId: input.operationId,
          action: input.action,
          status: input.status,
          requiresReconciliation: input.requiresReconciliation,
        };
        const others = serviceCase.pendingActions.filter((item) => item.operationId !== input.operationId);
        const updated = caseSchema.parse({
          ...serviceCase,
          pendingActions: [...others, pending].slice(0, 20),
          updatedAt: input.updatedAt,
        });
        state.cases.set(input.caseId, updated);
        return updated;
      },
    };

    const deliveries: InboundDeliveryRepository = {
      async recordDelivery(input): Promise<DeliveryOutcome> {
        const key = `${input.companyId}:${input.subscription.channel}:${input.endpointRef ?? ''}:${input.subscription.address}:${input.subscription.deliveryId}`;
        if (state.deliveries.has(key)) {
          return { kind: 'duplicate', messageId: input.messageId, firstReceivedAt: input.subscription.receivedAt };
        }
        state.deliveries.add(key);
        return { kind: 'accepted', messageId: input.messageId };
      },
    };

    const ownership = {
      async claim(input: {
        companyId: string;
        caseId: string;
        expectedClaimVersion: number;
        ownerId: string;
        claimedAt: string;
      }) {
        const serviceCase = state.cases.get(input.caseId);
        if (serviceCase === undefined) return { kind: 'forbidden' as const, reason: 'unknown case' };
        requireCompany(input.companyId, serviceCase.companyId, `case ${input.caseId}`);
        if (serviceCase.owner.claimVersion !== input.expectedClaimVersion) {
          return { kind: 'stale' as const, currentOwner: serviceCase.owner };
        }
        const owner: CaseOwner = {
          kind: 'operator',
          ownerId: input.ownerId,
          claimedAt: input.claimedAt,
          claimVersion: serviceCase.owner.claimVersion + 1,
          automationPaused: true,
        };
        state.cases.set(input.caseId, caseSchema.parse({ ...serviceCase, owner, updatedAt: input.claimedAt }));
        return { kind: 'changed' as const, owner };
      },
      async release(input: {
        companyId: string;
        caseId: string;
        expectedClaimVersion: number;
        releasedAt: string;
      }) {
        const serviceCase = state.cases.get(input.caseId);
        if (serviceCase === undefined) return { kind: 'forbidden' as const, reason: 'unknown case' };
        requireCompany(input.companyId, serviceCase.companyId, `case ${input.caseId}`);
        if (serviceCase.owner.claimVersion !== input.expectedClaimVersion) {
          return { kind: 'stale' as const, currentOwner: serviceCase.owner };
        }
        const owner: CaseOwner = {
          kind: 'automation',
          claimVersion: serviceCase.owner.claimVersion + 1,
          automationPaused: false,
        };
        state.cases.set(input.caseId, caseSchema.parse({ ...serviceCase, owner, updatedAt: input.releasedAt }));
        return { kind: 'changed' as const, owner };
      },
    };

    const operations = {
      async findById(operationCompanyId: string, operationId: string) {
        const operation = state.operations.get(operationId);
        if (operation === undefined) return null;
        requireCompany(operationCompanyId, operation.companyId, `operation ${operationId}`);
        return structuredClone(operation);
      },
      async findByOperationKey(operationCompanyId: string, operationKey: string) {
        for (const operation of state.operations.values()) {
          if (operation.operationKey !== operationKey) continue;
          requireCompany(operationCompanyId, operation.companyId, `operation ${operation.operationId}`);
          return structuredClone(operation);
        }
        return null;
      },
      async createOperation(operation: Operation) {
        for (const existing of state.operations.values()) {
          if (existing.companyId === operation.companyId && existing.operationKey === operation.operationKey) {
            throw new Error(`duplicate operation key ${operation.operationKey}`);
          }
        }
        const parsed = operationSchema.parse(operation);
        state.operations.set(parsed.operationId, parsed);
        return parsed;
      },
      async claimDispatch(input: ClaimOperationDispatchInput & { leaseExpiresAt?: string }): Promise<DispatchClaim> {
        const operation = state.operations.get(input.operationId);
        if (operation === undefined) return { kind: 'not_found' };
        requireCompany(input.companyId, operation.companyId, `operation ${input.operationId}`);
        if (operation.status !== input.expectedStatus) {
          return {
            kind: 'blocked',
            reason: isTerminalOperationStatus(operation.status) ? 'terminal_operation' : 'requires_reconciliation',
            detail: `the operation is ${operation.status}, not ${input.expectedStatus}`,
          };
        }
        const lease = state.leases.get(input.operationId);
        if (lease !== undefined && lease.cancelledAt === undefined && Date.parse(lease.expiresAt) > Date.parse(clock.now())) {
          return {
            kind: 'already_claimed',
            operationId: input.operationId,
            claimedAt: lease.claimedAt,
            claimedBy: lease.claimedBy,
          };
        }
        const claimToken = ids.uuid();
        const claimed: Operation = operationSchema.parse({
          ...operation,
          status: 'in_flight',
          statusDetail: 'dispatched',
          requiresReconciliation: false,
        });
        state.operations.set(claimed.operationId, claimed);
        state.leases.set(input.operationId, {
          claimToken,
          claimedBy: input.claimedBy,
          claimedAt: input.claimedAt,
          expiresAt: input.leaseExpiresAt ?? new Date(Date.parse(input.claimedAt) + 30_000).toISOString(),
        });
        // The claim is durable state: it counts once this transaction commits, and the named
        // claim cut fires on that transaction. A claim rolled back above never counts.
        store.committedClaims += 1;
        return { kind: 'claimed', operation: claimed, claimToken, claimedAt: input.claimedAt };
      },
      async reclaimDispatch(input: ClaimOperationDispatchInput & { leaseExpiresAt?: string; expiredClaimToken: string }) {
        const operation = state.operations.get(input.operationId);
        if (operation === undefined) return { kind: 'not_found' };
        requireCompany(input.companyId, operation.companyId, `operation ${input.operationId}`);
        if (operation.status !== input.expectedStatus) {
          return {
            kind: 'blocked',
            reason: isTerminalOperationStatus(operation.status) ? 'terminal_operation' : 'requires_reconciliation',
            detail: `the operation is ${operation.status}, not ${input.expectedStatus}`,
          };
        }
        const lease = state.leases.get(input.operationId);
        if (lease === undefined || lease.claimToken !== input.expiredClaimToken || lease.cancelledAt !== undefined) {
          return {
            kind: 'already_claimed',
            operationId: input.operationId,
            claimedAt: lease?.claimedAt ?? input.claimedAt,
            claimedBy: lease?.claimedBy ?? 'unknown',
          };
        }
        if (Date.parse(lease.expiresAt) > Date.parse(clock.now())) {
          return {
            kind: 'already_claimed',
            operationId: input.operationId,
            claimedAt: lease.claimedAt,
            claimedBy: lease.claimedBy,
          };
        }
        const claimToken = ids.uuid();
        const claimed = operationSchema.parse({ ...operation, status: 'in_flight', statusDetail: 'dispatched' });
        state.operations.set(claimed.operationId, claimed);
        state.leases.set(input.operationId, {
          claimToken,
          claimedBy: input.claimedBy,
          claimedAt: input.claimedAt,
          expiresAt: input.leaseExpiresAt ?? new Date(Date.parse(input.claimedAt) + 30_000).toISOString(),
        });
        // The claim is durable state: it counts once this transaction commits, and the named
        // claim cut fires on that transaction. A claim rolled back above never counts.
        store.committedClaims += 1;
        return { kind: 'claimed', operation: claimed, claimToken, claimedAt: input.claimedAt };
      },
      async readLease(input: { companyId: string; operationId: string }): Promise<LeaseState> {
        const operation = state.operations.get(input.operationId);
        if (operation === undefined) return { kind: 'none' };
        requireCompany(input.companyId, operation.companyId, `operation ${input.operationId}`);
        const lease = state.leases.get(input.operationId);
        if (lease === undefined) return { kind: 'none' };
        if (lease.cancelledAt !== undefined) {
          return {
            kind: 'cancelled',
            claimToken: lease.claimToken,
            cancelledAt: lease.cancelledAt,
            reason: lease.cancelReason ?? 'cancelled',
            ...(lease.handoffId === undefined ? {} : { handoffId: lease.handoffId }),
          };
        }
        if (Date.parse(lease.expiresAt) <= Date.parse(clock.now())) {
          return { kind: 'expired', claimToken: lease.claimToken, expiresAt: lease.expiresAt, claimedBy: lease.claimedBy };
        }
        return { kind: 'held', claimToken: lease.claimToken, expiresAt: lease.expiresAt, claimedBy: lease.claimedBy };
      },
      async cancelLease(input: { companyId: string; operationId: string; reason: string; cancelledAt: string; handoffId?: string }) {
        const operation = state.operations.get(input.operationId);
        if (operation === undefined) throw new Error(`unknown operation ${input.operationId}`);
        requireCompany(input.companyId, operation.companyId, `operation ${input.operationId}`);
        const lease = state.leases.get(input.operationId);
        if (lease !== undefined) {
          lease.cancelledAt = input.cancelledAt;
          lease.cancelReason = input.reason;
          if (input.handoffId !== undefined) lease.handoffId = input.handoffId;
        }
        return operation;
      },
      async recordAttemptResult(input: RecordAttemptResultInput) {
        // The pre-result write cut: the provider answered before this transaction opened, so its
        // write may be durable while the attempt is not. Dying here takes the attempt and the
        // projection back with the transaction, which is what a dead process would leave.
        if (store.crashBeforeRecordingResult) {
          store.crashBeforeRecordingResult = false;
          throw new SimulatedCrash('the process died before recording the attempt result');
        }
        const operation = state.operations.get(input.operationId);
        if (operation === undefined) throw new Error(`unknown operation ${input.operationId}`);
        requireCompany(input.companyId, operation.companyId, `operation ${input.operationId}`);
        const lease = state.leases.get(input.operationId);
        if (lease !== undefined && lease.claimToken !== input.claimToken && lease.cancelledAt === undefined) {
          throw new Error('the claim token does not hold this operation');
        }
        const updated = operationSchema.parse({
          ...operation,
          status: input.status,
          statusDetail: input.statusDetail,
          attempts: [...operation.attempts, input.attempt].slice(-20),
          ...(input.externalReference === undefined ? {} : { externalReference: input.externalReference }),
          requiresReconciliation: input.requiresReconciliation,
        });
        state.operations.set(updated.operationId, updated);
        return updated;
      },
      async recordLookup(input: RecordLookupInput) {
        const operation = state.operations.get(input.operationId);
        if (operation === undefined) throw new Error(`unknown operation ${input.operationId}`);
        requireCompany(input.companyId, operation.companyId, `operation ${input.operationId}`);
        const reconciled = reconcileOperation(operation, {
          found: input.found,
          status: input.status,
          ...(input.externalReference === undefined ? {} : { externalReference: input.externalReference }),
          observedAt: input.observedAt,
        });
        state.operations.set(reconciled.operationId, reconciled);
        return reconciled;
      },
    };

    const audit = {
      async append(event: AuditEvent) {
        state.audits.push(structuredClone(event));
      },
      async listForCase(caseCompanyId: string, caseId: string) {
        return state.audits.filter((event) => event.companyId === caseCompanyId && event.caseId === caseId);
      },
    };

    // The decision ledger, in the same in-memory state as everything else, so a refusal
    // recorded inside a transaction is rolled back with it. `guardLedgerUnavailable` models a
    // store whose ledger cannot take the row at all.
    const guard: EffectGuardScope = {
      async readQuoteBinding() {
        return null;
      },
      async readGuardSettings() {
        return null;
      },
      async appendGuardDecision(decision) {
        if (store.guardLedgerUnavailable) throw new Error('the decision ledger is unavailable');
        state.guardDecisions.push(structuredClone(decision));
        return 'appended';
      },
      async latestGuardDecision(callCompanyId, logicalRequestId, stage) {
        const matching = state.guardDecisions.filter(
          (decision) =>
            decision.companyId === callCompanyId &&
            decision.logicalRequestId === logicalRequestId &&
            decision.stage === stage,
        );
        const latest = matching[matching.length - 1];
        return latest === undefined ? null : structuredClone(latest);
      },
      async recordDispatchRefusal(input: DispatchRefusalInput): Promise<DispatchRefusalAppend> {
        if (store.guardLedgerUnavailable) throw new Error('the decision ledger is unavailable');
        const latest = await guard.latestGuardDecision(input.companyId, input.operationId, 'effect_claim');
        const decisionId = ids.uuid();
        state.guardDecisions.push(
          guardDecisionSchema.parse({
            contractVersion: CONTRACT_VERSION,
            schemaVersion: GUARD_SCHEMA_VERSION,
            decisionId,
            companyId: input.companyId,
            logicalRequestId: input.operationId,
            evaluationSequence: (latest?.evaluationSequence ?? 0) + 1,
            stage: 'effect_claim',
            action: input.action,
            actor: { kind: 'automation' },
            caseId: input.caseId,
            proposalId: input.proposalId,
            operationId: input.operationId,
            ...(latest === null ? {} : { previousDecisionId: latest.decisionId }),
            ...(input.businessDecisionId === undefined
              ? {}
              : { businessDecisionId: input.businessDecisionId }),
            settingsRevision: 0,
            rulesetRelease: GUARD_RULESET_RELEASE,
            outcome: 'block',
            winningRule: input.reasonCode,
            reasonCodes: [input.reasonCode],
            checkedRules: [input.reasonCode],
            matchCounts: [],
            occurredAt: input.occurredAt,
          }),
        );
        return { kind: 'appended', decisionId };
      },
    };

    /**
     * The synthetic origin of one seeded case.
     *
     * It is built from the case registered in this transaction's company, so an id the suite never
     * seeded resolves to nothing and a case from another company is refused. Nothing is stored: the
     * fake has no origin table, and re-deriving the record on every read is the honest stand-in for
     * one.
     */
    const syntheticOrigin = (originCompanyId: string, caseId: string): CaseOriginRecord | null => {
      const serviceCase = state.cases.get(caseId);
      if (serviceCase === undefined) return null;
      requireCompany(originCompanyId, serviceCase.companyId, `case ${caseId}`);
      return caseOriginRecordSchema.parse({
        companyId: serviceCase.companyId,
        caseId: serviceCase.caseId,
        origin: 'legacy_web_chat',
        // Derived, never supplied: the capability is a function of the origin, as the database
        // constraint holds it.
        capability: capabilityForOrigin('legacy_web_chat'),
        classification: 'proven',
        writerGeneration: CASE_ORIGIN_WRITER_GENERATION,
        classifiedAt: serviceCase.createdAt,
        evidence: [
          { kind: 'writer_declaration', reference: FAKE_ORIGIN_WRITER, observedAt: serviceCase.createdAt },
        ],
      });
    };

    const origin: CaseOriginRepository = {
      // A read of an in-memory case, not a locked row: `read` and `lock` are the same lookup here
      // because the fake serialises whole transactions. Neither implies durability.
      read: async (originCompanyId, caseId) => syntheticOrigin(originCompanyId, caseId),
      lock: async (originCompanyId, caseId) => syntheticOrigin(originCompanyId, caseId),
      async lockOperation(originCompanyId, operationId) {
        const operation = state.operations.get(operationId);
        if (operation === undefined) return null;
        requireCompany(originCompanyId, operation.companyId, `operation ${operationId}`);
        // The binding is the operation's real case from the seeded association. A wildcard case
        // here would let a dispatch prove a capability the fake never stored.
        const record = syntheticOrigin(originCompanyId, operation.caseId);
        if (record === null) {
          throw new Error(`operation ${operationId} is bound to unseeded case ${operation.caseId}`);
        }
        return { operationId: operation.operationId, caseId: operation.caseId, origin: record };
      },
      async authorizeBookingMutation(input) {
        const record = syntheticOrigin(input.companyId, input.caseId);
        if (record === null) {
          throw new Error(`case ${input.caseId} is not seeded, so the fake cannot resolve ${input.purpose}`);
        }
        if (input.operationId !== undefined) {
          const operation = state.operations.get(input.operationId);
          if (operation === undefined) {
            throw new Error(`operation ${input.operationId} is not seeded, so the fake cannot resolve ${input.purpose}`);
          }
          requireCompany(input.companyId, operation.companyId, `operation ${input.operationId}`);
          if (operation.caseId !== input.caseId) {
            throw new Error(`operation ${input.operationId} is not bound to case ${input.caseId}`);
          }
        }
        // Every seeded case is the proven legacy booking path, so the ceiling admits the mutation.
        return { allowed: true, origin: record };
      },
      async fenceQueuedEffects() {
        // Fencing commits one durable refusal per queued operation. The fake has no refusal ledger
        // and no quarantine row, so it refuses to stand in for that rather than return a count
        // nothing recorded.
        throw new Error('the fake case origin repository does not support fenceQueuedEffects');
      },
    };

    return {
      context: {
        transactionId: ids.uuid(),
        companyId,
        startedAt: clock.now(),
      },
      cases,
      deliveries,
      ownership,
      operations,
      origin,
      audit,
      guard,
      async loadDispatchContext(input: {
        companyId: string;
        operationId: string;
        actorId: string;
        now: string;
      }): Promise<
        | { kind: 'found'; context: DispatchContext }
        | { kind: 'operation_not_found' }
        | { kind: 'actor_not_found' }
        | { kind: 'case_not_found' }
        | { kind: 'proposal_not_found' }
      > {
        const operation = state.operations.get(input.operationId);
        if (operation === undefined) return { kind: 'operation_not_found' };
        requireCompany(input.companyId, operation.companyId, `operation ${input.operationId}`);

        const actor = state.actors.get(input.actorId);
        if (actor === undefined) return { kind: 'actor_not_found' };
        requireCompany(input.companyId, actor.companyId, `actor ${input.actorId}`);

        const serviceCase = state.cases.get(operation.caseId);
        if (serviceCase === undefined) return { kind: 'case_not_found' };

        const proposal = state.proposals.get(operation.proposalId);
        if (proposal === undefined) return { kind: 'proposal_not_found' };

        const verification = state.verifications.get(serviceCase.verification.verificationId) ?? null;
        const decision = state.decisions.get(proposal.proposalId) ?? null;
        const approval = state.approvals.get(proposal.proposalId) ?? null;
        const handoff = state.handoffs.get(serviceCase.caseId) ?? null;

        return {
          kind: 'found',
          context: {
            actor: structuredClone(actor),
            serviceCase: structuredClone(serviceCase),
            verification: verification === null ? null : verificationSchema.parse(verification),
            proposal: structuredClone(proposal),
            operation: structuredClone(operation),
            decision: decision === null ? null : structuredClone(decision),
            approval: approval === null ? null : structuredClone(approval),
            handoff: handoff === null ? null : structuredClone(handoff),
            now: input.now,
          },
        };
      },
    } as ExecutionScope;
  }
}

export type FakeBehaviour = 'confirm' | 'reject' | 'fail' | 'timeout_after_apply' | 'crash_before_call';

export interface FakeApply {
  readonly status: 'confirmed' | 'rejected' | 'failed';
  readonly reference?: string;
}

/**
 * A provider fake with the two guarantees that matter to execution.
 *
 * `appliedWrites` counts actual writes at the backend, so a test can assert "at most one
 * customer-visible change" independently of how many calls were attempted. With
 * `idempotentWrite` a repeat of a key returns the first outcome without applying again;
 * with `lookupSupported` the provider can answer what happened to a key.
 */
export class FakeConnector implements ExecutionConnectorPort {
  readonly connectorId = 'booking-fake';
  readonly guarantees: ConnectorGuarantees;
  readonly calls: { call: ExecutionCall; operationKey: string; correlationId: string }[] = [];
  readonly lookups: string[] = [];
  readonly backend = new Map<string, FakeApply>();
  appliedWrites = 0;
  behaviour: FakeBehaviour = 'confirm';
  lookupMode: 'answer' | 'unavailable' | 'throw' = 'answer';
  /** Resolve to let a paused dispatch continue; models a slow provider. */
  gate?: Promise<void>;

  constructor(
    guaranteeOptions: Omit<ConnectorGuarantees, 'connectorId'>,
    private readonly clock: ExecutionClock,
  ) {
    this.guarantees = { connectorId: this.connectorId, ...guaranteeOptions };
  }

  /** Change what the provider promises between calls. */
  setGuarantees(options: Partial<Omit<ConnectorGuarantees, 'connectorId'>>): void {
    Object.assign(this.guarantees, options);
  }

  async execute(
    call: ExecutionCall,
    context: {
      companyId: string;
      caseId: string;
      correlationId: string;
      operationId?: string;
      operationKey: string;
    },
  ): Promise<ConnectorExecutionResult<unknown>> {
    this.calls.push({ call, operationKey: context.operationKey, correlationId: context.correlationId });
    if (this.gate !== undefined) await this.gate;

    const observedAt = this.clock.now();
    if (this.behaviour === 'crash_before_call') {
      throw new SimulatedCrash('the worker died before the request reached the provider');
    }

    const existing = this.backend.get(context.operationKey);
    if (existing !== undefined && this.guarantees.idempotentWrite) {
      if (existing.status === 'confirmed' && existing.reference !== undefined) {
        return { status: 'confirmed', externalReference: existing.reference, observedAt };
      }
      return (
        this.behaviour === 'reject'
          ? {
              status: 'rejected',
              observedAt,
              error: { code: 'already_rejected', detail: 'the provider rejected this key earlier', retryable: false },
            }
          : {
              status: 'failed',
              observedAt,
              error: { code: 'already_failed', detail: 'the provider failed this key earlier', retryable: false },
            }
      ) as ConnectorExecutionResult<unknown>;
    }

    switch (this.behaviour) {
      case 'confirm': {
        const reference = `BK-${9000 + this.appliedWrites + 1}`;
        this.backend.set(context.operationKey, { status: 'confirmed', reference });
        this.appliedWrites += 1;
        return { status: 'confirmed', externalReference: reference, observedAt };
      }
      case 'reject':
        this.backend.set(context.operationKey, { status: 'rejected' });
        return {
          status: 'rejected',
          observedAt,
          error: { code: 'slot_unavailable', detail: 'the requested slot was taken', retryable: false },
        };
      case 'fail':
        this.backend.set(context.operationKey, { status: 'failed' });
        return {
          status: 'failed',
          observedAt,
          error: { code: 'provider_error', detail: 'the provider failed to apply the change', retryable: true },
        };
      case 'timeout_after_apply': {
        const reference = `BK-${9000 + this.appliedWrites + 1}`;
        this.backend.set(context.operationKey, { status: 'confirmed', reference });
        this.appliedWrites += 1;
        return {
          status: 'unknown',
          observedAt,
          reason: 'timeout',
          error: { code: 'gateway_timeout', detail: 'the provider did not answer before the deadline', retryable: false },
        };
      }
      default:
        throw new SimulatedCrash('unreachable behaviour');
    }
  }

  async lookupByOperationKey(
    operationKey: string,
    _context: { companyId: string; caseId: string; correlationId: string },
  ): Promise<ConnectorLookupResult> {
    this.lookups.push(operationKey);
    const observedAt = this.clock.now();
    if (this.lookupMode === 'throw') throw new SimulatedCrash('the lookup call never completed');
    if (this.lookupMode === 'unavailable') {
      return {
        status: 'unavailable',
        observedAt,
        error: { code: 'lookup_unavailable', detail: 'the provider status endpoint is down', retryable: true },
      };
    }
    const record = this.backend.get(operationKey);
    if (record === undefined) return { status: 'not_found', observedAt };
    if (record.status === 'confirmed' && record.reference !== undefined) {
      return {
        status: 'found',
        observedAt,
        lookup: { found: true, operationKey, status: 'confirmed', externalReference: record.reference },
      };
    }
    return {
      status: 'found',
      observedAt,
      lookup: { found: true, operationKey, status: record.status },
    };
  }
}

/** A policy registry that serves whatever the test sets. */
export class FakePolicyRegistry implements PolicyRegistryPort {
  private records = new Map<string, CurrentPolicyRecord | null>();

  set(action: string, record: CurrentPolicyRecord | null): void {
    this.records.set(action, record);
  }

  async current(input: { companyId: string; action: string }): Promise<CurrentPolicyRecord | null> {
    return this.records.get(input.action) ?? null;
  }
}
