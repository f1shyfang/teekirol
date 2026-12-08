import type { CaseOwner, CaseStatus, Channel, Handoff, HandoffReason, HandoffStatus, ServiceCase, Workflow } from '@teekirol/shared-types';

import type { CaseQueueSource } from './ports.js';

/**
 * Why a case is in the operator queue, in the order the queue sorts it.
 *
 * The reason is derived from records (open handoff, uncertain operations, pending
 * approvals, case status), not from what a customer or a channel adapter claims.
 */
export type QueueWaitReason =
  | 'uncertain_operation'
  | 'approval_required'
  | 'identity_unresolved'
  | 'customer_requested_transfer'
  | 'awaiting_operator'
  | 'awaiting_backend'
  | 'awaiting_customer'
  | 'automation'
  | 'resolved';

const WAIT_REASON_PRIORITY: Readonly<Record<QueueWaitReason, number>> = {
  uncertain_operation: 0,
  approval_required: 1,
  identity_unresolved: 2,
  customer_requested_transfer: 3,
  awaiting_operator: 4,
  awaiting_backend: 5,
  awaiting_customer: 6,
  automation: 7,
  resolved: 8,
};

export interface QueueHandoffSummary {
  readonly handoffId: string;
  readonly reason: HandoffReason;
  readonly status: HandoffStatus;
  readonly requestedByKind: Handoff['requestedBy']['kind'];
  readonly createdAt: string;
}

export interface CaseQueueEntry {
  readonly caseId: string;
  readonly companyId: string;
  readonly workflow: Workflow;
  readonly primaryChannel: Channel;
  readonly status: CaseStatus;
  readonly requestSummary: string;
  readonly waitReason: QueueWaitReason;
  readonly owner: CaseOwner;
  readonly assignedOperatorId?: string;
  /** True when the signed-in operator is the current owner. */
  readonly assignedToYou: boolean;
  readonly handoff: QueueHandoffSummary | null;
  readonly pendingOperationCount: number;
  readonly inFlightOperationCount: number;
  readonly uncertainOperationCount: number;
  readonly pendingApprovalCount: number;
  readonly lastConfirmedStep: ServiceCase['lastConfirmedStep'];
  readonly queuedSince: string;
  readonly updatedAt: string;
}

export interface CaseQueueView {
  readonly companyId: string;
  readonly generatedAt: string;
  readonly entries: readonly CaseQueueEntry[];
  readonly totalMatched: number;
  readonly truncated: boolean;
}

export interface CaseQueueQuery {
  readonly statuses?: readonly CaseStatus[];
  readonly workflow?: Workflow;
  readonly waitReasons?: readonly QueueWaitReason[];
  /** `me` limits the queue to cases already owned by the signed-in operator. */
  readonly assignedTo?: 'me' | 'anyone';
  readonly limit?: number;
}

export const DEFAULT_QUEUE_LIMIT = 50;
export const MAX_QUEUE_LIMIT = 200;

function waitReasonFromHandoff(handoff: Handoff): QueueWaitReason {
  if (handoff.requestedBy.kind === 'customer') return 'customer_requested_transfer';
  switch (handoff.reason) {
    case 'customer_request':
      return 'customer_requested_transfer';
    case 'approval_required':
      return 'approval_required';
    case 'identity_unresolved':
      return 'identity_unresolved';
    case 'uncertain_operation':
      return 'uncertain_operation';
    case 'cannot_complete':
    case 'policy_review':
      return 'awaiting_operator';
  }
}

/**
 * Derive the queue reason.
 *
 * An uncertain write outranks every other label: money or a booking slot may already have
 * changed, and an operator has to look at that before anything else. A pending approval
 * comes next. An open handoff then explains why the case was transferred. The case status
 * is the fallback for cases an operator can pick up without a handoff.
 */
