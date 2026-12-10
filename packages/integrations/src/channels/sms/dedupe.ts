import type { TransactionalRepository } from '@teekirol/shared-types';

import type { SmsDeliveryLedger, SmsDeliveryRecordInput, SmsDeliveryRecordResult } from './ports.js';

/**
 * Delivery deduplication.
 *
 * The ledger is assignment A's `InboundDeliveryRepository` reached through a
 * company-scoped transaction: the insert is unique on
 * (companyId, channel, endpointRef, address, deliveryId), so the provider retrying a callback
 * produces one `accepted` and one `duplicate`. The second delivery appends nothing and is
 * answered with the first receipt time so the caller can audit the repeat.
 *
 * The deduplication key includes the endpoint and the channel address, not just the delivery id,
 * because a provider id is only unique for the endpoint and address that issued it. The same id
 * from the same sender to two of our numbers is two deliveries, which is the same identity the
 * guard's intake scope uses.
 */

export function createRepositoryDeliveryLedger(repository: TransactionalRepository): SmsDeliveryLedger {
  return {
    async record(input: SmsDeliveryRecordInput): Promise<SmsDeliveryRecordResult> {
      return repository.transaction(input.companyId, async (scope) => {
        const outcome = await scope.deliveries.recordDelivery({
          companyId: input.companyId,
          endpointRef: input.endpointRef,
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
