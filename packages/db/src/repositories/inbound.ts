/**
 * Inbound delivery deduplication and transcript storage.
 *
 * The unique key `(companyId, channel, endpointRef, address, deliveryId)` gives a delivery one
 * receipt and one transcript message, and keeps the same provider id from the same sender on two
 * configured endpoints as the two deliveries they are. Web chat uses its outbound reply to tell
 * whether processing finished.
 */
import type {
  DeliveryOutcome,
  InboundDeliveryRepository,
  InboundMessage,
  OutboundMessage,
  RecordInboundDeliveryInput,
} from '@teekirol/shared-types';
import {
  channelAddressSchema,
  deliveryIdSchema,
  endpointRefSchema,
  inboundMessageSchema,
  outboundMessageSchema,
} from '@teekirol/shared-types';

import { assertCompany, type RepositoryContext } from '../context.js';
import { parseContract, toDate } from '../contract.js';
import { conflict, contractViolation } from '../errors.js';
import { translatePrismaError } from '../prisma-errors.js';
import { toInboundMessage, toOutboundMessage } from '../serialize.js';

export interface CaseMessageRepository {
  /** Deduplicate the delivery, then append the message. Nothing is appended twice. */
  recordInbound(message: InboundMessage): Promise<DeliveryOutcome>;
  /** Append a customer-facing reply. Replaying the same message id is a no-op. */
  recordOutbound(message: OutboundMessage): Promise<OutboundMessage>;
  hasReplyTo(companyId: string, address: string, messageId: string): Promise<boolean>;
  recordConfirmationLink(message: InboundMessage, proposalId: string): Promise<void>;
  findConfirmationLink(message: InboundMessage): Promise<string | null>;
  findVerificationLink(message: InboundMessage): Promise<string | null>;
  setVerificationLink(reply: OutboundMessage, verificationId: string | null): Promise<void>;
  findHeldInbound(companyId: string, address: string, verificationId: string): Promise<InboundMessage | null>;
  /** Recover the last request before verification for chats that lack a verification link. */
  findLegacyHeldInbound(companyId: string, caseId: string, address: string, verifiedAt: string): Promise<InboundMessage | null>;
  /**
   * Attach a message that was recorded before its case existed.
   *
   * The first message of a conversation has to be deduplicated before a case can be opened,
   * so it is stored without a case. Opening the case then claims it. Only a message that is
   * still unassigned can be claimed, so a message never moves between cases and a repeated
   * claim is a no-op.
   */
  attachToCase(companyId: string, caseId: string, messageId: string): Promise<boolean>;
  /** Return the selected window in chronological order. */
  listForCase(
    companyId: string,
    caseId: string,
    limit?: number,
    window?: 'earliest' | 'latest',
  ): Promise<(InboundMessage | OutboundMessage)[]>;
  findById(companyId: string, messageId: string): Promise<InboundMessage | OutboundMessage | null>;
}

interface DeliveryInsert {
  readonly firstReceivedAt: Date;
  readonly messageId: string;
  readonly receivedAt: Date;
}

/**
 * The delivery's own identity inside a company, without its endpoint scope.
 *
 * A message contract carries no endpoint — the sender address and the provider delivery id are
 * what it knows — so a lookup from a message filters on these columns instead of naming the
 * compound key. `messageId` is unique per row, so at most one delivery can answer.
 */
function deliveryKey(message: InboundMessage) {
  return {
    companyId: message.companyId,
    channel: message.delivery.channel,
    address: message.from.address,
    deliveryId: message.delivery.deliveryId,
  };
}

