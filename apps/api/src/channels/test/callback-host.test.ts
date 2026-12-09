import 'reflect-metadata';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import test from 'node:test';

import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  GuardDecisionService,
  createChannelContentGuard,
  createInMemoryGuardStore,
  type ChannelContentGuard,
} from '@teekirol/guardrails';
import {
  FIXTURE_ENDPOINT,
  createFixtureSmsChannel,
  fixtureInboundPayload,
  type SmsConversationPort,
} from '@teekirol/integrations/channels/sms';
import {
  createFixtureAdapter,
  FIXTURE_INBOUND_BOOKING_CHANGE,
} from '@teekirol/integrations/channels/email';
import {
  FIXTURE_COMPANY_ID,
  FIXTURE_KEY_ID,
  FIXTURE_NOW,
  FIXTURE_SECRET as VOICE_SECRET,
  createFixtureVoiceChannel,
  signCallbackBody as signVoiceCallback,
  type VoiceProviderEvent,
} from '@teekirol/integrations/channels/voice';
import {
  createInMemoryDeliveryRepository,
  signCallbackBody as signWhatsAppCallback,
  type InboundIntakeConsumer,
} from '@teekirol/integrations/channels/whatsapp';

import { EmailChannelModule } from '../email/email-channel.module.js';
import { nodeCryptoHmac } from '../sms/node-crypto-hmac.js';
import { createSmsChannelModule } from '../sms/sms-channel.module.js';
import { VoiceChannelModule } from '../voice/voice-channel.module.js';
import { WhatsAppChannelModule } from '../whatsapp/whatsapp-channel.module.js';
import { callbackBodyHttpFailure, createCallbackHostModule, readCallbackBody } from '../callback-host.js';
import { hostCallbackRequest } from './support/fixture-callback-host.js';

/**
 * The composed callback host, over real HTTP.
 *
 * All four deployed callback routes are mounted in one application created with
 * `{ bodyParser: false }`, beside the shared bounded host. Every case is a real signed fixture
 * callback sent over a socket, so the test proves the order the deployment relies on: the host
 * reads the original bytes before any parser, each route requires that read, and a bootstrap
 * that parses first fails closed instead of authenticating a re-encoding.
 */

const CALLBACK_CAP = 262_144;

const WHATSAPP_APP_SECRET = 'fixture-app-secret';
const WHATSAPP_NUMBER = {
  phoneNumberId: '109876543210987',
  companyId: FIXTURE_COMPANY_ID,
  displayPhoneNumber: '+61412345678',
};
const WHATSAPP_CALLBACK = {
  object: 'whatsapp_business_account',
  entry: [
    {
      id: '102290129340398',
      changes: [
        {
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: {
              display_phone_number: WHATSAPP_NUMBER.displayPhoneNumber.replace('+', ''),
              phone_number_id: WHATSAPP_NUMBER.phoneNumberId,
            },
            messages: [
              {
                from: '61412345679',
                id: 'wamid.HBgLNjE0MTIzNDU2Nzg5FQIAEhggABCDEF0123456789',
                timestamp: '1772590500',
                type: 'text',
                text: { body: 'I need to move my booking to Friday.' },
              },
            ],
          },
        },
      ],
    },
  ],
};

interface Composed {
  readonly app: INestApplication;
  readonly url: string;
  readonly email: ReturnType<typeof createFixtureAdapter>;
  readonly sms: ReturnType<typeof createFixtureSmsChannel>;
  readonly voice: ReturnType<typeof createFixtureVoiceChannel>;
  readonly sttCalls: () => number;
}

/**
 * The platform guard the composed app supplies to WhatsApp.
 *
 * A channel without one fails closed, which is the right deployment default but makes an
 * "accepted" disposition impossible to assert. This is the real decision service over a local
 * in-memory store, the same wiring the pilot composition uses, so the route runs its real
 * limits and detectors.
 */
