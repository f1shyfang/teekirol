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
  webChatRetryPath,
  type ChatIntake,
  type ChatIntakeAcceptInput,
  type ChatIntakeResult,
  type ChatSessionResponse,
  type SendMessageResponse,
} from '@teekirol/integrations';
import {
  GuardDecisionService,
  createChannelContentGuard,
  createInMemoryGuardStore,
} from '@teekirol/guardrails';
import { GUARD_DETECTOR_RELEASE, type GuardSettingsRevision, type InboundMessage } from '@teekirol/shared-types';

import { createWebContentGate } from '../../../guardrails/content-gate.js';
import { WebChatModule } from '../module.js';

/**
 * The guarded web pilot entry points.
 *
 * These run the real Nest application over loopback, so they exercise the route, the
 * session resolution, the content gate and the transport together rather than a mocked unit.
 * Only the case gateway is replaced, and only to script one reply.
 */

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const CASE = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const NOW = '2026-03-04T02:15:00.000Z';
const KEY = { keyVersion: 'fixture.v1', secret: 'fixture-only-guard-fingerprint-secret-not-for-deployment' };
/** The fixture verification answer; it must never be accepted in generic chat. */
const PROOF = '483920';

const revision: GuardSettingsRevision = {
  contractVersion: '1.0',
  companyId: COMPANY,
  revision: 1,
  publishedAt: NOW,
  publishedBy: { kind: 'operator' },
  previousRevision: null,
  limits: {},
  pii: [
    { direction: 'inbound', piiClass: 'email', handling: 'redact' },
    { direction: 'inbound', piiClass: 'phone', handling: 'redact' },
    { direction: 'inbound', piiClass: 'postal_address', handling: 'redact' },
    { direction: 'inbound', piiClass: 'person_name', handling: 'redact' },
    { direction: 'outbound', piiClass: 'email', handling: 'redact' },
    { direction: 'outbound', piiClass: 'phone', handling: 'redact' },
    { direction: 'outbound', piiClass: 'postal_address', handling: 'redact' },
    { direction: 'outbound', piiClass: 'person_name', handling: 'redact' },
  ],
  detectorRelease: GUARD_DETECTOR_RELEASE,
};

interface Harness {
  readonly app: INestApplication;
  readonly baseUrl: string;
  readonly transport: RecordingChatTransport;
  /** The session store the controller reads, so a test can attach the case intake opened. */
  readonly sessions: InMemoryChatSessionStore;
  readonly decisions: GuardDecisionService;
  readonly store: ReturnType<typeof createInMemoryGuardStore>;
  readonly sent: readonly InboundMessage[];
}

/** A gateway that records what intake saw and replies with scripted text. */
function scriptedIntake(replyText: string | null): ChatIntake & { readonly seen: InboundMessage[] } {
  const seen: InboundMessage[] = [];
  return {
    seen,
    async accept(input: ChatIntakeAcceptInput): Promise<ChatIntakeResult> {
      const { message } = input;
      seen.push(message);
      if (replyText === null) return { kind: 'accepted', messageId: message.messageId };
      const { buildConciergeReply } = await import('@teekirol/integrations');
      return {
        kind: 'accepted',
        messageId: message.messageId,
        reply: buildConciergeReply({
          companyId: message.companyId,
          caseId: message.caseId ?? CASE,
          to: { channel: 'web_chat', address: message.from.address },
          text: replyText,
          claim: { kind: 'next_step', summary: 'We are checking the change.' },
          createdAt: message.delivery.receivedAt,
          inReplyToMessageId: message.messageId,
        }),
      };
    },
  };
}

