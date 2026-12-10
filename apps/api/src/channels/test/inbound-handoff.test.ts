import 'reflect-metadata';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

// The client is reached through the store package, which is the only place that owns it.
import { PrismaClient, createConciergeStore, type ConciergeStore } from '@teekirol/db';
import {
  GuardDecisionService,
  createChannelContentGuard,
  type ChannelContentGuard,
  type GuardFingerprintKey,
  type GuardUnitOfWork,
} from '@teekirol/guardrails';
import {
  EmailChannelAdapter,
  FIXTURE_INBOUND_BOOKING_CHANGE,
  FIXTURE_MAILBOX,
  FIXTURE_NOW,
  FIXTURE_SECRET,
  FixtureEmailProvider,
  HmacCallbackAuthenticator,
  StaticMailboxRegistry,
  createFixtureChannel,
  createRepositoryIntakeConsumer,
  type EmailChannelAdapterDependencies,
  type InboundIntakeConsumer,
} from '@teekirol/integrations/channels/email';
import {
  createNumberRegistry,
  createWhatsAppInboundService,
  signCallbackBody,
  type RawCallbackRequest,
  type WhatsAppBusinessNumber,
  type WhatsAppInboundService,
} from '@teekirol/integrations/channels/whatsapp';

/**
 * The consumable inbound handoff, against the real store.
 *
 * A channel claims and decides a delivery before anything downstream reads it, so the guarded
 * checkpoint is the durable handoff. What makes it *consumable* is that the item is recorded as
 * finished only after a downstream consumer commits it idempotently — here the real
 * `CaseMessage` boundary, never an in-process result array.
 *
 * Each case drives the normal adapter surfaces against one migrated PostgreSQL store and builds
 * every "process" from fresh objects over that store, which is what a restart is. The assertions
 * are about what the store holds afterwards: one message per delivery, one intake completion per
 * delivery, the same message identity across attempts, and nothing committed for a delivery that
 * was already finished.
 *
 * Skipped without `TEST_DATABASE_URL`, like the other database-backed suites.
 */

const databaseUrl = process.env.TEST_DATABASE_URL;

/** Synthetic signing material for the fixture provider; never a real credential. */
const WHATSAPP_APP_SECRET = 'fixture-handoff-app-secret';
const WHATSAPP_VERIFY_TOKEN = 'fixture-handoff-verify-token';
const RECEIVED_AT = '2026-03-04T02:21:00.000Z';
const MESSAGE_EPOCH_SECONDS = '1772590500';
const PHONE_NUMBER_ID = '109876543210987';

const GUARD_KEY: GuardFingerprintKey = {
  keyVersion: 'fixture.v1',
  secret: 'fixture-only-inbound-handoff-fingerprint-key',
};

interface StoreFixture {
  readonly prisma: PrismaClient;
  readonly store: ConciergeStore;
  readonly companyId: string;
}

/**
 * One company on a throwaway migrated database.
 *
 * Nothing is truncated and every identifier is unique to this run, so the cases can run beside
 * each other and beside the other database-backed suites.
 */
async function openCompany(): Promise<StoreFixture> {
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  const store = createConciergeStore({ prisma });
  const companyId = randomUUID();
  await store.ensureCompany({ companyId, name: 'Inbound handoff fixture' });
  return { prisma, store, companyId };
}

/** The real guard over the store's own transaction and restricted inbox. */
function guardOver(store: ConciergeStore, now: () => string): ChannelContentGuard {
  const unitOfWork: GuardUnitOfWork = {
    async transaction(companyId, work) {
      return store.transaction(companyId, (scope) => work(scope.guard));
    },
  };
  const clock = { now };
  const service = new GuardDecisionService({
    store: unitOfWork,
    clock,
    ids: { next: () => randomUUID() },
  });
  return createChannelContentGuard({ service, clock, key: GUARD_KEY });
}

interface ConsumerProbe {
  readonly consumer: InboundIntakeConsumer;
  /** Identities the store accepted as new; a repeated commit is not counted here. */
  readonly committed: string[];
  /** Every commit attempt, including the ones that failed or repeated. */
  readonly calls: string[];
}

/**
 * The real consumer: the case store's idempotent inbound message boundary.
 *
 * `failAt` makes one numbered commit attempt fail, which is how a downed downstream store behaves.
 */
