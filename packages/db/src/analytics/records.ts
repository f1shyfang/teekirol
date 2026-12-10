/**
 * Row mapping between the analytics tables and the published contracts.
 *
 * Every row read for a caller is parsed against @teekirol/shared-types, so a row that has
 * drifted from the published shape fails loudly instead of flowing into a report or a
 * decision. Nothing here reads transcript text into a mapped record: text is fetched only
 * by the evaluator's own evidence page and never leaves the database as a projection.
 */
import type {
  AnalyticsLifecycleEvent,
  AnalyticsSourceChange,
  AnalyticsSubject,
  ConfirmationBinding,
  DispatchAuthorization,
  ObservedOperation,
  Operation as OperationDocument,
  OutboundMessage,
  ReplyBasis,
  ResolutionHold,
  TurnProvenance,
} from '@teekirol/shared-types';
import {
  analyticsLifecycleEventSchema,
  analyticsSourceChangeSchema,
  analyticsSubjectSchema,
  confirmationBindingSchema,
  dispatchAuthorizationSchema,
  parametersDigest,
  replyBasisSchema,
  resolutionHoldSchema,
  turnProvenanceSchema,
} from '@teekirol/shared-types';

import { contractViolation } from '../errors.js';

export interface SubjectRow {
  readonly subjectId: string;
  readonly companyId: string;
  readonly subjectKind: 'case' | 'provisional';
  readonly caseId: string | null;
  readonly messageId: string | null;
  readonly channel: string;
  readonly caseCreatedAt: Date | null;
  readonly firstSeenAt: Date;
  readonly discoveredBy: string;
  readonly sourceGeneration: number;
  readonly deletionEpoch: number;
  readonly retiredAt: Date | null;
  readonly retiredIntoSubjectId: string | null;
  readonly lastChangedAt: Date;
}

export function toAnalyticsSubject(row: SubjectRow): AnalyticsSubject {
  if (row.subjectKind === 'case') {
    if (row.caseId === null) {
      throw contractViolation('an analytics case subject has no case', { subjectId: row.subjectId });
    }
    return analyticsSubjectSchema.parse({ kind: 'case', companyId: row.companyId, caseId: row.caseId });
  }
  if (row.messageId === null) {
    throw contractViolation('an analytics provisional subject has no message', { subjectId: row.subjectId });
  }
  return analyticsSubjectSchema.parse({
    kind: 'provisional',
    companyId: row.companyId,
    messageId: row.messageId,
  });
}

export interface ProvenanceRow {
  readonly companyId: string;
  readonly messageId: string;
  readonly caseId: string | null;
  readonly direction: 'inbound' | 'outbound';
  readonly authorKind: 'customer' | 'operator' | 'automation' | 'system';
  readonly authorActorId: string | null;
  readonly handling:
    | 'customer_turn'
    | 'automated_reply'
    | 'human_reply'
    | 'recorded_handling'
    | 'mechanical_receipt';
  readonly authenticated: boolean;
  readonly recordedAt: Date;
  readonly sourceGeneration: number;
}

export function toTurnProvenance(row: ProvenanceRow): TurnProvenance {
  return turnProvenanceSchema.parse({
    companyId: row.companyId,
    messageId: row.messageId,
    ...(row.caseId === null ? {} : { caseId: row.caseId }),
    direction: row.direction,
    authorKind: row.authorKind,
    ...(row.authorActorId === null ? {} : { authorActorId: row.authorActorId }),
    handling: row.handling,
    authenticated: row.authenticated,
    recordedAt: row.recordedAt.toISOString(),
    sourceGeneration: row.sourceGeneration,
  });
}

export interface ReplyBasisRow {
  readonly companyId: string;
  readonly replyMessageId: string;
  readonly caseId: string;
  readonly claimKind: string;
  readonly operationId: string | null;
  readonly operationKey: string | null;
  readonly observedAttemptNumber: number | null;
  readonly observedStatus: string | null;
  readonly observedStatusDetail: string | null;
  readonly observedReference: string | null;
  readonly observedRequiresReconciliation: boolean | null;
  readonly observedParametersDigest: string | null;
  readonly observedSlot: unknown;
  readonly expectedNextStep: unknown;
  readonly claimDigest: string;
  readonly observedAt: Date;
  readonly recordedAt: Date;
  readonly sourceGeneration: number;
}

