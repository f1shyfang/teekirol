import {
  approvalSchema,
  handoffSchema,
  isUnknownOutcome,
  operationSchema,
  reconcileOperation,
  type Approval,
  type AuditEvent,
  type CaseOwner,
  type CaseSnapshot,
  type Handoff,
  type Operation,
  type PolicyDecision,
} from '@teekirol/shared-types';

import type {
  ApprovalDecisionResult,
  CaseQueueSource,
  CaseQueueStoreQuery,
  ClaimCaseInput,
  ClaimCaseResult,
  DecideApprovalInput,
  HandoffRecordPort,
  OperatorApprovalPort,
  OperatorAuditPort,
  OperatorCaseStore,
  OperatorOwnershipPort,
  OperatorTextGuard,
  OperatorTextInput,
  OperatorTextVerdict,
  OperationReviewPort,
  OperationReviewResult,
  RecordManualOutcomeInput,
  ReleaseCaseInput,
  ReleaseCaseResult,
  RequestReconciliationInput,
} from '../domain/ports.js';
import { FIXED_NOW } from './support.js';

export interface StoredCase {
  readonly companyId: string;
  readonly caseId: string;
  snapshot: CaseSnapshot;
  approvals: Approval[];
  audit: AuditEvent[];
}

/**
 * In-memory stand-in for B's repositories.
 *
 * Reads are company scoped exactly as the real store must be; `listQueue` and
 * `findSnapshot` filter on `companyId` rather than on a value the caller passes later.
 */
export class FakeOperatorCaseStore implements OperatorCaseStore {
  private readonly cases = new Map<string, StoredCase>();
  readonly queueQueries: CaseQueueStoreQuery[] = [];

  put(snapshot: CaseSnapshot, approvals: Approval[] = [], audit: AuditEvent[] = []): StoredCase {
    const key = keyOf(snapshot.case.companyId, snapshot.case.caseId);
    const entry: StoredCase = {
      companyId: snapshot.case.companyId,
      caseId: snapshot.case.caseId,
      snapshot,
      approvals,
      audit,
    };
    this.cases.set(key, entry);
    return entry;
  }

  stored(companyId: string, caseId: string): StoredCase | undefined {
    return this.cases.get(keyOf(companyId, caseId));
  }

  all(): StoredCase[] {
    return [...this.cases.values()];
  }

  replaceSnapshot(snapshot: CaseSnapshot): void {
    const entry = this.stored(snapshot.case.companyId, snapshot.case.caseId);
    if (entry === undefined) throw new Error('case is not in the fake store');
    entry.snapshot = snapshot;
  }

  async listQueue(query: CaseQueueStoreQuery): Promise<readonly CaseQueueSource[]> {
    this.queueQueries.push(query);
    return this.all()
      .filter((entry) => entry.companyId === query.companyId)
      .filter((entry) => query.statuses === undefined || query.statuses.includes(entry.snapshot.case.status))
      .filter((entry) => query.workflow === undefined || entry.snapshot.case.workflow === query.workflow)
      .map((entry) => toQueueSource(entry));
  }

  async findSnapshot(companyId: string, caseId: string): Promise<CaseSnapshot | null> {
    return this.stored(companyId, caseId)?.snapshot ?? null;
  }

  async listApprovals(companyId: string, caseId: string): Promise<readonly Approval[]> {
    return this.stored(companyId, caseId)?.approvals ?? [];
  }

  async listAudit(companyId: string, caseId: string): Promise<readonly AuditEvent[]> {
    return this.stored(companyId, caseId)?.audit ?? [];
  }
}

/**
 * A store that ignores the company boundary, used to prove the service filters the
 * result rather than trusting the port.
 */
export class RogueOperatorCaseStore extends FakeOperatorCaseStore {
  override async listQueue(query: CaseQueueStoreQuery): Promise<readonly CaseQueueSource[]> {
    this.queueQueries.push(query);
    return this.all().map((entry) => toQueueSource(entry));
  }
}

function toQueueSource(entry: StoredCase): CaseQueueSource {
  const operations = entry.snapshot.operations;
  return {
    case: entry.snapshot.case,
    handoff: entry.snapshot.handoff ?? null,
    pendingOperationCount: operations.filter((operation) => operation.status === 'pending').length,
    inFlightOperationCount: operations.filter(
      (operation) =>
        operation.status === 'in_flight' ||
        (operation.status === 'pending' && operation.statusDetail === 'dispatched'),
    ).length,
    uncertainOperationCount: operations.filter(isUnknownOutcome).length,
    pendingApprovalCount: entry.approvals.filter((approval) => approval.status === 'pending').length,
  };
}

function keyOf(companyId: string, caseId: string): string {
  return `${companyId}:${caseId}`;
}

/** Ownership transitions and the handoff acceptance they carry, as B will implement them. */
export class FakeOwnership implements OperatorOwnershipPort {
  readonly claims: ClaimCaseInput[] = [];
  readonly releases: ReleaseCaseInput[] = [];
  claimOverride?: (input: ClaimCaseInput) => ClaimCaseResult | undefined;
  releaseOverride?: (input: ReleaseCaseInput) => ReleaseCaseResult | undefined;
  failWith?: Error;