function fixtureGuard(): ChannelContentGuard {
  const store = createInMemoryGuardStore();
  const service = new GuardDecisionService({
    store: store.unitOfWork,
    clock: { now: () => FIXTURE_NOW },
    ids: { next: () => randomUUID() },
  });
  return createChannelContentGuard({
    service,
    clock: { now: () => FIXTURE_NOW },
    key: { keyVersion: 'fixture.v1', secret: 'fixture-only-channel-guard-fingerprint-key' },
  });
}

/**
 * The durable consumer the composed app supplies to WhatsApp.
 *
 * A channel composed without one completes no intake, so its route answers the retryable 503
 * rather than message ids: nothing durable holds the item. This stands in for the case store's
 * inbound commit, keyed by the stable message identity so a repeat applies nothing twice.
 */
function fixtureConsumer(): InboundIntakeConsumer {
  const stored = new Set<string>();
  return {
    async commitInbound(message) {
      if (stored.has(message.messageId)) return { kind: 'already_committed' };
      stored.add(message.messageId);
      return { kind: 'committed' };
    },
  };
}

const noReplyConversation: SmsConversationPort = {
  async respond() {
    return { kind: 'no_reply', reason: 'fixture_acknowledgement_only' };
  },
};

async function compose(options: { readonly host: boolean; readonly parser?: boolean }): Promise<Composed> {
  const email = createFixtureAdapter({ now: () => FIXTURE_NOW });
  const sms = createFixtureSmsChannel({
    conversation: noReplyConversation,
    hmac: nodeCryptoHmac,
    now: FIXTURE_NOW,
  });
  const voice = createFixtureVoiceChannel({ clock: () => FIXTURE_NOW });

  @Module({
    imports: [
      ...(options.host ? [createCallbackHostModule()] : []),
      EmailChannelModule.forRoot({ handler: email.adapter }),
      createSmsChannelModule({ workflow: sms.workflow, clock: sms.clock }),
      VoiceChannelModule.forRoot({
        adapter: voice.adapter,
        clock: () => FIXTURE_NOW,
      }),
      WhatsAppChannelModule.register({
        config: {
          appSecret: WHATSAPP_APP_SECRET,
          verifyToken: 'fixture-verify-token',
          numbers: [WHATSAPP_NUMBER],
          transportMode: 'disabled',
        },
        deliveries: createInMemoryDeliveryRepository(),
        consumer: fixtureConsumer(),
        clock: { now: () => FIXTURE_NOW },
        guard: fixtureGuard(),
      }),
    ],
  })
  class CallbackHostTestModule {}

  const app = await NestFactory.create(CallbackHostTestModule, {
    // The host owns the transport for these routes: the global parsers are off, so nothing can
    // consume the bytes before the bounded reader. `parser` puts them back, to prove what the
    // host does when a parser has already consumed the body.
    bodyParser: options.parser ?? false,
    ...(options.host ? {} : { rawBody: true }),
    logger: false,
  });
  await app.listen(0, '127.0.0.1');
  return {
    app,
    url: await app.getUrl(),
    email,
    sms,
    voice,
    sttCalls: () => voice.speechToText.requests.length,
  };
}

async function withComposed(run: (composed: Composed) => Promise<void>): Promise<void> {
  const composed = await compose({ host: true });
  try {
    await run(composed);
  } finally {
    await composed.app.close();
  }
}

function parseBody(text: string): Record<string, unknown> {
  if (text.length === 0) return {};
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { raw: text };
  }
}

async function post(
  url: string,
  body: string | Uint8Array,
  headers: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await fetch(url, {
    method: 'POST',
    headers,
    body: body as unknown as BodyInit,
  });
  return { status: response.status, body: parseBody(await response.text()) };
}

/**
 * A genuinely chunked POST: the body arrives in several writes on one request, and the writes
 * keep coming after the host has already crossed its cap.
 *
 * `fetch` cannot send a growing body to this host reliably, so the request is made with
 * `node:http` and `transfer-encoding: chunked`. A socket reset is reported as `error` rather
 * than thrown away, because a reset is exactly what an early return from the request stream
 * would produce instead of the typed refusal the provider must see.
 */
