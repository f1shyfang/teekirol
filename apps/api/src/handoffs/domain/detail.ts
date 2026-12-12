import {
  confirmationMatchesProposal,
  isUnknownOutcome,
  planOperationRetry,
  type ActionKind,
  type Approval,
  type AuditEvent,
  type CaseOwner,
  type CaseSnapshot,
  type CaseStatus,
  type Handoff,
  type HandoffReason,
  type HandoffStatus,
  type Money,
  type Operation,
  type OperationStatus,
  type PolicyOutcome,
  type ServiceCase,
  type Verification,
  type Workflow,
} from '@teekirol/shared-types';

import type { CoordinationOperatorView } from '../../coordination/ports.js';
import { dispatchedOperationIds, evaluateReleaseInterlock, type ReleaseInterlock } from './release.js';

/** The verification status a handoff summary reports, derived from the scoped record. */
export type VerificationSummaryStatus = Handoff['summary']['verificationStatus'];

export function verificationStatusOf(snapshot: CaseSnapshot, now: string): VerificationSummaryStatus {
  return verificationSummaryStatus(snapshot.verification, now);
}

/**
 * The same mapping, asked of one verification record rather than a whole snapshot.
 *
 * A caller that already holds the case (its `verification` carries the record's status and
 * expiry) asks the identical question without assembling a snapshot, so the two callers
 * cannot disagree about what "verified" means.
 */
export function verificationSummaryStatus(
  verification: Pick<Verification, 'status' | 'expiresAt'> | undefined,
  now: string,
): VerificationSummaryStatus {
  if (verification === undefined) return 'not_started';
  switch (verification.status) {
    case 'succeeded':
      return Date.parse(now) > Date.parse(verification.expiresAt) ? 'expired' : 'verified';
    case 'pending':
      return 'pending';
    case 'expired':
      return 'expired';
    case 'failed':
    case 'locked':
    case 'abandoned':
      return 'failed';
  }
}

/** A digest short enough for a one-line operator sentence, still identifiable. */
export function shortDigest(digest: string): string {
  if (digest.length <= 20) return digest;
  return `${digest.slice(0, 14)}…${digest.slice(-4)}`;
}

/**
 * The next step an operator is given.
 *
 * Everything here is read from the case snapshot. A record-based fact outranks the text
 * captured at handoff time, so an operator who opens a case after a timeout sees the
 * reconciliation instruction rather than the older "continue the request" note.
 */
export function deriveNextStep(snapshot: CaseSnapshot, now: string): string {
  const { case: serviceCase } = snapshot;
  if (serviceCase.status === 'resolved' || serviceCase.status === 'closed') {
    return 'This request is resolved. No further action is required.';
  }

  const verificationStatus = verificationStatusOf(snapshot, now);
  if (verificationStatus !== 'verified') {
    return `Identity is ${verificationStatus.replace('_', ' ')} for this case. Start the company verification flow before disclosing account details.`;
  }

  const uncertain = snapshot.operations.filter(isUnknownOutcome);
  if (uncertain.length > 0) {
    return `Operation ${uncertain[0].operationKey} has an unknown outcome. Check the backend record before anything else.`;
  }

  const dispatched = snapshot.operations.filter(
    (operation) => operation.status === 'in_flight' || (operation.status === 'pending' && operation.statusDetail === 'dispatched'),
  );
  if (dispatched.length > 0) {
    return `Operation ${dispatched[0].operationKey} is in progress. Wait for its result, then confirm it with the customer.`;
  }

  if (snapshot.approval !== undefined && snapshot.approval.status === 'pending') {
    return `Decide the ${snapshot.approval.requirement.approverRole} approval for ${snapshot.proposal?.action ?? 'the action'} bound to ${shortDigest(snapshot.approval.parametersDigest)}.`;
  }

  if (snapshot.handoff !== undefined) {
    return snapshot.handoff.summary.nextStep;
  }

  switch (serviceCase.lastConfirmedStep.step) {
    case 'request_opened':
    case 'identity_verified':
      return 'Read the live record for the request, then present the options and any fee to the customer.';
    case 'options_presented':
      return 'Capture the customer’s choice, then confirm the exact parameters and material effects.';
    case 'parameters_confirmed':
      return 'The customer confirmed these parameters. Continue from them; do not ask for a second confirmation unless a parameter changes.';
    case 'dispatched':
      return 'Check the backend reference for the dispatched operation, then report the outcome to the customer.';
    case 'outcome_confirmed':
      return 'Report the confirmed outcome and reference to the customer, then close the case.';
    case 'handoff':
      return 'Continue the request with the customer; an operator owns the case.';
  }
  return 'Review the request and choose the next action.';
}

