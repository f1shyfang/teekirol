import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import type { INestApplication } from '@nestjs/common';
import {
  CHAT_SESSION_HEADER,
  InMemoryChatSessionStore,
  RecordingChatTransport,
  webChatEndpoints,
  type ChatSessionResponse,
  type ConfirmationResponse,
  type SendMessageResponse,
  type VerificationResponse,
} from '@teekirol/integrations';

import {
  GuardDecisionService,
  createChannelContentGuard,
  createInMemoryGuardStore,
} from '@teekirol/guardrails';

import { WebChatModule, type WebChatModuleOptions } from '../module.js';
import { createWebContentGate } from '../../../guardrails/content-gate.js';

/**
 * The two platform guards for the development composition.
 *
 * The development module has no settings revision, so the code default profile decides every
 * candidate. Both guards are real decision services over one explicitly scoped in-memory
 * store, not a stub that allows everything: a refused submission is never admitted and a
 * refused reply never reaches the transport. The content gate is the same instance the module
 * gives the controller and the development gateway, so the content intake reads back is the
 * content the route admitted.
 */
function developmentGuards(): {
  readonly gate: ReturnType<typeof createWebContentGate>;
  readonly claimGuard: ReturnType<typeof createChannelContentGuard>;
} {
  const store = createInMemoryGuardStore();
  const clock = { now: () => new Date().toISOString() };
  const decisions = new GuardDecisionService({
    store: store.unitOfWork,
    clock,
    ids: { next: () => randomUUID() },
  });
  const key = {
    keyVersion: 'fixture.v1',
    secret: 'fixture-only-web-chat-claim-key-not-for-deployment',
  };
  return {
    gate: createWebContentGate({ service: decisions, key }),
    claimGuard: createChannelContentGuard({ service: decisions, clock, key }),
  };
}

interface Harness {
  readonly app: INestApplication;
  readonly baseUrl: string;
  readonly sessions: InMemoryChatSessionStore;
  readonly transport: RecordingChatTransport;
}

async function start(options: Partial<WebChatModuleOptions> = {}): Promise<Harness> {
  const sessions = new InMemoryChatSessionStore();
  const transport = new RecordingChatTransport();
  const guards = developmentGuards();
  const app = await NestFactory.create(
    WebChatModule.forRoot({
      // The synthetic composition, opted into explicitly: this suite exercises the scripted
      // gateway, which is never a default.
      developmentFixture: true,
      sessions,
      transport,
      ...options,
      guard: options.guard ?? guards.gate,
      claimGuard: options.claimGuard ?? guards.claimGuard,
    }),
    { logger: false },
  );
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as AddressInfo;
  return { app, baseUrl: `http://127.0.0.1:${address.port}`, sessions, transport };
}

interface Reply<T> {
  readonly status: number;
  readonly headers: Headers;
  readonly body: T;
}

async function call<T>(
  harness: Harness,
  input: {
    readonly path: string;
    readonly method?: 'GET' | 'POST';
    readonly sessionId?: string;
    readonly body?: unknown;
  },
): Promise<Reply<T>> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (input.body !== undefined) headers['content-type'] = 'application/json';
  if (input.sessionId) headers[CHAT_SESSION_HEADER] = input.sessionId;

  const response = await fetch(`${harness.baseUrl}${input.path}`, {
    method: input.method ?? 'GET',
    headers,
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, body: (text.length > 0 ? JSON.parse(text) : undefined) as T };
}

async function startSession(harness: Harness): Promise<string> {
  const reply = await call<ChatSessionResponse>(harness, {
    path: webChatEndpoints.startSession,
    method: 'POST',
    body: {},
  });
  assert.equal(reply.status, 201);
  return reply.body.session.sessionId;
}

async function sendMessage(harness: Harness, sessionId: string, clientMessageId: string, text: string) {
  return call<SendMessageResponse>(harness, {
    path: webChatEndpoints.messages,
    method: 'POST',
    sessionId,
    body: { clientMessageId, text },
  });
}

async function verify(harness: Harness, sessionId: string, caseId: string, code: string) {
  return call<VerificationResponse>(harness, {
    path: webChatEndpoints.verification,
    method: 'POST',
    sessionId,
    body: { caseId, action: 'booking.update', code },
  });
}

async function requestNewCode(harness: Harness, sessionId: string, caseId: string) {
  return call<VerificationResponse>(harness, {
    path: webChatEndpoints.verification,
    method: 'POST',
    sessionId,
    body: { caseId, action: 'booking.update', requestNewCode: true },
  });
}

