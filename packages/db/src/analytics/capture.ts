/**
 * Native capture of the analytics facts that a single row cannot prove.
 *
 * Each function runs in the caller's transaction: the inbound turn, the outbound reply,
 * the dispatch claim and the attachment all commit their analytics side record with the
 * row that proves it. Nothing here waits for a worker, and nothing here can be recreated
 * from a later read: a reply basis is what the producer observed at issuance, and a
 * dispatch binding is what the guard proved at the claim.
 */
import { randomUUID } from 'node:crypto';

import type {
  AnalyticsLifecycleEvent,
  ConfirmationBinding,
  DispatchAuthorization,
  InboundMessage,
  OutboundMessage,
  OutboundProducer,
  ReplyBasis,
  ResolutionHold,
  TurnProvenance,
} from '@teekirol/shared-types';
import {
  analyticsLifecycleEventSchema,
  confirmationBindingSchema,
  dispatchAuthorizationSchema,
  outboundProducerSchema,
  parametersDigest,
  replyBasisSchema,
  turnProvenanceSchema,
} from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { conflict, contractViolation, notFound } from '../errors.js';
import {
  replyBasisFromReply,
  toConfirmationBinding,
  toDispatchAuthorization,
  toLifecycleEvent,
  toReplyBasis,
  toResolutionHold,
  toTurnProvenance,
  type ConfirmationBindingRow,
  type HoldRow,
  type LifecycleRow,
  type ProvenanceRow,
  type ReplyBasisRow,
  type DispatchRow,
} from './records.js';

/** The generation a subject is currently on, or 1 when no subject exists yet. */
export async function subjectGeneration(
  context: RepositoryContext,
  subject: { readonly caseId?: string; readonly messageId?: string },
): Promise<number> {
  const rows =
    subject.caseId !== undefined
      ? await context.tx.$queryRaw<{ sourceGeneration: number }[]>`
          SELECT "sourceGeneration" FROM "AnalyticsSubject"
          WHERE "companyId" = ${context.companyId}::uuid AND "caseId" = ${subject.caseId}::uuid
          LIMIT 1
        `
      : await context.tx.$queryRaw<{ sourceGeneration: number }[]>`
          SELECT "sourceGeneration" FROM "AnalyticsSubject"
          WHERE "companyId" = ${context.companyId}::uuid AND "messageId" = ${subject.messageId ?? null}::uuid
            AND "retiredAt" IS NULL
          LIMIT 1
        `;
  return rows[0]?.sourceGeneration ?? 1;
}

// ---------------------------------------------------------------------------
// Turn provenance
// ---------------------------------------------------------------------------

/**
 * Record who wrote a turn.
 *
 * The insert joins the stored message, so a provenance row cannot describe a direction,
 * tenant or conversation the message does not have. A second call for the same message is
 * a no-op: the first trusted caller's statement stands.
 */
export async function recordTurnProvenance(
  context: RepositoryContext,
  input: TurnProvenance,
): Promise<TurnProvenance> {
  const provenance = turnProvenanceSchema.parse(input);
  assertCompany(context, provenance.companyId);
  const generation = await subjectGeneration(context, {
    ...(provenance.caseId === undefined ? {} : { caseId: provenance.caseId }),
    messageId: provenance.messageId,
  });

  const inserted = await context.tx.$queryRaw<{ messageId: string }[]>`
    INSERT INTO "AnalyticsTurnProvenance" (
      "companyId", "messageId", "caseId", "direction", "authorKind", "authorActorId",
      "handling", "authenticated", "recordedAt", "sourceGeneration"
    )
    SELECT m."companyId", m."messageId", m."caseId", m."direction",
           ${provenance.authorKind}::"AnalyticsAuthorKind",
           ${provenance.authorActorId ?? null}::uuid,
           ${provenance.handling}::"AnalyticsHandlingKind",
           ${provenance.authenticated},
           ${new Date(provenance.recordedAt)}::timestamptz,
           ${generation}
    FROM "CaseMessage" m
    WHERE m."companyId" = ${context.companyId}::uuid
      AND m."messageId" = ${provenance.messageId}::uuid
      AND m."direction" = ${provenance.direction}::"MessageDirection"
    ON CONFLICT ("companyId", "messageId") DO NOTHING
    RETURNING "messageId"
  `;

  if (inserted.length === 0) {
    const existing = await findTurnProvenance(context, context.companyId, provenance.messageId);
    if (existing !== null) return existing;
    throw contractViolation('the message does not exist with the direction this provenance names', {
      messageId: provenance.messageId,
      direction: provenance.direction,
    });
  }
  const stored = await findTurnProvenance(context, context.companyId, provenance.messageId);
  if (stored === null) {
    throw contractViolation('the provenance row was not persisted', { messageId: provenance.messageId });
  }
  return stored;
}

export async function findTurnProvenance(
  context: RepositoryContext,
  companyId: string,
  messageId: string,
): Promise<TurnProvenance | null> {
  assertCompany(context, companyId);
  const rows = await context.tx.$queryRaw<ProvenanceRow[]>`
    SELECT "companyId", "messageId", "caseId", "direction", "authorKind", "authorActorId",
           "handling", "authenticated", "recordedAt", "sourceGeneration"
    FROM "AnalyticsTurnProvenance"
    WHERE "companyId" = ${companyId}::uuid AND "messageId" = ${messageId}::uuid
  `;
  return rows.length === 0 ? null : toTurnProvenance(rows[0]);
}

/** Provenance of every turn on a case, in transcript order. */
export async function listTurnProvenance(
  context: RepositoryContext,
  caseId: string,
): Promise<TurnProvenance[]> {
  const rows = await context.tx.$queryRaw<ProvenanceRow[]>`
    SELECT p."companyId", p."messageId", p."caseId", p."direction", p."authorKind", p."authorActorId",
           p."handling", p."authenticated", p."recordedAt", p."sourceGeneration"
    FROM "AnalyticsTurnProvenance" p
    JOIN "CaseMessage" m ON m."companyId" = p."companyId" AND m."messageId" = p."messageId"
    WHERE p."companyId" = ${context.companyId}::uuid AND m."caseId" = ${caseId}::uuid
    ORDER BY m."createdAt", m."messageId"
  `;
  return rows.map(toTurnProvenance);
}

