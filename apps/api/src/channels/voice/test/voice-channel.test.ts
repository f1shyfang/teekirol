import 'reflect-metadata';

import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SIGNATURE_HEADER,
  createFixtureVoiceChannel,
  signCallbackBody,
  type VoiceCallbackRequest,
  type VoiceChannelAdapter,
  type VoiceChannelLogger,
  type VoiceProviderEvent,
} from '@teekirol/integrations/channels/voice';

import { hostCallbackRequest } from '../../test/support/fixture-callback-host.js';
import { VoiceCallbackController } from '../voice-callback.controller.js';
import { VoiceChannelService } from '../voice-channel.service.js';
import { VOICE_CHANNEL_ADAPTER, VoiceChannelModule } from '../voice-channel.module.js';
import type { VoiceHttpRequest, VoiceHttpResponse } from '../voice-http.js';

/**
 * The callback route as the provider sees it.
 *
 * These tests cover the status mapping and the two properties the route must keep: an
 * unauthenticated delivery learns nothing, and a repeated delivery is acknowledged
 * without being processed twice. No operator session, cookie or shared API key is
 * involved anywhere.
 */

const CLOCK = () => '2026-03-04T02:15:00.000Z';
const KEY_ID = 'au-voice-key-1';
const SECRET = 'fixture-callback-secret';

function transcriptEvent(overrides: { readonly eventId?: string } = {}): VoiceProviderEvent {
  return {
    kind: 'speech_transcript',
    eventId: overrides.eventId ?? 'voice-event-0001',
    sequence: 2,
    occurredAt: CLOCK(),
    call: { callId: 'voice-call-fixture01', fromNumber: '+61412345678', toNumber: '+61255501234' },
    segments: [
      { text: 'I need to move my booking to Friday please', offsetMs: 0, final: true, sensitivity: 'content' },
    ],
  };
}

function buildService(options: { logger?: VoiceChannelLogger; adapter?: VoiceChannelAdapter } = {}) {
  const channel = createFixtureVoiceChannel({ clock: CLOCK });
  const service = new VoiceChannelService(options.adapter ?? channel.adapter, {
    clock: CLOCK,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
  });
  return { channel, service };
}

/** The request the composed callback host hands the route: a bounded read of the signed bytes. */
function httpRequest(callback: VoiceCallbackRequest): Promise<VoiceHttpRequest> {
  // The parsed `body` is present on purpose: it must never stand in for the signed bytes.
  return hostCallbackRequest(
    { headers: callback.headers, body: JSON.parse(callback.rawBody) as unknown },
    callback.rawBody,
  );
}

function recorder(): { logger: VoiceChannelLogger; events: string[] } {
  const events: string[] = [];
  return {
    events,
    logger: {
      info: (event) => events.push(`info:${event}`),
      warn: (event) => events.push(`warn:${event}`),
      error: (event) => events.push(`error:${event}`),
    },
  };
}

test('accepts a signed callback and answers 202 with the message id', async () => {
  const { channel, service } = buildService();
  const result = await service.handleCallback(await httpRequest(await channel.transport.callback(transcriptEvent())));

  assert.equal(result.statusCode, 202);
  assert.equal(result.body['status'], 'accepted');
  assert.equal(result.body['eventId'], 'voice-event-0001');
  assert.equal(typeof result.body['messageId'], 'string');
  assert.equal(channel.deliveries.acceptedDeliveries, 1);
});

test('answers an unauthenticated callback with 401 and no detail', async () => {
  const { channel, service } = buildService();
  const callback = await channel.transport.callback(transcriptEvent({ eventId: 'voice-event-0500' }));

  // A well-formed body for a provisioned number, with no signature at all.
  const result = await service.handleCallback(
    await hostCallbackRequest({ headers: {} }, callback.rawBody),
  );

  assert.equal(result.statusCode, 401);
  assert.deepEqual(result.body, { status: 'unauthorized' });
  assert.equal(channel.deliveries.acceptedDeliveries, 0);
  assert.equal(channel.sessions.sessionCount, 0);
});

