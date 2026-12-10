/**
 * Server-side client for the operator handoff endpoints.
 *
 * The view shapes mirror `apps/api/src/handoffs` (contract v1). Field names are kept
 * identical so a change on either side is a one-line diff, and only the fields these
 * routes render are declared.
 *
 * The API base URL comes from `TEEKIROL_API_URL`. Sessions are carried as a bearer token
 * read from the operator cookie; nothing here invents an identity, so an unauthenticated
 * request fails closed.
 */

const API_BASE_URL = process.env.TEEKIROL_API_URL ?? 'http://localhost:3001';

export type CaseStatus =
  | 'open'
  | 'awaiting_customer'
  | 'awaiting_operator'
  | 'awaiting_approval'
  | 'awaiting_backend'
  | 'resolved'
  | 'closed'
  | 'handed_off';

export type Workflow = 'update_booking' | 'issue_refund' | 'replace_card' | 'verify_identity';

export type WaitReason =
  | 'uncertain_operation'
  | 'approval_required'
  | 'identity_unresolved'
  | 'customer_requested_transfer'
  | 'awaiting_operator'
  | 'awaiting_backend'
  | 'awaiting_customer'
  | 'automation'
  | 'resolved';

export type OperationStatus = 'pending' | 'in_flight' | 'confirmed' | 'rejected' | 'failed' | 'unknown';

export type ApprovalStatus = 'pending' | 'approved' | 'rejected' | 'expired';

export interface Money {
  readonly amountMinor: number;
  readonly currency: string;
}

export interface CaseOwnerView {
  readonly kind: 'automation' | 'operator';
  readonly ownerId?: string;
  readonly claimedAt?: string;
  readonly claimVersion: number;
  readonly automationPaused: boolean;
}

export interface ConfirmedStepView {
  readonly stepId: string;
  readonly step: string;
  readonly recordedAt: string;
  readonly operationId?: string;
}

export interface ServiceCaseView {
  readonly caseId: string;
  readonly companyId: string;
  readonly status: CaseStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly workflow: Workflow;
  readonly primaryChannel: string;
  readonly request: { readonly summary: string; readonly details?: Record<string, unknown> };
  readonly owner: CaseOwnerView;
  readonly participants: readonly {
    readonly participantId: string;
    readonly role: string;
    readonly channelAddress: { readonly channel: string; readonly address: string };
  }[];
  readonly lastConfirmedStep: ConfirmedStepView;
}

export interface HandoffView {
  readonly handoffId: string;
  readonly reason: string;
  readonly status: string;
  readonly requestedBy: { readonly kind: 'customer' | 'automation' | 'operator'; readonly actorId?: string };
  readonly assignedTo?: { readonly operatorId: string; readonly queueId?: string };
  readonly createdAt: string;
  readonly acceptedAt?: string;
  readonly completedAt?: string;
  readonly automationPaused: boolean;
  readonly summary: {
    readonly request: string;
    readonly verificationStatus: string;
    readonly policyDecisionId?: string;
    readonly attemptedOperationIds: readonly string[];
    readonly nextStep: string;
  };
}

