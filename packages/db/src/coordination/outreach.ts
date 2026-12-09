/**
 * Consent and delivery storage: the disclosure boundary.
 *
 * Both tables decide their races in one conditional statement:
 *
 * - a proposal becomes a grant only when the row is still `proposed`, the digest matches
 *   the terms the customer approved, and the update wins; two tabs cannot grant twice;
 * - a delivery is claimed only when consent is still active and matches the intent's
 *   digest, the case is still automated, the deadline has not passed and no live lease
 *   exists. The claim is where a handoff, a revocation and a concurrent worker lose.
 */
import { randomUUID } from 'node:crypto';

import type {
  ClaimOutreachDeliveryInput,
  OutreachConsent,
  OutreachConsentOutcome,
  OutreachConsentRepository,
  OutreachDelivery,
  OutreachDeliveryClaim,
  OutreachDeliveryRepository,
  OutreachDeliveryResultOutcome,
  RecordOutreachDeliveryResultInput,
  RecordOutreachConsentInput,
  RecordOutreachProposalInput,
} from '@teekirol/shared-types';
import {
  OUTREACH_STEP_GRAPH,
  outreachConsentDigest,
  outreachConsentSchema,
  outreachConsentTermsSchema,
  outreachDeliverySchema,
} from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { parseContract, toDate, toIso } from '../contract.js';
import { conflict, contractViolation, notFound } from '../errors.js';
import { toConsent, toDelivery } from './rows.js';

function digestMatches(input: { terms: unknown; consentDigest: string }): boolean {
  const terms = parseContract(outreachConsentTermsSchema, input.terms, 'outreach consent terms');
  return outreachConsentDigest(terms) === input.consentDigest;
}