  constructor(private readonly store: FakeOperatorCaseStore) {}

  async claim(input: ClaimCaseInput): Promise<ClaimCaseResult> {
    this.claims.push(input);
    if (this.failWith !== undefined) throw this.failWith;
    const forced = this.claimOverride?.(input);
    if (forced !== undefined) return forced;

    const entry = this.store.stored(input.companyId, input.caseId);
    if (entry === undefined) return { kind: 'stale', owner: automationOwner() };
    const current = entry.snapshot.case.owner;
    if (current.claimVersion !== input.expectedClaimVersion) return { kind: 'stale', owner: current };

    const owner: CaseOwner = {
      kind: 'operator',
      ownerId: input.operatorId,
      claimedAt: input.claimedAt,
      claimVersion: current.claimVersion + 1,
      automationPaused: true,
    };
    let handoff = entry.snapshot.handoff ?? null;
    if (handoff !== null && handoff.handoffId === input.handoffId) {
      handoff = handoffSchema.parse({
        ...handoff,
        status: 'accepted',
        assignedTo: { operatorId: input.operatorId },
        acceptedAt: input.claimedAt,
        automationPaused: true,
      });
    }
    this.store.replaceSnapshot({
      ...entry.snapshot,
      case: { ...entry.snapshot.case, status: 'awaiting_operator', owner, updatedAt: input.claimedAt },
      ...(handoff === null ? {} : { handoff }),
    });
    return { kind: 'claimed', owner, handoff };
  }

  async release(input: ReleaseCaseInput): Promise<ReleaseCaseResult> {
    this.releases.push(input);
    if (this.failWith !== undefined) throw this.failWith;
    const forced = this.releaseOverride?.(input);
    if (forced !== undefined) return forced;

    const entry = this.store.stored(input.companyId, input.caseId);
    if (entry === undefined) return { kind: 'stale', owner: automationOwner() };
    const current = entry.snapshot.case.owner;
    if (current.claimVersion !== input.expectedClaimVersion) return { kind: 'stale', owner: current };

    const owner: CaseOwner = {
      kind: 'automation',
      claimVersion: current.claimVersion + 1,
      automationPaused: false,
    };
    let handoff = entry.snapshot.handoff ?? null;
    if (handoff !== null && handoff.handoffId === input.handoffId) {
      handoff = handoffSchema.parse({
        ...handoff,
        status: 'completed',
        completedAt: input.releasedAt,
        automationPaused: false,
      });
    }
    this.store.replaceSnapshot({
      ...entry.snapshot,
      case: { ...entry.snapshot.case, status: 'open', owner, updatedAt: input.releasedAt },
      ...(handoff === null ? {} : { handoff }),
    });
    return { kind: 'released', owner, handoff };
  }
}

function automationOwner(): CaseOwner {
  return { kind: 'automation', claimVersion: 1, automationPaused: false };
}

/** D's approval service, faked. It re-checks status but leaves role policy to D. */
export class FakeApprovals implements OperatorApprovalPort {
  readonly decisions: DecideApprovalInput[] = [];
  decideOverride?: (input: DecideApprovalInput) => ApprovalDecisionResult | undefined;
  failWith?: Error;

  constructor(private readonly store: FakeOperatorCaseStore) {}

  async listForCase(companyId: string, caseId: string): Promise<readonly Approval[]> {
    return this.store.stored(companyId, caseId)?.approvals ?? [];
  }

  async decide(input: DecideApprovalInput): Promise<ApprovalDecisionResult> {
    this.decisions.push(input);
    if (this.failWith !== undefined) throw this.failWith;
    const forced = this.decideOverride?.(input);
    if (forced !== undefined) return forced;

    const entry = this.store.stored(input.companyId, input.caseId);
    const approval = entry?.approvals.find((candidate) => candidate.approvalId === input.approvalId);
    if (entry === undefined || approval === undefined) return { kind: 'not_found' };
    if (approval.status !== 'pending') {
      return { kind: 'conflict', detail: `the approval is already ${approval.status}` };
    }
    if (approval.parametersDigest !== input.parametersDigest) {
      return { kind: 'stale', approval, detail: 'the approval is bound to different parameters' };
    }
    const decided = approvalSchema.parse({
      ...approval,
      status: input.decision,
      decision: {
        decidedBy: { actorId: input.actor.actorId, role: approval.requirement.approverRole },
        decidedAt: input.decidedAt,
        ...(input.note === undefined ? {} : { note: input.note }),
      },
    });
    entry.approvals = entry.approvals.map((candidate) =>
      candidate.approvalId === decided.approvalId ? decided : candidate,
    );
    return { kind: 'recorded', approval: decided };
  }
}