async function start(
  options: { readonly reply?: string | null; readonly refusalLedger?: 'unavailable' } = {},
): Promise<Harness> {
  const store = createInMemoryGuardStore();
  store.seedRevision(revision);
  const decisions = new GuardDecisionService({
    store: store.unitOfWork,
    clock: { now: () => NOW },
    ids: { next: () => randomUUID() },
  });
  const gate = createWebContentGate({ service: decisions, key: KEY, configuredProofs: [PROOF] });
  // The transport boundary is claimed by the same decision service and key, over the same
  // in-memory store, so a reply is only sent under a current exact recipient/content claim.
  const claimGuard = createChannelContentGuard({
    service: decisions,
    clock: { now: () => NOW },
    key: KEY,
  });
  const sessions = new InMemoryChatSessionStore();
  const transport = new RecordingChatTransport();
  const intake = scriptedIntake(options.reply ?? null);

  const app = await NestFactory.create(
    WebChatModule.forRoot({
      sessions,
      transport,
      companyId: COMPANY,
      gateway: {
        accept: (input) => intake.accept(input),
        load: async () => ({ kind: 'no_case' }),
        verify: async () => ({
          outcome: 'not_available',
          detail: 'not used',
          verification: null,
          attemptsUsed: 0,
          attemptsLimit: 3,
          expiresAt: null,
        }),
        confirm: async () => ({
          outcome: 'blocked',
          detail: 'not used',
          operation: null,
          blockedReason: { code: 'not_used', detail: 'not used' },
        }),
      },
      guard: options.refusalLedger === 'unavailable'
        ? { ...gate, refuseInbound: async () => 'unavailable' as const }
        : gate,
      claimGuard,
    }),
    { logger: false },
  );
  await app.listen(0, '127.0.0.1');
  const address = app.getHttpServer().address() as AddressInfo;
  return {
    app,
    baseUrl: `http://127.0.0.1:${address.port}`,
    transport,
    sessions,
    decisions,
    store,
    sent: intake.seen,
  };
}

async function call<T>(
  harness: Harness,
  input: {
    readonly path: string;
    readonly method?: 'GET' | 'POST';
    readonly sessionId?: string;
    readonly body?: unknown;
  },
): Promise<{ readonly status: number; readonly body: T }> {
  const headers: Record<string, string> = { accept: 'application/json' };
  if (input.body !== undefined) headers['content-type'] = 'application/json';
  if (input.sessionId) headers[CHAT_SESSION_HEADER] = input.sessionId;
  const response = await fetch(`${harness.baseUrl}${input.path}`, {
    method: input.method ?? 'GET',
    headers,
    ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
  });
  const text = await response.text();
  return { status: response.status, body: (text.length > 0 ? JSON.parse(text) : undefined) as T };
}

async function openSession(harness: Harness): Promise<string> {
  const reply = await call<ChatSessionResponse>(harness, {
    path: webChatEndpoints.startSession,
    method: 'POST',
    body: {},
  });
  assert.equal(reply.status, 201);
  return reply.body.session.sessionId;
}

test('the tenant comes from the deployment, not from the session request body', async () => {
  const harness = await start();
  try {
    const reply = await call<{ code: string }>(harness, {
      path: webChatEndpoints.startSession,
      method: 'POST',
      body: { companyId: '5d4c3b2a-1908-4f7e-8d6c-5b4a39281706' },
    });
    assert.equal(reply.status, 400);
    assert.equal(reply.body.code, 'company_not_selectable');
  } finally {
    await harness.app.close();
  }
});

test('an unauthenticated submission is refused as a session before any content decision', async () => {
  const harness = await start();
  try {
    const reply = await call<{ code: string }>(harness, {
      path: webChatEndpoints.messages,
      method: 'POST',
      body: { clientMessageId: 'not-a-client-id', text: 'x'.repeat(9_000) },
    });
    assert.equal(reply.status, 401);
    assert.equal(reply.body.code, 'unknown_session');
    // Nothing was scoped, evaluated or stored.
    assert.equal(harness.store.decisions().length, 0);
    assert.equal(harness.sent.length, 0);
  } finally {
    await harness.app.close();
  }
});

test('an oversized body is refused on its real size, audited, and never reaches intake', async () => {
  const harness = await start();
  try {
    const sessionId = await openSession(harness);
    const reply = await call<{ code: string; detail: string }>(harness, {
      path: webChatEndpoints.messages,
      method: 'POST',
      sessionId,
      body: { clientMessageId: 'client-message-0001', text: `${'a'.repeat(8_001)}` },
    });

    assert.equal(reply.status, 400);
    assert.equal(reply.body.code, 'body_too_large');
    assert.equal(JSON.stringify(reply.body).includes('aaaa'), false, 'the refusal echoes no text');
    assert.equal(harness.sent.length, 0, 'no business effect');

    const rows = harness.store.decisions();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.companyId, COMPANY);
    assert.equal(rows[0]?.outcome, 'block');
    assert.equal(rows[0]?.winningRule, 'body_too_large');
    assert.equal(harness.store.checkpoints().length, 0);
  } finally {
    await harness.app.close();
  }
});

