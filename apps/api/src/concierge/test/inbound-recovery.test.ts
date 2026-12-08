import 'reflect-metadata';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { NestFactory } from '@nestjs/core';
import { CHAT_SESSION_HEADER, pilotChangeParameters } from '@teekirol/integrations';
import { createActionProposal } from '@teekirol/shared-types';
import type { ChatSessionResponse, SendMessageResponse, VerificationResponse } from '@teekirol/integrations';

import { createConciergeComposition } from '../composition.js';
import { loadConciergeConfig } from '../config.js';
import { ConciergeModule } from '../module.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const originalText = 'Please move my booking to Friday at 10:00.';
const verificationCode = '482013';
const initialTime = '2026-03-01T00:00:00.000Z';
const laterTime = '2026-03-01T00:00:01.000Z';

for (const cut of ['receipt', 'case', 'reply'] as const) {
  test(`an inbound retry resumes after a failure at the ${cut} boundary`, { skip: !databaseUrl }, async () => {
    const directory = mkdtempSync(join(tmpdir(), 'concierge-inbound-'));
    const companyId = randomUUID();
    let now = initialTime;
    const options = testOptions(companyId, directory, () => now);
    let running = await startPilot(options);
    try {
      const session = await startSession(running.url);
      const { repositories, sessions } = running.composition;
      if (cut === 'receipt') {
        const recordInbound = repositories.messages.recordInbound;
        repositories.messages.recordInbound = async (message) => {
          await recordInbound(message);
          throw new Error('Interrupted after recording receipt');
        };
      } else if (cut === 'case') {
        sessions.attachCase = async () => {
          throw new Error('Interrupted before attaching the case to the session');
        };
      } else {
        const recordOutbound = repositories.messages.recordOutbound;
        repositories.messages.recordOutbound = async (reply, verificationId) => {
          await recordOutbound(reply, verificationId);
          throw new Error('Interrupted after recording reply');
        };
      }

      const clientMessageId = randomUUID();
      const failed = await send(running.url, session, clientMessageId, originalText);
      assert.equal(failed.status, 500);
      await failed.text();
      const original = await running.composition.store.prisma.caseMessage.findFirstOrThrow({
        where: { companyId, direction: 'inbound' },
      });

      // Restart with the same DB and browser session. Race two retries against each other.
      await running.close();
      now = laterTime;
      running = await startPilot(options);
      const deliveries = await Promise.all([
        send(running.url, session, clientMessageId, 'Changed text on retry'),
        send(running.url, session, clientMessageId, originalText),
      ]);
      const results = await Promise.all(deliveries.map(readSendResponse));
      assert.deepEqual(results.map((row) => row.outcome).sort(), [cut === 'reply' ? 'duplicate' : 'accepted', 'duplicate']);
      assert.ok(results.every((row) => row.messageId === original.messageId));
      const prisma = running.composition.store.prisma;
      const rows = await prisma.caseMessage.findMany({ where: { companyId } });
      const inbound = rows.find((row) => row.direction === 'inbound');
      const outbound = rows.find((row) => row.direction === 'outbound');
      assert.equal(rows.length, 2);
      assert.ok(inbound?.caseId);
      assert.equal(inbound.text, originalText);
      assert.equal(inbound.receivedAt?.toISOString(), initialTime);
      assert.equal(outbound?.inReplyToMessageId, original.messageId);
      assert.equal(await prisma.inboundDelivery.count({ where: { companyId } }), 1);
      assert.equal(await prisma.serviceCase.count({ where: { companyId } }), 1);
      assert.equal(await prisma.verificationRecord.count({ where: { companyId } }), 1);
    } finally {
      await running.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
}

test('the same API instance retries a failed delivery and serializes concurrent first messages', { skip: !databaseUrl }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'concierge-inbound-'));
  const companyId = randomUUID();
  const running = await startPilot(testOptions(companyId, directory));
  try {
    const session = await startSession(running.url);
    const { messages } = running.composition.repositories;
    const recordOutbound = messages.recordOutbound;
    let interrupted = false;
    messages.recordOutbound = async (reply, verificationId) => {
      if (!interrupted) {
        interrupted = true;
        throw new Error('Interrupted before recording reply');
      }
      return recordOutbound(reply, verificationId);
    };
    const clientMessageId = randomUUID();
    const failed = await send(running.url, session, clientMessageId, originalText);
    assert.equal(failed.status, 500);
    await failed.text();
    const outcomes = await Promise.all([
      send(running.url, session, clientMessageId, originalText),
      send(running.url, session, randomUUID(), 'I would prefer the morning.'),
    ]);
    assert.deepEqual((await Promise.all(outcomes.map(readSendResponse))).map((result) => result.outcome), ['accepted', 'accepted']);
    const prisma = running.composition.store.prisma;
    assert.equal(await prisma.serviceCase.count({ where: { companyId } }), 1);
    assert.equal(await prisma.verificationRecord.count({ where: { companyId } }), 1);
    assert.equal(await prisma.caseMessage.count({ where: { companyId } }), 4);
  } finally {
    await running.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

for (const scenario of ['confirmation', 'dispatch', 'verification expiry', 'new request'] as const) {
  const name = scenario === 'new request'
    ? 'a new request held after verification expires runs once after the new challenge'
    : `a typed confirmation interrupted after ${scenario} gets the booking outcome once`;
  test(name, { skip: !databaseUrl }, async (context) => {
    const directory = mkdtempSync(join(tmpdir(), 'concierge-inbound-'));
    const companyId = randomUUID();
    const proposalId = randomUUID();
    const confirmationId = randomUUID();
    let assistantCalls = 0;
    let now = initialTime;
    const assistant = createServer(async (request, response) => {
      let body = '';
      for await (const chunk of request) body += chunk;
      const turn = JSON.parse(body);
      assistantCalls += 1;
      const proposal = createActionProposal({
        proposalId,
        companyId,
        caseId: turn.caseId,
        workflow: 'update_booking',
        action: 'booking.update',
        proposedBy: { kind: 'ai' },
        proposedAt: turn.requestedAt,
        parameters: { ...pilotChangeParameters() },
        status: 'awaiting_confirmation',
      });
      const isConfirmation = turn.text === 'Yes, move it.';
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        contractVersion: '1.0',
        turnId: randomUUID(),
        caseId: turn.caseId,
        kind: isConfirmation ? 'confirmation_ready' : 'proposal',
        evaluatedAt: turn.requestedAt,
        intent: { kind: 'update_booking', affirmation: isConfirmation },
        customerMessage: null,
        proposal: isConfirmation ? null : proposal,
        confirmation: isConfirmation ? {
          confirmationId,
          proposalId,
          parametersDigest: proposal.parametersDigest,
          confirmedBy: { actorId: turn.actor.actorId },
          confirmedAt: turn.requestedAt,
        } : null,
      }));
    });
    await new Promise<void>((resolve) => assistant.listen(0, '127.0.0.1', resolve));
    context.after(async () => {
      await new Promise<void>((resolve) => assistant.close(() => resolve()));
      rmSync(directory, { recursive: true, force: true });
    });
    const address = assistant.address();
    assert.ok(address !== null && typeof address !== 'string');
    const options = testOptions(companyId, directory, () => now, `http://127.0.0.1:${address.port}`);
    let running = await startPilot(options);
    try {
      const session = await startSession(running.url);
      await readSendResponse(await send(running.url, session, randomUUID(), originalText));
      const caseId = (await running.composition.sessions.find(session))?.caseId;
      assert.ok(caseId);
      now = laterTime;
      const verification = await post(running.url, 'verification', { caseId, action: 'booking.update', code: verificationCode }, session);
      assert.equal(verification.status, 200);
      assert.equal(((await verification.json()) as VerificationResponse).outcome, 'verified');

      if (scenario === 'new request') {
        now = '2026-03-01T00:16:00.000Z';
        const deliveryId = randomUUID();
        const sendNewRequest = () => send(running.url, session, deliveryId, 'Can I see that time again?');
        const request = await readSendResponse(await sendNewRequest());
        assert.equal(request.outcome, 'accepted');
        assert.equal((await readSendResponse(await sendNewRequest())).outcome, 'duplicate');
        assert.equal(assistantCalls, 1);

        now = '2026-03-01T00:16:01.000Z';
        const challenge = await post(running.url, 'verification', { caseId, action: 'booking.update', code: verificationCode }, session);
        assert.equal(challenge.status, 200);
        assert.equal(((await challenge.json()) as VerificationResponse).outcome, 'verified');
        assert.equal((await readSendResponse(await sendNewRequest())).outcome, 'duplicate');
        assert.equal(assistantCalls, 2);
        const replies = (await running.composition.repositories.messages.listForCase(companyId, caseId))
          .filter((message) => 'resolutionClaim' in message && message.inReplyToMessageId === request.messageId);
        assert.equal(replies.length, 2, 'the new request received its verification prompt and its own answer');
        return;
      }

      const { messages } = running.composition.repositories;
      if (scenario !== 'dispatch') {
        const recordConfirmation = messages.recordInboundConfirmation;
        messages.recordInboundConfirmation = async (message, confirmation) => {
          await recordConfirmation(message, confirmation);
          throw new Error('Interrupted after recording confirmation');
        };
      } else {
        const recordOutbound = messages.recordOutbound;
        messages.recordOutbound = async (reply, verificationId) => {
          if (reply.resolutionClaim.kind === 'action_confirmed') throw new Error('Interrupted before recording the booking outcome');
          return recordOutbound(reply, verificationId);
        };
      }
      const deliveryId = randomUUID();
      const failed = await send(running.url, session, deliveryId, 'Yes, move it.');
      assert.equal(failed.status, 500);
      await failed.text();
      const operation = (await running.composition.repositories.operations.listForCase(companyId, caseId))[0];
      assert.equal(operation?.status, scenario === 'dispatch' ? 'confirmed' : undefined);
      assert.equal(assistantCalls, 2);

      await running.close();
      if (scenario === 'verification expiry') now = '2026-03-01T00:16:00.000Z';
      running = await startPilot(options);
      const retry = await readSendResponse(await send(running.url, session, deliveryId, 'Changed text on retry'));
      assert.equal(retry.outcome, 'accepted');
      if (scenario === 'verification expiry') {
        assert.deepEqual(await running.composition.repositories.operations.listForCase(companyId, caseId), []);
        now = '2026-03-01T00:16:01.000Z';
        const verified = await post(running.url, 'verification', { caseId, action: 'booking.update', code: verificationCode }, session);
        assert.equal(verified.status, 200);
        assert.equal(((await verified.json()) as VerificationResponse).outcome, 'verified');
      }
      assert.equal((await readSendResponse(await send(running.url, session, deliveryId, 'Yes, move it.'))).outcome, 'duplicate');
      const operations = await running.composition.repositories.operations.listForCase(companyId, caseId);
      assert.equal(operations.length, 1);
      assert.equal(operations[0].status, 'confirmed');
      assert.equal(operations[0].attempts.length, 1);
      const replies = (await running.composition.repositories.messages.listForCase(companyId, caseId))
        .filter((message) => 'resolutionClaim' in message && message.resolutionClaim.kind === 'action_confirmed');
      assert.equal(replies.length, 1);
      assert.equal((replies[0] as { inReplyToMessageId?: string }).inReplyToMessageId, retry.messageId);
      assert.equal(assistantCalls, 2);
    } finally {
      await running.close();
    }
  });
}