export function createDeliveryRepository(context: RepositoryContext): InboundDeliveryRepository {
  return {
    async recordDelivery(input: RecordInboundDeliveryInput): Promise<DeliveryOutcome> {
      assertCompany(context, input.companyId);
      const address = parseContract(
        channelAddressSchema,
        { channel: input.subscription.channel, address: input.subscription.address },
        'delivery address',
      );
      parseContract(deliveryIdSchema, input.subscription.deliveryId, 'delivery id');
      // The endpoint is the authenticated scope the delivery arrived on. Absent means this caller
      // has no endpoint of its own, which is answered from the single row that already holds its
      // provider id and sender rather than guessed at.
      if (input.endpointRef === undefined) {
        const unscoped = await context.tx.inboundDelivery.findMany({
          where: {
            companyId: context.companyId,
            channel: address.channel,
            address: address.address,
            deliveryId: input.subscription.deliveryId,
          },
          select: { firstReceivedAt: true, messageId: true },
          take: 2,
        });
        if (unscoped.length > 1) {
          // More than one endpoint scope already holds this provider id and sender. A caller with
          // no endpoint of its own cannot prove which of them it repeats, so it is told the
          // delivery conflicts instead of being handed one of them.
          throw conflict('the delivery matches more than one endpoint scope', {
            deliveryId: input.subscription.deliveryId,
          });
        }
        const only = unscoped[0];
        if (only !== undefined) {
          return {
            kind: 'duplicate',
            messageId: only.messageId,
            firstReceivedAt: only.firstReceivedAt.toISOString(),
          };
        }
      }
      const endpointRef = parseContract(endpointRefSchema, input.endpointRef ?? '', 'delivery endpoint');

      /**
       * A row recorded before the endpoint was part of the identity.
       *
       * Only an explicit, scoped lookup can find one, and it is proof only when the columns that
       * used to be the whole key identify exactly one row: the same provider id from the same
       * sender on the same channel and company. Two rows here would mean the identity is
       * ambiguous, and the caller is told the delivery conflicts rather than being handed one of
       * them as if it were the delivery it is looking for.
       */
      const legacyDuplicate = async (): Promise<DeliveryInsert | null> => {
        const rows = await context.tx.inboundDelivery.findMany({
          where: {
            companyId: context.companyId,
            channel: address.channel,
            address: address.address,
            deliveryId: input.subscription.deliveryId,
            endpointRef: '',
          },
          select: { firstReceivedAt: true, messageId: true, receivedAt: true },
          take: 2,
        });
        if (rows.length > 1) {
          throw conflict('the delivery matches more than one row recorded before endpoint scoping', {
            deliveryId: input.subscription.deliveryId,
          });
        }
        return rows[0] ?? null;
      };

      const inserted = await context.tx.$queryRaw<DeliveryInsert[]>`
        INSERT INTO "InboundDelivery" ("companyId", "channel", "endpointRef", "address", "deliveryId", "messageId", "receivedAt")
        VALUES (
          ${context.companyId}::uuid,
          ${address.channel}::"Channel",
          ${endpointRef},
          ${address.address},
          ${input.subscription.deliveryId},
          ${input.messageId}::uuid,
          ${input.subscription.receivedAt}::timestamptz
        )
        ON CONFLICT ("companyId", "channel", "endpointRef", "address", "deliveryId") DO NOTHING
        RETURNING "firstReceivedAt", "messageId", "receivedAt"
      `;

      if (inserted.length === 1) {
        return { kind: 'accepted', messageId: inserted[0].messageId };
      }

      const existing = await context.tx.inboundDelivery.findUnique({
        where: {
          companyId_channel_endpointRef_address_deliveryId: {
            companyId: context.companyId,
            channel: address.channel,
            endpointRef,
            address: address.address,
            deliveryId: input.subscription.deliveryId,
          },
        },
      });
      if (existing !== null) {
        return {
          kind: 'duplicate',
          messageId: existing.messageId,
          firstReceivedAt: existing.firstReceivedAt.toISOString(),
        };
      }

      // The scoped row did not collide, but the delivery may already have been recorded before
      // this schema knew about endpoints. That row is the same delivery only if it is the single
      // one the old key identified, which the lookup above proves.
      const legacy = await legacyDuplicate();
      if (legacy !== null) {
        return {
          kind: 'duplicate',
          messageId: legacy.messageId,
          firstReceivedAt: legacy.firstReceivedAt.toISOString(),
        };
      }

      throw conflict('the delivery conflicted with a row that is no longer visible', {
        deliveryId: input.subscription.deliveryId,
      });
    },
  };
}

