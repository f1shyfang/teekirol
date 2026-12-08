/**
 * Inbound delivery deduplication and transcript storage.
 *
 * The unique key `(companyId, channel, address, deliveryId)` is the single source
 * of truth for "was this delivery already accepted". The insert states the
 * decision, so two channel adapters delivering the same provider event at the
 * same time cannot both append a message or trigger a reply.
 */
import type {
  DeliveryOutcome,
  InboundDeliveryRepository,
  InboundMessage,
  OutboundMessage,
  RecordInboundDeliveryInput,
} from '@teekirol/shared-types';
import { channelAddressSchema, deliveryIdSchema, inboundMessageSchema, outboundMessageSchema } from '@teekirol/shared-types';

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
  /**
   * Attach a message that was recorded before its case existed.
   *
   * The first message of a conversation has to be deduplicated before a case can be opened,
   * so it is stored without a case. Opening the case then claims it. Only a message that is
   * still unassigned can be claimed, so a message never moves between cases and a repeated
   * claim is a no-op.
   */
  attachToCase(companyId: string, caseId: string, messageId: string): Promise<boolean>;
  listForCase(companyId: string, caseId: string, limit?: number): Promise<(InboundMessage | OutboundMessage)[]>;
  findById(companyId: string, messageId: string): Promise<InboundMessage | OutboundMessage | null>;
}

interface DeliveryInsert {
  readonly firstReceivedAt: Date;
  readonly messageId: string;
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

      const inserted = await context.tx.$queryRaw<DeliveryInsert[]>`
        INSERT INTO "InboundDelivery" ("companyId", "channel", "address", "deliveryId", "messageId", "receivedAt")
        VALUES (
          ${context.companyId}::uuid,
          ${address.channel}::"Channel",
          ${address.address},
          ${input.subscription.deliveryId},
          ${input.messageId}::uuid,
          ${input.subscription.receivedAt}::timestamptz
        )
        ON CONFLICT ("companyId", "channel", "address", "deliveryId") DO NOTHING
        RETURNING "firstReceivedAt", "messageId"
      `;

      if (inserted.length === 1) {
        return { kind: 'accepted', messageId: inserted[0].messageId };
      }

      const existing = await context.tx.inboundDelivery.findUnique({
        where: {
          companyId_channel_address_deliveryId: {
            companyId: context.companyId,
            channel: address.channel,
            address: address.address,
            deliveryId: input.subscription.deliveryId,
          },
        },
      });
      if (existing === null) {
        throw conflict('the delivery conflicted with a row that is no longer visible', {
          deliveryId: input.subscription.deliveryId,
        });
      }
      return {
        kind: 'duplicate',
        messageId: existing.messageId,
        firstReceivedAt: existing.firstReceivedAt.toISOString(),
      };
    },
  };
}

export function createMessageRepository(context: RepositoryContext): CaseMessageRepository {
  return {
    async recordInbound(input: InboundMessage): Promise<DeliveryOutcome> {
      const message = parseContract(inboundMessageSchema, input, 'inbound message');
      assertCompany(context, message.companyId);

      const inserted = await context.tx.$queryRaw<DeliveryInsert[]>`
        INSERT INTO "InboundDelivery" ("companyId", "channel", "address", "deliveryId", "messageId", "receivedAt")
        VALUES (
          ${context.companyId}::uuid,
          ${message.delivery.channel}::"Channel",
          ${message.from.address},
          ${message.delivery.deliveryId},
          ${message.messageId}::uuid,
          ${message.delivery.receivedAt}::timestamptz
        )
        ON CONFLICT ("companyId", "channel", "address", "deliveryId") DO NOTHING
        RETURNING "firstReceivedAt", "messageId"
      `;

      if (inserted.length === 0) {
        const existing = await context.tx.inboundDelivery.findUnique({
          where: {
            companyId_channel_address_deliveryId: {
              companyId: context.companyId,
              channel: message.delivery.channel,
              address: message.from.address,
              deliveryId: message.delivery.deliveryId,
            },
          },
        });
        if (existing === null) {
          throw conflict('the delivery conflicted with a row that is no longer visible', {
            deliveryId: message.delivery.deliveryId,
          });
        }
        return {
          kind: 'duplicate',
          messageId: existing.messageId,
          firstReceivedAt: existing.firstReceivedAt.toISOString(),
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
        if (stored === null || stored.companyId !== context.companyId) {
          throw contractViolation('the message id is already used by a different company', {
            messageId: message.messageId,
          });
        }
        return {
          kind: 'duplicate',
          messageId: stored.messageId,
          firstReceivedAt: (stored.receivedAt ?? stored.recordedAt).toISOString(),
        };
      }

      return { kind: 'accepted', messageId: message.messageId };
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

    async listForCase(companyId: string, caseId: string, limit = 200): Promise<(InboundMessage | OutboundMessage)[]> {
      assertCompany(context, companyId);
      const rows = await context.tx.caseMessage.findMany({
        where: { companyId, caseId },
        orderBy: [{ createdAt: 'asc' }, { messageId: 'asc' }],
        take: limit,
      });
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