export function toReplyBasis(row: ReplyBasisRow): ReplyBasis {
  return replyBasisSchema.parse({
    companyId: row.companyId,
    caseId: row.caseId,
    replyMessageId: row.replyMessageId,
    claimKind: row.claimKind,
    ...(row.operationId === null ? {} : { operationId: row.operationId }),
    ...(row.operationKey === null ? {} : { operationKey: row.operationKey }),
    ...(row.observedAttemptNumber === null ? {} : { observedAttemptNumber: row.observedAttemptNumber }),
    ...(row.observedStatus === null ? {} : { observedStatus: row.observedStatus }),
    ...(row.observedStatusDetail === null ? {} : { observedStatusDetail: row.observedStatusDetail }),
    ...(row.observedReference === null ? {} : { observedReference: row.observedReference }),
    ...(row.observedRequiresReconciliation === null
      ? {}
      : { observedRequiresReconciliation: row.observedRequiresReconciliation }),
    ...(row.observedParametersDigest === null ? {} : { observedParametersDigest: row.observedParametersDigest }),
    ...(row.observedSlot == null ? {} : { observedSlot: row.observedSlot }),
    ...(row.expectedNextStep == null ? {} : { expectedNextStep: row.expectedNextStep }),
    claimDigest: row.claimDigest,
    observedAt: row.observedAt.toISOString(),
    recordedAt: row.recordedAt.toISOString(),
    sourceGeneration: row.sourceGeneration,
  });
}

/**
 * The basis a reply can prove about itself.
 *
 * The operation revision comes from the producer, which read it before it composed the
 * reply; nothing here re-reads the mutable operation row. When the reply claims an
 * operation the producer never observed, there is no basis: the finding is unassessable
 * rather than being filled in from whatever the operation says now. A producer that saw a
 * different operation, case or revision than the one the reply names is a contract
 * violation, because that reply would otherwise cite evidence for another write.
 */
export interface ReplyBasisSource {
  readonly companyId: string;
  readonly reply: OutboundMessage;
  readonly observation: ObservedOperation | null;
  readonly expectedNextStep?: ReplyBasis['expectedNextStep'];
  readonly sourceGeneration: number;
}

export function replyBasisFromReply(input: ReplyBasisSource): ReplyBasis | null {
  const claim = input.reply.resolutionClaim;
  const observation = input.observation;
  const claimOperationId = 'operationId' in claim ? claim.operationId : null;
  const needsOperation = claimOperationId !== null;
  if (needsOperation && observation === null) return null;
  if (observation !== null) {
    if (observation.caseId !== input.reply.caseId) {
      throw contractViolation('the observed operation belongs to another case', {
        messageId: input.reply.messageId,
        operationId: observation.operationId,
      });
    }
    if (observation.operationId !== claimOperationId) {
      throw contractViolation('the reply claims an operation its producer did not observe', {
        messageId: input.reply.messageId,
        operationId: claimOperationId,
      });
    }
  }
  if (
    claim.kind === 'action_confirmed' &&
    observation !== null &&
    (observation.status !== 'confirmed' || observation.requiresReconciliation || observation.reference !== claim.externalReference)
  ) {
    throw contractViolation('the reply confirms a reference its producer did not observe', {
      messageId: input.reply.messageId,
      reference: claim.externalReference,
    });
  }
  return replyBasisSchema.parse({
    companyId: input.companyId,
    caseId: input.reply.caseId,
    replyMessageId: input.reply.messageId,
    claimKind: claim.kind,
    ...(observation === null
      ? {}
      : {
          operationId: observation.operationId,
          operationKey: observation.operationKey,
          observedAttemptNumber: observation.attemptNumber,
          observedStatus: observation.status,
          ...(observation.statusDetail === undefined
            ? {}
            : { observedStatusDetail: observation.statusDetail }),
          observedRequiresReconciliation: observation.requiresReconciliation,
          observedParametersDigest: observation.parametersDigest,
        }),
    ...(observation?.reference === undefined ? {} : { observedReference: observation.reference }),
    ...(observation?.slot === undefined ? {} : { observedSlot: observation.slot }),
    ...(input.expectedNextStep === undefined ? {} : { expectedNextStep: input.expectedNextStep }),
    claimDigest: parametersDigest(claim),
    observedAt: observation?.observedAt ?? input.reply.createdAt,
    recordedAt: input.reply.createdAt,
    sourceGeneration: input.sourceGeneration,
  });
}