// ---------------------------------------------------------------------------
// Reply basis
// ---------------------------------------------------------------------------

export async function recordReplyBasis(context: RepositoryContext, input: ReplyBasis): Promise<ReplyBasis> {
  const basis = replyBasisSchema.parse(input);
  assertCompany(context, basis.companyId);
  await context.tx.$queryRaw`
    INSERT INTO "AnalyticsReplyBasis" (
      "companyId", "replyMessageId", "caseId", "claimKind", "operationId", "operationKey",
      "observedAttemptNumber", "observedStatus", "observedStatusDetail", "observedReference",
      "observedRequiresReconciliation", "observedParametersDigest", "claimDigest",
      "observedSlot", "expectedNextStep",
      "observedAt", "recordedAt", "sourceGeneration"
    ) VALUES (
      ${basis.companyId}::uuid, ${basis.replyMessageId}::uuid, ${basis.caseId}::uuid,
      ${basis.claimKind},
      ${basis.operationId ?? null}::uuid, ${basis.operationKey ?? null},
      ${basis.observedAttemptNumber ?? null}, ${basis.observedStatus ?? null}::"OperationStatus",
      ${basis.observedStatusDetail ?? null}::"OperationStatusDetail",
      ${basis.observedReference ?? null}, ${basis.observedRequiresReconciliation ?? null},
      ${basis.observedParametersDigest ?? null},
      ${basis.claimDigest},
      ${basis.observedSlot === undefined ? null : JSON.stringify(basis.observedSlot)}::jsonb,
      ${basis.expectedNextStep === undefined ? null : JSON.stringify(basis.expectedNextStep)}::jsonb,
      ${new Date(basis.observedAt)}::timestamptz, ${new Date(basis.recordedAt)}::timestamptz,
      ${basis.sourceGeneration}
    )
    ON CONFLICT ("companyId", "replyMessageId") DO NOTHING
  `;
  const stored = await findReplyBasis(context, context.companyId, basis.replyMessageId);
  if (stored === null) {
    throw contractViolation('the reply basis was not persisted', { replyMessageId: basis.replyMessageId });
  }
  return stored;
}

export async function findReplyBasis(
  context: RepositoryContext,
  companyId: string,
  replyMessageId: string,
): Promise<ReplyBasis | null> {
  assertCompany(context, companyId);
  const rows = await context.tx.$queryRaw<ReplyBasisRow[]>`
    SELECT "companyId", "replyMessageId", "caseId", "claimKind", "operationId", "operationKey",
           "observedAttemptNumber", "observedStatus", "observedStatusDetail", "observedReference",
           "observedRequiresReconciliation", "observedParametersDigest", "claimDigest",
           "observedAt", "recordedAt", "sourceGeneration", "observedSlot", "expectedNextStep"
    FROM "AnalyticsReplyBasis"
    WHERE "companyId" = ${companyId}::uuid AND "replyMessageId" = ${replyMessageId}::uuid
  `;
  return rows.length === 0 ? null : toReplyBasis(rows[0]);
}

/**
 * Capture who wrote a reply and what its producer had observed, in the reply's own
 * transaction.
 *
 * The producer states both facts; this function proves neither by inference. A caller that
 * passes no producer (the generic message boundary, a channel adapter, a test fixture)
 * leaves the turn's author unknown and stores no operation observation, so the turn is
 * reported as unknown handling and its outcome claim as unassessable rather than being
 * credited to the assistant with a revision nobody read.
 */
export async function captureOutboundReply(
  context: RepositoryContext,
  reply: OutboundMessage,
  producer?: OutboundProducer,
): Promise<void> {
  const declared = producer === undefined ? null : outboundProducerSchema.parse(producer);
  const generation = await subjectGeneration(context, { caseId: reply.caseId });

  if (declared !== null) {
    const handling =
      declared.authorKind === 'operator'
        ? 'human_reply'
        : declared.authorKind === 'system'
          ? 'mechanical_receipt'
          : 'automated_reply';
    await recordTurnProvenance(context, {
      companyId: reply.companyId,
      messageId: reply.messageId,
      caseId: reply.caseId,
      direction: 'outbound',
      authorKind: declared.authorKind,
      ...(declared.authorActorId === undefined ? {} : { authorActorId: declared.authorActorId }),
      handling,
      authenticated: true,
      recordedAt: reply.createdAt,
      sourceGeneration: generation,
    });
  }

  const basis = replyBasisFromReply({
    companyId: context.companyId,
    reply,
    observation: declared?.observedOperation ?? null,
    expectedNextStep: declared?.expectedNextStep,
    sourceGeneration: generation,
  });
  if (basis !== null) {
    await recordReplyBasis(context, basis);
  }
}

/**
 * Capture who wrote an inbound turn, in the delivery's own transaction.
 *
 * A mechanical receipt is recorded as a receipt, never as a customer statement, and the
 * delivery's authentication flag is carried through so the handling bucket can tell an
 * authenticated customer turn from an unauthenticated adapter write.
 */
export async function captureInboundTurn(
  context: RepositoryContext,
  message: InboundMessage,
): Promise<void> {
  const generation =
    message.caseId === undefined
      ? await subjectGeneration(context, { messageId: message.messageId })
      : await subjectGeneration(context, { caseId: message.caseId });
  await recordTurnProvenance(context, {
    companyId: message.companyId,
    messageId: message.messageId,
    ...(message.caseId === undefined ? {} : { caseId: message.caseId }),
    direction: 'inbound',
    authorKind: 'customer',
    handling: message.contentType === 'system' ? 'mechanical_receipt' : 'customer_turn',
    authenticated: message.delivery.authenticated,
    recordedAt: message.delivery.receivedAt,
    sourceGeneration: generation,
  });
}