/** E's reconciliation service, faked: lookup applies the shared decision table. */
export class FakeOperationReview implements OperationReviewPort {
  readonly reconciliations: RequestReconciliationInput[] = [];
  readonly manualOutcomes: RecordManualOutcomeInput[] = [];
  lookupOutcome: { found: boolean; status: Operation['status']; externalReference?: string } = {
    found: true,
    status: 'confirmed',
    externalReference: 'BK-88213',
  };
  failWith?: Error;

  constructor(private readonly store: FakeOperatorCaseStore) {}

  async requestReconciliation(input: RequestReconciliationInput): Promise<OperationReviewResult> {
    this.reconciliations.push(input);
    if (this.failWith !== undefined) throw this.failWith;
    const entry = this.store.stored(input.companyId, input.caseId);
    const operation = entry?.snapshot.operations.find((candidate) => candidate.operationId === input.operationId);
    if (entry === undefined || operation === undefined) return { kind: 'not_found' };
    if (!isUnknownOutcome(operation)) {
      return { kind: 'not_reconcilable', detail: `the operation is ${operation.status}` };
    }

    const updated = reconcileOperation(operation, {
      found: this.lookupOutcome.found,
      status: this.lookupOutcome.status,
      ...(this.lookupOutcome.externalReference === undefined
        ? {}
        : { externalReference: this.lookupOutcome.externalReference }),
      observedAt: FIXED_NOW,
    });
    this.replaceOperation(entry, updated);
    return { kind: 'updated', operation: updated };
  }

  async recordManualOutcome(input: RecordManualOutcomeInput): Promise<OperationReviewResult> {
    this.manualOutcomes.push(input);
    if (this.failWith !== undefined) throw this.failWith;
    const entry = this.store.stored(input.companyId, input.caseId);
    const operation = entry?.snapshot.operations.find((candidate) => candidate.operationId === input.operationId);
    if (entry === undefined || operation === undefined) return { kind: 'not_found' };
    if (!isUnknownOutcome(operation)) {
      return { kind: 'not_reconcilable', detail: `the operation is ${operation.status}` };
    }

    const updated = operationSchema.parse({
      ...operation,
      status: input.outcome === 'confirmed' ? 'confirmed' : 'failed',
      statusDetail: 'reconciled',
      requiresReconciliation: false,
      lastReconciledAt: input.reviewedAt,
      ...(input.externalReference === undefined ? {} : { externalReference: input.externalReference }),
    });
    this.replaceOperation(entry, updated);
    return { kind: 'updated', operation: updated };
  }

  private replaceOperation(entry: StoredCase, operation: Operation): void {
    this.store.replaceSnapshot({
      ...entry.snapshot,
      operations: entry.snapshot.operations.map((candidate) =>
        candidate.operationId === operation.operationId ? operation : candidate,
      ),
    });
  }
}

/** Handoff records written before an operator accepts the case. */
export class FakeHandoffRecords implements HandoffRecordPort {
  readonly created: Handoff[] = [];

  constructor(private readonly store: FakeOperatorCaseStore) {}

  async create(handoff: Handoff): Promise<Handoff> {
    this.created.push(handoff);
    const entry = this.store.stored(handoff.companyId, handoff.caseId);
    if (entry !== undefined) {
      this.store.replaceSnapshot({ ...entry.snapshot, handoff });
    }
    return handoff;
  }

  async findActive(companyId: string, caseId: string): Promise<Handoff | null> {
    const handoff = this.store.stored(companyId, caseId)?.snapshot.handoff;
    if (handoff === undefined) return null;
    return handoff.status === 'completed' || handoff.status === 'cancelled' ? null : handoff;
  }
}

/** Append-only audit, stored with the case so the detail view can read it back. */
export class FakeAudit implements OperatorAuditPort {
  readonly events: AuditEvent[] = [];

  constructor(private readonly store: FakeOperatorCaseStore) {}

  async append(event: AuditEvent): Promise<void> {
    this.events.push(event);
    this.store.stored(event.companyId, event.caseId)?.audit.push(event);
  }
}

/**
 * The operator text guard in tests.
 *
 * It keeps a value verbatim by default, which is what a tenant with no stricter setting does,
 * and records every value it was asked about so a test can prove that authorization ran
 * before the guard was consulted. A test supplies `policy` to refuse one field.
 */
export class FakeTextGuard implements OperatorTextGuard {
  readonly reviewed: OperatorTextInput[] = [];
  policy?: (input: OperatorTextInput) => OperatorTextVerdict | undefined;

  async review(input: OperatorTextInput): Promise<OperatorTextVerdict> {
    this.reviewed.push(input);
    return this.policy?.(input) ?? { kind: 'keep', text: input.text, redacted: false };
  }

  fields(): string[] {
    return this.reviewed.map((input) => input.fieldKey);
  }
}

/** A policy decision swapped into a snapshot, used to model changed parameters. */
export function decisionWithDigest(decision: PolicyDecision, parametersDigest: string): PolicyDecision {
  return { ...decision, parametersDigest };
}