export interface ConfirmationBindingRow {
  readonly companyId: string;
  readonly confirmationId: string;
  readonly caseId: string;
  readonly proposalId: string;
  readonly parametersDigest: string;
  readonly confirmedByActorId: string;
  readonly confirmedByKind: string;
  readonly confirmedAt: Date;
  readonly channel: string;
  readonly subjectActorId: string;
  readonly workflow: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly permittedActions: string[];
  readonly verificationId: string;
  readonly verificationRevision: string;
  readonly verificationStatus: string;
  readonly verificationStartedAt: Date;
  readonly verificationValidFrom: Date | null;
  readonly verificationExpiresAt: Date;
  readonly verificationAuthorized: boolean;
  readonly recordedAt: Date;
}

export function toConfirmationBinding(row: ConfirmationBindingRow): ConfirmationBinding {
  return confirmationBindingSchema.parse({
    companyId: row.companyId,
    confirmationId: row.confirmationId,
    caseId: row.caseId,
    proposalId: row.proposalId,
    parametersDigest: row.parametersDigest,
    confirmedByActorId: row.confirmedByActorId,
    confirmedByKind: row.confirmedByKind,
    confirmedAt: row.confirmedAt.toISOString(),
    channel: row.channel,
    subjectActorId: row.subjectActorId,
    workflow: row.workflow,
    resource: { type: row.resourceType, id: row.resourceId },
    permittedActions: row.permittedActions,
    verification: {
      verificationId: row.verificationId,
      revision: row.verificationRevision,
      status: row.verificationStatus,
      ...(row.verificationValidFrom === null ? {} : { validFrom: row.verificationValidFrom.toISOString() }),
      expiresAt: row.verificationExpiresAt.toISOString(),
      authorized: row.verificationAuthorized,
    },
    verificationStartedAt: row.verificationStartedAt.toISOString(),
    recordedAt: row.recordedAt.toISOString(),
  });
}

export interface HoldRow {
  readonly companyId: string;
  readonly holdId: string;
  readonly caseId: string;
  readonly messageId: string;
  readonly canonicalMessageId: string;
  readonly deliveryId: string | null;
  readonly deliveryAuthenticated: boolean;
  readonly state: 'open' | 'cleared' | 'excluded';
  readonly openedAt: Date;
  readonly dispositionRevision: number;
  readonly dispositionedAt: Date | null;
  readonly dispositionId: string | null;
  readonly sourceGeneration: number;
}

export function toResolutionHold(row: HoldRow): ResolutionHold {
  return resolutionHoldSchema.parse({
    companyId: row.companyId,
    holdId: row.holdId,
    caseId: row.caseId,
    messageId: row.messageId,
    canonicalMessageId: row.canonicalMessageId,
    ...(row.deliveryId === null ? {} : { deliveryId: row.deliveryId }),
    deliveryAuthenticated: row.deliveryAuthenticated,
    state: row.state,
    openedAt: row.openedAt.toISOString(),
    dispositionRevision: row.dispositionRevision,
    ...(row.dispositionedAt === null ? {} : { dispositionedAt: row.dispositionedAt.toISOString() }),
    ...(row.dispositionId === null ? {} : { dispositionId: row.dispositionId }),
    sourceGeneration: row.sourceGeneration,
  });
}

export interface DispatchRow {
  readonly companyId: string;
  readonly authorizationId: string;
  readonly caseId: string;
  readonly operationId: string;
  readonly operationKey: string;
  readonly proposalId: string;
  readonly workflow: string;
  readonly action: string;
  readonly resourceType: string;
  readonly resourceId: string;
  readonly permittedActions: readonly string[];
  readonly actorId: string;
  readonly subjectActorId: string;
  readonly actorKind: string;
  readonly confirmationId: string;
  readonly confirmationActorId: string;
  readonly confirmedAt: Date;
  readonly confirmationParametersDigest: string;
  readonly confirmationDigest: string;
  readonly verification: unknown;
  readonly policyDecisionId: string;
  readonly policyId: string;
  readonly policyVersion: string;
  readonly approvalId: string | null;
  readonly claimToken: string;
  readonly dispatchAt: Date;
  readonly recordedAt: Date;
}

export function toDispatchAuthorization(row: DispatchRow): DispatchAuthorization {
  return dispatchAuthorizationSchema.parse({
    companyId: row.companyId,
    authorizationId: row.authorizationId,
    caseId: row.caseId,
    operationId: row.operationId,
    operationKey: row.operationKey,
    proposalId: row.proposalId,
    workflow: row.workflow,
    action: row.action,
    resource: { type: row.resourceType, id: row.resourceId },
    permittedActions: row.permittedActions,
    actor: { actorId: row.actorId, subjectActorId: row.subjectActorId, kind: row.actorKind },
    confirmation: {
      confirmationId: row.confirmationId,
      confirmedByActorId: row.confirmationActorId,
      parametersDigest: row.confirmationParametersDigest,
      confirmedAt: row.confirmedAt.toISOString(),
      digest: row.confirmationDigest,
    },
    verification: row.verification,
    policy: {
      decisionId: row.policyDecisionId,
      policyId: row.policyId,
      policyVersion: row.policyVersion,
      ...(row.approvalId === null ? {} : { approvalId: row.approvalId }),
    },
    claimToken: row.claimToken,
    dispatchAt: row.dispatchAt.toISOString(),
    recordedAt: row.recordedAt.toISOString(),
  });
}

