import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { createChatSession, type ChatSession } from '@teekirol/integrations';

import { DurableChatSessionStore } from '../chat-session-store.js';

const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const CASE_ID = '46ad557f-ae1d-414d-9d27-54e3cecefe95';
const CREATED_AT = '2026-03-04T02:15:00.000Z';

function storePath() {
  const directory = mkdtempSync(join(tmpdir(), 'concierge-chat-sessions-'));
  return { path: join(directory, 'sessions.json'), cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

test('durable registration rejects either collision and preserves the original case binding after restart', async (t) => {
  const { path, cleanup } = storePath();
  t.after(cleanup);
  const store = new DurableChatSessionStore(path);
  const first = await store.create(createChatSession({ companyId: COMPANY_ID, createdAt: CREATED_AT }));
  const second = createChatSession({ companyId: COMPANY_ID, createdAt: CREATED_AT });
  const attached = await store.attachCase(first.sessionId, CASE_ID);

  await assert.rejects(store.create({ ...first, address: second.address }), /already registered/);
  await assert.rejects(store.create({ ...second, address: first.address }), /already registered/);

  const restarted = new DurableChatSessionStore(path);
  assert.deepEqual(await restarted.find(first.sessionId), attached);
  assert.deepEqual(await restarted.findByAddress(first.address), attached);
  assert.equal(await restarted.find(second.sessionId), null);
  assert.equal(await restarted.findByAddress(second.address), null);
  assert.deepEqual(await restarted.forCase(CASE_ID), [attached]);
});

test('legacy address and token collisions are refused without rewriting the session file', async (t) => {
  const { path, cleanup } = storePath();
  t.after(cleanup);
  const first: ChatSession = {
    companyId: COMPANY_ID,
    sessionId: '01a9bcde-fa32-4e97-881a-77f36bb8ceb9',
    address: 'chat-session-01a9bcdefa32',
    createdAt: CREATED_AT,
    authenticatedAt: CREATED_AT,
    caseId: CASE_ID,
  };
  const sameAddress = { ...first, sessionId: '01a9bcde-fa32-4f62-83a8-83ebe47e0237' };
  const sameToken = { ...first, address: 'chat-session-83ebe47e0237' };
  const healthy = { ...first, sessionId: 'cd3c3344-a561-4988-8739-5e5db33682a0', address: 'chat-session-cd3c3344a561' };
  const document = JSON.stringify({ version: 1, sessions: [first, sameAddress, sameToken, healthy] });
  writeFileSync(path, document);
  const store = new DurableChatSessionStore(path);

  assert.equal(await store.find(first.sessionId), null);
  assert.equal(await store.find(sameAddress.sessionId), null);
  assert.equal(await store.findByAddress(first.address), null);
  assert.equal(await store.findByAddress(sameToken.address), null);
  assert.equal(await store.attachCase(first.sessionId, CASE_ID), null);
  assert.equal(await store.attachCase(sameAddress.sessionId, CASE_ID), null);
  assert.deepEqual(await store.find(healthy.sessionId), healthy);
  assert.deepEqual(await store.findByAddress(healthy.address), healthy);
  assert.deepEqual(await store.forCase(CASE_ID), [healthy]);
  assert.equal(readFileSync(path, 'utf8'), document);
});
