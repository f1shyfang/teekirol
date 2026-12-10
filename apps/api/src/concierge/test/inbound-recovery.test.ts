import 'reflect-metadata';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { NestFactory } from '@nestjs/core';
import { CHAT_SESSION_HEADER, pilotChangeParameters } from '@teekirol/integrations';
import { createActionProposal } from '@teekirol/shared-types';
import type { ChatSession, ChatSessionResponse, ConfirmationResponse, SendMessageResponse, VerificationResponse } from '@teekirol/integrations';

import { createConciergeComposition } from '../composition.js';
import { loadConciergeConfig } from '../config.js';
import { ConciergeModule } from '../module.js';

const databaseUrl = process.env.TEST_DATABASE_URL;
const originalText = 'Please move my booking to Friday at 10:00.';
/** Text a browser sends when it reuses a delivery id for a submission that differs. */
const changedText = 'Changed text on retry.';
const verificationCode = '482013';
const initialTime = '2026-03-01T00:00:00.000Z';
const laterTime = '2026-03-01T00:00:01.000Z';

test('browser chat keeps legacy history isolated and refuses ambiguous sessions after restart', { skip: !databaseUrl }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'concierge-chat-isolation-'));
  const companyId = randomUUID();
  let now = initialTime;
  const options = testOptions(companyId, directory, () => now, 'http://127.0.0.1:1');
  const filePath = options.config.files.chatSessions;
  const owner: ChatSession = {
    companyId,
    sessionId: '01a9bcde-fa32-4e97-881a-77f36bb8ceb9',
    address: 'chat-session-01a9bcdefa32',
    createdAt: initialTime,
    authenticatedAt: initialTime,
  };
  writeFileSync(filePath, JSON.stringify({ version: 1, sessions: [owner] }));
  let running = await startPilot(options);
  t.after(async () => {
    await running.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const load = (sessionId: string) => fetch(`${running.url}/channels/web-chat/conversation`, {
    headers: { [CHAT_SESSION_HEADER]: sessionId },
  });

  const delivery = await readSendResponse(await send(running.url, owner.sessionId, randomUUID(), originalText));
  const locked = (await (await load(owner.sessionId)).json()) as ChatSessionResponse;
  const caseId = locked.lockedCase?.caseId;
  assert.ok(caseId);
  const scope = { caseId, action: 'booking.update' as const };
  const verify = { ...scope, code: verificationCode };
  const renew = { ...scope, requestNewCode: true as const };
  now = laterTime;
  const passed = await post(running.url, 'verification', verify, owner.sessionId);
  assert.equal(((await passed.json()) as VerificationResponse).outcome, 'verified');
  const outsiderId = await startSession(running.url);

  await running.close();
  running = await startPilot(options);
  const resumed = (await (await load(owner.sessionId)).json()) as ChatSessionResponse;
  assert.ok(resumed.view);
  assert.equal(resumed.session.address, owner.address);
  const original = resumed.transcript.find((message) => message.messageId === delivery.messageId);
  assert.equal(original?.role, 'customer');
  assert.equal(original?.text, originalText);
  const outsider = (await (await load(outsiderId)).json()) as ChatSessionResponse;
  assert.equal(outsider.view, null);
  assert.equal(outsider.lockedCase, null);
  assert.deepEqual(outsider.transcript, []);

  const proposal = createActionProposal({
    proposalId: randomUUID(), companyId, caseId, workflow: 'update_booking', action: 'booking.update',
    proposedBy: { kind: 'ai' }, proposedAt: now, parameters: { ...pilotChangeParameters() },
    status: 'awaiting_confirmation',
  });
  await running.composition.repositories.cases.recordProposal(proposal);
  const confirm = { caseId, proposalId: proposal.proposalId, parametersDigest: proposal.parametersDigest };
  const outsiderConfirmation = await post(running.url, 'confirmation', { ...confirm, acknowledgedEffects: true }, outsiderId);
  assert.equal(((await outsiderConfirmation.json()) as ConfirmationResponse).blockedReason?.code, 'request_unavailable');
  const outsiderVerification = await post(running.url, 'verification', verify, outsiderId);
  assert.equal(((await outsiderVerification.json()) as VerificationResponse).outcome, 'not_available');

  now = '2026-03-01T00:16:00.000Z';
  const expired = (await (await load(owner.sessionId)).json()) as ChatSessionResponse;
  assert.equal(expired.lockedCase?.canRequestNewCode, true);
  const expiredRetry = await post(running.url, 'verification', verify, owner.sessionId);
  assert.equal(((await expiredRetry.json()) as VerificationResponse).outcome, 'expired');
  const outsiderRenewal = await post(running.url, 'verification', renew, outsiderId);
  assert.equal(((await outsiderRenewal.json()) as VerificationResponse).outcome, 'not_available');

  await running.close();
  const legacyPeer = { ...owner, sessionId: '01a9bcde-fa32-4f62-83a8-83ebe47e0237' };
  const document = JSON.parse(readFileSync(filePath, 'utf8')) as { version: 1; sessions: ChatSession[] };
  writeFileSync(filePath, JSON.stringify({ ...document, sessions: [...document.sessions, legacyPeer] }));
  running = await startPilot(options);
  for (const sessionId of [owner.sessionId, legacyPeer.sessionId]) {
    const responses = await Promise.all([
      load(sessionId),
      send(running.url, sessionId, randomUUID(), originalText),
      post(running.url, 'verification', verify, sessionId),
      post(running.url, 'verification', renew, sessionId),
      post(running.url, 'confirmation', { ...confirm, acknowledgedEffects: true }, sessionId),
    ]);
    for (const response of responses) {
      assert.equal(response.status, 401);
      assert.equal((await response.json()).code, 'unknown_session');
    }
  }
  const { gateway, repositories, store } = running.composition;
  const staleBinding = { ...owner, caseId };
  assert.deepEqual(await gateway.load({ session: staleBinding, now }), { kind: 'no_case' });
  assert.equal((await gateway.verify({ ...renew, session: staleBinding, now })).outcome, 'not_available');
  assert.equal((await gateway.confirm({ ...confirm, session: staleBinding, now })).blockedReason?.code, 'request_unavailable');
  assert.equal(await store.prisma.inboundDelivery.count({ where: { companyId } }), 1);
  assert.equal(await store.prisma.verificationRecord.count({ where: { companyId } }), 1);
  assert.deepEqual(await repositories.operations.listForCase(companyId, caseId), []);
  assert.equal((await load(outsiderId)).status, 200);
});