export function createOutreachConsentRepository(context: RepositoryContext): OutreachConsentRepository {
  const { tx, companyId } = context;

  async function read(where: { grantId?: string; proposalId?: string }): Promise<OutreachConsent | null> {
    const row = await tx.outreachConsent.findFirst({
      where: { companyId, ...(where.grantId === undefined ? {} : { grantId: where.grantId }), ...(where.proposalId === undefined ? {} : { proposalId: where.proposalId }) },
    });
    return row === null ? null : toConsent(row);
  }

  return {
    async recordProposal(input: RecordOutreachProposalInput): Promise<OutreachConsent> {
      assertCompany(context, input.companyId);
      const terms = parseContract(outreachConsentTermsSchema, input.terms, 'outreach consent terms');
      if (!digestMatches({ terms, consentDigest: input.consentDigest })) {
        throw contractViolation('the consent digest does not cover the terms it was recorded with', {
          proposalId: input.proposalId,
        });
      }

      const grantId = randomUUID();
      const inserted = await tx.$executeRaw`
        INSERT INTO "OutreachConsent" (
          "grantId", "companyId", "caseId", "proposalId", "requestId", "terms", "consentDigest",
          "status", "proposedAt", "expiresAt", "directoryId", "directoryVersion", "merchantRef"
        ) VALUES (
          ${grantId}::uuid, ${companyId}::uuid, ${input.caseId}::uuid, ${input.proposalId}::uuid,
          ${input.requestId}, ${JSON.stringify(terms)}::jsonb, ${input.consentDigest},
          'proposed', ${toDate(input.proposedAt)}::timestamptz, ${toDate(terms.expiresAt)}::timestamptz,
          ${terms.directoryId}, ${terms.directoryVersion}, ${terms.merchantRef}
        )
        ON CONFLICT DO NOTHING
      `;
      if (inserted === 0) {
        // A replayed request resolves to the proposal it produced; anything else is a conflict.
        const byRequest = await tx.outreachConsent.findFirst({
          where: { companyId, caseId: input.caseId, requestId: input.requestId },
        });
        if (byRequest !== null && byRequest.consentDigest === input.consentDigest) return toConsent(byRequest);
        if (byRequest !== null) {
          throw conflict('the request id is already used for different terms', {
            requestId: input.requestId,
            proposalId: byRequest.proposalId,
          });
        }
        const existing = await read({ proposalId: input.proposalId });
        if (existing === null) throw conflict('the proposal id is already used', { proposalId: input.proposalId });
        if (existing.consentDigest === input.consentDigest) return existing;
        throw conflict('the proposal id is already used for different terms', { proposalId: input.proposalId });
      }

      const stored = await read({ proposalId: input.proposalId });
      if (stored === null) throw notFound('the proposal disappeared after it was recorded', { proposalId: input.proposalId });
      return stored;
    },

    async recordConsent(input: RecordOutreachConsentInput): Promise<OutreachConsentOutcome> {
      assertCompany(context, input.companyId);
      const result = await tx.outreachConsent.updateMany({
        where: {
          companyId,
          proposalId: input.proposalId,
          status: 'proposed',
          consentDigest: input.consentDigest,
          expiresAt: { gt: toDate(input.consentedAt) },
        },
        data: {
          status: 'active',
          grantedByActorId: input.actorId,
          sessionBinding: input.sessionBinding,
          verificationId: input.verificationId,
          consentedAt: toDate(input.consentedAt),
        },
      });
      const stored = await read({ proposalId: input.proposalId });
      if (stored === null) return { kind: 'not_found' };
      if (result.count === 1) return { kind: 'recorded', consent: stored };
      if (stored.status === 'active' && stored.consentDigest === input.consentDigest) {
        return { kind: 'already_consented', consent: stored };
      }
      if (stored.consentDigest !== input.consentDigest) {
        return { kind: 'digest_mismatch', consentDigest: stored.consentDigest };
      }
      return { kind: 'not_open', status: stored.status };
    },

    async decline(input): Promise<OutreachConsentOutcome> {
      assertCompany(context, input.companyId);
      const result = await tx.outreachConsent.updateMany({
        where: { companyId, proposalId: input.proposalId, status: 'proposed' },
        data: { status: 'declined', revokedAt: toDate(input.declinedAt), revocationReason: input.reason },
      });
      const stored = await read({ proposalId: input.proposalId });
      if (stored === null) return { kind: 'not_found' };
      return result.count === 1 ? { kind: 'recorded', consent: stored } : { kind: 'not_open', status: stored.status };
    },

    async revoke(input): Promise<OutreachConsentOutcome> {
      assertCompany(context, input.companyId);
      const result = await tx.outreachConsent.updateMany({
        where: { companyId, proposalId: input.proposalId, status: 'active' },
        data: { status: 'revoked', revokedAt: toDate(input.revokedAt), revocationReason: input.reason },
      });
      const stored = await read({ proposalId: input.proposalId });
      if (stored === null) return { kind: 'not_found' };
      return result.count === 1 ? { kind: 'recorded', consent: stored } : { kind: 'not_open', status: stored.status };
    },

    async expire(input): Promise<number> {
      assertCompany(context, input.companyId);
      const result = await tx.outreachConsent.updateMany({
        where: {
          companyId,
          status: { in: ['proposed', 'active'] },
          expiresAt: { lte: toDate(input.now) },
        },
        data: { status: 'expired' },
      });
      return result.count;
    },

    async findById(callCompanyId: string, grantId: string): Promise<OutreachConsent | null> {
      assertCompany(context, callCompanyId);
      return read({ grantId });
    },

    async findByProposal(callCompanyId: string, proposalId: string): Promise<OutreachConsent | null> {
      assertCompany(context, callCompanyId);
      return read({ proposalId });
    },

    async findByRequest(callCompanyId: string, caseId: string, requestId: string): Promise<OutreachConsent | null> {
      assertCompany(context, callCompanyId);
      const row = await tx.outreachConsent.findFirst({ where: { companyId, caseId, requestId } });
      return row === null ? null : toConsent(row);
    },

    async findForCase(callCompanyId: string, caseId: string): Promise<OutreachConsent | null> {
      assertCompany(context, callCompanyId);
      const row = await tx.outreachConsent.findFirst({
        where: { companyId, caseId },
        orderBy: [{ proposedAt: 'desc' }, { grantId: 'desc' }],
      });
      return row === null ? null : toConsent(row);
    },
  };
}