test('an admitted message stores a scoped checkpoint and the reply is published under the revision', async () => {
  const harness = await start({ reply: 'Send the details to guest@example.invalid' });
  try {
    const sessionId = await openSession(harness);
    const reply = await call<SendMessageResponse>(harness, {
      path: webChatEndpoints.messages,
      method: 'POST',
      sessionId,
      body: { clientMessageId: 'client-message-0002', text: '  Move my booking to Friday  ' },
    });

    assert.equal(reply.status, 202);
    assert.equal(reply.body.outcome, 'accepted');
    // The complete body was measured; the admitted projection is trimmed.
    assert.equal(harness.sent[0]?.text, 'Move my booking to Friday');

    const checkpoints = harness.store.checkpoints();
    assert.equal(checkpoints.length, 1);
    assert.equal(checkpoints[0]?.companyId, COMPANY);
    // The delivery scope names the conversation as well as the client's id.
    assert.equal(checkpoints[0]?.deliveryRef, `${sessionId}:client-message-0002`);

    // The outbound reply was redacted before the transport saw it.
    const outbound = harness.transport.sent;
    assert.equal(outbound.length, 1);
    assert.equal(outbound[0]?.content.text, 'Send the details to [email]');
    assert.equal(JSON.stringify(outbound).includes('guest@example.invalid'), false);
  } finally {
    await harness.app.close();
  }
});

test('a reply carrying a payment credential is withheld and the booking message still stands', async () => {
  const harness = await start({ reply: 'Charged card 4111 1111 1111 1111 for the change' });
  try {
    const sessionId = await openSession(harness);
    const reply = await call<SendMessageResponse>(harness, {
      path: webChatEndpoints.messages,
      method: 'POST',
      sessionId,
      body: { clientMessageId: 'client-message-0003', text: 'Move my booking please' },
    });

    // The inbound message is still accepted: a withheld readback never undoes it.
    assert.equal(reply.status, 202);
    assert.equal(reply.body.outcome, 'accepted');
    const outbound = harness.transport.sent;
    assert.equal(outbound.length, 1);
    assert.equal(JSON.stringify(outbound).includes('4111'), false);
    assert.equal(outbound[0]?.content.text, 'We found an update for you. Ask us again to see it.');

    const rows = harness.store.decisions();
    assert.ok(rows.some((row) => row.outcome === 'block' && row.stage === 'preparation'));
  } finally {
    await harness.app.close();
  }
});

test('a retry of the same client message id replays the recorded checkpoint', async () => {
  const harness = await start();
  try {
    const sessionId = await openSession(harness);
    const body = { clientMessageId: 'client-message-0004', text: 'Where is my booking?' };
    const first = await call<SendMessageResponse>(harness, {
      path: webChatEndpoints.messages,
      method: 'POST',
      sessionId,
      body,
    });
    const second = await call<SendMessageResponse>(harness, {
      path: webChatEndpoints.messages,
      method: 'POST',
      sessionId,
      body,
    });
    assert.equal(first.status, 202);
    assert.equal(second.status, 202);
    assert.equal(harness.store.checkpoints().length, 1, 'one logical delivery per scope');

    // The same delivery scope with different content is a conflict, not a second admission.
    const changed = await call<{ code: string }>(harness, {
      path: webChatEndpoints.messages,
      method: 'POST',
      sessionId,
      body: { clientMessageId: 'client-message-0004', text: 'Something else entirely' },
    });
    assert.equal(changed.status, 400);
    assert.equal(changed.body.code, 'replay_conflict');
    assert.equal(harness.store.checkpoints().length, 1);
  } finally {
    await harness.app.close();
  }
});