/**
 * Observe a message that has just been claimed by its case.
 *
 * The provenance row written at intake keeps its identity and gains the case it now
 * belongs to; the hold is opened from the message's own text and delivery, so the check
 * does not depend on a classification decision or on a worker running.
 */
export async function observeAttachment(
  context: RepositoryContext,
  input: { readonly caseId: string; readonly messageId: string },
): Promise<ObservationOutcome> {
  const rows = await context.tx.$queryRaw<
    { text: string; contentKind: string; deliveryId: string | null; authenticated: boolean; createdAt: Date }[]
  >`
    SELECT "text", "contentKind", "deliveryId", "deliveryAuthenticated" AS "authenticated", "createdAt"
    FROM "CaseMessage"
    WHERE "companyId" = ${context.companyId}::uuid AND "messageId" = ${input.messageId}::uuid
  `;
  const row = rows[0];
  if (row === undefined) {
    return { hold: null, retracted: false, exempt: null };
  }
  await context.tx.$queryRaw`
    UPDATE "AnalyticsTurnProvenance"
    SET "caseId" = ${input.caseId}::uuid
    WHERE "companyId" = ${context.companyId}::uuid
      AND "messageId" = ${input.messageId}::uuid
      AND "caseId" IS NULL
  `;
  return observeInboundOnCase(context, {
    companyId: context.companyId,
    caseId: input.caseId,
    messageId: input.messageId,
    text: row.text,
    contentKind: row.contentKind,
    deliveryId: row.deliveryId,
    deliveryAuthenticated: row.authenticated,
    observedAt: row.createdAt,
  });
}

// ---------------------------------------------------------------------------
// Confirmation-time authority
// ---------------------------------------------------------------------------

/**
 * Record what the confirmation transaction proved, in that transaction.
 *
 * The row joins the confirmation and the case, so it cannot describe a confirmation the
 * case does not hold, and it is never updated: a later refresh of the case's verification
 * summary leaves this record alone.
 */
export async function recordConfirmationBinding(
  context: RepositoryContext,
  input: ConfirmationBinding,
): Promise<ConfirmationBinding> {
  const binding = confirmationBindingSchema.parse(input);
  assertCompany(context, binding.companyId);
  const inserted = await context.tx.$queryRaw<{ confirmationId: string }[]>`
    INSERT INTO "AnalyticsConfirmationBinding" (
      "companyId", "confirmationId", "caseId", "proposalId", "parametersDigest",
      "confirmedByActorId", "confirmedByKind", "confirmedAt", "channel",
      "subjectActorId", "workflow", "resourceType", "resourceId", "permittedActions",
      "verificationId", "verificationRevision", "verificationStatus",
      "verificationStartedAt", "verificationValidFrom", "verificationExpiresAt", "verificationAuthorized", "recordedAt"
    )
    SELECT b."companyId", b."confirmationId", b."caseId", b."proposalId", b."parametersDigest",
           b."confirmedByActorId", b."confirmedByKind", b."confirmedAt", b."channel",
           b."subjectActorId", b."workflow", b."resourceType", b."resourceId", b."permittedActions",
           b."verificationId", b."verificationRevision", b."verificationStatus",
           b."verificationStartedAt", b."verificationValidFrom", b."verificationExpiresAt", b."verificationAuthorized", b."recordedAt"
    FROM (
      SELECT ${binding.companyId}::uuid AS "companyId", ${binding.confirmationId}::uuid AS "confirmationId",
             ${binding.caseId}::uuid AS "caseId", ${binding.proposalId}::uuid AS "proposalId",
             ${binding.parametersDigest} AS "parametersDigest",
             ${binding.confirmedByActorId}::uuid AS "confirmedByActorId",
             ${binding.confirmedByKind} AS "confirmedByKind",
             ${new Date(binding.confirmedAt)}::timestamptz AS "confirmedAt",
             ${binding.channel}::"Channel" AS "channel",
             ${binding.subjectActorId}::uuid AS "subjectActorId",
             ${binding.workflow}::"WorkflowKind" AS "workflow",
             ${binding.resource.type}::"ResourceType" AS "resourceType",
             ${binding.resource.id}::uuid AS "resourceId",
             ${binding.permittedActions}::"ActionKind"[] AS "permittedActions",
             ${binding.verification.verificationId}::uuid AS "verificationId",
             ${binding.verification.revision} AS "verificationRevision",
             ${binding.verification.status}::"VerificationStatus" AS "verificationStatus",
             ${new Date(binding.verificationStartedAt)}::timestamptz AS "verificationStartedAt",
             ${binding.verification.validFrom === undefined ? null : new Date(binding.verification.validFrom)}::timestamptz AS "verificationValidFrom",
             ${new Date(binding.verification.expiresAt)}::timestamptz AS "verificationExpiresAt",
             ${binding.verification.authorized} AS "verificationAuthorized",
             ${new Date(binding.recordedAt)}::timestamptz AS "recordedAt"
    ) AS b
    WHERE EXISTS (
      SELECT 1 FROM "ConfirmationRecord" c
      WHERE c."companyId" = ${binding.companyId}::uuid
        AND c."confirmationId" = ${binding.confirmationId}::uuid
        AND c."caseId" = ${binding.caseId}::uuid
        AND c."proposalId" = ${binding.proposalId}::uuid
        AND c."parametersDigest" = ${binding.parametersDigest}
    )
    ON CONFLICT ("companyId", "confirmationId") DO NOTHING
    RETURNING "confirmationId"
  `;
  const stored = await findConfirmationBindingForProposal(context, context.companyId, binding.proposalId, binding.parametersDigest);
  if (inserted.length === 0 && stored === null) {
    throw contractViolation('the confirmation this binding names is not recorded', {
      confirmationId: binding.confirmationId,
    });
  }
  if (stored === null || stored.confirmationId !== binding.confirmationId) {
    throw contractViolation('the confirmation binding was not persisted', {
      confirmationId: binding.confirmationId,
    });
  }
  return stored;
}