function consumerOver(
  store: ConciergeStore,
  options: { readonly failAt?: number } = {},
): ConsumerProbe {
  const repository = createRepositoryIntakeConsumer({
    recordInbound: (message) =>
      store.transaction(message.companyId, (scope) => scope.messages.recordInbound(message)),
  });
  const committed: string[] = [];
  const calls: string[] = [];
  return {
    committed,
    calls,
    consumer: {
      async commitInbound(message) {
        calls.push(message.messageId);
        if (options.failAt !== undefined && calls.length === options.failAt) {
          throw new Error('the case store is unavailable');
        }
        const outcome = await repository.commitInbound(message);
        if (outcome.kind === 'committed') committed.push(message.messageId);
        return outcome;
      },
    },
  };
}

function whatsappNumber(fixture: StoreFixture): WhatsAppBusinessNumber {
  return {
    phoneNumberId: PHONE_NUMBER_ID,
    companyId: fixture.companyId,
    displayPhoneNumber: '+61412345678',
  };
}

/** The signed callback a provider repeats until the endpoint acknowledges it. */
function whatsappCallback(): RawCallbackRequest {
  const message = (id: string, body: string) => ({
    from: '61412345679',
    id,
    timestamp: MESSAGE_EPOCH_SECONDS,
    type: 'text',
    text: { body },
  });
  const rawBody = JSON.stringify({
    object: 'whatsapp_business_account',
    entry: [
      {
        id: '102290129340398',
        changes: [
          {
            field: 'messages',
            value: {
              messaging_product: 'whatsapp',
              metadata: {
                display_phone_number: '61412345678',
                phone_number_id: PHONE_NUMBER_ID,
              },
              messages: [
                message('wamid.HANDOFF-A0001', 'Move my booking to Friday'),
                message('wamid.HANDOFF-B0002', 'Move the second booking to Friday'),
              ],
            },
          },
        ],
      },
    ],
  });
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': signCallbackBody(rawBody, WHATSAPP_APP_SECRET),
    },
    query: {},
    rawBody,
    receivedAt: RECEIVED_AT,
  };
}

/** One process: its own guard, delivery claim and consumer over the shared store. */
function whatsappProcess(fixture: StoreFixture, consumer: InboundIntakeConsumer): WhatsAppInboundService {
  return createWhatsAppInboundService({
    numbers: createNumberRegistry([whatsappNumber(fixture)]),
    deliveries: {
      recordDelivery: (input) =>
        fixture.store.transaction(input.companyId, (scope) => scope.deliveries.recordDelivery(input)),
    },
    guard: guardOver(fixture.store, () => RECEIVED_AT),
    consumer,
    appSecret: WHATSAPP_APP_SECRET,
    verifyToken: WHATSAPP_VERIFY_TOKEN,
  });
}

interface EmailProcess {
  readonly adapter: EmailChannelAdapter;
  readonly provider: FixtureEmailProvider;
}

/** One process for the mail adapter, with the fixture provider and a signed callback issuer. */
function emailProcess(fixture: StoreFixture, consumer: InboundIntakeConsumer | undefined): EmailProcess {
  const now = () => FIXTURE_NOW;
  const provider = new FixtureEmailProvider({ secret: FIXTURE_SECRET });
  const channels = createFixtureChannel(now);
  const dependencies: EmailChannelAdapterDependencies = {
    authenticator: new HmacCallbackAuthenticator({ signerId: provider.providerId, secret: FIXTURE_SECRET }),
    provider,
    mailboxes: new StaticMailboxRegistry([{ ...FIXTURE_MAILBOX, companyId: fixture.companyId }]),
    deliveries: {
      recordDelivery: (input) =>
        fixture.store.transaction(input.companyId, (scope) => scope.deliveries.recordDelivery(input)),
    },
    threads: channels.threads,
    delivery: channels.deliveries,
    guard: guardOver(fixture.store, now),
    ...(consumer === undefined ? {} : { consumer }),
    now,
    threadingDomains: ['fixture.email.test'],
  };
  return { adapter: new EmailChannelAdapter(dependencies), provider };
}