export function createOutreachDeliveryRepository(context: RepositoryContext): OutreachDeliveryRepository {
  const { tx, companyId } = context;

  async function read(where: {
    intentId?: string;
    sendKey?: string;
    runId?: string;
    replyHandleDigest?: string;
  }): Promise<OutreachDelivery | null> {
    const row = await tx.outreachDelivery.findFirst({
      where: {
        companyId,
        ...(where.intentId === undefined ? {} : { intentId: where.intentId }),
        ...(where.sendKey === undefined ? {} : { sendKey: where.sendKey }),
        ...(where.runId === undefined ? {} : { runId: where.runId }),
        ...(where.replyHandleDigest === undefined ? {} : { replyHandleDigest: where.replyHandleDigest }),
      },
    });
    return row === null ? null : toDelivery(row);
  }

  async function diagnose(intentId: string, claimedAt: Date, consentDigest: string): Promise<OutreachDeliveryClaim> {
    const intent = await read({ intentId });
    if (intent === null) return { kind: 'not_found' };
    if (intent.state === 'accepted') return { kind: 'already_sent', intent };
    if (intent.requiresReconciliation || intent.state === 'unknown' || intent.state === 'review') {
      return { kind: 'requires_reconciliation', intent };
    }
    if (intent.state === 'in_flight') {
      // A live lease is another worker's; an expired lease means the send may already have
      // left, so it is reconciled by its key and never claimed again.
      if (intent.claimExpiresAt !== undefined && Date.parse(intent.claimExpiresAt) > claimedAt.getTime()) {
        return { kind: 'already_claimed', intent };
      }
      return { kind: 'requires_reconciliation', intent };
    }
    if (intent.state === 'cancelled') {
      return { kind: 'blocked', reason: 'attempts_exhausted', detail: 'the delivery was cancelled' };
    }
    // A failed row that carries a receipt reference is the provider's refusal: nothing left,
    // nothing will, and the same key can never leave. Presenting it again would only replay
    // the refusal, so it is never claimable however much of the attempt budget is left.
    if (intent.state === 'failed' && intent.providerReceiptRef !== undefined) {
      return {
        kind: 'blocked',
        reason: 'rejected_by_provider',
        detail: 'the provider recorded a refusal for this send key',
      };
    }
    // A closed inquiry does not release an effect that may already have happened: another
    // delivery on this case that is still unaccounted for holds every fresh send.
    const outstanding = await outstandingForCase(intent.caseId);
    if (outstanding.some((row) => row.intentId !== intentId)) {
      return {
        kind: 'blocked',
        reason: 'unresolved_effect',
        detail: 'another message for this case may have been sent and is not accounted for',
      };
    }
    if (intent.consentDigest !== consentDigest) {
      return { kind: 'blocked', reason: 'digest_mismatch', detail: 'the approved terms changed' };
    }
    if (intent.attempt >= intent.maxAttempts) {
      return { kind: 'blocked', reason: 'attempts_exhausted', detail: 'the bounded attempt budget is spent' };
    }
    if (Date.parse(intent.expiresAt) <= claimedAt.getTime()) {
      return { kind: 'blocked', reason: 'deadline_passed', detail: `the consent expired at ${intent.expiresAt}` };
    }
    const consent = await readConsentRow(intent.grantId);
    if (consent === null) {
      return { kind: 'blocked', reason: 'consent_not_active', detail: 'the grant is missing' };
    }
    if (consent.status === 'revoked') return { kind: 'blocked', reason: 'consent_revoked', detail: 'the customer revoked consent' };
    if (consent.status === 'expired' || Date.parse(consent.expiresAt) <= claimedAt.getTime()) {
      return { kind: 'blocked', reason: 'consent_expired', detail: `the grant expired at ${consent.expiresAt}` };
    }
    if (consent.status !== 'active') {
      return { kind: 'blocked', reason: 'consent_not_active', detail: `the grant is ${consent.status}` };
    }
    return { kind: 'blocked', reason: 'consent_not_active', detail: 'the claim predicate did not match' };
  }

  async function readConsentRow(grantId: string): Promise<{ status: string; expiresAt: string } | null> {
    const row = await tx.outreachConsent.findFirst({ where: { companyId, grantId } });
    return row === null ? null : { status: row.status, expiresAt: toIso(row.expiresAt) };
  }

  /**
   * Every delivery of this case whose effect is not accounted for.
   *
   * A row is outstanding while it has no acknowledgement and may already have left: it is
   * `unknown`, `review` or `in_flight`, or it still asks for reconciliation. A settled
   * receipt is excluded, and so is a send a lookup proved absent (`failed` with nothing to
   * reconcile). Read across every run of the case, because a cancelled or superseded
   * inquiry keeps the effect its own run no longer speaks for.
   */
  async function outstandingForCase(caseId: string): Promise<readonly OutreachDelivery[]> {
    const rows = await tx.outreachDelivery.findMany({
      where: {
        companyId,
        caseId,
        acknowledgedAt: null,
        OR: [{ state: { in: ['in_flight', 'unknown', 'review'] } }, { requiresReconciliation: true }],
      },
      orderBy: [{ preparedAt: 'asc' }, { intentId: 'asc' }],
    });
    return rows.map(toDelivery);
  }

  return {
    async prepare(input: OutreachDelivery): Promise<OutreachDelivery> {
      const intent = parseContract(outreachDeliverySchema, input, 'outreach delivery');
      assertCompany(context, intent.companyId);

      const inserted = await tx.$executeRaw`
        INSERT INTO "OutreachDelivery" (
          "intentId", "companyId", "caseId", "runId", "taskId", "grantId", "proposalId",
          "sendKey", "consentDigest", "directoryId", "directoryVersion", "merchantRef",
          "destinationRef", "channel", "questionId", "questionVersion", "providerAccountRef",
          "threadRef", "replyHandleDigest",
          "attempt", "maxAttempts", "state", "leaseGeneration", "preparedAt", "expiresAt",
          "notBefore", "claimedBy", "claimToken", "claimExpiresAt", "acknowledgedAt",
          "providerReceiptRef", "requiresReconciliation", "lastAttemptAt"
        ) VALUES (
          ${intent.intentId}::uuid, ${companyId}::uuid, ${intent.caseId}::uuid,
          ${intent.runId}::uuid, ${intent.taskId}::uuid, ${intent.grantId}::uuid,
          ${intent.proposalId}::uuid, ${intent.sendKey}, ${intent.consentDigest},
          ${intent.directoryId}, ${intent.directoryVersion}, ${intent.merchantRef},
          ${intent.destinationRef}, ${intent.channel}::"Channel", ${intent.questionId},
          ${intent.questionVersion}, ${intent.providerAccountRef}, ${intent.threadRef},
          ${intent.replyHandleDigest}, ${intent.attempt},
          ${intent.maxAttempts}, ${intent.state}::"OutreachDeliveryState",
          ${intent.leaseGeneration}, ${toDate(intent.preparedAt)}::timestamptz,
          ${toDate(intent.expiresAt)}::timestamptz,
          ${intent.notBefore === undefined ? null : toDate(intent.notBefore)}::timestamptz,
          ${intent.claimedBy ?? null}, ${intent.claimToken ?? null}::uuid,
          ${intent.claimExpiresAt === undefined ? null : toDate(intent.claimExpiresAt)}::timestamptz,
          ${intent.acknowledgedAt === undefined ? null : toDate(intent.acknowledgedAt)}::timestamptz,
          ${intent.providerReceiptRef ?? null}, ${intent.requiresReconciliation},
          ${intent.lastAttemptAt === undefined ? null : toDate(intent.lastAttemptAt)}::timestamptz
        )
        ON CONFLICT DO NOTHING
      `;
      if (inserted === 0) {
        const existing = await read({ runId: intent.runId });
        if (existing !== null && existing.sendKey === intent.sendKey && existing.consentDigest === intent.consentDigest) {
          return existing;
        }
        if (existing !== null) {
          throw conflict('the run already holds a different send intent', {
            runId: intent.runId,
            sendKey: existing.sendKey,
          });
        }
        throw conflict('the send key is already used', { sendKey: intent.sendKey });
      }

      const stored = await read({ intentId: intent.intentId });
      if (stored === null) throw notFound('the send intent disappeared after it was recorded', { intentId: intent.intentId });
      return stored;
    },

    async findById(callCompanyId: string, intentId: string): Promise<OutreachDelivery | null> {
      assertCompany(context, callCompanyId);
      return read({ intentId });
    },

    async findBySendKey(callCompanyId: string, sendKey: string): Promise<OutreachDelivery | null> {
      assertCompany(context, callCompanyId);
      return read({ sendKey });
    },

    async findForRun(callCompanyId: string, runId: string): Promise<OutreachDelivery | null> {
      assertCompany(context, callCompanyId);
      return read({ runId });
    },

    async findByReplyHandleDigest(callCompanyId: string, replyHandleDigest: string): Promise<OutreachDelivery | null> {
      assertCompany(context, callCompanyId);
      return read({ replyHandleDigest });
    },

    async listOutstandingForCase(callCompanyId: string, caseId: string): Promise<readonly OutreachDelivery[]> {
      assertCompany(context, callCompanyId);
      return outstandingForCase(caseId);
    },

    async claim(input: ClaimOutreachDeliveryInput): Promise<OutreachDeliveryClaim> {
      assertCompany(context, input.companyId);
      if (!Number.isInteger(input.leaseMs) || input.leaseMs <= 0) {
        throw contractViolation('a delivery claim needs a positive lease', { leaseMs: input.leaseMs });
      }
      const claimedAt = toDate(input.claimedAt);
      const expiresAt = new Date(claimedAt.getTime() + input.leaseMs);
      const token = randomUUID();

      const claimed = await tx.$queryRaw<{ intentId: string }[]>`
        WITH candidate AS (
          SELECT d."intentId" AS "intentId"
          FROM "OutreachDelivery" d
          JOIN "OutreachConsent" g
            ON g."companyId" = d."companyId" AND g."grantId" = d."grantId"
          JOIN "ServiceCase" c
            ON c."companyId" = d."companyId" AND c."caseId" = d."caseId"
          JOIN "CoordinationRun" r
            ON r."companyId" = d."companyId" AND r."runId" = d."runId"
          WHERE d."companyId" = ${companyId}::uuid
            AND d."intentId" = ${input.intentId}::uuid
            AND d."consentDigest" = ${input.consentDigest}
            -- Only an intent that has never left, or one the provider proved it did not
            -- receive, may be claimed. An in-flight intent is reconciled, never re-sent, and
            -- neither is a refusal the provider wrote down: it carries the refusal's receipt
            -- reference, and that key can never leave.
            AND d."state" IN ('prepared', 'failed')
            AND d."requiresReconciliation" = false
            AND NOT (d."state" = 'failed' AND d."providerReceiptRef" IS NOT NULL)
            AND (CASE WHEN d."state" = 'prepared' THEN d."attempt" ELSE d."attempt" + 1 END) <= d."maxAttempts"
            AND d."expiresAt" > ${claimedAt}::timestamptz
            AND (d."notBefore" IS NULL OR d."notBefore" <= ${claimedAt}::timestamptz)
            AND (d."claimExpiresAt" IS NULL OR d."claimExpiresAt" <= ${claimedAt}::timestamptz)
            AND r."status" IN ('running', 'waiting')
            AND r."deadline" > ${claimedAt}::timestamptz
            AND g."status" = 'active'
            AND g."consentDigest" = d."consentDigest"
            AND g."expiresAt" > ${claimedAt}::timestamptz
            AND c."ownerKind" = 'automation'
            AND c."automationPaused" = false
            AND c."status" NOT IN ('closed', 'resolved')
            AND NOT EXISTS (
              SELECT 1 FROM "HandoffRecord" h
              WHERE h."companyId" = c."companyId"
                AND h."caseId" = c."caseId"
                AND h."status" IN ('accepted', 'in_progress')
            )
            -- A closed inquiry does not release an effect that may already have happened:
            -- while another delivery on this case is unaccounted for, no fresh send starts.
            AND NOT EXISTS (
              SELECT 1 FROM "OutreachDelivery" o
              WHERE o."companyId" = d."companyId"
                AND o."caseId" = d."caseId"
                AND o."intentId" <> d."intentId"
                AND o."acknowledgedAt" IS NULL
                AND (o."state" IN ('in_flight', 'unknown', 'review') OR o."requiresReconciliation")
            )
          FOR UPDATE OF d
        )
        UPDATE "OutreachDelivery" d
        SET "state" = 'in_flight',
            "claimToken" = ${token}::uuid,
            "claimExpiresAt" = ${expiresAt}::timestamptz,
            "claimedBy" = ${input.claimedBy},
            "leaseGeneration" = d."leaseGeneration" + 1,
            "attempt" = CASE WHEN d."state" = 'prepared' THEN d."attempt" ELSE d."attempt" + 1 END,
            "lastAttemptAt" = ${claimedAt}::timestamptz
        FROM candidate
        WHERE d."intentId" = candidate."intentId"
        RETURNING d."intentId"
      `;

      const intent = await read({ intentId: input.intentId });
      if (claimed.length === 1) {
        if (intent === null) throw notFound('the send intent disappeared during the claim', { intentId: input.intentId });
        return { kind: 'claimed', intent, claimToken: token, claimExpiresAt: toIso(expiresAt) };
      }
      return diagnose(input.intentId, claimedAt, input.consentDigest);
    },

    async recordResult(input: RecordOutreachDeliveryResultInput): Promise<OutreachDeliveryResultOutcome> {
      assertCompany(context, input.companyId);
      const result = await tx.outreachDelivery.updateMany({
        where: {
          companyId,
          intentId: input.intentId,
          claimToken: input.claimToken,
          leaseGeneration: input.leaseGeneration,
          state: 'in_flight',
          // A result from a worker whose lease already expired cannot speak for the send.
          claimExpiresAt: { gt: toDate(input.recordedAt) },
        },
        data: {
          state: input.state,
          claimToken: null,
          claimExpiresAt: null,
          claimedBy: null,
          requiresReconciliation: input.requiresReconciliation,
          lastAttemptAt: toDate(input.recordedAt),
          notBefore: input.nextAttemptAt === undefined ? null : toDate(input.nextAttemptAt),
          ...(input.state === 'accepted' ? { acknowledgedAt: toDate(input.recordedAt) } : {}),
          ...(input.providerReceiptRef === undefined ? {} : { providerReceiptRef: input.providerReceiptRef }),
        },
      });
      const intent = await read({ intentId: input.intentId });
      if (result.count === 0) return { kind: 'fenced', intent };
      if (intent === null) throw notFound('the send intent disappeared during the result write', { intentId: input.intentId });
      return { kind: 'recorded', intent };
    },

    async reconcile(input): Promise<OutreachDeliveryResultOutcome> {
      assertCompany(context, input.companyId);
      // An accepted reconciliation asserts an identity: the provider named this receipt for
      // this send. A settlement that names none cannot be checked against a stored one, so it
      // is refused before it can be mistaken for the receipt already on the row. A `failed`
      // settlement that names a receipt asserts the provider's refusal, which is the same kind
      // of identity: the provider recorded an outcome for this key and it is not going to
      // change. A `failed` settlement that names none asserts a proved absence instead.
      if (input.state === 'accepted' && (input.providerReceiptRef ?? '').trim() === '') {
        throw contractViolation('an accepted reconciliation must name the provider receipt it records', {
          intentId: input.intentId,
        });
      }
      const receiptRef = input.providerReceiptRef;

      /**
       * The one fact a repeat may return: the stored row already carries this exact result.
       *
       * Missing is not a wildcard. A row acknowledged before receipt references existed has
       * no reference to compare, so a new lookup cannot be shown to be the same fact and is
       * never read as one; only a stored reference equal to this one settles twice. The state
       * is part of the identity as well: the provider's reference for one key is the same
       * whether it accepted or refused, so an accepted receipt and a refusal are only the same
       * fact when they agree on what happened.
       */
      const identical = (row: OutreachDelivery | null): row is OutreachDelivery =>
        row !== null &&
        input.state !== 'review' &&
        row.state === input.state &&
        (input.state === 'accepted'
          ? row.acknowledgedAt !== undefined
          : row.acknowledgedAt === undefined) &&
        receiptRef !== undefined &&
        receiptRef.trim() !== '' &&
        row.providerReceiptRef !== undefined &&
        row.providerReceiptRef === receiptRef;

      const current = await read({ intentId: input.intentId });
      if (current !== null && (current.caseId !== input.caseId || current.runId !== input.runId)) {
        // The intent does not belong to the case and run the lookup was made for.
        return { kind: 'fenced', intent: current };
      }
      // An authoritative receipt is a fact about an effect that already happened. When the
      // row already holds that same receipt, there is nothing to write and nothing to
      // acknowledge twice — a different receipt for the same send is not the same fact, so it
      // is fenced rather than overwriting the recorded one.
      if (identical(current)) return { kind: 'already_recorded', intent: current };

      // An eligible generation is settled whatever its reconciliation flag says: `unknown`
      // and `review` rows are exactly the ones a lookup exists to resolve, and an in-flight
      // lease that expired remembers a send the process may have died on. A row that already
      // carries a settlement is not settled again: an accepted receipt is excluded by its
      // acknowledgement, and a refusal the provider wrote down by its own reference. Another
      // result for either is a different fact about one send, and it is fenced.
      const result = await tx.outreachDelivery.updateMany({
        where: {
          companyId,
          caseId: input.caseId,
          runId: input.runId,
          intentId: input.intentId,
          leaseGeneration: input.expectedLeaseGeneration,
          acknowledgedAt: null,
          state: { in: ['prepared', 'in_flight', 'failed', 'unknown', 'review'] },
          NOT: { state: 'failed', providerReceiptRef: { not: null } },
        },
        data: {
          state: input.state,
          claimToken: null,
          claimExpiresAt: null,
          claimedBy: null,
          // Only an outcome that still needs a person keeps the case's effect outstanding. A
          // receipt is settled, and a send the provider proved did not leave is settled too.
          requiresReconciliation: input.state === 'review',
          // A recovered fact is recorded when it was learned, and the row carries that moment so
          // an outcome that still needs a person stays in the sweep's queue without sitting at the
          // front of it. The send's own `lastAttemptAt` is deliberately not written: it is the
          // attempt timeline, and a lookup that settles a send days later did not attempt to send
          // it again.
          reconciliationAttemptedAt: toDate(input.recordedAt),
          notBefore: input.nextAttemptAt === undefined ? null : toDate(input.nextAttemptAt),
          ...(input.state === 'accepted' ? { acknowledgedAt: toDate(input.recordedAt) } : {}),
          ...(input.providerReceiptRef === undefined ? {} : { providerReceiptRef: input.providerReceiptRef }),
        },
      });
      const intent = await read({ intentId: input.intentId });
      if (result.count === 0) {
        // The compare-and-set lost a race with another settlement. Re-read what is stored and
        // report the prior acknowledgement only when it is the same receipt.
        return identical(intent) ? { kind: 'already_recorded', intent } : { kind: 'fenced', intent };
      }
      if (intent === null) throw notFound('the send intent disappeared during reconciliation', { intentId: input.intentId });
      return { kind: 'recorded', intent };
    },

    async markReview(input): Promise<OutreachDelivery> {
      assertCompany(context, input.companyId);
      await tx.outreachDelivery.updateMany({
        where: { companyId, intentId: input.intentId },
        data: { state: 'review', requiresReconciliation: true, claimToken: null, claimExpiresAt: null },
      });
      const intent = await read({ intentId: input.intentId });
      if (intent === null) throw notFound('the send intent does not exist in this company', { intentId: input.intentId });
      return intent;
    },

    /**
     * Stamp the sweep's own cursor for one key, before it asks the provider.
     *
     * Only the scheduling column moves. The send's attempt time, the state, the not-before
     * time and the provider references are untouched, because a lookup is not a send.
     *
     * The write is a compare-and-set on that column, not a blind overwrite. It requires the row
     * to still be unresolved, unacknowledged and at the generation the page was read under, to
     * still hold the cursor that page saw, and the new stamp to be strictly newer than the stored
     * one. A caller that read no cursor is asking for the row it saw unstamped, so that page is
     * matched against `NULL` explicitly rather than against "whatever is stored now": without it,
     * two pages of never-tried rows read before either stamped would each rewrite the same row
     * whenever the later one held the later clock, and the page that won would not own the
     * rotation. The monotonic check stays, so a row whose stored cursor is in the future is never
     * moved backwards by a page that did read it. A stamp that loses its fence costs the next
     * sweep one row and nothing else, and a sweep that dies after stamping leaves a row that is
     * still outstanding and is read again after the rows it has not tried.
     */
    async markReconciliationAttempt(input): Promise<boolean> {
      assertCompany(context, input.companyId);
      const attemptedAt = toDate(input.attemptedAt);
      const result = await tx.outreachDelivery.updateMany({
        where: {
          companyId,
          intentId: input.intentId,
          leaseGeneration: input.expectedLeaseGeneration,
          acknowledgedAt: null,
          reconciliationAttemptedAt:
            input.expectedReconciliationAttemptedAt === undefined
              ? null
              : toDate(input.expectedReconciliationAttemptedAt),
          AND: [
            // Monotonic: a stale page cannot move the cursor backwards.
            { OR: [{ reconciliationAttemptedAt: null }, { reconciliationAttemptedAt: { lt: attemptedAt } }] },
            // Still the row the page was read for: a settlement, a cancellation or a claim that
            // landed in the meantime answers for the send, and no stamp is recorded over it.
            {
              OR: [
                { state: 'unknown' },
                { state: 'review' },
                { state: 'failed', requiresReconciliation: true },
                { state: 'in_flight', claimExpiresAt: { lte: attemptedAt } },
              ],
            },
          ],
        },
        data: { reconciliationAttemptedAt: attemptedAt },
      });
      return result.count === 1;
    },

    async listUnresolved(callCompanyId: string, now: string, limit = 25): Promise<readonly OutreachDelivery[]> {
      assertCompany(context, callCompanyId);
      const instant = toDate(now);
      const page = Math.min(limit, 200);
      // The page is read by a total, deterministic key: when this sweep — or any sweep before it
      // — last asked about the row, falling back to the send's own attempt time and then to when
      // the intent was prepared. A row nobody has asked about is therefore ordered by the age of
      // the send it belongs to rather than ahead of every row that was tried: NULLS FIRST put a
      // continual stream of newcomers in front of an older row that had already been asked about,
      // and a row whose stamp keeps losing its fence stayed at the head of every page. Eligibility
      // is applied before the page is cut, where the state and not-before filters belong; the read
      // is a plain select, so it never sorts a tenant's rows in memory.
      const rows = await tx.$queryRaw<{ intentId: string }[]>`
        SELECT d."intentId" AS "intentId"
        FROM "OutreachDelivery" d
        WHERE d."companyId" = ${companyId}::uuid
          AND d."acknowledgedAt" IS NULL
          AND (
            d."state" IN ('unknown', 'review')
            -- A known failure is settled: a definitive provider refusal or a proved absence, on
            -- any attempt including the last, asks for no reconciliation. Only a failed row that
            -- still asks for reconciliation is swept, and a retry of a proved absence is due work
            -- for the claim, not a lookup.
            OR (
              d."state" = 'failed'
              AND d."requiresReconciliation"
              AND (d."notBefore" IS NULL OR d."notBefore" <= ${instant}::timestamptz)
            )
            OR (d."state" = 'in_flight' AND d."claimExpiresAt" <= ${instant}::timestamptz)
          )
        ORDER BY COALESCE(d."reconciliationAttemptedAt", d."lastAttemptAt", d."preparedAt") ASC,
                 d."intentId" ASC
        LIMIT ${page}
      `;
      if (rows.length === 0) return [];
      const position = new Map(rows.map((row, index) => [row.intentId, index]));
      const stored = await tx.outreachDelivery.findMany({
        where: { companyId, intentId: { in: rows.map((row) => row.intentId) } },
      });
      return stored
        .sort((left, right) => (position.get(left.intentId) ?? 0) - (position.get(right.intentId) ?? 0))
        .map(toDelivery);
    },

    /**
     * Accepted receipts whose contact step was never closed.
     *
     * The result write and the step completion are separate fenced writes with separate
     * leases, so the receipt can win its lease and lose the step's. Nothing else notices: the
     * step may hold an expired claim, and a step whose attempts are spent is not due work at
     * all. The eligibility is applied before the page is cut, so a backlog of these rows
     * cannot starve newer inquiries. The declared contact step is read from the plan, not
     * spelled here, so the query follows the frozen template.
     */
    async listStrandedContacts(callCompanyId: string, limit = 25): Promise<readonly OutreachDelivery[]> {
      assertCompany(context, callCompanyId);
      const page = Math.min(limit, 200);
      const contactStep = OUTREACH_STEP_GRAPH[0].stepKey;
      const rows = await tx.$queryRaw<{ intentId: string }[]>`
        SELECT d."intentId" AS "intentId"
        FROM "OutreachDelivery" d
        JOIN "CoordinationRun" r
          ON r."companyId" = d."companyId" AND r."runId" = d."runId" AND r."caseId" = d."caseId"
        JOIN "CoordinationTask" t
          ON t."companyId" = d."companyId" AND t."runId" = d."runId" AND t."stepKey" = ${contactStep}
        WHERE d."companyId" = ${companyId}::uuid
          AND d."state" = 'accepted'
          AND d."acknowledgedAt" IS NOT NULL
          AND r."status" IN ('running', 'waiting', 'needs_review')
          AND t."role" = 'outreach'
          AND t."state" <> 'completed'
          AND NOT EXISTS (
            SELECT 1 FROM "OutreachPublication" p
            WHERE p."companyId" = r."companyId" AND p."runId" = r."runId"
          )
        ORDER BY d."preparedAt" ASC, d."intentId" ASC
        LIMIT ${page}
      `;
      if (rows.length === 0) return [];
      const position = new Map(rows.map((row, index) => [row.intentId, index]));
      const stored = await tx.outreachDelivery.findMany({
        where: { companyId, intentId: { in: rows.map((row) => row.intentId) } },
      });
      return stored
        .sort((left, right) => (position.get(left.intentId) ?? 0) - (position.get(right.intentId) ?? 0))
        .map(toDelivery);
    },
  };
}