export async function findConfirmationBindingForProposal(
  context: RepositoryContext,
  companyId: string,
  proposalId: string,
  parametersDigest: string,
): Promise<ConfirmationBinding | null> {
  assertCompany(context, companyId);
  const rows = await context.tx.$queryRaw<ConfirmationBindingRow[]>`
    SELECT * FROM "AnalyticsConfirmationBinding"
    WHERE "companyId" = ${companyId}::uuid
      AND "proposalId" = ${proposalId}::uuid
      AND "parametersDigest" = ${parametersDigest}
  `;
  return rows.length === 0 ? null : toConfirmationBinding(rows[0]);
}

export async function findConfirmationBinding(
  context: RepositoryContext,
  companyId: string,
  confirmationId: string,
): Promise<ConfirmationBinding | null> {
  assertCompany(context, companyId);
  const rows = await context.tx.$queryRaw<ConfirmationBindingRow[]>`
    SELECT * FROM "AnalyticsConfirmationBinding"
    WHERE "companyId" = ${companyId}::uuid AND "confirmationId" = ${confirmationId}::uuid
  `;
  return rows.length === 0 ? null : toConfirmationBinding(rows[0]);
}

// ---------------------------------------------------------------------------
// Historical dispatch authority
// ---------------------------------------------------------------------------

export async function recordDispatchAuthorization(
  context: RepositoryContext,
  input: DispatchAuthorization,
): Promise<DispatchAuthorization> {
  const authorization = dispatchAuthorizationSchema.parse(input);
  assertCompany(context, authorization.companyId);
  const inserted = await context.tx.$queryRaw<{ authorizationId: string }[]>`
    INSERT INTO "AnalyticsDispatchAuthorization" (
      "authorizationId", "companyId", "caseId", "operationId", "operationKey", "proposalId",
      "workflow", "action", "resourceType", "resourceId", "permittedActions",
      "actorId", "subjectActorId", "actorKind",
      "confirmationId", "confirmationActorId", "confirmedAt", "confirmationParametersDigest",
      "confirmationDigest", "verification",
      "policyDecisionId", "policyId", "policyVersion", "approvalId",
      "claimToken", "dispatchAt", "recordedAt"
    ) VALUES (
      ${authorization.authorizationId}::uuid, ${authorization.companyId}::uuid, ${authorization.caseId}::uuid,
      ${authorization.operationId}::uuid, ${authorization.operationKey}, ${authorization.proposalId}::uuid,
      ${authorization.workflow}::"WorkflowKind", ${authorization.action}::"ActionKind",
      ${authorization.resource.type}::"ResourceType", ${authorization.resource.id}::uuid,
      ${authorization.permittedActions}::"ActionKind"[],
      ${authorization.actor.actorId}::uuid, ${authorization.actor.subjectActorId}::uuid, ${authorization.actor.kind},
      ${authorization.confirmation.confirmationId}::uuid, ${authorization.confirmation.confirmedByActorId}::uuid,
      ${new Date(authorization.confirmation.confirmedAt)}::timestamptz,
      ${authorization.confirmation.parametersDigest}, ${authorization.confirmation.digest},
      ${JSON.stringify(authorization.verification)}::jsonb,
      ${authorization.policy.decisionId}::uuid, ${authorization.policy.policyId},
      ${authorization.policy.policyVersion}, ${authorization.policy.approvalId ?? null}::uuid,
      ${authorization.claimToken}::uuid, ${new Date(authorization.dispatchAt)}::timestamptz,
      ${new Date(authorization.recordedAt)}::timestamptz
    )
    ON CONFLICT DO NOTHING
    RETURNING "authorizationId"
  `;
  if (inserted.length === 0) {
    const existing = await findDispatchAuthorizationForClaim(context, context.companyId, authorization.claimToken);
    if (existing !== null) return existing;
    throw contractViolation('the dispatch binding conflicts with a recorded one', {
      authorizationId: authorization.authorizationId,
      claimToken: authorization.claimToken,
    });
  }
  const stored = await findDispatchAuthorizationForClaim(context, context.companyId, authorization.claimToken);
  if (stored === null) {
    throw contractViolation('the dispatch binding was not persisted', {
      authorizationId: authorization.authorizationId,
    });
  }
  return stored;
}

export async function findDispatchAuthorizationForClaim(
  context: RepositoryContext,
  companyId: string,
  claimToken: string,
): Promise<DispatchAuthorization | null> {
  assertCompany(context, companyId);
  const rows = await context.tx.$queryRaw<DispatchRow[]>`
    SELECT * FROM "AnalyticsDispatchAuthorization"
    WHERE "companyId" = ${companyId}::uuid AND "claimToken" = ${claimToken}::uuid
  `;
  return rows.length === 0 ? null : toDispatchAuthorization(rows[0]);
}

export async function findDispatchAuthorizationForOperation(
  context: RepositoryContext,
  companyId: string,
  operationId: string,
): Promise<DispatchAuthorization | null> {
  assertCompany(context, companyId);
  const rows = await context.tx.$queryRaw<DispatchRow[]>`
    SELECT * FROM "AnalyticsDispatchAuthorization"
    WHERE "companyId" = ${companyId}::uuid AND "operationId" = ${operationId}::uuid
    ORDER BY "dispatchAt" DESC
    LIMIT 1
  `;
  return rows.length === 0 ? null : toDispatchAuthorization(rows[0]);
}

// ---------------------------------------------------------------------------
// Post-resolution holds
// ---------------------------------------------------------------------------

export interface ObservationInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly messageId: string;
  readonly text: string;
  readonly contentKind: string;
  readonly deliveryId: string | null;
  readonly deliveryAuthenticated: boolean;
  readonly observedAt: Date;
}

export interface ObservationOutcome {
  readonly hold: ResolutionHold | null;
  /** True when a current eligible projection was withdrawn in this commit. */
  readonly retracted: boolean;
  /** Why no hold was opened, when that is a deliberate exemption. */
  readonly exempt: 'mechanical_receipt' | 'not_post_resolution' | 'structured_confirmation_replay' | null;
}

