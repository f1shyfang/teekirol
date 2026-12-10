import 'reflect-metadata';

import assert from 'node:assert/strict';
import test from 'node:test';

import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  FIXTURE_ENDPOINT,
  FIXTURE_SIGNATURE_HEADERS,
  createFixtureSmsChannel,
  fixtureInboundPayload,
  type SmsConversationPort,
  type SmsInboundTurn,
  type SmsReplyInstruction,
} from '@teekirol/integrations/channels/sms';

import { createCallbackHostModule } from '../../callback-host.js';
import { createSmsChannelModule } from '../sms-channel.module.js';
import { nodeCryptoHmac } from '../node-crypto-hmac.js';

/**
 * The callback surface, over real HTTP.
 *
 * A Nest application is started on an ephemeral port with `{ bodyParser: false }` and the
 * shared bounded callback host, the same composition the API needs in `main.ts`, and the
 * callbacks are signed with the real `node:crypto` MAC. That exercises the whole inbound and
 * outbound path — route, original bytes, signature, normalisation, deduplication, conversation
 * port, transport — not just a function call.
 */

const CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const VERIFICATION_ID = '55555555-0000-4000-8000-000000000001';

interface ConversationFake extends SmsConversationPort {
  readonly turns: SmsInboundTurn[];
  readonly receipts: unknown[];
}

function conversation(instruction: SmsReplyInstruction): ConversationFake {
  const turns: SmsInboundTurn[] = [];
  const receipts: unknown[] = [];
  return {
    turns,
    receipts,
    async respond(turn) {
      turns.push(turn);
      return instruction;
    },
    async recordReceipt(notice) {
      receipts.push(notice);
    },
  };
}

function confirmationReply(): SmsReplyInstruction {
  return {
    kind: 'reply',
    caseId: CASE_ID,
    content: { kind: 'readback', text: 'Your booking is moved to Friday 6 March at 10:00. Reference BK-1042.' },
    resolutionClaim: { kind: 'action_confirmed', operationId: '77777777-0000-4000-8000-000000000001', externalReference: 'BK-1042' },
    identity: { assurance: 'challenge_verified', verificationId: VERIFICATION_ID },
    purpose: 'transactional_reply',
  };
}

interface Api {
  readonly app: INestApplication;
  readonly url: string;
  readonly channel: ReturnType<typeof createFixtureSmsChannel>;
}

async function startApi(conversationPort: SmsConversationPort): Promise<Api> {
  const channel = createFixtureSmsChannel({ conversation: conversationPort, hmac: nodeCryptoHmac });

  @Module({
    imports: [
      createCallbackHostModule(),
      createSmsChannelModule({ workflow: channel.workflow, clock: channel.clock }),
    ],
  })
  class SmsCallbackTestModule {}

  const app = await NestFactory.create(SmsCallbackTestModule, { bodyParser: false, logger: false });
  await app.listen(0, '127.0.0.1');
  return { app, url: await app.getUrl(), channel };
}

async function withApi(conversationPort: SmsConversationPort, run: (api: Api) => Promise<void>): Promise<void> {
  const api = await startApi(conversationPort);
  try {
    await run(api);
  } finally {
    await api.app.close();
  }
}