export interface VerificationView {
  readonly verificationId: string;
  readonly status: Verification['status'];
  readonly level: Verification['level'];
  readonly scope: Verification['scope'];
  readonly attempts: Verification['attempts'];
  readonly startedAt: string;
  readonly expiresAt: string;
  readonly completedAt?: string;
  readonly expiredAtRead: boolean;
}

export interface ConfirmationView {
  readonly confirmationId: string;
  readonly proposalId: string;
  readonly action: ActionKind;
  readonly workflow: Workflow;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly parametersDigest: string;
  readonly confirmedAt: string;
  readonly channel: string;
  readonly confirmedByKind: 'customer' | 'operator';
  readonly materialEffects: readonly string[];
  /** False when the parameters changed after the customer confirmed. */
  readonly boundToCurrentParameters: boolean;
}

export interface PolicyView {
  readonly decisionId: string;
  readonly outcome: PolicyOutcome;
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
  readonly status: Approval['status'];
  readonly requirement: { readonly approverRole: string; readonly threshold?: Money };
  readonly requestedAt: string;
  readonly requestedByKind: 'automation' | 'operator';
  readonly decidedBy?: { readonly actorId: string; readonly role: string };
  readonly decidedAt?: string;
  readonly note?: string;
  readonly validUntil?: string;
  /** False when the approval is bound to parameters that are no longer current. */
  readonly boundToCurrentProposal: boolean;
}

export interface OperationView {
  readonly operationId: string;
  readonly operationKey: string;
  readonly action: ActionKind;
  readonly status: OperationStatus;
  readonly statusDetail: Operation['statusDetail'];
  readonly requestedAt: string;
  readonly attemptCount: number;
  readonly externalReference?: string;
  readonly requiresReconciliation: boolean;
  readonly uncertain: boolean;
  readonly connector: Operation['connector'];
  readonly retry: 'allowed' | 'forbidden' | 'reconcile_first';
  readonly retryReason: string;
  readonly lastReconciledAt?: string;
}

export interface AuditSummaryView {
  readonly eventId: string;
  readonly kind: AuditEvent['kind'];
  readonly occurredAt: string;
  readonly actorId?: string;
  readonly operationId?: string;
}

export interface OwnershipView {
  readonly owner: CaseOwner;
  readonly claimVersion: number;
  readonly automationPaused: boolean;
  readonly isYours: boolean;
  readonly dispatchedOperationIds: readonly string[];
  readonly release: ReleaseInterlock;
}

export interface OperatorCapabilities {
  readonly canWrite: boolean;
  readonly canApprove: boolean;
  readonly isAssignedToYou: boolean;
  readonly canClaim: boolean;
  readonly canRelease: boolean;
  readonly canReconcile: boolean;
  readonly canRecordManualOutcome: boolean;
}

export interface HandoffView {
  readonly handoffId: string;
  readonly reason: HandoffReason;
  readonly status: HandoffStatus;
  readonly requestedBy: Handoff['requestedBy'];
  readonly assignedTo?: Handoff['assignedTo'];
  readonly createdAt: string;
  readonly acceptedAt?: string;
  readonly completedAt?: string;
  readonly automationPaused: boolean;
  readonly summary: Handoff['summary'];
}

export interface CaseDetailView {
  readonly case: ServiceCase;
  readonly status: CaseStatus;
  readonly handoff: HandoffView | null;
  readonly verification: VerificationView | null;
  readonly priorConfirmation: ConfirmationView | null;
  readonly policy: PolicyView | null;
  readonly approvals: readonly ApprovalView[];
  readonly operations: readonly OperationView[];
  readonly uncertainOperations: readonly OperationView[];
  readonly ownership: OwnershipView;
  readonly nextStep: string;
  readonly attemptedOperationIds: readonly string[];
  readonly auditTrail: readonly AuditSummaryView[];
  readonly capabilities: OperatorCapabilities;
  /**
   * The outreach inquiry for this case: source, state, pending effect and next step.
   *
   * Null when the deployment has no team flow or the case never had an inquiry, so the rest
   * of the detail view is unchanged.
   */
  readonly coordination: CoordinationOperatorView | null;
}

export interface BuildCaseDetailInput {
  readonly snapshot: CaseSnapshot;
  readonly approvals: readonly Approval[];
  readonly audit: readonly AuditEvent[];
  readonly operatorId: string;
  readonly capabilities: OperatorCapabilities;
  readonly now: string;
  readonly coordination?: CoordinationOperatorView | null;
  /** Why an outreach send blocks release, when one does. */
  readonly coordinationReleaseBlocker?: string | null;
  /** Number of audit events kept in the detail view, newest last. */
  readonly auditLimit?: number;
}

/** Fixed copy for a value the guard refuses to project. It carries no case content. */
export const WITHHELD_DETAIL_TEXT = 'Withheld under the current content policy.';