/**
 * Observe a customer turn that has just been associated with a case.
 *
 * The check is deliberately independent of intent classification and of whether the
 * worker is running: a fresh free-text turn after a resolution opens one hold and
 * withdraws any current unit. Transport duplicates never reach here (intake deduplicates
 * them before the message is appended), and a provable replay of the exact structured
 * confirmation turn is exempt.
 */
export async function observeInboundOnCase(
  context: RepositoryContext,
  input: ObservationInput,
): Promise<ObservationOutcome> {
  assertCompany(context, input.companyId);
  if (input.contentKind === 'system') {
    return { hold: null, retracted: false, exempt: 'mechanical_receipt' };
  }
  if (!(await isPostResolution(context, input))) {
    return { hold: null, retracted: false, exempt: 'not_post_resolution' };
  }
  if (await isStructuredConfirmationReplay(context, input)) {
    return { hold: null, retracted: false, exempt: 'structured_confirmation_replay' };
  }

  const generation = await subjectGeneration(context, { caseId: input.caseId });
  const holdId = randomUUID();
  const inserted = await context.tx.$queryRaw<HoldRow[]>`
    INSERT INTO "AnalyticsResolutionHold" (
      "holdId", "companyId", "caseId", "messageId", "canonicalMessageId", "deliveryId",
      "deliveryAuthenticated", "state", "openedAt", "dispositionRevision", "sourceGeneration"
    ) VALUES (
      ${holdId}::uuid, ${input.companyId}::uuid, ${input.caseId}::uuid, ${input.messageId}::uuid,
      ${input.messageId}::uuid, ${input.deliveryId},
      ${input.deliveryAuthenticated}, 'open', ${input.observedAt}::timestamptz, 0,
      ${generation}
    )
    ON CONFLICT ("companyId", "caseId", "canonicalMessageId") DO NOTHING
    RETURNING "companyId", "holdId", "caseId", "messageId", "canonicalMessageId", "deliveryId",
              "deliveryAuthenticated", "state", "openedAt", "dispositionRevision",
              "dispositionedAt", "dispositionId", "sourceGeneration"
  `;
  const hold = inserted.length > 0 ? toResolutionHold(inserted[0]) : await findOpenHold(context, input.caseId, input.messageId);
  if (hold === null) {
    throw contractViolation('the hold for this turn exists but could not be read', {
      messageId: input.messageId,
    });
  }
  const retracted = await retractCurrentUnit(context, {
    caseId: input.caseId,
    reference: hold.holdId,
    at: input.observedAt,
    reasonCode: 'post_resolution_contact',
    supersedingGeneration: generation,
  });
  return { hold, retracted, exempt: null };
}

async function isPostResolution(context: RepositoryContext, input: ObservationInput): Promise<boolean> {
  const rows = await context.tx.$queryRaw<{ resolved: boolean }[]>`
    SELECT (
      EXISTS (
        SELECT 1 FROM "CaseMessage" m
        WHERE m."companyId" = ${input.companyId}::uuid
          AND m."caseId" = ${input.caseId}::uuid
          AND m."direction" = 'outbound'
          AND m."resolutionClaimKind" = 'action_confirmed'
          AND m."createdAt" <= ${input.observedAt}::timestamptz
      )
      OR EXISTS (
        SELECT 1 FROM "ServiceCase" c
        WHERE c."companyId" = ${input.companyId}::uuid
          AND c."caseId" = ${input.caseId}::uuid
          AND c."status" IN ('resolved', 'closed')
      )
    ) AS "resolved"
  `;
  return rows[0]?.resolved === true;
}

/**
 * A new delivery that itself carries the structured confirmation of the write this case
 * already completed.
 *
 * The proof is on the new turn, not on a comparison with earlier text: its own delivery is
 * authenticated and carries the structured confirmation marker, that marker names the
 * proposal of the confirmed operation for this same case, the confirmation it points to was
 * recorded with exactly the terms that were dispatched, for the same verifying subject, and
 * the turn itself is not a customer-authored free-text statement. An equal-text turn is not
 * evidence of anything: a customer repeating a phrase is a new statement and is held.
 *
 * The inbound contract has no structured confirmation content kind today, so in practice a
 * re-submitted confirmation is held and needs a reviewer's disposition. That is deliberate:
 * the durable records cannot prove a replay, so the hold fails closed instead of assuming
 * one.
 */
async function isStructuredConfirmationReplay(
  context: RepositoryContext,
  input: ObservationInput,
): Promise<boolean> {
  if (input.contentKind === 'text' || input.contentKind === 'audio_transcript') return false;
  if (!input.deliveryAuthenticated) return false;
  const rows = await context.tx.$queryRaw<{ replay: boolean }[]>`
    WITH delivered AS (
      SELECT d."confirmationProposalId" AS "proposalId"
      FROM "InboundDelivery" d
      WHERE d."companyId" = ${input.companyId}::uuid
        AND d."messageId" = ${input.messageId}::uuid
        AND d."confirmationProposalId" IS NOT NULL
    ),
    confirmed AS (
      SELECT o."proposalId", o."confirmationParametersDigest", o."subjectActorId"
      FROM "AnalyticsDispatchAuthorization" o
      WHERE o."companyId" = ${input.companyId}::uuid
        AND o."caseId" = ${input.caseId}::uuid
        AND o."dispatchAt" <= ${input.observedAt}::timestamptz
      ORDER BY o."dispatchAt" DESC
      LIMIT 1
    )
    SELECT EXISTS (
      SELECT 1
      FROM delivered
      JOIN confirmed ON confirmed."proposalId" = delivered."proposalId"
      JOIN "ConfirmationRecord" c
        ON c."companyId" = ${input.companyId}::uuid
       AND c."proposalId" = confirmed."proposalId"
       AND c."parametersDigest" = confirmed."confirmationParametersDigest"
      WHERE c."caseId" = ${input.caseId}::uuid
        AND c."confirmedByActorId" = confirmed."subjectActorId"
        AND c."confirmedAt" <= ${input.observedAt}::timestamptz
        AND NOT EXISTS (
          SELECT 1 FROM "ConfirmationRecord" later
          WHERE later."companyId" = c."companyId"
            AND later."caseId" = c."caseId"
            AND later."proposalId" = c."proposalId"
            AND later."parametersDigest" <> c."parametersDigest"
            AND later."confirmedAt" <= ${input.observedAt}::timestamptz
        )
    ) AS "replay"
  `;
  return rows[0]?.replay === true;
}

