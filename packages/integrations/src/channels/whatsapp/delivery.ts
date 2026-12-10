import type { DeliveryOutcome, InboundDeliveryRepository, RecordInboundDeliveryInput } from '@teekirol/shared-types';

/**
 * In-memory implementation of the shared `InboundDeliveryRepository`.
 *
 * It mirrors the unique key the persistence assignment (B) enforces in PostgreSQL —
 * company, channel, endpoint, address and delivery id — so the channel's duplicate handling can
 * be tested before the database lands. The endpoint is part of the key because a provider id is
 * only unique for the endpoint that issued it. It lives in memory only: a restart forgets every
 * recorded delivery, so the API composition must supply B's implementation. Use it for
 * fixtures, local development and tests, never as the production binding.
 */

export interface DeliveryRecord {
  readonly companyId: string;
  readonly channel: string;
  readonly endpointRef: string;
  readonly address: string;
  readonly deliveryId: string;
  readonly messageId: string;
  readonly firstReceivedAt: string;
}

export interface InMemoryDeliveryRepository extends InboundDeliveryRepository {
  readonly records: readonly DeliveryRecord[];
}

function deliverySignature(input: RecordInboundDeliveryInput): string {
  const { channel, address, deliveryId } = input.subscription;
  return `${input.companyId}:${channel}:${input.endpointRef ?? ''}:${address}:${deliveryId}`;
}

export function createInMemoryDeliveryRepository(): InMemoryDeliveryRepository {
  const bySignature = new Map<string, DeliveryRecord>();
  const ordered: DeliveryRecord[] = [];

  return {
    get records(): readonly DeliveryRecord[] {
      return ordered;
    },
    async recordDelivery(input: RecordInboundDeliveryInput): Promise<DeliveryOutcome> {
      const signature = deliverySignature(input);
      const existing = bySignature.get(signature);
      if (existing !== undefined) {
        return { kind: 'duplicate', messageId: existing.messageId, firstReceivedAt: existing.firstReceivedAt };
      }
      const record: DeliveryRecord = {
        companyId: input.companyId,
        channel: input.subscription.channel,
        endpointRef: input.endpointRef ?? '',
        address: input.subscription.address,
        deliveryId: input.subscription.deliveryId,
        messageId: input.messageId,
        firstReceivedAt: input.subscription.receivedAt,
      };
      bySignature.set(signature, record);
      ordered.push(record);
      return { kind: 'accepted', messageId: input.messageId };
    },
  };
}
