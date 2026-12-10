import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  RecordInboundDeliveryInput,
  TransactionalRepository,
  TransactionScope,
  UnitOfWorkContext,
} from '@teekirol/shared-types';

import { createRepositoryDeliveryLedger } from '../dedupe.js';

/**
 * A contract fake for assignment A's `TransactionalRepository`.
 *
 * It reproduces only the guarantee the ledger depends on: a delivery insert is unique on
 * (companyId, channel, endpointRef, address, deliveryId) and the whole decision happens inside
 * one company-scoped transaction. The race is two calls in flight at once, which is what B's
 * unique index has to settle in PostgreSQL.
 */
function createFakeRepository(): TransactionalRepository & { readonly deliveries: RecordInboundDeliveryInput[] } {
  const firstSeen = new Map<string, string>();
  const deliveries: RecordInboundDeliveryInput[] = [];

  const scopeFor = (companyId: string): TransactionScope => {
    const context: UnitOfWorkContext = {
      transactionId: 'tx-1',
      companyId,
      startedAt: '2026-03-04T02:21:00.000Z',
    };
    return {
      context,
      cases: {} as TransactionScope['cases'],
      ownership: {} as TransactionScope['ownership'],
      operations: {} as TransactionScope['operations'],
      audit: {} as TransactionScope['audit'],
      deliveries: {
        async recordDelivery(input) {
          if (input.companyId !== companyId) throw new Error('the transaction is scoped to another company');
          deliveries.push(input);
          const key = [
            input.companyId,
            input.subscription.channel,
            input.endpointRef,
            input.subscription.address,
            input.subscription.deliveryId,
          ].join('|');
          const existing = firstSeen.get(key);
          if (existing !== undefined) {
            return { kind: 'duplicate', messageId: input.messageId, firstReceivedAt: existing };
          }
          firstSeen.set(key, input.subscription.receivedAt);
          return { kind: 'accepted', messageId: input.messageId };
        },
      },
    };
  };

  return {
    deliveries,
    async transaction(companyId, work) {
      return work(scopeFor(companyId));
    },
  };
}

const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const OTHER_COMPANY_ID = '5f3d2c1b-0a99-4b88-8776-655443322111';

function delivery(
  messageId: string,
  address = '+61412345678',
  deliveryId = 'sms-2026-03-04-8891',
  endpointRef = 'sms-endpoint-au',
) {
  return {
    companyId: COMPANY_ID,
    endpointRef,
    messageId,
    channelAddress: { channel: 'sms' as const, address },
    deliveryId,
    receivedAt: '2026-03-04T02:21:00.000Z',
  };
}

test('the first delivery is accepted and the provider retry is a duplicate', async () => {
  const ledger = createRepositoryDeliveryLedger(createFakeRepository());

  const first = await ledger.record(delivery('22222222-0000-4000-8000-000000000001'));
  assert.equal(first.kind, 'accepted');

  const retry = await ledger.record(delivery('22222222-0000-4000-8000-000000000002'));
  assert.equal(retry.kind, 'duplicate');
  if (retry.kind !== 'duplicate') return;
  assert.equal(retry.firstReceivedAt, '2026-03-04T02:21:00.000Z');
  assert.equal(retry.messageId, '22222222-0000-4000-8000-000000000002');
});

test('two deliveries of the same provider message race to one accepted record', async () => {
  const ledger = createRepositoryDeliveryLedger(createFakeRepository());

  const outcomes = await Promise.all([
    ledger.record(delivery('22222222-0000-4000-8000-000000000010')),
    ledger.record(delivery('22222222-0000-4000-8000-000000000011')),
  ]);
  assert.deepEqual(outcomes.map((outcome) => outcome.kind).sort(), ['accepted', 'duplicate']);
});

test('the deduplication key is per address, so two customers can share a provider id', async () => {
  const ledger = createRepositoryDeliveryLedger(createFakeRepository());
  const first = await ledger.record(delivery('22222222-0000-4000-8000-000000000020', '+61412345678'));
  const second = await ledger.record(delivery('22222222-0000-4000-8000-000000000021', '+61400000000'));
  assert.equal(first.kind, 'accepted');
  assert.equal(second.kind, 'accepted');
});

test('deliveries never cross a company boundary', async () => {
  const repository = createFakeRepository();
  const ledger = createRepositoryDeliveryLedger(repository);

  await ledger.record(delivery('22222222-0000-4000-8000-000000000030'));
  const otherCompany = await ledger.record({
    ...delivery('22222222-0000-4000-8000-000000000031'),
    companyId: OTHER_COMPANY_ID,
  });
  assert.equal(otherCompany.kind, 'accepted', 'the same delivery id in another company is a different delivery');
  assert.equal(repository.deliveries.length, 2);
});

test('the same provider id from the same sender on two endpoints is two deliveries', async () => {
  const repository = createFakeRepository();
  const ledger = createRepositoryDeliveryLedger(repository);

  const first = await ledger.record(delivery('22222222-0000-4000-8000-000000000050'));
  const second = await ledger.record(
    delivery('22222222-0000-4000-8000-000000000051', '+61412345678', 'sms-2026-03-04-8891', 'sms-endpoint-nz'),
  );

  assert.equal(first.kind, 'accepted');
  assert.equal(second.kind, 'accepted', 'a provider id is only unique for the endpoint that issued it');
  assert.equal(repository.deliveries.length, 2);
  assert.deepEqual(
    repository.deliveries.map((recorded) => recorded.endpointRef),
    ['sms-endpoint-au', 'sms-endpoint-nz'],
  );

  // A retry on either endpoint still deduplicates against its own scope only.
  const retry = await ledger.record(
    delivery('22222222-0000-4000-8000-000000000052', '+61412345678', 'sms-2026-03-04-8891', 'sms-endpoint-nz'),
  );
  assert.equal(retry.kind, 'duplicate');
});

test('the ledger writes the channel address and delivery id the contract expects', async () => {
  const repository = createFakeRepository();
  const ledger = createRepositoryDeliveryLedger(repository);
  await ledger.record(delivery('22222222-0000-4000-8000-000000000040'));

  const recorded = repository.deliveries[0];
  assert.equal(recorded.companyId, COMPANY_ID);
  assert.equal(recorded.endpointRef, 'sms-endpoint-au');
  assert.equal(recorded.messageId, '22222222-0000-4000-8000-000000000040');
  assert.deepEqual(recorded.subscription, {
    channel: 'sms',
    address: '+61412345678',
    deliveryId: 'sms-2026-03-04-8891',
    receivedAt: '2026-03-04T02:21:00.000Z',
  });
});