export async function findOpenHold(
  context: RepositoryContext,
  caseId: string,
  messageId: string,
): Promise<ResolutionHold | null> {
  const rows = await context.tx.$queryRaw<HoldRow[]>`
    SELECT "companyId", "holdId", "caseId", "messageId", "canonicalMessageId", "deliveryId",
           "deliveryAuthenticated", "state", "openedAt", "dispositionRevision",
           "dispositionedAt", "dispositionId", "sourceGeneration"
    FROM "AnalyticsResolutionHold"
    WHERE "companyId" = ${context.companyId}::uuid AND "caseId" = ${caseId}::uuid
      AND "canonicalMessageId" = ${messageId}::uuid
  `;
  return rows.length === 0 ? null : toResolutionHold(rows[0]);
}

export async function listOpenHolds(
  context: RepositoryContext,
  caseId: string,
): Promise<ResolutionHold[]> {
  const rows = await context.tx.$queryRaw<HoldRow[]>`
    SELECT "companyId", "holdId", "caseId", "messageId", "canonicalMessageId", "deliveryId",
           "deliveryAuthenticated", "state", "openedAt", "dispositionRevision",
           "dispositionedAt", "dispositionId", "sourceGeneration"
    FROM "AnalyticsResolutionHold"
    WHERE "companyId" = ${context.companyId}::uuid AND "caseId" = ${caseId}::uuid AND "state" = 'open'
    ORDER BY "openedAt", "holdId"
  `;
  return rows.map(toResolutionHold);
}

interface RetractionInput {
  readonly caseId: string;
  /** The hold, evidence or event that withdrew the unit. */
  readonly reference: string;
  readonly at: Date;
  readonly reasonCode: string;
  readonly supersedingGeneration: number;
}

/**
 * Withdraw a current unit because a fresh customer turn arrived.
 *
 * It writes one decision revision and moves the entitlement to `hold` in the same commit
 * as the message, so a projection cannot stay eligible while the worker catches up. When
 * there was no unit, nothing is written: a hold does not invent a decision.
 */
export async function retractCurrentUnit(
  context: RepositoryContext,
  input: RetractionInput,
): Promise<boolean> {
  const current = await context.tx.$queryRaw<{
    entitlementKey: string;
    state: string;
    unitCount: number;
    currentDecisionId: string | null;
    revision: number;
    agreementId: string;
    agreementVersion: string;
    ruleVersion: string | null;
    configVersion: string | null;
    generation: number;
    asOf: Date | null;
  }[]>`
    SELECT e."entitlementKey", e."state"::text AS "state", e."unitCount", e."currentDecisionId",
           e."revision", e."agreementId", e."agreementVersion",
           d."ruleVersion", d."configVersion", d."generation",
           d."asOf"
    FROM "AnalyticsEntitlement" e
    LEFT JOIN "AnalyticsShadowDecision" d
      ON d."companyId" = e."companyId" AND d."decisionId" = e."currentDecisionId"
    WHERE e."companyId" = ${context.companyId}::uuid AND e."caseId" = ${input.caseId}::uuid
    FOR UPDATE OF e
  `;
  const row = current[0];
  if (row === undefined) return false;
  if (row.state !== 'eligible' || row.unitCount === 0) return false;

  const generation = Math.max(input.supersedingGeneration, row.generation);
  const revision = row.revision + 1;
  const decisionId = randomUUID();
  const inserted = await context.tx.$queryRaw<{ decisionId: string }[]>`
    INSERT INTO "AnalyticsShadowDecision" (
      "decisionId", "companyId", "caseId", "entitlementKey", "agreementId", "agreementVersion",
      "generation", "revision", "ruleVersion", "configVersion", "inputDigest", "state",
      "unitCount", "gates", "reasons", "observation", "observationHours", "authority",
      "supersedesDecisionId", "retractedAt", "retractionReason", "asOf", "evaluatedAt", "recordedAt"
    ) VALUES (
      ${decisionId}::uuid, ${context.companyId}::uuid, ${input.caseId}::uuid, ${row.entitlementKey},
      ${row.agreementId}, ${row.agreementVersion}, ${generation}, ${revision},
      ${row.ruleVersion ?? '0.0.0'}, ${row.configVersion ?? '0.0.0'},
      ${parametersDigest({ reference: input.reference, caseId: input.caseId, reason: input.reasonCode })},
      'hold', 0, ARRAY['undisposed_customer_contact']::text[], ARRAY[${input.reasonCode}::text],
      NULL, NULL, NULL, ${row.currentDecisionId}::uuid,
      ${input.at}::timestamptz, ${input.reasonCode},
      ${input.at}::timestamptz, ${input.at}::timestamptz, ${input.at}::timestamptz
    )
    ON CONFLICT ("companyId", "entitlementKey", "generation", "revision") DO NOTHING
    RETURNING "decisionId"
  `;
  // A replay of this retraction finds the decision it already wrote and still applies the
  // projection below: an eligible unit must not survive because a retry collided with its
  // own decision.
  const recorded =
    inserted.length > 0
      ? inserted[0].decisionId
      : ((
          await context.tx.$queryRaw<{ decisionId: string }[]>`
            SELECT "decisionId" FROM "AnalyticsShadowDecision"
            WHERE "companyId" = ${context.companyId}::uuid
              AND "entitlementKey" = ${row.entitlementKey}
              AND "generation" = ${generation}
              AND "revision" = ${revision}
          `
        )[0]?.decisionId ?? null);
  if (recorded === null) {
    throw contractViolation('the retraction decision could not be recorded', {
      caseId: input.caseId,
      entitlementKey: row.entitlementKey,
    });
  }

  await context.tx.$queryRaw`
    UPDATE "AnalyticsEntitlement"
    SET "state" = 'hold',
        "unitCount" = 0,
        "currentDecisionId" = ${recorded}::uuid,
        "revision" = "revision" + 1,
        "observationDeadline" = NULL,
        "updatedAt" = ${input.at}::timestamptz
    WHERE "companyId" = ${context.companyId}::uuid AND "caseId" = ${input.caseId}::uuid
  `;
  return true;
}

