/**
 * Row ⇄ contract mapping.
 *
 * Reads assemble the contract document from columns and parse it with the shared
 * schema, so a stored row that no longer matches v1 fails as
 * `contract_violation` rather than reaching a customer. Writes map the same
 * fields the other way, and the timestamps become `Date` at the boundary.
 */
import type {
  ActionProposalRecord,
  ApprovalRecord,
  AuditEventRecord,
  CaseLinkedChannel,
  CaseMessage,
  CaseParticipant,
  ConfirmationRecord,
  HandoffRecord,
  Operation as OperationRow,
  OperationAttempt,
  PolicyDecisionRecord,
  ServiceCase as ServiceCaseRow,
  VerificationRecord,
} from '@prisma/client';
import { Prisma } from '@prisma/client';

import {
  CONTRACT_VERSION,
  actionProposalSchema,
  approvalSchema,
  auditEventSchema,
  caseSchema,
  confirmationSchema,
  handoffSchema,
  inboundMessageSchema,
  operationSchema,
  outboundMessageSchema,
  policyDecisionSchema,
  verificationSchema,
} from '@teekirol/shared-types';
import type {
  ActionProposal,
  Approval,
  AuditEvent,
  CaseOwner,
  Confirmation,
  Handoff,
  InboundMessage,
  Operation as OperationDocument,
  OutboundMessage,
  PolicyDecision,
  ServiceCase,
  Verification,
} from '@teekirol/shared-types';

import { projectStoredResolutionClaim } from '@teekirol/guardrails';

import { actionKindFromDb, actionKindToDb, parseContract, toDate, toDateOrNull, toIso, toIsoOrNull } from './contract.js';
import { contractViolation } from './errors.js';

export type JsonValue = Prisma.JsonValue;

/** Nullable JSON input: JSON `null` must not be confused with "column absent". */
export function jsonInput(value: unknown): Prisma.InputJsonValue {
  return value as Prisma.InputJsonValue;
}

export function jsonInputOrNull(value: unknown): Prisma.InputJsonValue | typeof Prisma.JsonNull {
  return value === null || value === undefined ? Prisma.JsonNull : jsonInput(value);
}

// ---------------------------------------------------------------------------
// Case aggregate
// ---------------------------------------------------------------------------

export interface CaseChildren {
  readonly participants: CaseParticipant[];
  readonly linkedChannels: CaseLinkedChannel[];
  readonly decisions: PolicyDecisionRecord[];
  readonly operations: OperationRow[];
}

export function toCaseOwner(row: ServiceCaseRow): CaseOwner {
  return {
    kind: row.ownerKind,
    ...(row.ownerId === null ? {} : { ownerId: row.ownerId }),
    ...(row.ownerClaimedAt === null ? {} : { claimedAt: toIso(row.ownerClaimedAt) }),
    claimVersion: row.claimVersion,
    automationPaused: row.automationPaused,
  };
}

/**
 * The stored request details, when they are the object map the case contract carries.
 *
 * A legacy row can hold the sanitation pass's fixed marker string in this column, which is not
 * a details map. The case, its participants and its operations are real, so the unreadable
 * details are omitted — exactly as a quarantined audit detail is — instead of failing the whole
 * case read. The stored row and its quarantine record are untouched.
 */
function safeCaseDetails(details: ServiceCaseRow['requestDetails']): Record<string, unknown> | undefined {
  if (details === null || details === undefined) return undefined;
  if (typeof details !== 'object' || Array.isArray(details)) return undefined;
  return details as Record<string, unknown>;
}