async function converse(harness: Harness, sessionId: string) {
  const reply = await call<ChatSessionResponse>(harness, {
    path: webChatEndpoints.conversation,
    sessionId,
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.headers.get('Cache-Control'), 'no-store');
  return reply.body;
}

test('an inbound chat message produces one reply and a repeated delivery adds nothing', async (t) => {
  const harness = await start();
  t.after(() => harness.app.close());

  const sessionId = await startSession(harness);
  const first = await sendMessage(harness, sessionId, 'wc-2026-03-04-0001', 'I need to move my booking to Friday.');
  const repeat = await sendMessage(harness, sessionId, 'wc-2026-03-04-0001', 'I need to move my booking to Friday.');

  assert.equal(first.status, 202);
  assert.equal(first.body.outcome, 'accepted');
  assert.equal(repeat.status, 202);
  assert.equal(repeat.body.outcome, 'duplicate');
  assert.equal(repeat.body.messageId, first.body.messageId);

  assert.equal(harness.transport.sent.length, 1, 'the reply is handed to the transport once');

  const locked = await converse(harness, sessionId);
  assert.equal(locked.view, null, 'the case contents stay hidden until verification');
  assert.deepEqual(locked.transcript, [], 'the transcript stays hidden until verification');
  assert.ok(locked.lockedCase);
  assert.deepEqual(locked.lockedCase.scope.actions, ['booking.update']);
  assert.equal(locked.lockedCase.scope.resourceSuffix, '…4051');

  const verified = await verify(harness, sessionId, locked.lockedCase.caseId, '123456');
  assert.equal(verified.body.outcome, 'verified');
  const conversation = await converse(harness, sessionId);
  assert.equal(conversation.transcript.length, 2, 'one customer message and one reply');
  assert.equal(conversation.transcript[0]?.role, 'customer');
  assert.equal(conversation.transcript[1]?.role, 'concierge');
  assert.equal(conversation.transcript[1]?.resolution?.kind, 'answered');
});

test('scoped verification gates the case panel and the confirmation', async (t) => {
  const harness = await start();
  t.after(() => harness.app.close());

  const sessionId = await startSession(harness);
  await sendMessage(harness, sessionId, 'wc-2026-03-04-0001', 'I need to move my booking to Friday.');
  const locked = await converse(harness, sessionId);
  const caseId = locked.lockedCase?.caseId;
  assert.ok(caseId);

  const wrong = await verify(harness, sessionId, caseId, '000000');
  assert.equal(wrong.status, 200);
  assert.equal(wrong.body.outcome, 'failed');
  assert.equal(wrong.body.attemptsUsed, 1);
  assert.equal(wrong.body.attemptsLimit, 3);
  assert.match(wrong.body.detail, /2 attempts left/);

  const passed = await verify(harness, sessionId, caseId, '123456');
  assert.equal(passed.body.outcome, 'verified');
  assert.equal(passed.body.verification?.verified, true);
  assert.deepEqual(passed.body.verification?.actions, ['booking.update']);

  const conversation = await converse(harness, sessionId);
  assert.equal(conversation.lockedCase, null);
  assert.ok(conversation.view);
  assert.equal(conversation.view?.action.state, 'awaiting_confirmation');
  assert.equal(conversation.view?.action.canConfirm, true);
  assert.equal(conversation.view?.action.fee?.text, 'AUD 15.00');
  assert.equal(conversation.view?.action.options.length, 2);
  assert.equal(conversation.view?.verificationRequired, false);
  assert.equal(conversation.view?.verification?.attemptsUsed, 2);
  assert.equal(conversation.view?.resume.fromStep, 'identity_verified');
});

test('the confirmation is bound to the exact confirmed parameters', async (t) => {
  const harness = await start();
  t.after(() => harness.app.close());

  const sessionId = await startSession(harness);
  await sendMessage(harness, sessionId, 'wc-2026-03-04-0001', 'I need to move my booking to Friday.');
  const caseId = (await converse(harness, sessionId)).lockedCase?.caseId ?? '';
  await verify(harness, sessionId, caseId, '123456');

  const view = (await converse(harness, sessionId)).view;
  assert.ok(view);

  // A proposal and digest the customer never saw are refused rather than silently re-bound.
  const stale = await call<ConfirmationResponse>(harness, {
    path: webChatEndpoints.confirmation,
    method: 'POST',
    sessionId,
    body: {
      caseId,
      proposalId: 'cccccccc-0000-4000-8000-000000000099',
      parametersDigest: `sha256:${'0'.repeat(64)}`,
      acknowledgedEffects: true,
    },
  });
  assert.equal(stale.body.outcome, 'blocked');
  assert.equal(stale.body.blockedReason?.code, 'request_unavailable');

  const { proposalId, parametersDigest: digest } = await binding(harness, sessionId);

  const wrongDigest = await call<ConfirmationResponse>(harness, {
    path: webChatEndpoints.confirmation,
    method: 'POST',
    sessionId,
    body: { caseId, proposalId, parametersDigest: `sha256:${'1'.repeat(64)}`, acknowledgedEffects: true },
  });
  assert.equal(wrongDigest.body.outcome, 'parameters_changed');

  const confirmed = await call<ConfirmationResponse>(harness, {
    path: webChatEndpoints.confirmation,
    method: 'POST',
    sessionId,
    body: { caseId, proposalId, parametersDigest: digest, acknowledgedEffects: true },
  });
  assert.equal(confirmed.body.outcome, 'confirmed');
  assert.equal(confirmed.body.operation?.status, 'confirmed');
  assert.match(confirmed.body.operation?.externalReference ?? '', /^BK-/);

  const after = await converse(harness, sessionId);
  assert.equal(after.view?.action.state, 'confirmed');
  assert.equal(after.view?.action.operation?.externalReference, confirmed.body.operation?.externalReference);
  assert.equal(after.view?.action.fee?.text, 'AUD 15.00');
  assert.equal(after.transcript.at(-1)?.resolution?.kind, 'confirmed');
});

test('expired verification hides booking history until a fresh code succeeds', async (t) => {
  let now = '2026-03-04T02:15:00.000Z';
  const harness = await start({ clock: { now: () => now } });
  t.after(() => harness.app.close());

  const sessionId = await startSession(harness);
  const requestText = 'Please move my booking to Friday. My reference is MY-BOOKING-123.';
  await sendMessage(harness, sessionId, 'wc-2026-03-04-0001', requestText);
  const { lockedCase } = await converse(harness, sessionId);
  assert.ok(lockedCase);

  const verified = await verify(harness, sessionId, lockedCase.caseId, '123456');
  assert.equal(verified.body.outcome, 'verified');
  const { proposalId, parametersDigest } = await binding(harness, sessionId);
  now = '2026-03-04T02:15:01.000Z';
  const confirmed = await call<ConfirmationResponse>(harness, {
    path: webChatEndpoints.confirmation,
    method: 'POST',
    sessionId,
    body: { caseId: lockedCase.caseId, proposalId, parametersDigest, acknowledgedEffects: true },
  });
  const reference = confirmed.body.operation?.externalReference;
  assert.ok(reference);
  const visible = await converse(harness, sessionId);
  assert.equal(visible.transcript[0]?.text, requestText);
  assert.ok(visible.transcript.at(-1)?.text.includes(reference));

  assert.ok(verified.body.expiresAt);
  now = verified.body.expiresAt;
  const expired = await converse(harness, sessionId);
  assert.equal(expired.view, null);
  assert.equal(expired.lockedCase?.caseId, lockedCase.caseId);
  assert.deepEqual(expired.lockedCase?.scope, lockedCase.scope);
  assert.equal(expired.lockedCase?.canRequestNewCode, true);
  assert.deepEqual(expired.transcript, []);
  assert.ok(!JSON.stringify(expired).includes(reference));
  assert.ok(!JSON.stringify(expired).includes(requestText));

  const anotherSession = await startSession(harness);
  assert.equal((await requestNewCode(harness, anotherSession, lockedCase.caseId)).body.outcome, 'not_available');
  const requested = await Promise.all([
    requestNewCode(harness, sessionId, lockedCase.caseId),
    requestNewCode(harness, sessionId, lockedCase.caseId),
  ]);
  assert.deepEqual(requested.map(({ body }) => body.outcome).sort(), ['expired', 'not_available']);
  const renewed = requested.find(({ body }) => body.outcome === 'expired');
  assert.ok(renewed);
  assert.equal(renewed.body.attemptsUsed, 0);
  assert.ok(renewed.body.expiresAt);
  const waiting = await converse(harness, sessionId);
  assert.equal(waiting.lockedCase?.canRequestNewCode, undefined);
  assert.deepEqual(waiting.transcript, []);

  now = renewed.body.expiresAt;
  assert.equal((await converse(harness, sessionId)).lockedCase?.canRequestNewCode, true);
  assert.equal((await requestNewCode(harness, sessionId, lockedCase.caseId)).body.outcome, 'expired');
  const reverified = await verify(harness, sessionId, lockedCase.caseId, '123456');
  assert.equal(reverified.body.outcome, 'verified');
  assert.notEqual(reverified.body.verification?.verificationId, verified.body.verification?.verificationId);
  const resumed = await converse(harness, sessionId);
  assert.equal(resumed.lockedCase, null);
  assert.deepEqual(resumed.transcript, visible.transcript);
  assert.deepEqual(resumed.view?.action.operation, visible.view?.action.operation);
  assert.deepEqual(resumed.view?.resume, visible.view?.resume);

  assert.ok(reverified.body.expiresAt);
  now = reverified.body.expiresAt;
  const retry = await requestNewCode(harness, sessionId, lockedCase.caseId);
  for (let attempt = 0; attempt < retry.body.attemptsLimit; attempt += 1) {
    await verify(harness, sessionId, lockedCase.caseId, '000000');
  }
  assert.ok(retry.body.expiresAt);
  now = retry.body.expiresAt;
  assert.equal((await requestNewCode(harness, sessionId, lockedCase.caseId)).body.outcome, 'not_available');
  assert.equal((await verify(harness, sessionId, lockedCase.caseId, '123456')).body.outcome, 'locked');
});

test('a slot lost before the write fails the change and offers the remaining times', async (t) => {
  const harness = await start({ devScenario: 'slot_lost' });
  t.after(() => harness.app.close());

  const sessionId = await startSession(harness);
  await sendMessage(harness, sessionId, 'wc-2026-03-04-0001', 'I need to move my booking to Friday.');
  const caseId = (await converse(harness, sessionId)).lockedCase?.caseId ?? '';
  await verify(harness, sessionId, caseId, '123456');

  const { proposalId, parametersDigest } = await binding(harness, sessionId);
  const result = await call<ConfirmationResponse>(harness, {
    path: webChatEndpoints.confirmation,
    method: 'POST',
    sessionId,
    body: { caseId, proposalId, parametersDigest, acknowledgedEffects: true },
  });
  assert.equal(result.body.outcome, 'blocked');
  assert.equal(result.body.blockedReason?.code, 'slot_unavailable');

  const after = await converse(harness, sessionId);
  assert.equal(after.view?.action.state, 'failed');
  assert.equal(after.view?.action.options.length, 2, 'the remaining times stay available');
  assert.match(after.view?.action.note ?? '', /not made/);
  assert.equal(after.transcript.at(-1)?.resolution?.kind, 'next_step');
});

test('an unknown write outcome stays pending for review instead of reporting success', async (t) => {
  let now = '2026-03-04T02:15:00.000Z';
  const harness = await start({ devScenario: 'unknown_outcome', clock: { now: () => now } });
  t.after(() => harness.app.close());

  const sessionId = await startSession(harness);
  await sendMessage(harness, sessionId, 'wc-2026-03-04-0001', 'I need to move my booking to Friday.');
  const caseId = (await converse(harness, sessionId)).lockedCase?.caseId ?? '';
  await verify(harness, sessionId, caseId, '123456');

  const { proposalId, parametersDigest } = await binding(harness, sessionId);
  now = '2026-03-04T02:15:01.000Z';
  const result = await call<ConfirmationResponse>(harness, {
    path: webChatEndpoints.confirmation,
    method: 'POST',
    sessionId,
    body: { caseId, proposalId, parametersDigest, acknowledgedEffects: true },
  });
  assert.equal(result.body.outcome, 'pending');
  assert.equal(result.body.operation?.status, 'unknown');
  assert.equal(result.body.operation?.requiresReconciliation, true);

  const after = await converse(harness, sessionId);
  assert.equal(after.view?.action.state, 'needs_review');
  assert.equal(after.transcript.at(-1)?.resolution?.kind, 'pending');
});

test('requests without a session are refused', async (t) => {
  const harness = await start();
  t.after(() => harness.app.close());

  const conversation = await call<{ code: string }>(harness, { path: webChatEndpoints.conversation });
  assert.equal(conversation.status, 401);
  assert.equal(conversation.body.code, 'unknown_session');

  const message = await call<{ code: string }>(harness, {
    path: webChatEndpoints.messages,
    method: 'POST',
    body: { clientMessageId: 'wc-2026-03-04-0001', text: 'hello' },
  });
  assert.equal(message.status, 401);

  const forged = await call<{ code: string }>(harness, {
    path: webChatEndpoints.conversation,
    sessionId: 'chatSession000000000000000000000',
  });
  assert.equal(forged.status, 401, 'a well-formed but unknown session is refused');
});

test('an invalid submission is a 400 with the field named', async (t) => {
  const harness = await start();
  t.after(() => harness.app.close());

  const sessionId = await startSession(harness);
  const empty = await call<{ code: string; detail: string }>(harness, {
    path: webChatEndpoints.messages,
    method: 'POST',
    sessionId,
    body: { clientMessageId: 'wc-2026-03-04-0001', text: '   ' },
  });
  assert.equal(empty.status, 400);
  // A blank body is scoped text the gate refuses, not a shape rejection: the durable decision
  // is what the customer's client sees, and the guard suite asserts the same code.
  assert.equal(empty.body.code, 'empty_text');
  assert.match(empty.body.detail, /Enter a message/);

  const badId = await call<{ code: string }>(harness, {
    path: webChatEndpoints.messages,
    method: 'POST',
    sessionId,
    body: { clientMessageId: 'x', text: 'hello' },
  });
  assert.equal(badId.status, 400);
  // The delivery id is part of the untrusted shape, so an unusable one is a typed refusal
  // rather than a schema dump.
  assert.equal(badId.body.code, 'invalid_request_shape');
});

/** The proposal and digest the customer was shown, read from the same view the route renders. */
async function binding(harness: Harness, sessionId: string): Promise<{ proposalId: string; parametersDigest: string }> {
  const view = (await converse(harness, sessionId)).view;
  const proposalId = view?.action.proposalId;
  const parametersDigest = view?.action.parametersDigest;
  if (!proposalId || !parametersDigest) throw new Error('the case has no confirmation to make');
  return { proposalId, parametersDigest };
}

test('a reply the gate withholds never joins the development transcript', async (t) => {
  const guards = developmentGuards();
  const withheld = {
    ...guards.gate,
    // The gate refuses this reply and its fixed fallback, and decides no subsidiary field.
    publishReply: async () => ({
      kind: 'withhold' as const,
      reason: { code: 'payment_credential', detail: 'withheld' },
    }),
    reviewField: async () => ({
      kind: 'withhold' as const,
      reason: { code: 'payment_credential', detail: 'withheld' },
    }),
  };
  const harness = await start({ guard: withheld });
  t.after(() => harness.app.close());

  const sessionId = await startSession(harness);
  const sent = await sendMessage(harness, sessionId, 'wc-2026-03-04-0009', 'I need to move my booking to Friday.');
  assert.equal(sent.status, 202, 'the admitted message still stands');
  assert.equal(harness.transport.sent.length, 0, 'nothing is handed to the transport');

  const locked = await converse(harness, sessionId);
  const caseId = locked.lockedCase?.caseId;
  assert.ok(caseId);
  await verify(harness, sessionId, caseId, '123456');
  const conversation = await converse(harness, sessionId);
  assert.equal(
    conversation.transcript.length,
    1,
    'only the customer message is written: the withheld reply is not stored',
  );
  assert.equal(conversation.transcript[0]?.role, 'customer');
});

test('an undecided reply is withheld from the development transcript, not raised', async (t) => {
  const guards = developmentGuards();
  const unavailable = {
    ...guards.gate,
    publishReply: async () => ({ kind: 'unavailable' as const }),
    reviewField: async () => ({ kind: 'unavailable' as const }),
  };
  const harness = await start({ guard: unavailable });
  t.after(() => harness.app.close());

  const sessionId = await startSession(harness);
  const sent = await sendMessage(harness, sessionId, 'wc-2026-03-04-0010', 'I need to move my booking to Friday.');
  assert.equal(sent.status, 202);

  const locked = await converse(harness, sessionId);
  const caseId = locked.lockedCase?.caseId;
  assert.ok(caseId);
  await verify(harness, sessionId, caseId, '123456');
  const conversation = await converse(harness, sessionId);
  assert.equal(conversation.transcript.length, 1, 'the reply nobody could decide is withheld');
  assert.ok(conversation.view, 'the case status the customer already had still renders');
});