test('long chats resume the latest legacy held request and return the newest 200 messages in order', { skip: !databaseUrl }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'concierge-long-chat-'));
  const companyId = randomUUID();
  let now = initialTime;
  const options = testOptions(companyId, directory, () => now, 'http://127.0.0.1:1');
  let running = await startPilot(options);
  t.after(async () => {
    await running.close();
    rmSync(directory, { recursive: true, force: true });
  });

  const sessionId = await startSession(running.url);
  const original = await readSendResponse(await send(running.url, sessionId, randomUUID(), originalText));
  const session = await running.composition.sessions.find(sessionId);
  assert.ok(session?.caseId);
  const { address, caseId } = session;
  const prisma = running.composition.store.prisma;
  const history = Array.from({ length: 200 }, (_, index) => ({
    messageId: randomUUID(),
    companyId,
    caseId,
    direction: 'outbound' as const,
    channel: 'web_chat' as const,
    address,
    inReplyToMessageId: original.messageId,
    contentKind: 'text',
    text: `Earlier reply ${index + 1}`,
    status: 'sent',
    resolutionClaimKind: 'next_step' as const,
    resolutionClaim: { kind: 'next_step', summary: 'Earlier reply' },
    createdAt: new Date(Date.parse(initialTime) + index + 1),
  }));
  await prisma.caseMessage.createMany({ data: history });

  now = laterTime;
  const request = await readSendResponse(await send(running.url, sessionId, randomUUID(), 'Can I see that time again?'));
  // Existing chats can predate delivery links between a message and its verification.
  await prisma.inboundDelivery.updateMany({
    where: { companyId, address },
    data: { heldVerificationId: null },
  });
  now = '2026-03-01T00:00:02.000Z';
  const laterMessageId = randomUUID();
  const laterArrival = new Date('2026-03-01T00:00:03.000Z');
  const smsMessageId = randomUUID();
  await prisma.caseMessage.createMany({ data: [
    {
      messageId: laterMessageId,
      companyId,
      caseId,
      direction: 'inbound',
      channel: 'web_chat',
      address,
      deliveryId: randomUUID(),
      deliveryAuthenticated: true,
      deliveryAttempts: 1,
      receivedAt: laterArrival,
      createdAt: laterArrival,
      contentKind: 'text',
      text: 'A message received after verification.',
    },
    {
      ...history[0],
      messageId: smsMessageId,
      channel: 'sms',
      address: '+61412345678',
      createdAt: new Date('2026-03-01T00:00:02.500Z'),
    },
  ] });
  // One stable submission reference for the whole browser submission: the retry after the
  // restart is that same submission, not a second one offered to a decided challenge.
  const submissionId = randomUUID();
  const verify = () => post(
    running.url,
    'verification',
    { caseId, action: 'booking.update', code: verificationCode, submissionId },
    sessionId,
  );
  // An identity retry that cannot read the tenant's challenge limits spends no slot: the
  // browser is told the proof service is unavailable and the same submission is still open.
  const reserveAttempt = running.composition.repositories.verifications.reserveAttempt;
  running.composition.repositories.verifications.reserveAttempt = async () => ({
    kind: 'settings_unavailable' as const,
  });
  assert.equal((await verify()).status, 503);
  running.composition.repositories.verifications.reserveAttempt = reserveAttempt;
  const untouched = await prisma.verificationRecord.findFirstOrThrow({ where: { companyId, caseId } });
  assert.equal(untouched.status, 'pending');
  assert.equal(untouched.attemptsUsed, 0, 'the unavailable identity read spends no attempt');

  running.composition.repositories.messages.findLegacyHeldInbound = async () => {
    throw new Error('interrupted after committing successful verification');
  };
  // A repository outage is a retryable service failure, not a verdict on the customer's answer.
  assert.equal((await verify()).status, 503);
  const settled = await prisma.verificationRecord.findFirstOrThrow({ where: { companyId, caseId } });
  assert.equal(settled.status, 'succeeded');
  assert.equal(settled.attemptsUsed, 1);
  assert.equal(await prisma.caseMessage.count({
    where: { companyId, caseId, inReplyToMessageId: request.messageId, direction: 'outbound' },
  }), 1, 'only the original prompt exists at interruption');

  await running.close();
  running = await startPilot(options);
  const retries = await Promise.all([verify(), verify()]);
  for (const response of retries) {
    assert.equal(response.status, 200);
    const result = (await response.json()) as VerificationResponse;
    assert.equal(result.outcome, 'verified');
    assert.equal(result.attemptsUsed, 1);
  }

  const replies = await running.composition.store.prisma.caseMessage.findMany({
    where: { companyId, caseId, direction: 'outbound', inReplyToMessageId: request.messageId },
    orderBy: { createdAt: 'asc' },
  });
  assert.equal(replies.length, 2, 'the latest held request receives its prompt and its answer');

  const response = await fetch(`${running.url}/channels/web-chat/conversation`, { headers: { [CHAT_SESSION_HEADER]: sessionId } });
  assert.equal(response.status, 200);
  const { transcript } = (await response.json()) as ChatSessionResponse;
  assert.deepEqual(transcript.map((message) => message.messageId), [
    ...history.slice(5).map((message) => message.messageId),
    // The held inbound and its prompt share the same millisecond.
    ...[request.messageId, replies[0].messageId].sort(),
    replies[1].messageId,
    smsMessageId,
    laterMessageId,
  ]);
  const earliest = await running.composition.repositories.messages.listForCase(companyId, caseId, 2);
  assert.ok(earliest.some((message) => message.messageId === original.messageId));

  // A fresh submission of the same proof is not the submission that verified: it reaches a
  // challenge that can no longer take an answer, so it is refused without taking a slot and
  // without replaying the held turn.
  const fresh = await post(
    running.url,
    'verification',
    { caseId, action: 'booking.update', code: verificationCode, submissionId: randomUUID() },
    sessionId,
  );
  assert.equal(fresh.status, 200);
  const refused = (await fresh.json()) as VerificationResponse;
  assert.equal(refused.outcome, 'failed');
  assert.equal(refused.attemptsUsed, 1, 'a refused submission spends no attempt');
  const refusals = await prisma.guardDecisionRecord.findMany({
    where: { companyId, stage: 'verification_refuse' },
  });
  assert.equal(refusals.length, 1, 'the refused submission leaves one record');
  const refusal = refusals[0];
  assert.ok(refusal);
  assert.equal(refusal.outcome, 'block');
  assert.equal(refusal.winningRule, 'challenge_not_pending');
  assert.equal(refusal.caseId, caseId);
  assert.equal(JSON.stringify(refusal).includes(verificationCode), false, 'the refusal carries no proof');
  assert.equal(
    (await prisma.verificationRecord.findFirstOrThrow({ where: { companyId, caseId } })).attemptsUsed,
    1,
    'the challenge still spent one attempt',
  );
  assert.equal(await prisma.caseMessage.count({
    where: { companyId, caseId, inReplyToMessageId: request.messageId, direction: 'outbound' },
  }), 2, 'the refusal adds no reply');

  // Past the stored expiry the same proof is refused as expired, and that later submission is
  // its own record rather than a replay of the first refusal.
  now = new Date(Date.parse(settled.expiresAt.toISOString()) + 1).toISOString();
  const late = await post(
    running.url,
    'verification',
    { caseId, action: 'booking.update', code: verificationCode, submissionId: randomUUID() },
    sessionId,
  );
  assert.equal(late.status, 200);
  const lateRefusal = (await late.json()) as VerificationResponse;
  assert.equal(lateRefusal.outcome, 'expired');
  assert.equal(lateRefusal.attemptsUsed, 1);
  const lateRows = await prisma.guardDecisionRecord.findMany({
    where: { companyId, stage: 'verification_refuse' },
  });
  assert.equal(lateRows.length, 2, 'the expired submission leaves its own record');
  const expiredRow = lateRows.find((row) => row.winningRule === 'challenge_expired');
  assert.ok(expiredRow, 'the later refusal is typed as an expiry');
  assert.equal(expiredRow.outcome, 'block');
  assert.equal(JSON.stringify(expiredRow).includes(verificationCode), false);
});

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

      // Restart with the same DB and browser session. The retry is two separate attempts: the
      // same delivery id carrying different text, and then the submission that was accepted.
      await running.close();
      now = laterTime;
      running = await startPilot(options);
      const prisma = running.composition.store.prisma;

      // Reusing the delivery id with different text is refused on the entry point itself and
      // never becomes work: the accepted message is not replaced and its recovery is not
      // resumed from input the content decision never covered.
      const changed = await send(running.url, session, clientMessageId, changedText);
      assert.equal(changed.status, 400);
      assert.equal(((await changed.json()) as { code: string }).code, 'replay_conflict');
      const held = await prisma.caseMessage.findMany({ where: { companyId } });
      assert.equal(held.some((row) => row.text === changedText), false);
      const admitted = held.filter((row) => row.direction === 'inbound');
      assert.equal(admitted.length, 1, 'the refused reuse admits no message');
      assert.equal(admitted[0]?.messageId, original.messageId);
      assert.equal(admitted[0]?.text, originalText);
      assert.equal(admitted[0]?.receivedAt?.toISOString(), initialTime);
      assert.equal(
        held.filter((row) => row.direction === 'outbound').length,
        cut === 'reply' ? 1 : 0,
        'the refused reuse records no reply of its own',
      );
      // The refusal is durable, linked to the admission it replayed and free of any content.
      const intake = await prisma.guardDecisionRecord.findMany({
        where: { companyId, stage: 'intake' },
        orderBy: [{ evaluationSequence: 'asc' }],
      });
      const accepted = intake.find((row) => row.outcome === 'allow' && row.caseId === null);
      assert.ok(accepted);
      const conflict = intake.find((row) => row.winningRule === 'replay_conflict');
      assert.ok(conflict, 'the changed reuse leaves a typed refusal');
      assert.equal(conflict.outcome, 'block');
      assert.equal(conflict.previousDecisionId, accepted.decisionId);
      assert.equal(JSON.stringify(conflict).includes(changedText), false);
      assert.equal(JSON.stringify(conflict).includes(originalText), false);

      // The exactly unchanged retry is the one that recovers.
      const retried = await readSendResponse(await send(running.url, session, clientMessageId, originalText));
      assert.equal(retried.outcome, cut === 'reply' ? 'duplicate' : 'accepted');
      assert.equal(retried.messageId, original.messageId);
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
    if (scenario === 'dispatch') {
      const singleConnection = new URL(options.config.databaseUrl);
      singleConnection.searchParams.set('connection_limit', '1');
      options.config = { ...options.config, databaseUrl: singleConnection.toString() };
    }
    if (scenario === 'verification expiry') {
      // This case is about the challenge lifetime alone: the quote stays valid past it, so the
      // escape is a new challenge rather than an expired quote.
      options.config = { ...options.config, verification: { ...options.config.verification, ttlSeconds: 120 } };
    }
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
        messages.recordInboundConfirmation = async (message, confirmation, authority) => {
          await recordConfirmation(message, confirmation, authority);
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
      const submission = send(running.url, session, deliveryId, 'Yes, move it.');
      if (scenario === 'dispatch') {
        // The first submission dispatches under a one-connection main pool. The second
        // retries the same delivery through the independent chat lock without a second write.
        const [, concurrent] = await Promise.all([
          submission,
          send(running.url, session, deliveryId, 'Yes, move it.'),
        ]);
        // The injected interruption affects either retry of the confirmed result.
        assert.equal(concurrent.status, 500);
        await concurrent.text();
      }
      const failed = await submission;
      assert.equal(failed.status, 500);
      await failed.text();
      const operation = (await running.composition.repositories.operations.listForCase(companyId, caseId))[0];
      assert.equal(operation?.status, scenario === 'dispatch' ? 'confirmed' : undefined);
      assert.equal(assistantCalls, 2);

      await running.close();
      if (scenario === 'verification expiry') now = '2026-03-01T00:02:02.000Z';
      running = await startPilot(options);
      const prisma = running.composition.store.prisma;
      // The same delivery id with different text is refused on the entry point and resumes
      // nothing: the recorded confirmation is not replaced, no second answer is admitted and the
      // assistant is not asked again.
      const changed = await send(running.url, session, deliveryId, changedText);
      assert.equal(changed.status, 400);
      assert.equal(((await changed.json()) as { code: string }).code, 'replay_conflict');
      const held = await prisma.caseMessage.findMany({
        where: { companyId, caseId, direction: 'inbound', text: changedText },
      });
      assert.deepEqual(held, [], 'the changed reuse admits no message');
      assert.equal(
        await prisma.caseMessage.count({
          where: { companyId, caseId, direction: 'inbound', text: 'Yes, move it.' },
        }),
        1,
        'the recorded confirmation is not replaced',
      );
      const conflict = await prisma.guardDecisionRecord.findFirst({
        where: { companyId, stage: 'intake', winningRule: 'replay_conflict' },
        orderBy: { evaluationSequence: 'desc' },
      });
      assert.ok(conflict, 'the changed reuse leaves a typed refusal');
      assert.equal(conflict.outcome, 'block');
      assert.equal(JSON.stringify(conflict).includes(changedText), false);
      assert.equal(assistantCalls, 2);

      // The exactly unchanged submission is the one that recovers.
      const retry = await readSendResponse(await send(running.url, session, deliveryId, 'Yes, move it.'));
      assert.equal(retry.outcome, 'accepted');
      if (scenario === 'verification expiry') {
        assert.deepEqual(await running.composition.repositories.operations.listForCase(companyId, caseId), []);
        now = '2026-03-01T00:02:03.000Z';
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

      if (scenario === 'dispatch') {
        const load = async (sessionId: string): Promise<ChatSessionResponse> => {
          const response = await fetch(`${running.url}/channels/web-chat/conversation`, {
            headers: { [CHAT_SESSION_HEADER]: sessionId },
          });
          assert.equal(response.status, 200);
          return response.json();
        };
        assert.equal((await load(session)).view?.status, 'resolved');
        const followUp = await readSendResponse(await send(running.url, session, randomUUID(), 'I need another change.'));
        const completed = await load(session);
        assert.equal(completed.view?.caseId, caseId);
        assert.ok(completed.transcript.some((message) => message.messageId === retry.messageId));
        assert.ok(completed.transcript.some((message) => message.messageId === followUp.messageId));
        assert.ok(completed.transcript.some((message) => message.text.includes('Choose Start a new chat')));
        assert.equal(assistantCalls, 2);

        const freshSession = await startSession(running.url);
        assert.deepEqual((await load(freshSession)).transcript, []);
        const freshRequest = await readSendResponse(await send(running.url, freshSession, randomUUID(), 'Can I move my booking again?'));
        const next = await load(freshSession);
        assert.ok(next.lockedCase?.caseId);
        assert.notEqual(next.lockedCase.caseId, caseId);
        assert.notEqual(freshRequest.messageId, retry.messageId);
        assert.deepEqual((await load(session)).transcript, completed.transcript);
        assert.equal((await running.composition.repositories.operations.listForCase(companyId, caseId)).length, 1);
      }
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