export function toServiceCase(row: ServiceCaseRow, children: CaseChildren): ServiceCase {
  // Every operation the case holds, oldest first. Callers that only care about
  // unresolved work filter on `status`; the contract's `pendingActions` example
  // records a confirmed operation alongside a pending one.
  const pendingActions = children.operations
    .slice()
    .sort((left, right) => left.requestedAt.getTime() - right.requestedAt.getTime())
    .slice(0, 20)
    .map((operation) => ({
      operationId: operation.operationId,
      action: actionKindFromDb(operation.action),
      status: operation.status,
      requiresReconciliation: operation.requiresReconciliation,
    }));

  return parseContract(
    caseSchema,
    {
      contractVersion: CONTRACT_VERSION,
      caseId: row.caseId,
      companyId: row.companyId,
      status: row.status,
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
      workflow: row.workflow,
      request: {
        summary: row.requestSummary,
        ...(safeCaseDetails(row.requestDetails) === undefined
          ? {}
          : { details: safeCaseDetails(row.requestDetails) }),
      },
      primaryChannel: row.primaryChannel,
      owner: toCaseOwner(row),
      participants: children.participants
        .slice()
        .sort((left, right) => left.participantId.localeCompare(right.participantId))
        .map((participant) => ({
          participantId: participant.participantId,
          ...(participant.actorId === null ? {} : { actorId: participant.actorId }),
          role: participant.role,
          channelAddress: { channel: participant.channel, address: participant.address },
          ...(participant.verifiedAt === null ? {} : { verifiedAt: toIso(participant.verifiedAt) }),
          ...(participant.verificationId === null ? {} : { verificationId: participant.verificationId }),
        })),
      linkedChannels: children.linkedChannels
        .slice()
        .sort(
          (left, right) =>
            left.linkedAt.getTime() - right.linkedAt.getTime() || left.channel.localeCompare(right.channel),
        )
        .map((linked) => ({
          channelAddress: { channel: linked.channel, address: linked.address },
          linkedAt: toIso(linked.linkedAt),
          verificationId: linked.verificationId,
        })),
      verification: {
        verificationId: row.verificationId,
        status: row.verificationStatus,
        expiresAt: toIso(row.verificationExpiresAt),
      },
      decisions: children.decisions
        .slice()
        .sort((left, right) => left.evaluatedAt.getTime() - right.evaluatedAt.getTime())
        .map((decision) => ({
          decisionId: decision.decisionId,
          outcome: decision.outcome,
          policyVersion: decision.policyVersion,
        })),
      pendingActions,
      lastConfirmedStep: {
        stepId: row.lastStepId,
        step: row.lastStep,
        recordedAt: toIso(row.lastStepRecordedAt),
        ...(row.lastStepOperationId === null ? {} : { operationId: row.lastStepOperationId }),
      },
    },
    'case',
  );
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

export function toVerification(row: VerificationRecord): Verification {
  if (row.secretsRecorded) {
    throw contractViolation('verification rows must never carry secrets', {
      verificationId: row.verificationId,
    });
  }
  return parseContract(
    verificationSchema,
    {
      contractVersion: CONTRACT_VERSION,
      verificationId: row.verificationId,
      companyId: row.companyId,
      ...(row.caseId === null ? {} : { caseId: row.caseId }),
      subjectActorId: row.subjectActorId,
      workflow: row.workflow,
      scope: {
        resourceType: row.scopeResourceType,
        resourceId: row.scopeResourceId,
        actions: row.scopeActions.map(actionKindFromDb),
      },
      level: row.level,
      status: row.status,
      attempts: { used: row.attemptsUsed, limit: row.attemptsLimit },
      startedAt: toIso(row.startedAt),
      expiresAt: toIso(row.expiresAt),
      ...(row.completedAt === null ? {} : { completedAt: toIso(row.completedAt) }),
      ...(row.failureReason === null ? {} : { failureReason: row.failureReason }),
      secretsRecorded: false,
    },
    'verification',
  );
}

export function toConfirmation(row: ConfirmationRecord): Confirmation {
  return parseContract(
    confirmationSchema,
    {
      contractVersion: CONTRACT_VERSION,
      confirmationId: row.confirmationId,
      proposalId: row.proposalId,
      parametersDigest: row.parametersDigest,
      confirmedBy: { actorId: row.confirmedByActorId, kind: row.confirmedByKind },
      confirmedAt: toIso(row.confirmedAt),
      channel: row.channel,
      materialEffects: row.materialEffects,
    },
    'confirmation',
  );
}

export function toProposal(row: ActionProposalRecord, confirmation: Confirmation | null): ActionProposal {
  return parseContract(
    actionProposalSchema,
    {
      contractVersion: CONTRACT_VERSION,
      proposalId: row.proposalId,
      caseId: row.caseId,
      companyId: row.companyId,
      workflow: row.workflow,
      action: actionKindFromDb(row.action),
      proposedBy: {
        kind: row.proposedByKind,
        ...(row.proposedByActorId === null ? {} : { actorId: row.proposedByActorId }),
      },
      proposedAt: toIso(row.proposedAt),
      parameters: row.parameters,
      parametersDigest: row.parametersDigest,
      status: row.status,
      ...(confirmation === null ? {} : { confirmation }),
    },
    'action proposal',
  );
}

export function toPolicyDecision(row: PolicyDecisionRecord): PolicyDecision {
  return parseContract(
    policyDecisionSchema,
    {
      contractVersion: CONTRACT_VERSION,
      decisionId: row.decisionId,
      companyId: row.companyId,
      caseId: row.caseId,
      proposalId: row.proposalId,
      action: actionKindFromDb(row.action),
      evaluatedAt: toIso(row.evaluatedAt),
      policy: {
        policyId: row.policyId,
        version: row.policyVersion,
        ...(row.policyEffectiveFrom === null ? {} : { effectiveFrom: toIso(row.policyEffectiveFrom) }),
      },
      outcome: row.outcome,
      reason: { code: row.reasonCode, detail: row.reasonDetail },
      parametersDigest: row.parametersDigest,
      ...(row.approvalRequirement === null ? {} : { approvalRequirement: row.approvalRequirement }),
      ...(row.conflicts === null ? {} : { conflicts: row.conflicts }),
    },
    'policy decision',
  );
}

export function toApproval(row: ApprovalRecord): Approval {
  return parseContract(
    approvalSchema,
    {
      contractVersion: CONTRACT_VERSION,
      approvalId: row.approvalId,
      companyId: row.companyId,
      caseId: row.caseId,
      proposalId: row.proposalId,
      decisionId: row.decisionId,
      parametersDigest: row.parametersDigest,
      requestedAt: toIso(row.requestedAt),
      requestedBy: {
        kind: row.requestedByKind,
        ...(row.requestedByActorId === null ? {} : { actorId: row.requestedByActorId }),
      },
      requirement: row.requirement,
      status: row.status,
      ...(row.decidedByActorId === null || row.decidedByRole === null || row.decidedAt === null
        ? {}
        : {
            decision: {
              decidedBy: { actorId: row.decidedByActorId, role: row.decidedByRole },
              decidedAt: toIso(row.decidedAt),
              ...(row.decisionNote === null ? {} : { note: row.decisionNote }),
            },
          }),
      ...(row.authorizationValidUntil === null
        ? {}
        : { authorization: { validUntil: toIso(row.authorizationValidUntil) } }),
    },
    'approval',
  );
}

export function toOperation(row: OperationRow, attempts: OperationAttempt[]): OperationDocument {
  return parseContract(
    operationSchema,
    {
      contractVersion: CONTRACT_VERSION,
      operationId: row.operationId,
      operationKey: row.operationKey,
      companyId: row.companyId,
      caseId: row.caseId,
      proposalId: row.proposalId,
      action: actionKindFromDb(row.action),
      parametersDigest: row.parametersDigest,
      requestedAt: toIso(row.requestedAt),
      status: row.status,
      statusDetail: row.statusDetail,
      attempts: attempts
        .slice()
        .sort((left, right) => left.attemptNumber - right.attemptNumber)
        .map((attempt) => ({
          attemptNumber: attempt.attemptNumber,
          operationKey: attempt.operationKey,
          startedAt: toIso(attempt.startedAt),
          ...(attempt.finishedAt === null ? {} : { finishedAt: toIso(attempt.finishedAt) }),
          outcome: attempt.outcome,
        })),
      ...(row.externalReference === null ? {} : { externalReference: row.externalReference }),
      requiresReconciliation: row.requiresReconciliation,
      connector: {
        connectorId: row.connectorId,
        idempotentWrite: row.connectorIdempotentWrite,
        lookupSupported: row.connectorLookupSupported,
      },
      ...(row.lastReconciledAt === null ? {} : { lastReconciledAt: toIso(row.lastReconciledAt) }),
    },
    'operation',
  );
}

export function toHandoff(row: HandoffRecord): Handoff {
  return parseContract(
    handoffSchema,
    {
      contractVersion: CONTRACT_VERSION,
      handoffId: row.handoffId,
      companyId: row.companyId,
      caseId: row.caseId,
      createdAt: toIso(row.createdAt),
      reason: row.reason,
      status: row.status,
      requestedBy: {
        kind: row.requestedByKind,
        ...(row.requestedByActorId === null ? {} : { actorId: row.requestedByActorId }),
      },
      ...(row.assignedOperatorId === null
        ? {}
        : {
            assignedTo: {
              operatorId: row.assignedOperatorId,
              ...(row.assignedQueueId === null ? {} : { queueId: row.assignedQueueId }),
            },
          }),
      summary: {
        request: row.summaryRequest,
        verificationStatus: row.summaryVerificationStatus,
        ...(row.summaryPolicyDecisionId === null ? {} : { policyDecisionId: row.summaryPolicyDecisionId }),
        attemptedOperationIds: row.summaryAttemptedOperationIds,
        nextStep: row.summaryNextStep,
      },
      automationPaused: row.automationPaused,
      ...(row.acceptedAt === null ? {} : { acceptedAt: toIso(row.acceptedAt) }),
      ...(row.completedAt === null ? {} : { completedAt: toIso(row.completedAt) }),
    },
    'handoff',
  );
}

export function toAuditEvent(row: AuditEventRecord): AuditEvent {
  return parseContract(
    auditEventSchema,
    {
      contractVersion: CONTRACT_VERSION,
      eventId: row.eventId,
      companyId: row.companyId,
      caseId: row.caseId,
      occurredAt: toIso(row.occurredAt),
      kind: row.kind,
      ...(row.actorId === null ? {} : { actorId: row.actorId }),
      ...(row.operationId === null ? {} : { operationId: row.operationId }),
      ...(row.details === null ? {} : { details: row.details }),
    },
    'audit event',
  );
}

export function toInboundMessage(row: CaseMessage): InboundMessage {
  if (
    row.direction !== 'inbound' ||
    row.deliveryId === null ||
    row.receivedAt === null ||
    row.deliveryAuthenticated === null ||
    row.deliveryAttempts === null
  ) {
    throw contractViolation('message row is not a delivery-backed inbound message', {
      messageId: row.messageId,
    });
  }
  return parseContract(
    inboundMessageSchema,
    {
      contractVersion: CONTRACT_VERSION,
      messageId: row.messageId,
      companyId: row.companyId,
      delivery: {
        channel: row.channel,
        deliveryId: row.deliveryId,
        receivedAt: toIso(row.receivedAt),
        ...(row.deliveryProvider === null ? {} : { provider: row.deliveryProvider }),
        authenticated: row.deliveryAuthenticated,
        attempts: row.deliveryAttempts,
      },
      from: { channel: row.channel, address: row.address },
      ...(row.caseId === null ? {} : { caseId: row.caseId }),
      ...(row.senderActorId === null ? {} : { senderActorId: row.senderActorId }),
      contentType: row.contentKind,
      text: row.text,
      ...(row.consentStatus === null
        ? {}
        : {
            consent: {
              status: row.consentStatus,
              ...(row.consentCapturedAt === null ? {} : { capturedAt: toIso(row.consentCapturedAt) }),
              ...(row.consentId === null ? {} : { consentId: row.consentId }),
            },
          }),
    },
    'inbound message',
  );
}

export function toOutboundMessage(row: CaseMessage): OutboundMessage {
  if (row.direction !== 'outbound' || row.caseId === null || row.status === null || row.resolutionClaimKind === null) {
    throw contractViolation('message row is not a case-linked outbound message', {
      messageId: row.messageId,
    });
  }
  return parseContract(
    outboundMessageSchema,
    {
      contractVersion: CONTRACT_VERSION,
      messageId: row.messageId,
      companyId: row.companyId,
      caseId: row.caseId,
      ...(row.inReplyToMessageId === null ? {} : { inReplyToMessageId: row.inReplyToMessageId }),
      to: { channel: row.channel, address: row.address },
      createdAt: toIso(row.createdAt),
      status: row.status,
      content: {
        kind: row.contentKind,
        text: row.text,
        ...(row.templateId === null ? {} : { templateId: row.templateId }),
      },
      // A legacy claim the guard cannot publish — quarantined, or never the contract's shape —
      // is served as the neutral claim rather than making the whole reply unreadable. The
      // stored row and its quarantine record keep the history; the reader sees no assertion.
      resolutionClaim: projectStoredResolutionClaim(row.resolutionClaim, row.resolutionClaimKind),
    },
    'outbound message',
  );
}

// ---------------------------------------------------------------------------
// Write-side field maps
// ---------------------------------------------------------------------------

export function actionParameters(parameters: unknown): Prisma.InputJsonValue {
  return jsonInput(parameters);
}

export { actionKindFromDb, actionKindToDb, toDate, toDateOrNull, toIso, toIsoOrNull };
