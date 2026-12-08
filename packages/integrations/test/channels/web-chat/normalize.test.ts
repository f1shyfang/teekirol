import assert from 'node:assert/strict';
import { test } from 'node:test';

import { inboundMessageSchema } from '@teekirol/shared-types';

import { normalizeInboundChatEvent } from '../../../src/channels/web-chat/inbound.js';
import { createChatSession } from '../../../src/channels/web-chat/session.js';
import { fixtures, keyPaths } from './fixtures.js';

const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const RECEIVED_AT = '2026-03-04T02:15:00.000Z';

function newSession() {
  return createChatSession({
    companyId: COMPANY_ID,
    createdAt: RECEIVED_AT,
    sessionId: 'chatSession8f21a0bbccddeeff0011',
    randomUuid: () => 'e6a7b83d-4439-4ee8-8566-9cad9506a52a',
  });
}

test('normalises an authenticated web chat submission into the inbound-message contract', () => {
  const result = normalizeInboundChatEvent({
    event: { clientMessageId: 'wc-2026-03-04-0001', text: '  I need to move my booking to Friday.  ' },
    session: newSession(),
    receivedAt: RECEIVED_AT,
  });

  assert.equal(result.kind, 'accepted');
  if (result.kind !== 'accepted') return;
  const message = result.message;

  assert.equal(message.contractVersion, '1.0');
  assert.equal(message.companyId, COMPANY_ID);
  assert.equal(message.delivery.channel, 'web_chat');
  assert.equal(message.delivery.deliveryId, 'wc-2026-03-04-0001');
  assert.equal(message.delivery.receivedAt, RECEIVED_AT);
  assert.equal(message.delivery.authenticated, true);
  assert.equal(message.delivery.attempts, 1);
  assert.equal(message.from.address, 'chat-session-e6a7b83d-4439-4ee8-8566-9cad9506a52a');
  assert.equal(message.contentType, 'text');
  assert.equal(message.text, 'I need to move my booking to Friday.');
  assert.equal(message.consent?.status, 'not_requested');
  assert.equal(message.caseId, undefined, 'a session is not a case link until verification');
});

test('the normalised document has the same shape as the shared inbound fixture', () => {
  const result = normalizeInboundChatEvent({
    event: { clientMessageId: 'wc-2026-03-04-0001', text: 'I need to move my booking to Friday.' },
    session: newSession(),
    receivedAt: RECEIVED_AT,
  });
  assert.equal(result.kind, 'accepted');
  if (result.kind !== 'accepted') return;

  assert.deepEqual(keyPaths(result.message), keyPaths(fixtures.inboundMessage));
  assert.equal(inboundMessageSchema.safeParse(result.message).success, true);
});

test('the same delivery always normalises to the same message id', () => {
  const first = normalizeInboundChatEvent({
    event: { clientMessageId: 'wc-2026-03-04-0001', text: 'Friday please' },
    session: newSession(),
    receivedAt: RECEIVED_AT,
  });
  const second = normalizeInboundChatEvent({
    event: { clientMessageId: 'wc-2026-03-04-0001', text: 'Friday please' },
    session: newSession(),
    receivedAt: '2026-03-04T09:59:00.000Z',
  });
  assert.equal(first.kind, 'accepted');
  assert.equal(second.kind, 'accepted');
  if (first.kind !== 'accepted' || second.kind !== 'accepted') return;
  assert.equal(first.message.messageId, second.message.messageId);

  const other = normalizeInboundChatEvent({
    event: { clientMessageId: 'wc-2026-03-04-0002', text: 'Friday please' },
    session: newSession(),
    receivedAt: RECEIVED_AT,
  });
  assert.equal(other.kind, 'accepted');
  if (other.kind !== 'accepted') return;
  assert.notEqual(other.message.messageId, first.message.messageId);
});

test('an unauthenticated session cannot produce an authenticated delivery', () => {
  const session = newSession();
  const result = normalizeInboundChatEvent({
    event: { clientMessageId: 'wc-2026-03-04-0001', text: 'hello' },
    session: { ...session, authenticatedAt: undefined as unknown as string },
    receivedAt: RECEIVED_AT,
  });
  assert.equal(result.kind, 'rejected');
  if (result.kind !== 'rejected') return;
  assert.equal(result.code, 'unauthenticated_session');
});

test('empty, oversized and malformed submissions are rejected before any case event', () => {
  const session = newSession();
  const cases = [
    { event: { clientMessageId: 'wc-2026-03-04-0001', text: '   ' }, code: 'empty_message' },
    {
      event: { clientMessageId: 'wc-2026-03-04-0001', text: 'x'.repeat(8001) },
      code: 'message_too_long',
    },
    { event: { clientMessageId: 'bad id!', text: 'hello' }, code: 'invalid_delivery_id' },
    {
      event: {
        clientMessageId: 'wc-2026-03-04-0001',
        text: 'hello',
        consent: { status: 'maybe' } as unknown as { status: 'granted' },
      },
      code: 'invalid_consent',
    },
  ] as const;

  for (const entry of cases) {
    const result = normalizeInboundChatEvent({ event: entry.event, session, receivedAt: RECEIVED_AT });
    assert.equal(result.kind, 'rejected', JSON.stringify(entry));
    if (result.kind !== 'rejected') continue;
    assert.equal(result.code, entry.code);
  }
});

test('consent for a channel move travels with the message', () => {
  const result = normalizeInboundChatEvent({
    event: {
      clientMessageId: 'wc-2026-03-04-0001',
      text: 'Send the reference by SMS',
      consent: { status: 'granted' },
    },
    session: newSession(),
    receivedAt: RECEIVED_AT,
  });
  assert.equal(result.kind, 'accepted');
  if (result.kind !== 'accepted') return;
  assert.deepEqual(result.message.consent, { status: 'granted' });
});