function testOptions(companyId: string, directory: string, now = () => initialTime, aiUrl?: string) {
  const config = loadConciergeConfig({
    DATABASE_URL: databaseUrl,
    CONCIERGE_MODE: 'fixture',
    CONCIERGE_PILOT_COMPANY_ID: companyId,
    CONCIERGE_FIXTURE_DIR: directory,
    CONCIERGE_VERIFICATION_CODE: verificationCode,
    CONCIERGE_OPERATOR_TOKEN: randomUUID(),
    CONCIERGE_AI_URL: aiUrl,
  });
  return { config: { ...config, recoveryIntervalMs: 0 }, clock: { now }, log: () => {} };
}

async function startPilot(options: ReturnType<typeof testOptions>) {
  const composition = await createConciergeComposition(options);
  const app = await NestFactory.create(ConciergeModule.register(composition), { logger: false });
  await app.listen(0, '127.0.0.1');
  let closed = false;
  return {
    composition,
    url: await app.getUrl(),
    async close() {
      if (closed) return;
      closed = true;
      await app.close();
      await composition.stop();
    },
  };
}

function post(url: string, path: string, body: object, session?: string) {
  return fetch(`${url}/channels/web-chat/${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(session === undefined ? {} : { [CHAT_SESSION_HEADER]: session }),
    },
    body: JSON.stringify(body),
  });
}

async function startSession(url: string) {
  const response = await post(url, 'sessions', {});
  assert.equal(response.status, 201);
  return ((await response.json()) as ChatSessionResponse).session.sessionId;
}

function send(url: string, session: string, clientMessageId: string, text: string) {
  return post(url, 'messages', { clientMessageId, text }, session);
}

async function readSendResponse(response: Response) {
  const result = await response.json();
  assert.equal(response.status, 202, JSON.stringify(result));
  return result as SendMessageResponse;
}
