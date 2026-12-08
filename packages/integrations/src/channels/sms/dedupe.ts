import type { TransactionalRepository } from '@teekirol/shared-types';

import type { SmsDeliveryLedger, SmsDeliveryRecordInput, SmsDeliveryRecordResult } from './ports.js';

/**
 * Delivery deduplication.
 *
 * The ledger is assignment A's `InboundDeliveryRepository` reached through a
 * company-scoped transaction: the insert is unique on
 * (companyId, channel, address, deliveryId), so the provider retrying a callback, or the
 * same message arriving twice on two of our numbers, produces one `accepted` and one or
 * more `duplicate` results. The second delivery appends nothing and is answered with the
 * first receipt time so the caller can audit the repeat.
 *
 * The deduplication key includes the channel address, not just the delivery id, because
 * provider ids are only unique per address.
 */

export function createRepositoryDeliveryLedger(repository: TransactionalRepository): SmsDeliveryLedger {
  return {
    async record(input: SmsDeliveryRecordInput): Promise<SmsDeliveryRecordResult> {
      return repository.transaction(input.companyId, async (scope) => {
        const outcome = await scope.deliveries.recordDelivery({
          companyId: input.companyId,
          messageId: input.messageId,
          subscription: {
            channel: 'sms',
            address: input.channelAddress.address,
            deliveryId: input.deliveryId,
            receivedAt: input.receivedAt,
          },
        });
        if (outcome.kind === 'accepted') {
          return { kind: 'accepted', messageId: outcome.messageId };
        }
        return { kind: 'duplicate', messageId: outcome.messageId, firstReceivedAt: outcome.firstReceivedAt };
      });
    },
  };
}
