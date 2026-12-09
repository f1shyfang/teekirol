/**
 * Row/document mapping for the coordination tables.
 *
 * Documents are parsed against the v1 contracts on the way out, so a row that drifts
 * from the published shape fails loudly instead of reaching a customer update. Enum
 * values are stored under their contract spelling wherever PostgreSQL allows it; only
 * the capability and projection kinds need a mapping because their contract values
 * contain a dot.
 */
import type {
  CoordinationAuditEvent as CoordinationAuditRow,
  CoordinationRun as CoordinationRunRow,
  CoordinationTask as CoordinationTaskRow,
  OutreachConsent as OutreachConsentRow,
  OutreachDelivery as OutreachDeliveryRow,
  OutreachEvidence as OutreachEvidenceRow,
  OutreachInboxEvent as OutreachInboxRow,
  OutreachPublication as OutreachPublicationRow,
} from '@prisma/client';

import {
  CONTRACT_VERSION,
  coordinationAuditEventSchema,
  coordinationRunSchema,
  coordinationTaskSchema,
  outreachConsentSchema,
  outreachDeliverySchema,
  outreachEvidenceSchema,
  outreachPublicationSchema,
} from '@teekirol/shared-types';
import type {
  CoordinationAuditEvent,
  CoordinationCapability,
  CoordinationProjection,
  CoordinationRun,
  CoordinationTask,
  OutreachConsent,
  OutreachDelivery,
  OutreachEvidence,
  OutreachInboxEvent,
  OutreachPublication,
  OutreachConsentTerms,
} from '@teekirol/shared-types';

import { parseContract, toIso, toIsoOrNull } from '../contract.js';

const CAPABILITY_TO_DB = {
  'outreach.send': 'outreach_send',
  'evidence.interpret': 'evidence_interpret',
} as const satisfies Readonly<Record<CoordinationCapability, string>>;

const CAPABILITY_FROM_DB = {
  outreach_send: 'outreach.send',
  evidence_interpret: 'evidence.interpret',
} as const;

const PROJECTION_TO_DB = {
  'task.outreach': 'outreach_task',
  'task.evidence': 'evidence_task',
} as const satisfies Readonly<Record<CoordinationProjection, string>>;

const PROJECTION_FROM_DB = {
  outreach_task: 'task.outreach',
  evidence_task: 'task.evidence',
} as const;

export function capabilityToDb(capability: CoordinationCapability): 'outreach_send' | 'evidence_interpret' {
  return CAPABILITY_TO_DB[capability];
}

export function capabilityFromDb(capability: string): CoordinationCapability {
  const mapped = CAPABILITY_FROM_DB[capability as keyof typeof CAPABILITY_FROM_DB];
  if (mapped === undefined) {
    throw new TypeError(`unknown coordination capability ${capability}`);
  }
  return mapped;
}

export function projectionToDb(projection: CoordinationProjection): 'outreach_task' | 'evidence_task' {
  return PROJECTION_TO_DB[projection];
}

export function projectionFromDb(projection: string): CoordinationProjection {
  const mapped = PROJECTION_FROM_DB[projection as keyof typeof PROJECTION_FROM_DB];
  if (mapped === undefined) {
    throw new TypeError(`unknown coordination projection ${projection}`);
  }
  return mapped;
}

export function toRun(row: CoordinationRunRow): CoordinationRun {
  return parseContract(
    coordinationRunSchema,
    {
      contractVersion: CONTRACT_VERSION,
      runId: row.runId,
      companyId: row.companyId,
      caseId: row.caseId,
      requestId: row.requestId,
      requestDigest: row.requestDigest,
      templateId: row.templateId,
      templateVersion: row.templateVersion,
      status: row.status,
      revision: row.revision,
      deadline: toIso(row.deadline),
      createdAt: toIso(row.createdAt),
      updatedAt: toIso(row.updatedAt),
      ...(row.grantId === null ? {} : { grantId: row.grantId }),
      ...(row.publicationId === null ? {} : { publicationId: row.publicationId }),
    },
    'coordination run',
  );
}