function chunkedPost(
  url: string,
  chunks: readonly Uint8Array[],
  headers: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown>; error?: string }> {
  const target = new URL(url);
  return new Promise((resolve) => {
    const request = http.request(
      {
        host: target.hostname,
        port: target.port,
        path: `${target.pathname}${target.search}`,
        method: 'POST',
        headers: { ...headers, 'transfer-encoding': 'chunked' },
      },
      (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          text += chunk;
        });
        response.on('end', () => resolve({ status: response.statusCode ?? 0, body: parseBody(text) }));
      },
    );
    request.on('error', (error: NodeJS.ErrnoException) => {
      resolve({ status: 0, body: {}, error: error.code ?? error.message });
    });
    for (const chunk of chunks) request.write(chunk);
    request.end();
  });
}

/** Split one body into the chunks a provider would send, with the cap crossed mid-stream. */
function chunkedBody(rawBody: string, sizes: readonly number[]): Uint8Array[] {
  const bytes = new TextEncoder().encode(rawBody);
  const chunks: Uint8Array[] = [];
  let offset = 0;
  for (const size of sizes) {
    if (offset >= bytes.length) break;
    chunks.push(bytes.subarray(offset, offset + size));
    offset += size;
  }
  if (offset < bytes.length) chunks.push(bytes.subarray(offset));
  return chunks;
}

/** The disposition a route records for one accepted fixture callback. */
interface AcceptedCase {
  readonly status: number;
  /** Asserted on the response body, and on the durable record the route left behind. */
  readonly check: (body: Record<string, unknown>, composed: Composed) => void;
}

/** One callback route, with the way a provider signs a body for it. */
interface RouteCase {
  readonly name: string;
  readonly path: string;
  /** The body a normal signed fixture callback carries. */
  readonly fixtureBody: (composed: Composed) => Promise<string>;
  /** The headers the provider signs that exact body with. */
  readonly sign: (composed: Composed, rawBody: string) => Promise<Record<string, string>>;
  /** Exactly what this route answers, and records, for an accepted fixture callback. */
  readonly accepted: AcceptedCase;
}

const ROUTES: readonly RouteCase[] = [
  {
    name: 'email',
    path: '/channels/email/callback',
    fixtureBody: async () => {
      const bundle = createFixtureAdapter({ now: () => FIXTURE_NOW });
      const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE);
      return callback.rawBody;
    },
    sign: async (composed, rawBody) => {
      const callback = await composed.email.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE, {
        rawBodyOverride: rawBody,
      });
      return callback.headers as Record<string, string>;
    },
    accepted: {
      status: 202,
      check: (body, composed) => {
        assert.equal(body['status'], 'accepted', JSON.stringify(body));
        assert.equal(typeof body['messageId'], 'string', JSON.stringify(body));
        assert.equal(composed.email.deliveryRepository.size, 1, JSON.stringify(body));
      },
    },
  },
  {
    name: 'sms',
    path: `/channels/sms/callbacks/${FIXTURE_ENDPOINT.endpointId}`,
    fixtureBody: async () =>
      JSON.stringify(
        fixtureInboundPayload({
          id: 'sms-2026-03-04-9901',
          from: '+61412345678',
          text: 'Thanks, the new time works.',
          sentAt: FIXTURE_NOW,
        }),
      ),
    sign: async (composed, rawBody) =>
      (await composed.sms.sign(rawBody, { nonce: `nonce-${rawBody.length}` })) as Record<string, string>,
    accepted: {
      status: 200,
      check: (body) => {
        assert.equal(body['delivery'], 'accepted');
        assert.equal(typeof body['messageId'], 'string');
      },
    },
  },
  {
    name: 'voice',
    path: '/channels/voice/callback',
    fixtureBody: async () => {
      const event: VoiceProviderEvent = {
        kind: 'speech_transcript',
        eventId: 'voice-event-0001',
        sequence: 2,
        occurredAt: FIXTURE_NOW,
        call: { callId: 'voice-call-fixture01', fromNumber: '+61412345678', toNumber: '+61255501234' },
        segments: [{ text: 'I need to move my booking to Friday', offsetMs: 0, final: true, sensitivity: 'content' }],
      };
      const callback = await createFixtureVoiceChannel({ clock: () => FIXTURE_NOW }).transport.callback(event);
      return callback.rawBody;
    },
    sign: async (_composed, rawBody) => {
      const signed = await signVoiceCallback({
        keyId: FIXTURE_KEY_ID,
        secret: VOICE_SECRET,
        timestamp: Math.floor(Date.parse(FIXTURE_NOW) / 1000),
        rawBody,
      });
      return {
        'x-voice-key-id': FIXTURE_KEY_ID,
        'x-voice-timestamp': String(signed.timestamp),
        'x-voice-signature': `v1=${signed.signature}`,
      };
    },
    accepted: {
      status: 202,
      check: (body) => {
        assert.equal(body['status'], 'accepted');
        assert.equal(body['eventId'], 'voice-event-0001');
        assert.equal(typeof body['messageId'], 'string');
      },
    },
  },
  {
    name: 'whatsapp',
    path: '/channels/whatsapp/webhook',
    fixtureBody: async () => JSON.stringify(WHATSAPP_CALLBACK),
    sign: async (_composed, rawBody) => ({
      'x-hub-signature-256': signWhatsAppCallback(rawBody, WHATSAPP_APP_SECRET),
    }),
    accepted: {
      status: 200,
      check: (body) => {
        assert.equal(body['status'], 'processed', JSON.stringify(body));
        assert.equal(body['accepted'], 1, JSON.stringify(body));
        assert.equal(body['rejected'], 0, JSON.stringify(body));
        assert.equal(body['duplicates'], 0, JSON.stringify(body));
      },
    },
  },
];