test(
  'a mixed WhatsApp batch reaches the shared store once per message across a restart',
  { skip: !databaseUrl },
  async (t) => {
    const fixture = await openCompany();
    t.after(async () => {
      await fixture.prisma.$disconnect();
    });
    const callback = whatsappCallback();

    // First process: the second commit meets the outage, so the callback fails after the first
    // item is finished and before the second one is handed on.
    const failing = consumerOver(fixture.store, { failAt: 2 });
    const first = whatsappProcess(fixture, failing.consumer);
    const outcome = await first.acceptCallback(callback);
    assert.equal(outcome.kind, 'storage_unavailable');

    const afterFailure = await fixture.prisma.caseMessage.findMany({
      where: { companyId: fixture.companyId },
      select: { messageId: true, text: true },
    });
    // The item that finished before the failure is really in the store, not only in a result
    // array the caller never received.
    assert.equal(afterFailure.length, 1);
    assert.equal(afterFailure[0]?.text, 'Move my booking to Friday');
    const deliveries = await fixture.prisma.inboundDelivery.findMany({
      where: { companyId: fixture.companyId },
      select: { messageId: true, deliveryId: true },
      orderBy: { deliveryId: 'asc' },
    });
    assert.equal(deliveries.length, 2);

    // Restart: fresh objects over the same store, with a consumer that answers.
    const retryConsumer = consumerOver(fixture.store);
    const second = whatsappProcess(fixture, retryConsumer.consumer);
    const retry = await second.acceptCallback(callback);
    assert.equal(retry.kind, 'processed');
    if (retry.kind !== 'processed') return;
    // The finished item is a duplicate; only the pending one is resumed and handed on.
    assert.equal(retry.accepted.length, 1);
    assert.equal(retry.duplicates.length, 1);
    assert.equal(retry.accepted[0]?.resumed, true);
    assert.deepEqual(retryConsumer.committed, [retry.accepted[0]?.message.messageId]);

    const afterRetry = await fixture.prisma.caseMessage.findMany({
      where: { companyId: fixture.companyId },
      select: { messageId: true, text: true },
      orderBy: { text: 'asc' },
    });
    // Both original items are stored, once each.
    assert.equal(afterRetry.length, 2);
    assert.deepEqual(
      afterRetry.map((row) => row.text),
      ['Move my booking to Friday', 'Move the second booking to Friday'],
    );
    // The message identities are the ones the delivery ledger recorded.
    assert.deepEqual(
      [...afterRetry.map((row) => row.messageId)].sort(),
      [...deliveries.map((row) => row.messageId)].sort(),
    );
    // Both intakes are complete, and each checkpoint names the message it handed on.
    const checkpoints = await fixture.prisma.guardInboxCheckpoint.findMany({
      where: { companyId: fixture.companyId },
      select: { intakeStatus: true, messageId: true },
    });
    assert.equal(checkpoints.length, 2);
    assert.deepEqual(
      checkpoints.map((row) => row.intakeStatus),
      ['completed', 'completed'],
    );
    assert.deepEqual(
      [...checkpoints.map((row) => row.messageId)].sort(),
      [...deliveries.map((row) => row.messageId)].sort(),
    );

    // A further delivery of the same callback changes nothing and commits nothing.
    const settledConsumer = consumerOver(fixture.store);
    const third = whatsappProcess(fixture, settledConsumer.consumer);
    const settled = await third.acceptCallback(callback);
    assert.equal(settled.kind, 'processed');
    if (settled.kind !== 'processed') return;
    assert.equal(settled.accepted.length, 0);
    assert.equal(settled.duplicates.length, 2);
    assert.deepEqual(settledConsumer.calls, []);
    assert.equal(await fixture.prisma.caseMessage.count({ where: { companyId: fixture.companyId } }), 2);
  },
);