export function toTask(row: CoordinationTaskRow): CoordinationTask {
  return parseContract(
    coordinationTaskSchema,
    {
      contractVersion: CONTRACT_VERSION,
      taskId: row.taskId,
      companyId: row.companyId,
      runId: row.runId,
      stepKey: row.stepKey,
      role: row.role,
      capability: capabilityFromDb(row.capability),
      projection: projectionFromDb(row.projection),
      dependsOn: row.dependsOn,
      state: row.state,
      attemptCount: row.attemptCount,
      maxAttempts: row.maxAttempts,
      leaseGeneration: row.leaseGeneration,
      ...(row.nextEligibleAt === null ? {} : { nextEligibleAt: toIso(row.nextEligibleAt) }),
      ...(row.claimToken === null ? {} : { claimToken: row.claimToken }),
      ...(row.claimExpiresAt === null ? {} : { claimExpiresAt: toIso(row.claimExpiresAt) }),
      ...(row.claimedBy === null ? {} : { claimedBy: row.claimedBy }),
      updatedAt: toIso(row.updatedAt),
    },
    'coordination task',
  );
}

export function toConsent(row: OutreachConsentRow): OutreachConsent {
  return parseContract(
    outreachConsentSchema,
    {
      contractVersion: CONTRACT_VERSION,
      grantId: row.grantId,
      proposalId: row.proposalId,
      companyId: row.companyId,
      caseId: row.caseId,
      requestId: row.requestId,
      terms: row.terms as OutreachConsentTerms,
      consentDigest: row.consentDigest,
      proposedAt: toIso(row.proposedAt),
      status: row.status,
      ...(row.grantedByActorId === null ? {} : { grantedBy: { actorId: row.grantedByActorId, kind: 'customer' } }),
      ...(row.sessionBinding === null ? {} : { sessionBinding: row.sessionBinding }),
      ...(row.verificationId === null ? {} : { verificationId: row.verificationId }),
      ...(row.consentedAt === null ? {} : { consentedAt: toIso(row.consentedAt) }),
      ...(row.revokedAt === null ? {} : { revokedAt: toIso(row.revokedAt) }),
      ...(row.revocationReason === null ? {} : { revocationReason: row.revocationReason }),
    },
    'outreach consent',
  );
}

export function toDelivery(row: OutreachDeliveryRow): OutreachDelivery {
  return parseContract(
    outreachDeliverySchema,
    {
      contractVersion: CONTRACT_VERSION,
      intentId: row.intentId,
      companyId: row.companyId,
      caseId: row.caseId,
      runId: row.runId,
      taskId: row.taskId,
      grantId: row.grantId,
      proposalId: row.proposalId,
      sendKey: row.sendKey,
      consentDigest: row.consentDigest,
      directoryId: row.directoryId,
      directoryVersion: row.directoryVersion,
      merchantRef: row.merchantRef,
      destinationRef: row.destinationRef,
      channel: row.channel,
      questionId: row.questionId,
      questionVersion: row.questionVersion,
      providerAccountRef: row.providerAccountRef,
      threadRef: row.threadRef,
      replyHandleDigest: row.replyHandleDigest,
      attempt: row.attempt,
      maxAttempts: row.maxAttempts,
      state: row.state,
      leaseGeneration: row.leaseGeneration,
      preparedAt: toIso(row.preparedAt),
      expiresAt: toIso(row.expiresAt),
      ...(row.notBefore === null ? {} : { notBefore: toIso(row.notBefore) }),
      ...(row.claimedBy === null ? {} : { claimedBy: row.claimedBy }),
      ...(row.claimToken === null ? {} : { claimToken: row.claimToken }),
      ...(row.claimExpiresAt === null ? {} : { claimExpiresAt: toIso(row.claimExpiresAt) }),
      ...(row.acknowledgedAt === null ? {} : { acknowledgedAt: toIso(row.acknowledgedAt) }),
      ...(row.providerReceiptRef === null ? {} : { providerReceiptRef: row.providerReceiptRef }),
      requiresReconciliation: row.requiresReconciliation,
      ...(row.lastAttemptAt === null ? {} : { lastAttemptAt: toIso(row.lastAttemptAt) }),
      ...(row.reconciliationAttemptedAt === null
        ? {}
        : { reconciliationAttemptedAt: toIso(row.reconciliationAttemptedAt) }),
    },
    'outreach delivery',
  );
}