test('materializing the same stored value twice keeps it readable and redacts PII', async () => {
  const store = createInMemoryGuardStore();
  store.seedRevision(revision);
  let clockNow = NOW;
  const decisions = new GuardDecisionService({
    store: store.unitOfWork,
    clock: { now: () => clockNow },
    ids: { next: () => randomUUID() },
  });
  const gate = createWebContentGate({ service: decisions, key: KEY });
  const field = {
    companyId: COMPANY,
    sessionId: 'session-materialize-0001',
    fieldKey: 'transcript:message-0001',
    direction: 'outbound' as const,
    at: NOW,
    caseId: CASE,
  };

  const first = await gate.reviewMaterialized({ ...field, text: 'Your booking is confirmed.' });
  assert.equal(first.kind, 'keep');

  // A later read at a different instant must not append a conflicting decision.
  clockNow = '2026-03-04T02:45:00.000Z';
  const second = await gate.reviewMaterialized({ ...field, text: 'Your booking is confirmed.' });
  assert.equal(second.kind, 'keep');
  if (first.kind === 'keep' && second.kind === 'keep') {
    assert.equal(second.text, first.text);
  }

  const withEmail = await gate.reviewMaterialized({
    ...field,
    fieldKey: 'transcript:message-0002',
    text: 'We emailed guest@example.invalid about it.',
  });
  assert.equal(withEmail.kind, 'keep');
  if (withEmail.kind === 'keep') {
    assert.equal(withEmail.text, 'We emailed [email] about it.');
    assert.equal(withEmail.redacted, true);
  }

  const withCard = await gate.reviewMaterialized({
    ...field,
    fieldKey: 'transcript:message-0003',
    text: 'Card 4111 1111 1111 1111 was charged.',
  });
  assert.equal(withCard.kind, 'withhold');

  // No read ever created a send intent.
  assert.equal(store.intents().length, 0);
});

test('the same client message id in two sessions of one company is not a conflict', async () => {
  const harness = await start();
  try {
    const firstSession = await openSession(harness);
    const secondSession = await openSession(harness);
    assert.notEqual(firstSession, secondSession);

    for (const sessionId of [firstSession, secondSession]) {
      const reply = await call<SendMessageResponse>(harness, {
        path: webChatEndpoints.messages,
        method: 'POST',
        sessionId,
        body: { clientMessageId: 'shared-client-id-0001', text: 'Where is my booking?' },
      });
      assert.equal(reply.status, 202);
      assert.equal(reply.body.outcome, 'accepted');
    }

    // Two conversations, two scoped checkpoints: the client id is unique only within one.
    const checkpoints = harness.store.checkpoints();
    assert.equal(checkpoints.length, 2);
    assert.deepEqual(
      checkpoints.map((row) => row.deliveryRef).sort(),
      [`${firstSession}:shared-client-id-0001`, `${secondSession}:shared-client-id-0001`].sort(),
    );
    assert.ok(
      harness.store.decisions().every((row) => row.outcome !== 'block'),
      'no conversation was refused',
    );
  } finally {
    await harness.app.close();
  }
});

test('a resubmission after the conversation acquires its case replays its admission', async () => {
  const store = createInMemoryGuardStore();
  store.seedRevision(revision);
  const decisions = new GuardDecisionService({
    store: store.unitOfWork,
    clock: { now: () => NOW },
    ids: { next: () => randomUUID() },
  });
  const gate = createWebContentGate({ service: decisions, key: KEY });
  const input = {
    companyId: COMPANY,
    sessionId: 'session-replay-0001',
    address: 'chat-session-replay0001',
    clientMessageId: 'replay-000001',
    text: 'Move my booking to Friday',
    receivedAt: NOW,
  };

  // Intake commits while the conversation still has no case.
  const first = await gate.admitInbound(input);
  assert.equal(first.kind, 'admit');
  const recorded = store.decisions().length;

  // The same submission arrives again after intake opened the case and attached the message.
  // The case is the explicit attachment, not part of the admission scope, so the replay is
  // equal and returns the original decision unchanged.
  const replay = await gate.admitInbound({
    ...input,
    caseId: CASE,
    receivedAt: '2026-03-04T02:35:00.000Z',
  });
  assert.equal(replay.kind, 'admit');
  if (first.kind === 'admit' && replay.kind === 'admit') {
    assert.equal(replay.decisionId, first.decisionId, 'the recorded admission is replayed');
    assert.equal(replay.text, first.text);
    assert.equal(replay.replayed, true);
  }
  assert.equal(store.checkpoints().length, 1, 'one checkpoint per delivery scope');
  assert.equal(store.decisions().length, recorded, 'the replay appends no decision');

  // A submission admitted inside one case can never be resubmitted against another.
  const bound = { ...input, clientMessageId: 'replay-000002', caseId: CASE };
  assert.equal((await gate.admitInbound(bound)).kind, 'admit');
  const swapped = await gate.admitInbound({
    ...bound,
    caseId: '11111111-2222-4333-8444-555555555555',
  });
  assert.equal(swapped.kind, 'refused');
  assert.equal(store.checkpoints().length, 2, 'the swapped submission admits nothing');
});