export interface CaseQueueEntry {
  readonly caseId: string;
  readonly companyId: string;
  readonly workflow: Workflow;
  readonly primaryChannel: string;
  readonly status: CaseStatus;
  readonly requestSummary: string;
  readonly waitReason: WaitReason;
  readonly owner: CaseOwnerView;
  readonly assignedOperatorId?: string;
  readonly assignedToYou: boolean;
  readonly handoff: {
    readonly handoffId: string;
    readonly reason: string;
    readonly status: string;
    readonly requestedByKind: string;
    readonly createdAt: string;
  } | null;
  readonly pendingOperationCount: number;
  readonly inFlightOperationCount: number;
  readonly uncertainOperationCount: number;
  readonly pendingApprovalCount: number;
  readonly lastConfirmedStep: ConfirmedStepView;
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

export interface VerificationView {
  readonly verificationId: string;
  readonly status: string;
  readonly level: string;
  readonly scope: { readonly resourceType: string; readonly resourceId: string; readonly actions: readonly string[] };
  readonly attempts: { readonly used: number; readonly limit: number };
  readonly startedAt: string;
  readonly expiresAt: string;
  readonly completedAt?: string;
  readonly expiredAtRead: boolean;
}

export interface ConfirmationView {
  readonly confirmationId: string;
  readonly proposalId: string;
  readonly action: string;
  readonly workflow: string;
  readonly parameters: Record<string, unknown>;
  readonly parametersDigest: string;
  readonly confirmedAt: string;
  readonly channel: string;
  readonly confirmedByKind: 'customer' | 'operator';
  readonly materialEffects: readonly string[];
  readonly boundToCurrentParameters: boolean;
}

export interface PolicyView {
  readonly decisionId: string;
  readonly outcome: 'allow' | 'deny' | 'require_approval' | 'review';
  readonly policyId: string;
  readonly policyVersion: string;
  readonly evaluatedAt: string;
  readonly reasonCode: string;
  readonly reasonDetail: string;
  readonly approvalRequirement?: { readonly approverRole: string; readonly threshold?: Money };
  readonly conflicts?: readonly { readonly ruleId: string; readonly description: string }[];
}

export interface ApprovalView {
  readonly approvalId: string;
  readonly proposalId: string;
  readonly decisionId: string;
  readonly parametersDigest: string;
  readonly status: ApprovalStatus;
  readonly requirement: { readonly approverRole: string; readonly threshold?: Money };
  readonly requestedAt: string;
  readonly requestedByKind: 'automation' | 'operator';
  readonly decidedBy?: { readonly actorId: string; readonly role: string };
  readonly decidedAt?: string;
  readonly note?: string;
  readonly validUntil?: string;
  readonly boundToCurrentProposal: boolean;
}

export interface OperationView {
  readonly operationId: string;
  readonly operationKey: string;
  readonly action: string;
  readonly status: OperationStatus;
  readonly statusDetail: string;
  readonly requestedAt: string;
  readonly attemptCount: number;
  readonly externalReference?: string;
  readonly requiresReconciliation: boolean;
  readonly uncertain: boolean;
  readonly connector: { readonly connectorId: string; readonly idempotentWrite: boolean; readonly lookupSupported: boolean };
  readonly retry: 'allowed' | 'forbidden' | 'reconcile_first';
  readonly retryReason: string;
  readonly lastReconciledAt?: string;
}

export interface CaseDetailView {
  readonly case: ServiceCaseView;
  readonly status: CaseStatus;
  readonly handoff: HandoffView | null;
  readonly verification: VerificationView | null;
  readonly priorConfirmation: ConfirmationView | null;
  readonly policy: PolicyView | null;
  readonly approvals: readonly ApprovalView[];
  readonly operations: readonly OperationView[];
  readonly uncertainOperations: readonly OperationView[];
  readonly ownership: {
    readonly owner: CaseOwnerView;
    readonly claimVersion: number;
    readonly automationPaused: boolean;
    readonly isYours: boolean;
    readonly dispatchedOperationIds: readonly string[];
    readonly release: { readonly allowed: boolean; readonly reason?: string; readonly detail?: string };
  };
  readonly nextStep: string;
  readonly attemptedOperationIds: readonly string[];
  readonly auditTrail: readonly {
    readonly eventId: string;
    readonly kind: string;
    readonly occurredAt: string;
    readonly actorId?: string;
    readonly operationId?: string;
  }[];
  readonly capabilities: {
    readonly canWrite: boolean;
    readonly canApprove: boolean;
    readonly isAssignedToYou: boolean;
    readonly canClaim: boolean;
    readonly canRelease: boolean;
    readonly canReconcile: boolean;
    readonly canRecordManualOutcome: boolean;
  };
  /** The team inquiry: source, state, pending effect and the next step. */
  readonly coordination: CoordinationOperatorView | null;
}

/**
 * The merchant inquiry as the operator console reads it.
 *
 * Mirrors `CoordinationOperatorView` in `apps/api/src/coordination/ports.ts`. It names a
 * merchant and a state, never a task, routing or provider identifier.
 */
export interface CoordinationOperatorView {
  readonly state: 'pending' | 'waiting_on_merchant' | 'answered' | 'cancelled' | 'needs_review';
  readonly source: string;
  readonly merchantDisplayName: string | null;
  readonly question: string | null;
  readonly consentStatus: 'proposed' | 'active' | 'revoked' | 'declined' | 'expired' | null;
  readonly consentExpiresAt: string | null;
  readonly consentedAt: string | null;
  readonly pendingEffect: boolean;
  readonly deliveryState: string | null;
  readonly publication: string | null;
  readonly answer: string | null;
  readonly evidenceState: string | null;
  readonly nextStep: string;
  readonly canCancel: boolean;
  readonly canReconcile: boolean;
  /**
   * True only for a held inquiry this operator may re-open: nothing in flight, a review a
   * settled receipt can answer, no published result, write authority over the case and current
   * ownership of it.
   */
  readonly canResume: boolean;
  /**
   * Why the resume is not offered, in plain words, or null when it is offered or there is
   * nothing to explain. It is null outside operator review, so an answered or cancelled
   * inquiry reads without a rule restated beside it.
   */
  readonly resumeBlockedReason: string | null;
  readonly releaseBlockedReason: string | null;
}

/**
 * What one explicit check of this case's merchant send reports.
 *
 * Mirrors `CoordinationReconciliation` in `apps/api/src/coordination/ports.ts`. `reconciled`
 * is the count the coordinator's own pass settled, so it never credits this click with a send
 * something else resolved first; the before and after counts are this case's own state around
 * the pass, which is what lets the notice tell the two apart.
 */
export interface CoordinationReconciliation {
  readonly caseId: string;
  readonly outstandingBefore: number;
  readonly outstandingAfter: number;
  readonly reconciled: number;
}

/** What one reconciliation answers with: the updated view and the pass that produced it. */
export interface CoordinationReconciledView extends CoordinationOperatorView {
  readonly reconciliation: CoordinationReconciliation;
}

export interface CaseOwnershipState {
  readonly caseId: string;
  readonly companyId: string;
  readonly owner: CaseOwnerView;
  readonly claimVersion: number;
  readonly handoff: HandoffView | null;
  readonly automatedWritesPaused: boolean;
  readonly newDispatchBlocked: boolean;
  readonly preservedDispatchIds: readonly string[];
  readonly changedAt: string;
}

export interface HandoffRequestOutcome {
  readonly handoff: HandoffView;
  readonly reused: boolean;
}

export type ApiResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly status: number;
      readonly code: string;
      readonly message: string;
      /** The service's own explanation, when it sent one beside the message. */
      readonly detail?: string;
    };