/** Pad a JSON body with trailing whitespace, which JSON allows and a signature still covers. */
function padded(rawBody: string, target: number): string {
  return rawBody + ' '.repeat(target - rawBody.length);
}

test('every deployed route accepts a real signed fixture callback through the host', async () => {
  await withComposed(async (composed) => {
    for (const route of ROUTES) {
      const rawBody = await route.fixtureBody(composed);
      const headers = await route.sign(composed, rawBody);
      const response = await post(
        `${composed.url}${route.path}`,
        rawBody,
        { 'content-type': 'application/json', ...headers },
      );
      assert.equal(
        response.status < 300,
        true,
        `${route.name} answered ${response.status}: ${JSON.stringify(response.body)}`,
      );
    }

    assert.equal(composed.email.deliveryRepository.size, 1);
    assert.equal(composed.sttCalls(), 0);
  });
});

test('a signature covers the original bytes, not a re-serialisation', async () => {
  await withComposed(async (composed) => {
    // Deliberately formatted JSON: a parser that re-encoded it would produce different bytes and
    // the signature would no longer match.
    const callback = await composed.email.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE, {
      rawBodyOverride: JSON.stringify(
        { ...FIXTURE_INBOUND_BOOKING_CHANGE, subject: 'Move my booking — Friday' },
        null,
        2,
      ),
    });
    const response = await post(`${composed.url}/channels/email/callback`, callback.rawBody, {
      'content-type': 'application/json',
      ...(callback.headers as Record<string, string>),
    });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    assert.equal(response.body['status'], 'accepted');
  });
});

/** The typed code a refusal body carries, whichever envelope the route answers with. */
function refusalCode(body: Record<string, unknown>): unknown {
  return body['code'] ?? body['reason'];
}