test('generic text carrying the fixture proof is refused before anything is bound', async () => {
  const harness = await start();
  try {
    const sessionId = await openSession(harness);
    const reply = await call<{ code: string; detail: string }>(harness, {
      path: webChatEndpoints.messages,
      method: 'POST',
      sessionId,
      body: { clientMessageId: 'proof-carrying-0001', text: `My code is ${PROOF} I think` },
    });

    assert.equal(reply.status, 400);
    assert.equal(reply.body.code, 'verification_secret');
    assert.equal(JSON.stringify(reply.body).includes(PROOF), false, 'the proof is not echoed');
    assert.equal(harness.sent.length, 0, 'no business effect');
    assert.equal(harness.store.checkpoints().length, 0, 'nothing is admitted');
    assert.equal(harness.store.decisions().length, 1);
    assert.equal(harness.store.decisions()[0]?.outcome, 'block');
    assert.equal(harness.store.decisions()[0]?.winningRule, 'verification_secret');
    assert.equal(
      JSON.stringify(harness.store.decisions()).includes(PROOF),
      false,
      'the proof is not recorded',
    );
  } finally {
    await harness.app.close();
  }
});

test('a wrong-typed or empty body is audited for the scoped session', async () => {
  const harness = await start();
  try {
    const sessionId = await openSession(harness);

    const wrongType = await call<{ code: string }>(harness, {
      path: webChatEndpoints.messages,
      method: 'POST',
      sessionId,
      body: { clientMessageId: 'wrong-typed-0001', text: 42 },
    });
    assert.equal(wrongType.status, 400);
    assert.equal(wrongType.body.code, 'invalid_request_shape');

    const unknownField = await call<{ code: string }>(harness, {
      path: webChatEndpoints.messages,
      method: 'POST',
      sessionId,
      body: { clientMessageId: 'unknown-field-0001', text: 'hello', companyId: 'x' },
    });
    assert.equal(unknownField.status, 400);
    assert.equal(unknownField.body.code, 'invalid_request_shape');

    const empty = await call<{ code: string }>(harness, {
      path: webChatEndpoints.messages,
      method: 'POST',
      sessionId,
      body: { clientMessageId: 'empty-text-00001', text: '   ' },
    });
    assert.equal(empty.status, 400);
    assert.equal(empty.body.code, 'empty_text');

    const decisions = harness.store.decisions();
    assert.equal(decisions.length, 3, 'each scoped refusal is recorded');
    assert.ok(decisions.every((row) => row.companyId === COMPANY && row.outcome === 'block'));
    assert.deepEqual(
      decisions.map((row) => row.winningRule).sort(),
      ['empty_text', 'invalid_request_shape', 'invalid_request_shape'],
    );
    assert.equal(harness.store.checkpoints().length, 0);
    assert.equal(harness.sent.length, 0);
  } finally {
    await harness.app.close();
  }
});

/** Field markers that are only ever sent, so a refusal or a ledger row that carries one is a leak. */
const RAW = 'raw-submitted-field-0001';

