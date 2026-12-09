import assert from 'node:assert/strict';
import { test } from 'node:test';

import { inboundMessageBatchSchema } from '@teekirol/shared-types';

import {
  ChatIntakeNotAdmittedError,
  ChatIntakeUnavailableError,
  acceptChatMessage,
  type ChatInboundAdmission,
  type ChatInboundAdmissionReader,
  type InboundChatDependencies,
} from '../../../src/channels/web-chat/inbound.js';
import {
  InMemoryChatSessionStore,
  InMemoryDeliveryRepository,
  RecordingChatIntake,
} from '../../../src/channels/web-chat/fakes.js';
import { createChatSession } from '../../../src/channels/web-chat/session.js';
import { fixtures } from './fixtures.js';

const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const OTHER_COMPANY_ID = '0b1c2d3e-4f50-4a6b-8c7d-8e9fa0b1c2d3';
const RECEIVED_AT = '2026-03-04T02:15:00.000Z';
const SESSION_ID = 'chatSession8f21a0bbccddeeff0011';

/** The scope a checked admission is read under: tenant, conversation and client delivery id. */
interface AdmissionScope {
  readonly companyId: string;
  readonly sessionId: string;
  readonly clientMessageId: string;
}

function scopeKey(scope: AdmissionScope): string {
  return `${scope.companyId}|${scope.sessionId}|${scope.clientMessageId}`;
}

/**
 * The checked admission the platform recorded for one browser delivery, in memory for a test.
 *
 * It stands in for the content gate's own `resumeInbound` read, so nothing is admitted unless a
 * decision record was seeded for exactly the tenant, conversation and delivery id. The reader is
 * keyed on the whole triple, so a record written for another tenant, another conversation or
 * another delivery is simply not found. Every read is kept, which is how a test asserts the
 * scope the adapter actually asked for.
 */
class FixtureAdmissions implements ChatInboundAdmissionReader {
  private readonly records = new Map<string, ChatInboundAdmission>();
  readonly reads: AdmissionScope[] = [];

  /** Record the content a content decision admitted for this exact delivery. */
  admit(scope: AdmissionScope, text: string, messageId?: string): void {
    this.records.set(scopeKey(scope), {
      kind: 'committed',
      text,
      ...(messageId === undefined ? {} : { messageId }),
    });
  }

  /** Record that the admission ledger could not be read for this exact delivery. */
  markUnavailable(scope: AdmissionScope): void {
    this.records.set(scopeKey(scope), { kind: 'unavailable' });
  }

  async resumeInbound(input: AdmissionScope): Promise<ChatInboundAdmission> {
    this.reads.push({ ...input });
    return this.records.get(scopeKey(input)) ?? { kind: 'not_committed' };
  }
}

function submissionScope(clientMessageId: string, overrides: Partial<AdmissionScope> = {}): AdmissionScope {
  return { companyId: COMPANY_ID, sessionId: SESSION_ID, clientMessageId, ...overrides };
}

async function buildDependencies() {
  const sessions = new InMemoryChatSessionStore();
  const deliveries = new InMemoryDeliveryRepository();
  const intake = new RecordingChatIntake();
  const admissions = new FixtureAdmissions();
  const session = await sessions.create(
    createChatSession({
      companyId: COMPANY_ID,
      createdAt: RECEIVED_AT,
      sessionId: SESSION_ID,
    }),
  );
  const dependencies: InboundChatDependencies = { sessions, admissions, deliveries, intake };
  return { dependencies, sessions, admissions, deliveries, intake, session };
}