/** Decides one displayed value: the safe text, or `null` when it must not be shown. */
export type DetailFieldReview = (fieldKey: string, text: string) => Promise<string | null>;

/**
 * Re-decide every free-text value an operator reads before the view is returned.
 *
 * The detail view shows text that was written under earlier revisions and text that came from
 * a connector: the case's request summary, the handoff next step and request, the derived
 * instruction, an approval note, an operation's status detail and backend reference. Each is
 * projected under the current revision here — after the operator's authorization, before the
 * console renders it — and a value that is refused becomes fixed copy. Nothing stored is
 * rewritten, and a refusal never repeats the value it withheld.
 */
export async function guardCaseDetail(
  view: CaseDetailView,
  review: DetailFieldReview,
): Promise<CaseDetailView> {
  const keep = async (fieldKey: string, text: string): Promise<string> => {
    const guarded = await review(fieldKey, text);
    return guarded ?? WITHHELD_DETAIL_TEXT;
  };
  const keepOptional = async (fieldKey: string, text: string): Promise<string | null> => {
    // An absent value stays absent: withholding is not an invitation to invent one.
    if (text.length === 0) return text;
    return review(fieldKey, text);
  };

  // The request summary is the customer's own wording, captured before the current
  // revision. It is shown as a legacy projection here; the stored case is untouched.
  const serviceCase = {
    ...view.case,
    request: {
      ...view.case.request,
      summary: await keep('case.request.summary', view.case.request.summary),
    },
  };

  const handoff =
    view.handoff === null
      ? null
      : {
          ...view.handoff,
          summary: {
            ...view.handoff.summary,
            request: await keep(`handoff.request:${view.handoff.handoffId}`, view.handoff.summary.request),
            nextStep: await keep(
              `handoff.nextStep:${view.handoff.handoffId}`,
              view.handoff.summary.nextStep,
            ),
          },
        };

  const approvals = [];
  for (const approval of view.approvals) {
    if (approval.note === undefined) {
      approvals.push(approval);
      continue;
    }
    const note = await keepOptional(`approval.note:${approval.approvalId}`, approval.note);
    approvals.push({ ...approval, ...(note === null ? {} : { note }) });
  }

  // `statusDetail` is a closed set validated by the operation schema, so it is reported as
  // recorded; the backend reference is free text from a connector and is projected here.
  const operations = [];
  for (const operation of view.operations) {
    const externalReference =
      operation.externalReference === undefined
        ? null
        : await keepOptional(
            `operation.externalReference:${operation.operationId}`,
            operation.externalReference,
          );
    operations.push({
      ...operation,
      ...(externalReference === null ? {} : { externalReference }),
    });
  }

  return {
    ...view,
    case: serviceCase,
    nextStep: await keep('case.nextStep', view.nextStep),
    handoff,
    approvals,
    operations,
    uncertainOperations: operations.filter((operation) => operation.uncertain),
  };
}

function toVerificationView(verification: Verification, now: string): VerificationView {
  return {
    verificationId: verification.verificationId,
    status: verification.status,
    level: verification.level,
    scope: verification.scope,
    attempts: verification.attempts,
    startedAt: verification.startedAt,
    expiresAt: verification.expiresAt,
    ...(verification.completedAt === undefined ? {} : { completedAt: verification.completedAt }),
    expiredAtRead: Date.parse(now) > Date.parse(verification.expiresAt),
  };
}

function toConfirmationView(snapshot: CaseSnapshot): ConfirmationView | null {
  const proposal = snapshot.proposal;
  if (proposal === undefined || proposal.confirmation === undefined) return null;
  const confirmation = proposal.confirmation;
  return {
    confirmationId: confirmation.confirmationId,
    proposalId: proposal.proposalId,
    action: proposal.action,
    workflow: proposal.workflow,
    parameters: proposal.parameters,
    parametersDigest: proposal.parametersDigest,
    confirmedAt: confirmation.confirmedAt,
    channel: confirmation.channel,
    confirmedByKind: confirmation.confirmedBy.kind,
    materialEffects: confirmation.materialEffects,
    boundToCurrentParameters: confirmationMatchesProposal(proposal),
  };
}

function toPolicyView(snapshot: CaseSnapshot): PolicyView | null {
  const decision = snapshot.decision;
  if (decision === undefined) return null;
  return {
    decisionId: decision.decisionId,
    outcome: decision.outcome,
    policyId: decision.policy.policyId,
    policyVersion: decision.policy.version,
    evaluatedAt: decision.evaluatedAt,
    reasonCode: decision.reason.code,
    reasonDetail: decision.reason.detail,
    ...(decision.approvalRequirement === undefined ? {} : { approvalRequirement: decision.approvalRequirement }),
    ...(decision.conflicts === undefined ? {} : { conflicts: decision.conflicts }),
  };
}