test(
  'email reaches the shared store once when the process stops after recording the delivery',
  { skip: !databaseUrl },
  async (t) => {
    const fixture = await openCompany();
    t.after(async () => {
      await fixture.prisma.$disconnect();
    });
    const envelope = {
      ...FIXTURE_INBOUND_BOOKING_CHANGE,
      recipient: FIXTURE_MAILBOX.address,
      providerMessageId: '<CAF1a2b3c4d5e799@fixture.email.test>',
      text: 'Please move my booking to Friday at 10:00.',
    };
    const signedAt = Math.floor(Date.parse(FIXTURE_NOW) / 1000);
    const callback = async (process: EmailProcess) =>
      process.provider.createCallback(envelope, { signedAtSeconds: signedAt });

    // First process: the delivery is claimed, the consumer is down, so nothing is finished.
    const firstProcess = emailProcess(fixture, consumerOver(fixture.store, { failAt: 1 }).consumer);
    const first = await firstProcess.adapter.receive(await callback(firstProcess));
    assert.equal(first.kind, 'guard_unavailable');
    assert.equal(await fixture.prisma.caseMessage.count({ where: { companyId: fixture.companyId } }), 0);
    const recorded = await fixture.prisma.inboundDelivery.findMany({
      where: { companyId: fixture.companyId },
      select: { messageId: true },
    });
    assert.equal(recorded.length, 1);
    assert.deepEqual(
      (
        await fixture.prisma.guardInboxCheckpoint.findMany({
          where: { companyId: fixture.companyId },
          select: { intakeStatus: true },
        })
      ).map((row) => row.intakeStatus),
      ['pending'],
    );

    // Restart: the provider repeats the callback to a new process over the same store.
    const retryConsumer = consumerOver(fixture.store);
    const secondProcess = emailProcess(fixture, retryConsumer.consumer);
    const retry = await secondProcess.adapter.receive(await callback(secondProcess));
    assert.equal(retry.kind, 'accepted');
    if (retry.kind !== 'accepted') return;
    assert.equal(retry.resumed, true);
    // The message identity is the one the delivery ledger and the checkpoint recorded.
    assert.equal(retry.message.messageId, recorded[0]?.messageId);
    const stored = await fixture.prisma.caseMessage.findMany({
      where: { companyId: fixture.companyId },
      select: { messageId: true },
    });
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.messageId, recorded[0]?.messageId);

    // What arrived is the admitted projection of the delivery.
    const row = await fixture.prisma.caseMessage.findFirstOrThrow({
      where: { companyId: fixture.companyId },
    });
    assert.equal(row.direction, 'inbound');
    assert.equal(row.channel, 'email');
    assert.equal(row.text, retry.message.text);

    // A further delivery of the same callback is a duplicate and commits nothing.
    const settledConsumer = consumerOver(fixture.store);
    const thirdProcess = emailProcess(fixture, settledConsumer.consumer);
    const settled = await thirdProcess.adapter.receive(await callback(thirdProcess));
    assert.equal(settled.kind, 'duplicate');
    if (settled.kind !== 'duplicate') return;
    assert.equal(settled.messageId, recorded[0]?.messageId);
    assert.deepEqual(settledConsumer.calls, []);
    assert.equal(await fixture.prisma.caseMessage.count({ where: { companyId: fixture.companyId } }), 1);
  },
);

test(
  'an email intake with no consumer composed is never recorded as finished',
  { skip: !databaseUrl },
  async (t) => {
    const fixture = await openCompany();
    t.after(async () => {
      await fixture.prisma.$disconnect();
    });
    const envelope = {
      ...FIXTURE_INBOUND_BOOKING_CHANGE,
      recipient: FIXTURE_MAILBOX.address,
      providerMessageId: '<CAF1a2b3c4d5e798@fixture.email.test>',
    };
    const signedAt = Math.floor(Date.parse(FIXTURE_NOW) / 1000);
    const process = emailProcess(fixture, undefined);

    const first = await process.adapter.receive(
      await process.provider.createCallback(envelope, { signedAtSeconds: signedAt }),
    );
    assert.equal(first.kind, 'accepted');
    assert.deepEqual(
      (
        await fixture.prisma.guardInboxCheckpoint.findMany({
          where: { companyId: fixture.companyId },
          select: { intakeStatus: true },
        })
      ).map((row) => row.intakeStatus),
      ['pending'],
    );

    // The repeat returns the admitted item from the checkpoint instead of losing it.
    const retry = await process.adapter.receive(
      await process.provider.createCallback(envelope, { signedAtSeconds: signedAt }),
    );
    assert.equal(retry.kind, 'accepted');
    if (retry.kind !== 'accepted' || first.kind !== 'accepted') return;
    assert.equal(retry.resumed, true);
    assert.equal(retry.message.messageId, first.message.messageId);
    assert.equal(await fixture.prisma.caseMessage.count({ where: { companyId: fixture.companyId } }), 0);
  },
);