export function queueWaitReason(source: CaseQueueSource): QueueWaitReason {
  if (source.uncertainOperationCount > 0) return 'uncertain_operation';
  if (source.pendingApprovalCount > 0) return 'approval_required';
  if (source.handoff !== null) return waitReasonFromHandoff(source.handoff);
  switch (source.case.status) {
    case 'awaiting_approval':
      return 'approval_required';
    case 'awaiting_operator':
    case 'handed_off':
      return 'awaiting_operator';
    case 'awaiting_backend':
      return 'awaiting_backend';
    case 'awaiting_customer':
      return 'awaiting_customer';
    case 'resolved':
    case 'closed':
      return 'resolved';
    case 'open':
      return 'automation';
  }
}

export function toQueueEntry(source: CaseQueueSource, operatorId = ''): CaseQueueEntry {
  const owner = source.case.owner;
  return {
    caseId: source.case.caseId,
    companyId: source.case.companyId,
    workflow: source.case.workflow,
    primaryChannel: source.case.primaryChannel,
    status: source.case.status,
    requestSummary: source.case.request.summary,
    waitReason: queueWaitReason(source),
    owner,
    ...(owner.kind === 'operator' && owner.ownerId !== undefined ? { assignedOperatorId: owner.ownerId } : {}),
    assignedToYou: owner.kind === 'operator' && owner.ownerId === operatorId,
    handoff:
      source.handoff === null
        ? null
        : {
            handoffId: source.handoff.handoffId,
            reason: source.handoff.reason,
            status: source.handoff.status,
            requestedByKind: source.handoff.requestedBy.kind,
            createdAt: source.handoff.createdAt,
          },
    pendingOperationCount: source.pendingOperationCount,
    inFlightOperationCount: source.inFlightOperationCount,
    uncertainOperationCount: source.uncertainOperationCount,
    pendingApprovalCount: source.pendingApprovalCount,
    lastConfirmedStep: source.case.lastConfirmedStep,
    queuedSince: source.handoff?.createdAt ?? source.case.updatedAt,
    updatedAt: source.case.updatedAt,
  };
}

/** Queue order: most consequential reason first, then the longest wait. */
export function compareQueueEntries(a: CaseQueueEntry, b: CaseQueueEntry): number {
  const priority = WAIT_REASON_PRIORITY[a.waitReason] - WAIT_REASON_PRIORITY[b.waitReason];
  if (priority !== 0) return priority;
  const waited = Date.parse(a.queuedSince) - Date.parse(b.queuedSince);
  if (waited !== 0) return waited;
  return a.caseId.localeCompare(b.caseId);
}

export function normalizeQueueLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_QUEUE_LIMIT;
  const floored = Math.floor(limit);
  if (floored < 1) return 1;
  return Math.min(floored, MAX_QUEUE_LIMIT);
}

export interface BuildQueueViewInput {
  readonly companyId: string;
  readonly generatedAt: string;
  readonly sources: readonly CaseQueueSource[];
  readonly query: CaseQueueQuery;
  readonly operatorId: string;
}

/** Filter, sort and page the queue in memory after the company-scoped read. */
export function buildQueueView(input: BuildQueueViewInput): CaseQueueView {
  const { query, operatorId } = input;
  const entries = input.sources
    .map((source) => toQueueEntry(source, operatorId))
    .filter((entry) => (query.statuses === undefined || query.statuses.includes(entry.status)))
    .filter((entry) => query.workflow === undefined || entry.workflow === query.workflow)
    .filter((entry) => query.waitReasons === undefined || query.waitReasons.includes(entry.waitReason))
    .filter(
      (entry) =>
        query.assignedTo !== 'me' ||
        (entry.owner.kind === 'operator' && entry.owner.ownerId === operatorId),
    )
    .sort(compareQueueEntries);

  const limit = normalizeQueueLimit(query.limit);
  return {
    companyId: input.companyId,
    generatedAt: input.generatedAt,
    entries: entries.slice(0, limit),
    totalMatched: entries.length,
    truncated: entries.length > limit,
  };
}