export function createMessageRepository(context: RepositoryContext): CaseMessageRepository {
  return {
    async recordInbound(input: InboundMessage): Promise<DeliveryOutcome> {
      let message = parseContract(inboundMessageSchema, input, 'inbound message');
      assertCompany(context, message.companyId);

      // A message contract names no endpoint, so a delivery recorded here — rather than by the
      // adapter that authenticated it — takes the empty scope. The receipt is looked up by the
      // message it belongs to first: an adapter may already have recorded this delivery under
      // its own endpoint scope, or under the empty scope before the endpoint was part of the
      // identity, and either way it is the same delivery and gets no second row.
      let recorded = await context.tx.inboundDelivery.findFirst({
        where: { ...deliveryKey(message), messageId: message.messageId },
      });
      if (recorded === null) {
        // The receipt may have been written by the same unscoped path before this message id was
        // known — web chat records the receipt first and the transcript afterwards. The unique
        // key holds at most one empty-scope row for this delivery, so it is the canonical
        // receipt of the message being appended. A row under an authenticated endpoint scope is
        // never adopted: that endpoint owns the delivery, and this caller cannot speak for it.
        recorded = await context.tx.inboundDelivery.findFirst({
          where: { ...deliveryKey(message), endpointRef: '' },
        });
      }
      let firstReceivedAt: Date | null = recorded?.firstReceivedAt ?? null;
      if (recorded !== null) {
        // A receipt written by an adapter may predate the transcript. Preserve its identity
        // and arrival time when the message is appended.
        message = {
          ...message,
          messageId: recorded.messageId,
          delivery: { ...message.delivery, receivedAt: recorded.receivedAt.toISOString() },
        };
      } else {
        await context.tx.$queryRaw<DeliveryInsert[]>`
          INSERT INTO "InboundDelivery" ("companyId", "channel", "endpointRef", "address", "deliveryId", "messageId", "receivedAt")
          VALUES (
            ${context.companyId}::uuid,
            ${message.delivery.channel}::"Channel",
            '',
            ${message.from.address},
            ${message.delivery.deliveryId},
            ${message.messageId}::uuid,
            ${message.delivery.receivedAt}::timestamptz
          )
          ON CONFLICT ("companyId", "channel", "endpointRef", "address", "deliveryId") DO NOTHING
        `;
        const concurrent = await context.tx.inboundDelivery.findFirst({
          where: { ...deliveryKey(message), messageId: message.messageId },
        });
        if (concurrent === null) {
          throw conflict('the delivery conflicted with a row that is no longer visible', {
            deliveryId: message.delivery.deliveryId,
          });
        }
        firstReceivedAt = concurrent.firstReceivedAt;
        message = {
          ...message,
          messageId: concurrent.messageId,
          delivery: { ...message.delivery, receivedAt: concurrent.receivedAt.toISOString() },
        };
      }

      const appended = await context.tx.$queryRaw<{ messageId: string }[]>`
        INSERT INTO "CaseMessage" (
          "messageId", "companyId", "caseId", "direction", "channel", "address",
          "senderActorId", "deliveryId", "deliveryProvider", "deliveryAuthenticated",
          "deliveryAttempts", "receivedAt", "contentKind", "text",
          "consentStatus", "consentCapturedAt", "consentId", "createdAt"
        )
        VALUES (
          ${message.messageId}::uuid,
          ${context.companyId}::uuid,
          ${message.caseId ?? null}::uuid,
          'inbound',
          ${message.delivery.channel}::"Channel",
          ${message.from.address},
          ${message.senderActorId ?? null}::uuid,
          ${message.delivery.deliveryId},
          ${message.delivery.provider ?? null},
          ${message.delivery.authenticated},
          ${message.delivery.attempts},
          ${message.delivery.receivedAt}::timestamptz,
          ${message.contentType},
          ${message.text},
          ${message.consent?.status ?? null},
          ${message.consent?.capturedAt ?? null}::timestamptz,
          ${message.consent?.consentId ?? null}::uuid,
          ${message.delivery.receivedAt}::timestamptz
        )
        ON CONFLICT ("messageId") DO NOTHING
        RETURNING "messageId"
      `;

      if (appended.length === 0) {
        const stored = await context.tx.caseMessage.findUnique({ where: { messageId: message.messageId } });
        if (
          stored === null ||
          stored.companyId !== context.companyId ||
          stored.direction !== 'inbound' ||
          stored.channel !== message.delivery.channel ||
          stored.address !== message.from.address
        ) {
          throw contractViolation('the message id is already used by another conversation', {
            messageId: message.messageId,
          });
        }
        return {
          kind: 'duplicate',
          messageId: stored.messageId,
          firstReceivedAt: (firstReceivedAt ?? toDate(message.delivery.receivedAt)).toISOString(),
        };
      }

      return { kind: 'accepted', messageId: message.messageId };
    },

    async hasReplyTo(companyId: string, address: string, messageId: string): Promise<boolean> {
      assertCompany(context, companyId);
      const row = await context.tx.caseMessage.findFirst({
        where: { companyId, channel: 'web_chat', address, direction: 'outbound', inReplyToMessageId: messageId },
        select: { messageId: true },
      });
      return row !== null;
    },

    async recordConfirmationLink(message: InboundMessage, proposalId: string): Promise<void> {
      assertCompany(context, message.companyId);
      await context.tx.inboundDelivery.updateMany({
        where: { ...deliveryKey(message), messageId: message.messageId },
        data: { confirmationProposalId: proposalId },
      });
    },

    async findConfirmationLink(message: InboundMessage): Promise<string | null> {
      assertCompany(context, message.companyId);
      const receipt = await context.tx.inboundDelivery.findFirst({
        where: { ...deliveryKey(message), messageId: message.messageId },
        select: { confirmationProposalId: true },
      });
      return receipt?.confirmationProposalId ?? null;
    },

    async findVerificationLink(message: InboundMessage): Promise<string | null> {
      assertCompany(context, message.companyId);
      const receipt = await context.tx.inboundDelivery.findFirst({
        where: { ...deliveryKey(message), messageId: message.messageId },
        select: { heldVerificationId: true },
      });
      return receipt?.heldVerificationId ?? null;
    },

    async setVerificationLink(reply: OutboundMessage, verificationId: string | null): Promise<void> {
      assertCompany(context, reply.companyId);
      if (reply.inReplyToMessageId === undefined) return;
      const delivery = { companyId: reply.companyId, channel: reply.to.channel, address: reply.to.address };
      if (verificationId !== null) {
        // As with the initial verification, the most recent customer request is the one
        // held while the challenge is pending. Earlier prompts stay in the transcript.
        await context.tx.inboundDelivery.updateMany({
          where: { ...delivery, heldVerificationId: { not: null } },
          data: { heldVerificationId: null },
        });
      }
      await context.tx.inboundDelivery.updateMany({
        where: {
          ...delivery,
          messageId: reply.inReplyToMessageId,
          ...(verificationId === null ? { heldVerificationId: { not: null } } : {}),
        },
        data: { heldVerificationId: verificationId },
      });
    },

    async findHeldInbound(companyId: string, address: string, verificationId: string): Promise<InboundMessage | null> {
      assertCompany(context, companyId);
      const receipt = await context.tx.inboundDelivery.findFirst({
        where: { companyId, channel: 'web_chat', address, heldVerificationId: verificationId },
        select: { messageId: true },
      });
      if (receipt === null) return null;
      const row = await context.tx.caseMessage.findFirst({
        where: { companyId, channel: 'web_chat', address, messageId: receipt.messageId, direction: 'inbound' },
      });
      return row === null ? null : toInboundMessage(row);
    },

    async findLegacyHeldInbound(companyId, caseId, address, verifiedAt) {
      assertCompany(context, companyId);
      const conversation = { channel: 'web_chat', address } as const;
      const completedAt = toDate(verifiedAt);
      const row = await context.tx.caseMessage.findFirst({
        where: {
          companyId,
          caseId,
          ...conversation,
          direction: 'inbound',
          receivedAt: { lte: completedAt },
          serviceCase: {
            messages: {
              none: { ...conversation, direction: 'outbound', createdAt: { gte: completedAt } },
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { messageId: 'desc' }],
      });
      return row === null ? null : toInboundMessage(row);
    },

    async recordOutbound(input: OutboundMessage): Promise<OutboundMessage> {
      const message = parseContract(outboundMessageSchema, input, 'outbound message');
      assertCompany(context, message.companyId);

      // A replay of the same message id is a no-op rather than a driver error: an
      // error inside the transaction would abort the caller's whole unit of work.
      try {
        await context.tx.caseMessage.createMany({
          data: [
            {
              messageId: message.messageId,
              companyId: message.companyId,
              caseId: message.caseId,
              direction: 'outbound',
              channel: message.to.channel,
              address: message.to.address,
              inReplyToMessageId: message.inReplyToMessageId ?? null,
              contentKind: message.content.kind,
              text: message.content.text,
              templateId: message.content.templateId ?? null,
              status: message.status,
              resolutionClaimKind: message.resolutionClaim.kind,
              resolutionClaim: message.resolutionClaim,
              createdAt: toDate(message.createdAt),
            },
          ],
          skipDuplicates: true,
        });
      } catch (error) {
        translatePrismaError(error, 'the outbound message could not be appended', {
          messageId: message.messageId,
        });
      }

      const stored = await context.tx.caseMessage.findFirst({
        where: { companyId: context.companyId, messageId: message.messageId },
      });
      if (stored === null) {
        throw contractViolation('the message id is already used by a different company', {
          messageId: message.messageId,
        });
      }
      return toOutboundMessage(stored);
    },

    async attachToCase(companyId: string, caseId: string, messageId: string): Promise<boolean> {
      assertCompany(context, companyId);
      const result = await context.tx.caseMessage.updateMany({
        where: { companyId, messageId, caseId: null },
        data: { caseId },
      });
      return result.count === 1;
    },

    async listForCase(companyId, caseId, limit = 200, window = 'earliest') {
      assertCompany(context, companyId);
      const direction = window === 'latest' ? 'desc' : 'asc';
      const rows = await context.tx.caseMessage.findMany({
        where: { companyId, caseId },
        orderBy: [{ createdAt: direction }, { messageId: direction }],
        take: limit,
      });
      if (window === 'latest') rows.reverse();
      return rows.map((row) => (row.direction === 'inbound' ? toInboundMessage(row) : toOutboundMessage(row)));
    },

    async findById(companyId: string, messageId: string): Promise<InboundMessage | OutboundMessage | null> {
      assertCompany(context, companyId);
      const row = await context.tx.caseMessage.findFirst({ where: { companyId, messageId } });
      if (row === null) return null;
      return row.direction === 'inbound' ? toInboundMessage(row) : toOutboundMessage(row);
    },
  };
}