test('the bounded host answers the same typed status on all four routes', async () => {
  await withComposed(async (composed) => {
    for (const route of ROUTES) {
      const fixture = await route.fixtureBody(composed);

      // Exactly the inclusive cap: the reader hands the body over, so the route decides, and
      // the disposition it records is the one a real provider callback produces.
      const atCapBody = padded(fixture, CALLBACK_CAP);
      const accepted = await post(`${composed.url}${route.path}`, atCapBody, {
        'content-type': 'application/json',
        ...(await route.sign(composed, atCapBody)),
      });
      assert.equal(
        accepted.status,
        route.accepted.status,
        `${route.name} refused a body at the cap: ${JSON.stringify(accepted.body)}`,
      );
      route.accepted.check(accepted.body, composed);

      // One byte over: refused before buffering and before any decode.
      const overCapBody = padded(fixture, CALLBACK_CAP + 1);
      const overCap = await post(`${composed.url}${route.path}`, overCapBody, {
        'content-type': 'application/json',
        ...(await route.sign(composed, overCapBody)),
      });
      assert.equal(overCap.status, 413, `${route.name} accepted an over-cap body`);
      assert.equal(refusalCode(overCap.body), 'callback_body_too_large', route.name);

      // A transport encoding this process does not implement.
      const compressed = await post(`${composed.url}${route.path}`, fixture, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        ...(await route.sign(composed, fixture)),
      });
      assert.equal(compressed.status, 415, `${route.name} accepted a compressed body`);

      // No original bytes at all.
      const missing = await post(`${composed.url}${route.path}`, '', {
        'content-type': 'application/json',
      });
      assert.equal(missing.status, 400, `${route.name} accepted a request with no body`);

      // Bytes that are not UTF-8: a refusal, never a replacement decode.
      const malformed = await post(`${composed.url}${route.path}`, new Uint8Array([0x7b, 0x80, 0x7d]), {
        'content-type': 'application/json',
      });
      assert.equal(malformed.status, 400, `${route.name} accepted a body that is not text`);
    }
  });
});

test('a chunked body that grows past the cap is refused with a typed 413, not a reset', async () => {
  await withComposed(async (composed) => {
    for (const route of ROUTES) {
      const fixture = await route.fixtureBody(composed);
      // The second chunk alone crosses the cap, and the client keeps writing two more chunks:
      // the host must answer while the body is still growing, on a connection it has not torn
      // down.
      const rawBody = padded(fixture, CALLBACK_CAP + 64 * 1024);
      const chunks = chunkedBody(rawBody, [32 * 1024, CALLBACK_CAP, 16 * 1024]);
      assert.equal(chunks.length, 4, `${route.name} fixture did not grow past the cap`);

      const refused = await chunkedPost(`${composed.url}${route.path}`, chunks, {
        'content-type': 'application/json',
        ...(await route.sign(composed, rawBody)),
      });

      // A reset would leave the provider without a status to act on, so it is a failure here
      // rather than an accepted alternative outcome.
      assert.equal(
        refused.error,
        undefined,
        `${route.name} reset the connection instead of answering: ${refused.error}`,
      );
      assert.equal(
        refused.status,
        413,
        `${route.name} answered ${refused.status}: ${JSON.stringify(refused.body)}`,
      );
      assert.equal(refusalCode(refused.body), 'callback_body_too_large', route.name);
    }

    // Nothing was parsed, written or transcribed for a body that was refused while growing.
    assert.equal(composed.email.deliveryRepository.size, 0);
    assert.equal(composed.sttCalls(), 0);
  });
});

test('a bootstrap that parses first fails closed on every route', async () => {
  const composed = await compose({ host: false });
  try {
    for (const route of ROUTES) {
      const rawBody = await route.fixtureBody(composed);
      const headers = await route.sign(composed, rawBody);
      const response = await post(`${composed.url}${route.path}`, rawBody, {
        'content-type': 'application/json',
        ...headers,
      });
      // The global parser consumed the body, so no bounded read exists. Re-encoding it would not
      // be the signed bytes, so the route refuses rather than authenticating a stand-in.
      assert.equal(response.status, 503, `${route.name} accepted a parsed-body bootstrap`);
    }
    assert.equal(composed.email.deliveryRepository.size, 0);
  } finally {
    await composed.app.close();
  }
});