export function buildApprovalView(approval: Approval, snapshot: CaseSnapshot): ApprovalView {
  const proposal = snapshot.proposal;
  const boundToCurrentProposal =
    proposal !== undefined &&
    approval.proposalId === proposal.proposalId &&
    approval.parametersDigest === proposal.parametersDigest;
  return {
    approvalId: approval.approvalId,
    proposalId: approval.proposalId,
    decisionId: approval.decisionId,
    parametersDigest: approval.parametersDigest,
    status: approval.status,
    requirement: approval.requirement,
    requestedAt: approval.requestedAt,
    requestedByKind: approval.requestedBy.kind,
    ...(approval.decision === undefined
      ? {}
      : { decidedBy: approval.decision.decidedBy, decidedAt: approval.decision.decidedAt }),
    ...(approval.decision?.note === undefined ? {} : { note: approval.decision.note }),
    ...(approval.authorization?.validUntil === undefined
      ? {}
      : { validUntil: approval.authorization.validUntil }),
    boundToCurrentProposal,
  };
}

export function buildOperationView(operation: Operation): OperationView {
  const plan = planOperationRetry(operation);
  return {
    operationId: operation.operationId,
    operationKey: operation.operationKey,
    action: operation.action,
    status: operation.status,
    statusDetail: operation.statusDetail,
    requestedAt: operation.requestedAt,
    attemptCount: operation.attempts.length,
    ...(operation.externalReference === undefined ? {} : { externalReference: operation.externalReference }),
    requiresReconciliation: operation.requiresReconciliation,
    uncertain: isUnknownOutcome(operation),
    connector: operation.connector,
    retry: plan.retry,
    retryReason: plan.reason,
    ...(operation.lastReconciledAt === undefined ? {} : { lastReconciledAt: operation.lastReconciledAt }),
  };
}

export function buildHandoffView(handoff: Handoff): HandoffView {
  return {
    handoffId: handoff.handoffId,
    reason: handoff.reason,
    status: handoff.status,
    requestedBy: handoff.requestedBy,
    ...(handoff.assignedTo === undefined ? {} : { assignedTo: handoff.assignedTo }),
    createdAt: handoff.createdAt,
    ...(handoff.acceptedAt === undefined ? {} : { acceptedAt: handoff.acceptedAt }),
    ...(handoff.completedAt === undefined ? {} : { completedAt: handoff.completedAt }),
    automationPaused: handoff.automationPaused,
    summary: handoff.summary,
  };
}

/** Build the operator's actionable view of one case from the shared aggregate. */
export function buildCaseDetail(input: BuildCaseDetailInput): CaseDetailView {
  const { snapshot, operatorId, now } = input;
  const operations = snapshot.operations.map(buildOperationView);
  const auditLimit = input.auditLimit ?? 20;
  const auditTail = input.audit
    .slice()
    .sort((a, b) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt))
    .slice(-auditLimit);

  return {
    case: snapshot.case,
    status: snapshot.case.status,
    handoff: snapshot.handoff === undefined ? null : buildHandoffView(snapshot.handoff),
    verification:
      snapshot.verification === undefined ? null : toVerificationView(snapshot.verification, now),
    priorConfirmation: toConfirmationView(snapshot),
    policy: toPolicyView(snapshot),
    approvals: input.approvals.map((approval) => buildApprovalView(approval, snapshot)),
    operations,
    uncertainOperations: operations.filter((operation) => operation.uncertain),
    ownership: {
      owner: snapshot.case.owner,
      claimVersion: snapshot.case.owner.claimVersion,
      automationPaused: snapshot.case.owner.automationPaused,
      isYours: snapshot.case.owner.kind === 'operator' && snapshot.case.owner.ownerId === operatorId,
      dispatchedOperationIds: dispatchedOperationIds(snapshot.operations),
      release: evaluateReleaseInterlock({
        owner: snapshot.case.owner,
        handoff: snapshot.handoff ?? null,
        operations: snapshot.operations,
        operatorId,
        coordinationReleaseBlocker: input.coordinationReleaseBlocker ?? null,
      }),
    },
    nextStep: deriveNextStep(snapshot, now),
    attemptedOperationIds: snapshot.operations.map((operation) => operation.operationId),
    auditTrail: auditTail.map((event) => ({
      eventId: event.eventId,
      kind: event.kind,
      occurredAt: event.occurredAt,
      ...(event.actorId === undefined ? {} : { actorId: event.actorId }),
      ...(event.operationId === undefined ? {} : { operationId: event.operationId }),
    })),
    capabilities: input.capabilities,
    coordination: input.coordination ?? null,
  };
}