export async function loadQueue(token: string, search: URLSearchParams): Promise<ApiResult<CaseQueueView>> {
  const query = search.toString();
  return request<CaseQueueView>(token, `/operator/cases${query.length === 0 ? '' : `?${query}`}`);
}

export function loadCase(token: string, caseId: string): Promise<ApiResult<CaseDetailView>> {
  return request<CaseDetailView>(token, `/operator/cases/${encodeURIComponent(caseId)}`);
}

export function claimCase(
  token: string,
  caseId: string,
  expectedClaimVersion: number,
): Promise<ApiResult<CaseOwnershipState>> {
  return request<CaseOwnershipState>(token, `/operator/cases/${encodeURIComponent(caseId)}/claim`, {
    method: 'POST',
    body: JSON.stringify({ expectedClaimVersion }),
  });
}

export function releaseCase(
  token: string,
  caseId: string,
  expectedClaimVersion: number,
  note: string | undefined,
): Promise<ApiResult<CaseOwnershipState>> {
  return request<CaseOwnershipState>(token, `/operator/cases/${encodeURIComponent(caseId)}/release`, {
    method: 'POST',
    body: JSON.stringify({ expectedClaimVersion, ...(note === undefined ? {} : { note }) }),
  });
}

export function decideApproval(
  token: string,
  caseId: string,
  approvalId: string,
  body: { decision: 'approved' | 'rejected'; parametersDigest: string; note?: string },
): Promise<ApiResult<ApprovalView>> {
  return request<ApprovalView>(
    token,
    `/operator/cases/${encodeURIComponent(caseId)}/approvals/${encodeURIComponent(approvalId)}/decision`,
    { method: 'POST', body: JSON.stringify(body) },
  );
}

export function reconcileOperation(
  token: string,
  caseId: string,
  operationId: string,
): Promise<ApiResult<OperationView>> {
  return request<OperationView>(
    token,
    `/operator/cases/${encodeURIComponent(caseId)}/operations/${encodeURIComponent(operationId)}/reconcile`,
    { method: 'POST' },
  );
}