test('one admitted delivery writes one receipt and its retry reports that receipt', async () => {
  const { dependencies, admissions, deliveries, intake, session } = await buildDependencies();
  const text = 'I need to move my booking to Friday.';
  // A checkpoint recorded before the contract message id was carried is proved through the
  // id derived from the trusted conversation and delivery.
  admissions.admit(submissionScope('wc-2026-03-04-0001'), text);
  const submission = {
    sessionId: session.sessionId,
    receivedAt: RECEIVED_AT,
    event: { clientMessageId: 'wc-2026-03-04-0001', text },
  };

  const first = await acceptChatMessage(dependencies, submission);
  const second = await acceptChatMessage(dependencies, {
    ...submission,
    receivedAt: '2026-03-04T02:15:02.000Z',
  });

  assert.equal(first.kind, 'accepted');
  assert.equal(second.kind, 'duplicate');
  if (first.kind !== 'accepted' || second.kind !== 'duplicate') return;

  assert.equal(second.messageId, first.messageId, 'a duplicate reports the message already recorded');
  assert.equal(second.firstReceivedAt, RECEIVED_AT);
  assert.equal(intake.accepted.length, 1, 'the retry never reaches intake a second time');
  assert.equal(deliveries.size, 1, 'the delivery has exactly one receipt');

  // Both submissions were proved against the same tenant, conversation and delivery id before
  // either the receipt or intake was consulted.
  assert.deepEqual(admissions.reads, [
    submissionScope('wc-2026-03-04-0001'),
    submissionScope('wc-2026-03-04-0001'),
  ]);
});

test('a distinct delivery from the same session is accepted', async () => {
  const { dependencies, admissions, intake, session } = await buildDependencies();
  admissions.admit(submissionScope('wc-2026-03-04-0001'), 'Friday');
  admissions.admit(submissionScope('wc-2026-03-04-0002'), 'At 10 if possible');

  await acceptChatMessage(dependencies, {
    sessionId: session.sessionId,
    receivedAt: RECEIVED_AT,
    event: { clientMessageId: 'wc-2026-03-04-0001', text: 'Friday' },
  });
  const second = await acceptChatMessage(dependencies, {
    sessionId: session.sessionId,
    receivedAt: RECEIVED_AT,
    event: { clientMessageId: 'wc-2026-03-04-0002', text: 'At 10 if possible' },
  });

  assert.equal(second.kind, 'accepted');
  assert.equal(intake.accepted.length, 2);
  assert.deepEqual(
    admissions.reads.map((read) => read.clientMessageId),
    ['wc-2026-03-04-0001', 'wc-2026-03-04-0002'],
  );
});

test('an unknown session and a rejected submission write nothing and read no admission', async () => {
  const { dependencies, admissions, deliveries, intake, session } = await buildDependencies();

  const unknown = await acceptChatMessage(dependencies, {
    sessionId: 'chatSession000000000000000000000',
    receivedAt: RECEIVED_AT,
    event: { clientMessageId: 'wc-2026-03-04-0001', text: 'hello' },
  });
  assert.equal(unknown.kind, 'unknown_session');

  const rejected = await acceptChatMessage(dependencies, {
    sessionId: session.sessionId,
    receivedAt: RECEIVED_AT,
    event: { clientMessageId: 'wc-2026-03-04-0002', text: '   ' },
  });
  assert.equal(rejected.kind, 'rejected');
  assert.equal(admissions.reads.length, 0, 'nothing is admitted or looked up for an unusable submission');
  assert.equal(intake.accepted.length, 0);
  assert.equal(deliveries.size, 0);
});

test('a delivery nothing admitted writes no receipt and never reaches intake', async () => {
  const { dependencies, admissions, deliveries, intake, session } = await buildDependencies();
  const text = 'I need to move my booking to Friday.';

  // Absent: no decision was recorded for this delivery at all.
  await assert.rejects(
    acceptChatMessage(dependencies, {
      sessionId: session.sessionId,
      receivedAt: RECEIVED_AT,
      event: { clientMessageId: 'wc-2026-03-04-0010', text },
    }),
    ChatIntakeNotAdmittedError,
  );

  // Recorded, but for another tenant, another conversation and another delivery. The read is
  // scoped to the session-resolved triple, so none of the three can be borrowed.
  admissions.admit(
    submissionScope('wc-2026-03-04-0010', {
      companyId: OTHER_COMPANY_ID,
      sessionId: 'chatSession00112233445566778899',
    }),
    text,
  );
  await assert.rejects(
    acceptChatMessage(dependencies, {
      sessionId: session.sessionId,
      receivedAt: RECEIVED_AT,
      event: { clientMessageId: 'wc-2026-03-04-0011', text },
    }),
    ChatIntakeNotAdmittedError,
  );

  assert.equal(intake.accepted.length, 0, 'an unadmitted delivery never reaches intake');
  assert.equal(deliveries.size, 0, 'an unadmitted delivery writes no receipt');
  assert.deepEqual(admissions.reads, [
    submissionScope('wc-2026-03-04-0010'),
    submissionScope('wc-2026-03-04-0011'),
  ]);
});

