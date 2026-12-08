import assert from 'node:assert/strict';
import { test } from 'node:test';

import { InMemoryChatSessionStore } from '../../../src/channels/web-chat/fakes.js';
import { createChatSession } from '../../../src/channels/web-chat/session.js';

const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const CREATED_AT = '2026-03-04T02:15:00.000Z';

test('session tokens and channel addresses use separate random values', () => {
  const tokens = ['801baf48-a53e-4223-9709-3ceaabc9106a', '801baf48-a53e-415c-9fb7-7abe6512dcf0'];
  const addresses = ['490dd897-20a2-4e95-879a-3958c6e6f603', 'ba068f65-fc2e-45f6-a43a-77ec23abeb15'];

  const sessions = tokens.map((token, index) => {
    const values = [token, addresses[index]];
    return createChatSession({
      companyId: COMPANY_ID,
      createdAt: CREATED_AT,
      randomUuid: () => values.shift()!,
    });
  });

  assert.deepEqual(sessions.map((session) => session.sessionId), tokens);
  assert.deepEqual(sessions.map((session) => session.address), addresses.map((id) => `chat-session-${id}`));
});

test('in-memory registration keeps the original id and address when either collides', async () => {
  const store = new InMemoryChatSessionStore();
  const original = await store.create(createChatSession({ companyId: COMPANY_ID, createdAt: CREATED_AT }));
  const other = createChatSession({ companyId: COMPANY_ID, createdAt: CREATED_AT });

  await assert.rejects(store.create({ ...original, address: other.address }), /already registered/);
  await assert.rejects(store.create({ ...other, address: original.address }), /already registered/);
  assert.deepEqual(await store.find(original.sessionId), original);
  assert.equal(await store.find(other.sessionId), null);
});