test('acknowledges a repeated delivery with 200 and processes it once', async () => {
  const { channel, service } = buildService();
  const callback = await channel.transport.callback(transcriptEvent({ eventId: 'voice-event-0501' }));

  const first = await service.handleCallback(await httpRequest(callback));
  const second = await service.handleCallback(await httpRequest(callback));

  assert.equal(first.statusCode, 202);
  assert.equal(second.statusCode, 200);
  assert.equal(second.body['status'], 'duplicate');
  assert.equal(channel.deliveries.acceptedDeliveries, 1);
  assert.equal(channel.sessions.sessionCount, 1);
});

test('rejects an authenticated body it cannot use with 422', async () => {
  const { service } = buildService();
  const body = JSON.stringify({ ...transcriptEvent(), segments: [] });
  const signed = await signCallbackBody({
    keyId: KEY_ID,
    secret: SECRET,
    timestamp: Math.floor(Date.parse(CLOCK()) / 1000),
    rawBody: body,
  });

  const result = await service.handleCallback(
    await hostCallbackRequest(
      {
        headers: {
          'x-voice-key-id': KEY_ID,
          'x-voice-timestamp': String(signed.timestamp),
          [SIGNATURE_HEADER]: `v1=${signed.signature}`,
        },
      },
      body,
    ),
  );

  assert.equal(result.statusCode, 422);
  assert.equal(result.body['status'], 'invalid_event');
});

test('answers 503 when the callback host did not bound the body', async () => {
  const { service } = buildService();
  // A parsed document and no bounded read: re-encoding it would not be the bytes that were
  // signed, so the route refuses instead of authenticating a stand-in.
  const result = await service.handleCallback({ headers: {}, body: { hello: 'world' } });
  assert.equal(result.statusCode, 503);
  assert.equal(result.body['code'], 'callback_reader_unavailable');
});

test('refuses an over-cap body before it is parsed or authenticated', async () => {
  const { channel, service } = buildService();
  const callback = await channel.transport.callback(transcriptEvent({ eventId: 'voice-event-0502' }));
  const padded = `${callback.rawBody}${' '.repeat(300_000)}`;

  const result = await service.handleCallback(
    await hostCallbackRequest({ headers: callback.headers }, padded),
  );

  assert.equal(result.statusCode, 413);
  assert.equal(result.body['code'], 'callback_body_too_large');
  assert.equal(channel.deliveries.acceptedDeliveries, 0);
});

test('answers 500 and logs when the handler fails unexpectedly', async () => {
  const logged = recorder();
  const failing = {
    acceptCallback: async () => {
      throw new Error('channel exploded');
    },
  } as unknown as VoiceChannelAdapter;
  const service = new VoiceChannelService(failing, { clock: CLOCK, logger: logged.logger });

  const result = await service.handleCallback(await hostCallbackRequest({ headers: {} }, '{}'));

  assert.equal(result.statusCode, 500);
  assert.deepEqual(result.body, { status: 'error' });
  assert.equal(logged.events.includes('error:voice.callback_failed'), true);
});

test('the controller writes the service status and body straight through', async () => {
  const { channel } = buildService();
  const controller = new VoiceCallbackController(new VoiceChannelService(channel.adapter, { clock: CLOCK }));
  const callback = await channel.transport.callback(transcriptEvent({ eventId: 'voice-event-0503' }));

  const written: { status?: number; body?: unknown } = {};
  const response: VoiceHttpResponse = {
    status(code: number) {
      written.status = code;
      return {
        json(body: unknown) {
          written.body = body;
          return body;
        },
      };
    },
  };

  await controller.callback(await httpRequest(callback), response);
  assert.equal(written.status, 202);
  assert.equal((written.body as Record<string, unknown>)['status'], 'accepted');
});

test('the module registers the adapter, the service and the route', () => {
  const { channel } = buildService();
  const dynamic = VoiceChannelModule.forRoot({ adapter: channel.adapter, clock: CLOCK });

  assert.deepEqual(dynamic.controllers, [VoiceCallbackController]);
  const tokens = (dynamic.providers ?? []).map((provider) =>
    typeof provider === 'object' && provider !== null && 'provide' in provider ? provider.provide : undefined,
  );
  assert.equal(tokens.includes(VOICE_CHANNEL_ADAPTER), true);
  assert.equal(tokens.includes(VoiceChannelService), true);
  assert.deepEqual(dynamic.exports, [VoiceChannelService]);
});