test('a parser ahead of the host leaves no original, so the callback is refused', async () => {
  const composed = await compose({ host: true, parser: true });
  try {
    for (const route of ROUTES) {
      const rawBody = await route.fixtureBody(composed);
      const headers = await route.sign(composed, rawBody);
      const response = await post(`${composed.url}${route.path}`, rawBody, {
        'content-type': 'application/json',
        ...headers,
      });

      // The parser consumed the bytes, so the host read an empty original: a typed refusal, not
      // an acceptance of the parsed document that stands in for what was signed.
      assert.equal(
        response.status,
        400,
        `${route.name} answered ${response.status}: ${JSON.stringify(response.body)}`,
      );
      assert.equal(refusalCode(response.body), 'callback_body_missing', route.name);
    }
    assert.equal(composed.email.deliveryRepository.size, 0);
    assert.equal(composed.sttCalls(), 0);
  } finally {
    await composed.app.close();
  }
});

test('an unauthorised recording is refused over HTTP without invoking speech-to-text', async () => {
  await withComposed(async (composed) => {
    const event: VoiceProviderEvent = {
      kind: 'speech_audio',
      eventId: 'voice-event-0040',
      sequence: 2,
      occurredAt: FIXTURE_NOW,
      call: { callId: 'voice-call-fixture01', fromNumber: '+61412345678', toNumber: '+61255501234' },
      // A recording this deployment never allowlisted, with a duration the body claims.
      audio: { assetId: 'rec-fixture-unlisted', durationMs: 1_000, format: 'audio/wav' },
      offsetMs: 0,
    };
    const callback = await composed.voice.transport.callback(event);
    const response = await post(`${composed.url}/channels/voice/callback`, callback.rawBody, {
      'content-type': 'application/json',
      ...callback.headers,
    });

    assert.equal(response.status, 422);
    assert.equal(composed.sttCalls(), 0, 'no recording is transcribed without admission');
  });
});

test('a controller only accepts a body the host read itself', async () => {
  // The verified read the middleware records is the one source of a body.
  const hosted = await hostCallbackRequest(
    { headers: { 'content-type': 'application/json' }, body: {} } as Record<string, unknown>,
    '{}',
  );
  assert.equal(readCallbackBody(hosted).kind, 'verified');

  // A request with a parsed body and no read is a composition fault, not a provider error.
  assert.equal(
    readCallbackBody({ headers: {}, body: {} } as Record<string, unknown>).kind,
    'unverified_reader',
  );

  // Nor can a caller author the verdict: the state is private to the host module, so a body it
  // stamped itself — under any property name, symbol included — is still not a body it read.
  const forged = {
    headers: { 'content-type': 'application/json' },
    body: { hello: 'world' },
    reader: 'teekirol.bounded-callback-reader/1',
    verdict: { kind: 'accepted', text: '{"hello":"world"}', byteLength: 19 },
    [Symbol.for('teekirol.callbackBodyState')]: {
      reader: 'teekirol.bounded-callback-reader/1',
      maxBytes: 262_144,
      verdict: { kind: 'accepted', text: '{"hello":"world"}', byteLength: 19 },
    },
  };
  assert.equal(readCallbackBody(forged).kind, 'unverified_reader');

  assert.deepEqual(callbackBodyHttpFailure({ kind: 'unverified_reader' }), {
    statusCode: 503,
    body: { code: 'callback_reader_unavailable' },
  });
});

test('a host cap may tighten the envelope but never widen it', async () => {
  // A wider host option is clamped to the platform envelope, so an over-cap body is still
  // refused; a narrower one refuses earlier.
  const widened = await hostCallbackRequest(
    { headers: { 'content-type': 'application/json' } },
    'x'.repeat(CALLBACK_CAP + 1),
    { maxBytes: CALLBACK_CAP * 4 },
  );
  assert.equal(readCallbackBody(widened).kind, 'rejected');

  const tightened = await hostCallbackRequest(
    { headers: { 'content-type': 'application/json' } },
    '{"a":1}',
    { maxBytes: 4 },
  );
  const read = readCallbackBody(tightened);
  assert.equal(read.kind, 'rejected');
  if (read.kind !== 'rejected') return;
  assert.equal(read.failure, 'body_too_large');
});