/**
 * Every field of a dispatch binding is stored explicitly, including both the proposal's
 * parameters digest at confirmation and the digest of the confirmation itself.
 */
export interface LifecycleRow {
  readonly eventId: string;
  readonly companyId: string;
  readonly caseId: string;
  readonly subjectId: string | null;
  readonly kind: string;
  readonly authority: string;
  readonly actorId: string | null;
  readonly reasonCode: string;
  readonly reason: string | null;
  readonly evidence: unknown;
  readonly effectiveAt: Date;
  readonly recordedAt: Date;
  readonly sourceGeneration: number;
}

export function toLifecycleEvent(row: LifecycleRow): AnalyticsLifecycleEvent {
  return analyticsLifecycleEventSchema.parse({
    companyId: row.companyId,
    eventId: row.eventId,
    kind: row.kind,
    subject: { kind: 'case', companyId: row.companyId, caseId: row.caseId },
    authority: row.authority,
    ...(row.actorId === null ? {} : { actorId: row.actorId }),
    reasonCode: row.reasonCode,
    ...(row.reason === null ? {} : { reason: row.reason }),
    evidence: Array.isArray(row.evidence) ? row.evidence : [],
    effectiveAt: row.effectiveAt.toISOString(),
    recordedAt: row.recordedAt.toISOString(),
    sourceGeneration: row.sourceGeneration,
  });
}

export interface ChangeRow {
  readonly eventId: bigint;
  readonly companyId: string;
  readonly eventKey: string;
  readonly kind: string;
  readonly operation: string;
  readonly sourceId: string;
  readonly sourceVersion: string | null;
  readonly caseId: string | null;
  readonly messageId: string | null;
  readonly caseIdOld: string | null;
  readonly caseIdNew: string | null;
  readonly statusOld: string | null;
  readonly statusNew: string | null;
  readonly payload: unknown;
  readonly occurredAt: Date;
  readonly recordedAt: Date;
}

export function toSourceChange(row: ChangeRow): AnalyticsSourceChange {
  return analyticsSourceChangeSchema.parse({
    companyId: row.companyId,
    eventId: row.eventId.toString(),
    eventKey: row.eventKey,
    kind: row.kind,
    operation: row.operation,
    sourceId: row.sourceId,
    ...(row.sourceVersion === null ? {} : { sourceVersion: row.sourceVersion }),
    ...(row.caseId === null ? {} : { caseId: row.caseId }),
    ...(row.messageId === null ? {} : { messageId: row.messageId }),
    ...(row.caseIdOld === null ? {} : { caseIdOld: row.caseIdOld }),
    ...(row.caseIdNew === null ? {} : { caseIdNew: row.caseIdNew }),
    ...(row.statusOld === null ? {} : { statusOld: row.statusOld }),
    ...(row.statusNew === null ? {} : { statusNew: row.statusNew }),
    ...(row.payload === null ? {} : { payload: row.payload as Record<string, string | number | boolean> }),
    occurredAt: row.occurredAt.toISOString(),
    recordedAt: row.recordedAt.toISOString(),
  });
}

/**
 * The operation row the reply basis needs, or null when the case holds no such operation.
 */
export interface OperationBasisRow {
  readonly operationId: string;
  readonly operationKey: string;
  readonly parametersDigest: string;
  readonly status: string;
  readonly statusDetail: string;
  readonly externalReference: string | null;
  readonly requiresReconciliation: boolean;
  readonly attemptNumber: number;
}

/** Present an operation document the same way a reply basis needs it. */
export function basisSourceForOperation(operation: OperationDocument): OperationBasisRow {
  return {
    operationId: operation.operationId,
    operationKey: operation.operationKey,
    parametersDigest: operation.parametersDigest,
    status: operation.status,
    statusDetail: operation.statusDetail,
    externalReference: operation.externalReference ?? null,
    requiresReconciliation: operation.requiresReconciliation,
    attemptNumber: operation.attempts.length,
  };
}