export interface HoldDispositionRequest {
  readonly context: RepositoryContext;
  readonly holdId: string;
  /** The open revision the reviewer read; a decision for another revision is stale. */
  readonly expectedRevision: number;
  /** The source generation the reviewer's evidence was read at. */
  readonly expectedEvidenceGeneration: number;
  readonly kind: 'clear_harmless' | 'clear_corroborated' | 'exclude_transfer_request' | 'exclude_wrong_effect' | 'remain_disputed';
  readonly reviewerActorId: string;
  readonly reason: string;
  readonly evidence: readonly { readonly source: string; readonly sourceId: string; readonly caseId?: string }[];
  readonly requestKey: string;
  /** Digest of the whole request, so a reused key with different content is rejected. */
  readonly requestDigest: string;
  readonly decidedAt: string;
}

export interface HoldDispositionResult {
  readonly hold: ResolutionHold;
  readonly dispositionId: string;
  /** True when this call found the decision a previous identical request recorded. */
  readonly replayed: boolean;
}

/**
 * Record an authorized reviewer's disposition of one hold revision.
 *
 * The decision binds the hold, the revision the reviewer saw, the source generation their
 * evidence was read at and a digest of the whole request. A concurrent, forged or stale
 * submission therefore cannot overwrite the revision it did not see and cannot be reported
 * as successful: the compare-and-swap on `dispositionRevision` fails, and the request
 * raises instead of returning the other reviewer's decision. A retry of the exact same
 * request returns the immutable original decision with `replayed: true`.
 *
 * A clearing disposition needs evidence beyond the held turn itself, and a corroborated
 * clearance needs two independent sources: the message under review cannot corroborate
 * itself.
 */
export async function disposeHold(input: HoldDispositionRequest): Promise<HoldDispositionResult> {
  const { context } = input;
  const decidedAt = new Date(input.decidedAt);
  const clears = input.kind === 'clear_harmless' || input.kind === 'clear_corroborated';

  if (input.evidence.length === 0) {
    throw contractViolation('a disposition cites the evidence it reviewed', { holdId: input.holdId });
  }
  const independent = new Set(input.evidence.map((pointer) => `${pointer.source}:${pointer.sourceId}`));
  if (input.kind === 'clear_corroborated' && independent.size < 2) {
    throw contractViolation('a corroborated clearance needs two independent sources', {
      holdId: input.holdId,
      sources: independent.size,
    });
  }

  const replay = async (): Promise<HoldDispositionResult> => {
    const rows = await context.tx.$queryRaw<
      { dispositionId: string; holdId: string; requestDigest: string }[]
    >`
      SELECT "dispositionId", "holdId", "requestDigest" FROM "AnalyticsHoldDisposition"
      WHERE "companyId" = ${context.companyId}::uuid AND "requestKey" = ${input.requestKey}
    `;
    const row = rows[0];
    if (row === undefined) {
      throw contractViolation('the disposition was not recorded', { requestKey: input.requestKey });
    }
    if (row.holdId !== input.holdId || row.requestDigest !== input.requestDigest) {
      throw conflict('this request key was already used for a different disposition', {
        requestKey: input.requestKey,
      });
    }
    return {
      hold: await readHoldOrThrow(context, input.holdId),
      dispositionId: row.dispositionId,
      replayed: true,
    };
  };

  const existing = await context.tx.$queryRaw<{ dispositionId: string }[]>`
    SELECT "dispositionId" FROM "AnalyticsHoldDisposition"
    WHERE "companyId" = ${context.companyId}::uuid AND "requestKey" = ${input.requestKey}
  `;
  if (existing.length > 0) return replay();

  // Lock the hold so two reviewers serialize on the same open revision.
  const hold = await readHoldForUpdate(context, input.holdId);
  if (hold.state !== 'open') {
    const cleared = clears && hold.dispositionRevision === input.expectedRevision;
    throw conflict(
      cleared
        ? 'this hold revision was already disposed'
        : 'only an open hold can be disposed',
      { holdId: input.holdId, state: hold.state, revision: hold.dispositionRevision },
    );
  }
  for (const pointer of input.evidence) {
    const bound = 'caseId' in pointer ? pointer.caseId : undefined;
    if (bound !== hold.caseId) {
      throw contractViolation('disposition evidence must belong to the hold\'s case', {
        holdId: input.holdId,
        sourceId: pointer.sourceId,
        caseId: bound ?? null,
      });
    }
  }
  if (hold.dispositionRevision !== input.expectedRevision) {
    throw conflict('the decision was made against a stale revision of this hold', {
      holdId: input.holdId,
      expectedRevision: input.expectedRevision,
      actualRevision: hold.dispositionRevision,
    });
  }
  const generation = await subjectGeneration(context, { caseId: hold.caseId });
  if (generation !== input.expectedEvidenceGeneration) {
    throw conflict('the evidence changed after the reviewer read it', {
      holdId: input.holdId,
      expectedEvidenceGeneration: input.expectedEvidenceGeneration,
      actualGeneration: generation,
    });
  }

  const revision = hold.dispositionRevision + 1;
  const dispositionId = randomUUID();
  const inserted = await context.tx.$queryRaw<{ dispositionId: string }[]>`
    INSERT INTO "AnalyticsHoldDisposition" (
      "dispositionId", "companyId", "holdId", "caseId", "messageId", "revision", "kind",
      "reviewerActorId", "reason", "evidence", "requestKey", "requestDigest",
      "evidenceGeneration", "decidedAt"
    ) VALUES (
      ${dispositionId}::uuid, ${context.companyId}::uuid, ${input.holdId}::uuid, ${hold.caseId}::uuid,
      ${hold.messageId}::uuid, ${revision}, ${input.kind}::"AnalyticsHoldDispositionKind",
      ${input.reviewerActorId}::uuid, ${input.reason}, ${JSON.stringify(input.evidence)}::jsonb,
      ${input.requestKey}, ${input.requestDigest}, ${generation}, ${decidedAt}::timestamptz
    )
    ON CONFLICT DO NOTHING
    RETURNING "dispositionId"
  `;
  if (inserted.length === 0) return replay();

  const updated = await context.tx.$queryRaw<{ holdId: string }[]>`
    UPDATE "AnalyticsResolutionHold"
    SET "state" = ${input.kind === 'remain_disputed' ? 'open' : clears ? 'cleared' : 'excluded'}::"AnalyticsHoldState",
        "dispositionRevision" = ${revision},
        -- A hold that remains disputed stays open and carries no closing disposition.
        "dispositionId" = ${input.kind === 'remain_disputed' ? null : dispositionId}::uuid,
        "dispositionedAt" = ${decidedAt}::timestamptz
    WHERE "companyId" = ${context.companyId}::uuid AND "holdId" = ${input.holdId}::uuid
      AND "dispositionRevision" = ${hold.dispositionRevision}
    RETURNING "holdId"
  `;
  if (updated.length === 0) {
    throw conflict('another decision claimed this hold revision first', {
      holdId: input.holdId,
      revision: hold.dispositionRevision,
    });
  }
  return { hold: await readHoldOrThrow(context, input.holdId), dispositionId, replayed: false };
}