async function postCallback(
  api: Api,
  rawBody: string,
  options: {
    endpointId?: string;
    nonce?: string;
    signature?: string;
    signed?: boolean;
    contentType?: string;
  } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const headers = await api.channel.sign(rawBody, { nonce: options.nonce ?? 'nonce-1' });
  if (options.signed === false || options.signature) {
    headers[FIXTURE_SIGNATURE_HEADERS.signature] = options.signature ?? 'v1=deadbeef';
  }
  const response = await fetch(
    `${api.url}/channels/sms/callbacks/${options.endpointId ?? FIXTURE_ENDPOINT.endpointId}`,
    {
      method: 'POST',
      headers: { 'content-type': options.contentType ?? 'application/json', ...headers },
      body: rawBody,
    },
  );
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

function inboundBody(overrides: { id?: string; text?: string } = {}): string {
  return JSON.stringify(
    fixtureInboundPayload({
      id: overrides.id ?? 'sms-2026-03-04-8891',
      from: '+61412345678',
      text: overrides.text ?? 'Thanks, the new time works.',
      sentAt: '2026-03-04T02:21:00.000Z',
    }),
  );
}

test('an inbound SMS is accepted over HTTP and answered on the same number', async () => {
  const conversationPort = conversation(confirmationReply());

  await withApi(conversationPort, async (api) => {
    const response = await postCallback(api, inboundBody());

    assert.equal(response.status, 200);
    assert.equal(response.body.delivery, 'accepted');
    assert.equal(conversationPort.turns.length, 1);
    assert.equal(conversationPort.turns[0].message.from.address, '+61412345678');

    assert.equal(api.channel.transport.sent.length, 1);
    const sent = JSON.parse(api.channel.transport.sent[0].request.body) as Record<string, unknown>;
    assert.equal(sent.to, '+61412345678');
    assert.equal(sent.text, 'Your booking is moved to Friday 6 March at 10:00. Reference BK-1042.');
  });
});

test('a duplicate delivery is acknowledged over HTTP and does not send twice', async () => {
  const conversationPort = conversation(confirmationReply());

  await withApi(conversationPort, async (api) => {
    const first = await postCallback(api, inboundBody(), { nonce: 'nonce-1' });
    const retry = await postCallback(api, inboundBody(), { nonce: 'nonce-2' });

    assert.equal(first.status, 200);
    assert.equal(first.body.delivery, 'accepted');
    assert.equal(retry.status, 200, 'a duplicate must not be a provider-visible failure');
    assert.equal(retry.body.delivery, 'duplicate');

    assert.equal(conversationPort.turns.length, 1, 'the conversation runs once per delivery');
    assert.equal(api.channel.transport.sent.length, 1, 'one delivery, one SMS');
  });
});

test('an unauthenticated callback is refused with 401 and processes nothing', async () => {
  const conversationPort = conversation(confirmationReply());

  await withApi(conversationPort, async (api) => {
    const unsigned = await postCallback(api, inboundBody(), { signed: false });
    assert.equal(unsigned.status, 401);
    assert.equal(unsigned.body.delivery, 'rejected');
    assert.equal(unsigned.body.reason, 'signature_mismatch');

    const replayedBody = inboundBody({ id: 'sms-2026-03-04-9900' });
    await postCallback(api, replayedBody, { nonce: 'nonce-3' });
    const replayed = await postCallback(api, replayedBody, { nonce: 'nonce-3' });
    assert.equal(replayed.status, 401);
    assert.equal(replayed.body.reason, 'replayed_delivery');

    assert.equal(conversationPort.turns.length, 1, 'only the authenticated delivery reached the conversation');
    assert.equal(api.channel.transport.sent.length, 1);
  });
});

test('an unreadable body and an unknown endpoint are refused distinctly over HTTP', async () => {
  const conversationPort = conversation(confirmationReply());

  await withApi(conversationPort, async (api) => {
    // The bounded host reads the original bytes whatever the media type, so this one reaches
    // the workflow and fails as an unreadable payload rather than as a missing body.
    const unreadable = await postCallback(api, 'not json', { contentType: 'text/plain' });
    assert.equal(unreadable.status, 400);
    assert.equal(unreadable.body.reason, 'malformed_payload');

    const unknown = await postCallback(api, inboundBody(), { endpointId: 'au-sms-unknown' });
    assert.equal(unknown.status, 404);
    assert.equal(unknown.body.reason, 'unknown_endpoint');

    assert.equal(conversationPort.turns.length, 0);
    assert.equal(api.channel.transport.sent.length, 0);
  });
});

test('a delivery receipt is accepted over HTTP without sending anything', async () => {
  const conversationPort = conversation(confirmationReply());

  await withApi(conversationPort, async (api) => {
    const receipt = await postCallback(
      api,
      JSON.stringify({
        type: 'sms.receipt',
        receipt: { messageId: 'sms-out-fixture-1', status: 'delivered', at: '2026-03-04T02:22:00.000Z' },
      }),
    );

    assert.equal(receipt.status, 200);
    assert.equal(receipt.body.delivery, 'accepted');
    assert.equal(conversationPort.receipts.length, 1);
    assert.equal(api.channel.transport.sent.length, 0);
  });
});
