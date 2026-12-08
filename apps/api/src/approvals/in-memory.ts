import type { Approval, AuditEvent, ServiceCase } from '@teekirol/shared-types';

import type {
  ApprovalAuditPort,
  ApprovalCaseContext,
  ApprovalCaseStore,
  ApprovalStore,
  GetCaseInput,
  SetCaseStatusInput,
} from './ports.js';

/**
 * In-memory adapters for the approvals ports.
 *
 * These exist for local development and for the tests in this package: they let the
 * approval flow run end to end before the persistence owner lands the PostgreSQL
 * implementation. They are not durable, do not survive a restart, and must not be
 * registered in a deployed environment — the module requires the real adapters to be
 * passed in explicitly.
 */

export class InMemoryApprovalStore implements ApprovalStore {
  private readonly approvals = new Map<string, Approval>();

  async findById(companyId: string, approvalId: string): Promise<Approval | null> {
    const approval = this.approvals.get(approvalId);
    if (approval === undefined || approval.companyId !== companyId) return null;
    return approval;
  }

  async listPending(companyId: string): Promise<readonly Approval[]> {
    return [...this.approvals.values()]
      .filter((approval) => approval.companyId === companyId && approval.status === 'pending')
      .sort((left, right) => (left.requestedAt < right.requestedAt ? -1 : left.requestedAt > right.requestedAt ? 1 : 0));
  }

  async save(approval: Approval): Promise<Approval> {
    this.approvals.set(approval.approvalId, approval);
    return approval;
  }
}

export class InMemoryApprovalCaseStore implements ApprovalCaseStore {
  private readonly cases = new Map<string, ApprovalCaseContext>();
  private readonly statuses = new Map<string, ServiceCase['status']>();

  seed(context: ApprovalCaseContext): void {
    this.cases.set(`${context.companyId}:${context.caseId}`, context);
  }

  statusOf(companyId: string, caseId: string): ServiceCase['status'] | undefined {
    return this.statuses.get(`${companyId}:${caseId}`);
  }

  async readApprovalContext(input: GetCaseInput): Promise<ApprovalCaseContext | null> {
    return this.cases.get(`${input.companyId}:${input.caseId}`) ?? null;
  }

  async setStatus(input: SetCaseStatusInput): Promise<void> {
    this.statuses.set(`${input.companyId}:${input.caseId}`, input.status);
  }
}

export class InMemoryApprovalAudit implements ApprovalAuditPort {
  readonly events: AuditEvent[] = [];

  async append(event: AuditEvent): Promise<void> {
    this.events.push(event);
  }

  /** Events recorded for one case, in the order they were appended. */
  forCase(caseId: string): readonly AuditEvent[] {
    return this.events.filter((event) => event.caseId === caseId);
  }
}