async function readHoldForUpdate(context: RepositoryContext, holdId: string): Promise<ResolutionHold> {
  const rows = await context.tx.$queryRaw<HoldRow[]>`
    SELECT "companyId", "holdId", "caseId", "messageId", "canonicalMessageId", "deliveryId",
           "deliveryAuthenticated", "state", "openedAt", "dispositionRevision",
           "dispositionedAt", "dispositionId", "sourceGeneration"
    FROM "AnalyticsResolutionHold"
    WHERE "companyId" = ${context.companyId}::uuid AND "holdId" = ${holdId}::uuid
    FOR UPDATE
  `;
  if (rows.length === 0) throw notFound('the hold does not exist in this company', { holdId });
  return toResolutionHold(rows[0]);
}

async function readHoldOrThrow(context: RepositoryContext, holdId: string): Promise<ResolutionHold> {
  const rows = await context.tx.$queryRaw<HoldRow[]>`
    SELECT "companyId", "holdId", "caseId", "messageId", "canonicalMessageId", "deliveryId",
           "deliveryAuthenticated", "state", "openedAt", "dispositionRevision",
           "dispositionedAt", "dispositionId", "sourceGeneration"
    FROM "AnalyticsResolutionHold"
    WHERE "companyId" = ${context.companyId}::uuid AND "holdId" = ${holdId}::uuid
  `;
  if (rows.length === 0) throw notFound('the hold does not exist in this company', { holdId });
  return toResolutionHold(rows[0]);
}

// ---------------------------------------------------------------------------
// Lifecycle facts
// ---------------------------------------------------------------------------

/** Append a durable lifecycle fact. A retried append with the same id is a no-op. */
export async function appendLifecycleEvent(
  context: RepositoryContext,
  input: AnalyticsLifecycleEvent,
): Promise<AnalyticsLifecycleEvent> {
  const event = analyticsLifecycleEventSchema.parse(input);
  assertCompany(context, event.companyId);
  if (event.subject.kind !== 'case') {
    throw contractViolation('a lifecycle fact is bound to a case', { eventId: event.eventId });
  }
  await context.tx.$queryRaw`
    INSERT INTO "AnalyticsLifecycleEvent" (
      "eventId", "companyId", "caseId", "subjectId", "kind", "authority", "actorId",
      "reasonCode", "reason", "evidence", "effectiveAt", "recordedAt", "sourceGeneration"
    ) VALUES (
      ${event.eventId}::uuid, ${event.companyId}::uuid, ${event.subject.caseId}::uuid, NULL,
      ${event.kind}::"AnalyticsLifecycleKind", ${event.authority}, ${event.actorId ?? null}::uuid,
      ${event.reasonCode}, ${event.reason ?? null}, ${JSON.stringify(event.evidence)}::jsonb,
      ${new Date(event.effectiveAt)}::timestamptz, ${new Date(event.recordedAt)}::timestamptz,
      ${event.sourceGeneration}
    )
    ON CONFLICT ("companyId", "eventId") DO NOTHING
  `;
  const rows = await context.tx.$queryRaw<LifecycleRow[]>`
    SELECT "eventId", "companyId", "caseId", "subjectId", "kind"::text AS "kind", "authority",
           "actorId", "reasonCode", "reason", "evidence", "effectiveAt", "recordedAt", "sourceGeneration"
    FROM "AnalyticsLifecycleEvent"
    WHERE "companyId" = ${context.companyId}::uuid AND "eventId" = ${event.eventId}::uuid
  `;
  if (rows.length === 0) throw notFound('the lifecycle fact was not persisted', { eventId: event.eventId });
  return toLifecycleEvent(rows[0]);
}

export async function listLifecycleEvents(
  context: RepositoryContext,
  caseId: string,
  limit = 100,
): Promise<AnalyticsLifecycleEvent[]> {
  const rows = await context.tx.$queryRaw<LifecycleRow[]>`
    SELECT "eventId", "companyId", "caseId", "subjectId", "kind"::text AS "kind", "authority",
           "actorId", "reasonCode", "reason", "evidence", "effectiveAt", "recordedAt", "sourceGeneration"
    FROM "AnalyticsLifecycleEvent"
    WHERE "companyId" = ${context.companyId}::uuid AND "caseId" = ${caseId}::uuid
    ORDER BY "effectiveAt", "eventId"
    LIMIT ${limit}
  `;
  return rows.map(toLifecycleEvent);
}