test('an unreadable admission ledger is a retryable refusal that writes nothing', async () => {
  const { dependencies, admissions, deliveries, intake, session } = await buildDependencies();
  admissions.markUnavailable(submissionScope('wc-2026-03-04-0020'));

  await assert.rejects(
    acceptChatMessage(dependencies, {
      sessionId: session.sessionId,
      receivedAt: RECEIVED_AT,
      event: { clientMessageId: 'wc-2026-03-04-0020', text: 'Friday please' },
    }),
    ChatIntakeUnavailableError,
  );

  assert.equal(intake.accepted.length, 0);
  assert.equal(deliveries.size, 0, 'a ledger fault is never recorded as an acceptance');
  assert.deepEqual(admissions.reads, [submissionScope('wc-2026-03-04-0020')]);
});

test('admitted text that differs by ordinary whitespace is not this delivery projection', async () => {
  const { dependencies, admissions, deliveries, intake, session } = await buildDependencies();
  const text = 'I need to move my booking to Friday.';

  // The submitted body is padded, and the decision recorded the trimmed projection. Trimming on
  // the way into the contract message must not widen what the decision admitted.
  admissions.admit(submissionScope('wc-2026-03-04-0030'), text);
  await assert.rejects(
    acceptChatMessage(dependencies, {
      sessionId: session.sessionId,
      receivedAt: RECEIVED_AT,
      event: { clientMessageId: 'wc-2026-03-04-0030', text: `  ${text}  ` },
    }),
    ChatIntakeNotAdmittedError,
  );

  // Interior spacing is ordinary whitespace too, and still not the admitted projection.
  admissions.admit(submissionScope('wc-2026-03-04-0031'), 'I need to move my  booking to Friday.');
  await assert.rejects(
    acceptChatMessage(dependencies, {
      sessionId: session.sessionId,
      receivedAt: RECEIVED_AT,
      event: { clientMessageId: 'wc-2026-03-04-0031', text },
    }),
    ChatIntakeNotAdmittedError,
  );

  assert.equal(intake.accepted.length, 0);
  assert.equal(deliveries.size, 0);
  assert.deepEqual(admissions.reads, [
    submissionScope('wc-2026-03-04-0030'),
    submissionScope('wc-2026-03-04-0031'),
  ]);
});

test('the shared duplicate-delivery fixture is caught by the delivery ledger', async () => {
  const unique = fixtures.inboundBatchUnique;
  const keys = unique.messages.map(
    (message) => `${message.delivery.channel}:${message.from.address}:${message.delivery.deliveryId}`,
  );
  assert.equal(new Set(keys).size, keys.length, 'the unique batch has no repeats');
  assert.equal(inboundMessageBatchSchema.safeParse(fixtures.inboundBatchUnique).success, true);

  // The duplicate batch is valid against the message schema but repeats a delivery key;
  // deduplication is the delivery record's job, so the second delivery is refused there.
  assert.equal(inboundMessageBatchSchema.safeParse(fixtures.inboundBatchDuplicate).success, true);
  const duplicateBatch = inboundMessageBatchSchema.parse(fixtures.inboundBatchDuplicate);
  const ledger = new InMemoryDeliveryRepository();
  const outcomes = [];
  for (const message of duplicateBatch.messages) {
    outcomes.push(
      await ledger.recordDelivery({
        companyId: message.companyId,
        messageId: message.messageId,
        subscription: {
          channel: message.delivery.channel,
          address: message.from.address,
          deliveryId: message.delivery.deliveryId,
          receivedAt: message.delivery.receivedAt,
        },
      }),
    );
  }
  assert.equal(outcomes[0]?.kind, 'accepted');
  assert.equal(outcomes[1]?.kind, 'duplicate');
  assert.equal(ledger.size, 1);
});