export function recordManualOutcome(
  token: string,
  caseId: string,
  operationId: string,
  body: { outcome: 'confirmed' | 'not_applied'; externalReference?: string; note: string },
): Promise<ApiResult<OperationView>> {
  return request<OperationView>(
    token,
    `/operator/cases/${encodeURIComponent(caseId)}/operations/${encodeURIComponent(operationId)}/manual-outcome`,
    { method: 'POST', body: JSON.stringify(body) },
  );
}

export function cancelCoordination(
  token: string,
  caseId: string,
  reason: string | undefined,
): Promise<ApiResult<CoordinationOperatorView>> {
  return request<CoordinationOperatorView>(
    token,
    `/operator/cases/${encodeURIComponent(caseId)}/coordination/cancel`,
    { method: 'POST', body: JSON.stringify(reason === undefined ? {} : { reason }) },
  );
}

export function reconcileCoordination(
  token: string,
  caseId: string,
): Promise<ApiResult<CoordinationReconciledView>> {
  return request<CoordinationReconciledView>(
    token,
    `/operator/cases/${encodeURIComponent(caseId)}/coordination/reconcile`,
    { method: 'POST' },
  );
}

/**
 * Re-open the case's held merchant inquiry.
 *
 * The server answers who may ask and whether the inquiry is eligible, and the coordinator
 * re-checks every gate at the transition, so this call is the operator's request rather than a
 * permission. The case has to be claimed by this operator first; a refusal comes back as an
 * error message naming what still holds the case.
 */
export function resumeCoordination(
  token: string,
  caseId: string,
): Promise<ApiResult<CoordinationOperatorView>> {
  return request<CoordinationOperatorView>(
    token,
    `/operator/cases/${encodeURIComponent(caseId)}/coordination/resume`,
    { method: 'POST' },
  );
}

export function requestTransfer(
  token: string,
  caseId: string,
  body: { reason: string; nextStep?: string },
): Promise<ApiResult<HandoffRequestOutcome>> {
  return request<HandoffRequestOutcome>(token, `/operator/cases/${encodeURIComponent(caseId)}/transfers`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

/** Send one authenticated request and read the shared `{ data }` / `{ error }` envelope. */
export async function request<T>(token: string, path: string, init: RequestInit = {}): Promise<ApiResult<T>> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}${path}`, {
      ...init,
      headers: {
        accept: 'application/json',
        authorization: `Bearer ${token}`,
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
    });
  } catch {
    return {
      ok: false,
      status: 503,
      code: 'upstream_unavailable',
      message: 'The operator service could not be reached. Try again.',
    };
  }

  const payload = (await response.json().catch(() => null)) as unknown;
  if (!response.ok) {
    const detail = readErrorDetail(payload);
    return {
      ok: false,
      status: response.status,
      code: readErrorCode(payload),
      message: readErrorMessage(payload, response.status),
      ...(detail === undefined ? {} : { detail }),
    };
  }
  const envelope = payload as { data?: T } | null;
  if (envelope === null || envelope.data === undefined) {
    return {
      ok: false,
      status: 502,
      code: 'invalid_response',
      message: 'The operator service returned an unexpected response. Try again.',
    };
  }
  return { ok: true, data: envelope.data };
}

function readErrorCode(payload: unknown): string {
  if (typeof payload !== 'object' || payload === null) return 'unknown';
  const error = (payload as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) return 'unknown';
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : 'unknown';
}

function readErrorDetail(payload: unknown): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined;
  const error = (payload as { error?: unknown }).error;
  if (typeof error !== 'object' || error === null) return undefined;
  const detail = (error as { detail?: unknown }).detail;
  return typeof detail === 'string' && detail.length > 0 ? detail : undefined;
}

function readErrorMessage(payload: unknown, status: number): string {
  if (typeof payload === 'object' && payload !== null) {
    const error = (payload as { error?: unknown }).error;
    if (typeof error === 'object' && error !== null) {
      const message = (error as { message?: unknown }).message;
      if (typeof message === 'string' && message.length > 0) return message;
    }
  }
  return `The operator service answered ${status}. Try again.`;
}