export function toInboxEvent(row: OutreachInboxRow): OutreachInboxEvent {
  return {
    contractVersion: CONTRACT_VERSION,
    companyId: row.companyId,
    providerAccountRef: row.providerAccountRef,
    eventId: row.eventId,
    receivedAt: toIso(row.receivedAt),
    payloadDigest: row.payloadDigest,
    replyHandleDigest: row.replyHandleDigest,
    merchantPrincipalRef: row.merchantPrincipalRef,
    threadRef: row.threadRef,
    state: row.state,
    recordedAt: toIso(row.recordedAt),
    ...(row.intentId === null ? {} : { intentId: row.intentId }),
    ...(row.evidenceId === null ? {} : { evidenceId: row.evidenceId }),
  };
}

export function toEvidence(row: OutreachEvidenceRow): OutreachEvidence {
  return parseContract(
    outreachEvidenceSchema,
    {
      contractVersion: CONTRACT_VERSION,
      evidenceId: row.evidenceId,
      companyId: row.companyId,
      caseId: row.caseId,
      runId: row.runId,
      taskId: row.taskId,
      intentId: row.intentId,
      answer: row.answer,
      source: {
        kind: row.sourceKind,
        providerAccountRef: row.providerAccountRef,
        providerEventId: row.providerEventId,
        directoryId: row.directoryId,
        directoryVersion: row.directoryVersion,
        merchantRef: row.merchantRef,
        merchantDisplayName: row.merchantDisplayName,
        merchantPrincipalRef: row.merchantPrincipalRef,
        replyHandleDigest: row.replyHandleDigest,
        threadRef: row.threadRef,
      },
      dedupeKey: row.dedupeKey,
      receivedAt: toIso(row.receivedAt),
      recordedAt: toIso(row.recordedAt),
      expiresAt: toIso(row.expiresAt),
      state: row.state,
    },
    'outreach evidence',
  );
}

export function toPublication(row: OutreachPublicationRow): OutreachPublication {
  return parseContract(
    outreachPublicationSchema,
    {
      contractVersion: CONTRACT_VERSION,
      publicationId: row.publicationId,
      resultId: row.resultId,
      companyId: row.companyId,
      caseId: row.caseId,
      runId: row.runId,
      outcome: row.outcome,
      ...(row.answer === null ? {} : { answer: row.answer }),
      ...(row.attributionMerchantRef === null || row.attributionDirectoryVersion === null || row.attributionDisplayName === null
        ? {}
        : {
            attribution: {
              merchantRef: row.attributionMerchantRef,
              directoryVersion: row.attributionDirectoryVersion,
              displayName: row.attributionDisplayName,
            },
          }),
      ...(row.evidenceId === null ? {} : { evidenceId: row.evidenceId }),
      ...(row.answeredAt === null ? {} : { answeredAt: toIso(row.answeredAt) }),
      ...(row.reason === null ? {} : { reason: row.reason }),
      publishedAt: toIso(row.publishedAt),
    },
    'outreach publication',
  );
}

export function toAuditEvent(row: CoordinationAuditRow): CoordinationAuditEvent {
  return parseContract(
    coordinationAuditEventSchema,
    {
      contractVersion: CONTRACT_VERSION,
      eventId: row.eventId,
      companyId: row.companyId,
      caseId: row.caseId,
      ...(row.runId === null ? {} : { runId: row.runId }),
      ...(row.taskId === null ? {} : { taskId: row.taskId }),
      occurredAt: toIso(row.occurredAt),
      kind: row.kind,
      ...(row.actorId === null ? {} : { actorId: row.actorId }),
      actorKind: row.actorKind,
      ...(row.consentDigest === null ? {} : { consentDigest: row.consentDigest }),
      ...(row.sendKey === null ? {} : { sendKey: row.sendKey }),
      reason: row.reason,
      ...(row.detail === null ? {} : { detail: row.detail as Record<string, string> }),
    },
    'coordination audit event',
  );
}

export { toIso, toIsoOrNull };