test('a malformed verification or confirmation body is refused for the session tenant and stored case', async () => {
  const harness = await start();
  try {
    // Without a session neither route decides anything: the body is never read.
    for (const path of [webChatEndpoints.verification, webChatEndpoints.confirmation]) {
      const anonymous = await call<{ code: string }>(harness, {
        path,
        method: 'POST',
        body: { caseId: CASE, note: RAW },
      });
      assert.equal(anonymous.status, 401);
      assert.equal(anonymous.body.code, 'unknown_session');
    }
    assert.equal(harness.store.decisions().length, 0, 'an anonymous body leaves no decision');
    assert.equal(harness.sent.length, 0);

    const sessionId = await openSession(harness);
    // The conversation already carries the case intake opened for it.
    await harness.sessions.attachCase(sessionId, CASE);

    // Two malformed submissions on one route and one on the other, each with its own marker.
    const refusals = [
      await call<{ code: string }>(harness, {
        path: webChatEndpoints.verification,
        method: 'POST',
        sessionId,
        body: { caseId: CASE, note: `${RAW}-verification-a` },
      }),
      await call<{ code: string }>(harness, {
        path: webChatEndpoints.verification,
        method: 'POST',
        sessionId,
        body: { caseId: CASE, code: 42, note: `${RAW}-verification-b` },
      }),
      await call<{ code: string }>(harness, {
        path: webChatEndpoints.confirmation,
        method: 'POST',
        sessionId,
        body: { caseId: CASE, proposalId: `${RAW}-confirmation` },
      }),
    ];
    for (const refusal of refusals) {
      assert.equal(refusal.status, 400);
      assert.equal(refusal.body.code, 'invalid_request_shape');
      assert.equal(JSON.stringify(refusal.body).includes(RAW), false, 'the refusal echoes no field');
    }

    // Each malformed submission is audited against the session's tenant and stored case.
    const rows = harness.store.decisions();
    assert.equal(rows.length, 3, 'every malformed submission leaves its own decision');
    for (const row of rows) {
      assert.equal(row.companyId, COMPANY);
      assert.equal(row.caseId, CASE, 'the stored case, never one named by the body');
      assert.equal(row.outcome, 'block');
      assert.equal(row.winningRule, 'invalid_request_shape');
    }

    // Each refusal is its own opaque logical request, so no two submissions share a slot and
    // none of them carries any submitted text.
    const refs = rows.map((row) => row.logicalRequestId);
    assert.equal(new Set(refs).size, 3, 'each malformed submission is its own logical request');
    assert.equal(new Set(rows.map((row) => row.decisionId)).size, 3);
    for (const ref of refs) assert.match(ref, /^[0-9a-f-]{36}$/);
    assert.equal(JSON.stringify(rows).includes(RAW), false, 'the rejected body is not recorded');
    assert.equal(harness.store.checkpoints().length, 0);
    assert.equal(harness.sent.length, 0);
  } finally {
    await harness.app.close();
  }
});

test('a malformed submission the ledger cannot record is a retryable service failure', async () => {
  const harness = await start({ refusalLedger: 'unavailable' });
  try {
    const sessionId = await openSession(harness);
    await harness.sessions.attachCase(sessionId, CASE);

    const reply = await call<{ code: string; detail: string }>(harness, {
      path: webChatEndpoints.verification,
      method: 'POST',
      sessionId,
      body: { caseId: CASE, note: RAW },
    });

    // No trace means no refusal: the customer is asked to retry, and nothing is acknowledged.
    assert.equal(reply.status, 503);
    assert.equal(reply.body.code, 'chat_unavailable');
    // The fixed retry copy, never anything read from the rejected body or the store fault.
    assert.match(reply.body.detail, /Try again shortly/);
    assert.equal(JSON.stringify(reply.body).includes(RAW), false);
    assert.equal(harness.store.decisions().length, 0);
    assert.equal(harness.store.checkpoints().length, 0);
    assert.equal(harness.sent.length, 0);
  } finally {
    await harness.app.close();
  }
});

test('an authenticated retry with no body resumes the committed checkpoint', async () => {
  const harness = await start();
  try {
    const sessionId = await openSession(harness);
    const accepted = await call<SendMessageResponse>(harness, {
      path: webChatEndpoints.messages,
      method: 'POST',
      sessionId,
      body: { clientMessageId: 'resume-me-000001', text: '  Move my booking to Friday  ' },
    });
    assert.equal(accepted.status, 202);
    assert.equal(harness.sent[0]?.text, 'Move my booking to Friday');

    // A retry names the delivery and sends no text at all.
    const retried = await call<SendMessageResponse>(harness, {
      path: webChatRetryPath('resume-me-000001'),
      method: 'POST',
      sessionId,
    });
    assert.equal(retried.status, 202);
    assert.equal(harness.sent.length, 2, 'intake resumes the recorded message');
    assert.equal(
      harness.sent[1]?.text,
      'Move my booking to Friday',
      'the checkpoint, not the browser, supplied the text',
    );
    assert.equal(harness.store.decisions().length, 1, 'the replay reuses the intake decision');
  } finally {
    await harness.app.close();
  }
});

test('a retry for a delivery that never committed asks for fresh input', async () => {
  const harness = await start();
  try {
    const sessionId = await openSession(harness);
    const reply = await call<{ code: string }>(harness, {
      path: webChatRetryPath('never-committed-01'),
      method: 'POST',
      sessionId,
    });
    assert.equal(reply.status, 409);
    assert.equal(reply.body.code, 'intake_not_committed');
    assert.equal(harness.sent.length, 0);
  } finally {
    await harness.app.close();
  }
});
