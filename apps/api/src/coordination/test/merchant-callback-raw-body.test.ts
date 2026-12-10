import 'reflect-metadata';

import assert from 'node:assert/strict';
import { createHash, createHmac } from 'node:crypto';
import { connect } from 'node:net';
import test from 'node:test';
import { gzipSync } from 'node:zlib';

import { Body, Controller, HttpCode, Module, Post, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';

import {
  MERCHANT_CALLBACK_PATH,
  verifyMerchantCallback,
  type MerchantCallbackConfig,
  type MerchantCallbackRequest,
} from '../callback.js';
import type { MerchantCallbackHandler } from '../callback-handler.js';
import { MerchantCallbackController } from '../merchant-callback.controller.js';
import { createMerchantCallbackRawBodyMiddleware } from '../merchant-callback-raw-body.js';
import { COORDINATION_CALLBACK_HANDLER } from '../ports.js';

/**
 * The callback's bytes, over real HTTP.
 *
 * A Nest application is started with the same `rawBody: true` option `main.ts` uses, the same
 * middleware registered the same way before `listen`, the real `MerchantCallbackController`
 * and the real verifier behind a handler that stops before intake. The callbacks are signed
 * here, independently of the implementation's own signing helpers, from the documented
 * contract:
 *
 *   signature = sha256=<hex>  HMAC(relaySecret,  `${timestamp}.` || rawBytes)
 *   proof     = sha256=<hex>  HMAC(merchantSecret, `${timestamp}.${accountRef}.${payloadDigest}`)
 *   payloadDigest = sha256:<hex> sha256(rawBytes)
 *
 * What is under test is the transport reader: the verifier must receive the bytes that were
 * sent, unchanged, before any parser has seen them, so it can answer with its own code
 * instead of the parser's generic refusal or a `payload_missing` for a body that was there.
 */

const ACCOUNT_REF = 'fixture.account.merchant-mailbox';
const PRINCIPAL_REF = 'fixture.principal.harbour-lane';
const RELAY_SECRET = 'relay-secret-for-the-raw-body-tests-0123456789';
const MERCHANT_SECRET = 'merchant-secret-for-the-raw-body-tests-0123456789';
const MAX_BYTES = 4096;
/** The schema caps the display text, so a body close to the limit is still a valid payload. */
const MAX_BODY_CHARS = 4000;

const NOW = '2026-05-01T10:00:00.000Z';
const NOW_SECONDS = String(Math.floor(Date.parse(NOW) / 1000));

const CONFIG: MerchantCallbackConfig = {
  accountRef: ACCOUNT_REF,
  relaySecret: RELAY_SECRET,
  merchantPrincipalRef: PRINCIPAL_REF,
  merchantSecret: MERCHANT_SECRET,
  maxBytes: MAX_BYTES,
  toleranceSeconds: 300,
};

interface Api {
  readonly app: INestApplication;
  readonly url: string;
  /** Every request the verifier was handed, in order. */
  readonly received: MerchantCallbackRequest[];
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

interface SignedCallback {
  readonly headers: Record<string, string>;
  readonly bytes: Buffer;
}

function signedCallback(
  bytes: Buffer,
  options: {
    at?: string;
    includeSignature?: boolean;
    includeProof?: boolean;
    includeTimestamp?: boolean;
    contentType?: string | null;
  } = {},
): SignedCallback {
  const timestamp = options.at ?? NOW_SECONDS;
  const digest = `sha256:${sha256Hex(bytes)}`;
  const headers: Record<string, string> = {};
  if (options.contentType !== null) headers['content-type'] = options.contentType ?? 'application/json';
  if (options.includeTimestamp !== false) headers['x-teekirol-timestamp'] = timestamp;
  if (options.includeSignature !== false) {
    headers['x-teekirol-signature'] = `sha256=${createHmac('sha256', RELAY_SECRET)
      .update(`${timestamp}.`, 'utf8')
      .update(bytes)
      .digest('hex')}`;
  }
  if (options.includeProof !== false) {
    headers['x-teekirol-merchant-proof'] = `sha256=${createHmac('sha256', MERCHANT_SECRET)
      .update(`${timestamp}.${ACCOUNT_REF}.${digest}`, 'utf8')
      .digest('hex')}`;
  }
  return { headers, bytes };
}

/** The narrow callback body, serialised once and then signed exactly as serialised. */
function payloadBytes(overrides: Record<string, unknown> = {}): Buffer {
  return Buffer.from(
    JSON.stringify({
      eventId: 'evt.raw-body.1',
      accountRef: ACCOUNT_REF,
      merchantPrincipalRef: PRINCIPAL_REF,
      replyHandle: 'a'.repeat(48),
      threadRef: 'thread.raw-body.1',
      receivedAt: NOW,
      fromDisplayName: 'Harbour Lane Studio',
      body: 'Yes',
      ...overrides,
    }),
    'utf8',
  );
}

/** A serialised payload of exactly `target` bytes, with its display text padded to fit. */
function payloadOfBytes(target: number): Buffer {
  const empty = Buffer.from(
    JSON.stringify({
      eventId: 'evt.raw-body.1',
      accountRef: ACCOUNT_REF,
      merchantPrincipalRef: PRINCIPAL_REF,
      replyHandle: 'a'.repeat(48),
      threadRef: 'thread.raw-body.1',
      receivedAt: NOW,
      fromDisplayName: 'Harbour Lane Studio',
      body: '',
    }),
    'utf8',
  ).length;
  const padding = target - empty;
  assert.ok(padding > 0, `a ${target}-byte payload cannot be built from this base`);
  const body = 'y'.repeat(padding);
  assert.ok(body.length <= MAX_BODY_CHARS, `the padding must stay inside the schema limit`);
  const bytes = payloadBytes({ body });
  assert.equal(bytes.length, target);
  return bytes;
}

/** Bytes that are not UTF-8: an opening brace and two stray continuation bytes. */
function nonUtf8Bytes(): Buffer {
  return Buffer.from([0x7b, 0xff, 0xfe, 0x7d]);
}

/** A valid JSON document behind a byte-order mark, which strict decoding keeps. */
function bomJsonBytes(): Buffer {
  return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), payloadBytes()]);
}

/**
 * The verifier behind the real controller, stopping where intake would start.
 *
 * The handler records what it was handed, so the tests can check the exact bytes the verifier
 * would have authenticated rather than inferring them from the response.
 */
function verifierHandler(received: MerchantCallbackRequest[]): MerchantCallbackHandler {
  return {
    async receive(request) {
      received.push(request);
      const verified = verifyMerchantCallback(CONFIG, request, NOW);
      if (verified.kind === 'rejected') {
        return {
          kind: 'rejected',
          status: verified.status,
          code: verified.code,
          detail: verified.detail,
        };
      }
      return {
        kind: 'handled',
        outcome: {
          status: 'accepted',
          detail: `${verified.payloadDigest} ${verified.payload.threadRef}`,
        },
      };
    },
  };
}

/** An ordinary POST route, to show the default JSON handling is still in charge elsewhere. */
@Controller()
class OrdinaryJsonController {
  @Post('ordinary/echo')
  @HttpCode(200)
  echo(@Body() body: unknown): { body: unknown } {
    return { body };
  }
}

async function startApi(options: { maxBytes?: number } = {}): Promise<Api> {
  const received: MerchantCallbackRequest[] = [];
  const handler = verifierHandler(received);

  @Module({
    controllers: [MerchantCallbackController, OrdinaryJsonController],
    providers: [{ provide: COORDINATION_CALLBACK_HANDLER, useValue: handler }],
  })
  class MerchantCallbackRawBodyTestModule {}

  // The same two decisions `main.ts` makes: `rawBody` on the application, and the route's own
  // reader registered before `listen`, so it runs ahead of the parsers Nest installs in `init`.
  const app = await NestFactory.create(MerchantCallbackRawBodyTestModule, {
    rawBody: true,
    logger: false,
  });
  app.use(createMerchantCallbackRawBodyMiddleware({ maxBytes: options.maxBytes ?? MAX_BYTES }));
  await app.listen(0, '127.0.0.1');
  return { app, url: await app.getUrl(), received };
}

async function withApi(
  run: (api: Api) => Promise<void>,
  options: { maxBytes?: number } = {},
): Promise<void> {
  const api = await startApi(options);
  try {
    await run(api);
  } finally {
    await api.app.close();
  }
}

interface Reply {
  readonly status: number;
  readonly body: Record<string, unknown> | null;
}

async function post(
  api: Api,
  signed: SignedCallback,
  headers: Record<string, string> = {},
): Promise<Reply> {
  const response = await fetch(`${api.url}${MERCHANT_CALLBACK_PATH}`, {
    method: 'POST',
    headers: { ...signed.headers, ...headers },
    body: Buffer.from(signed.bytes),
    redirect: 'manual',
  });
  const text = await response.text();
  let body: Record<string, unknown> | null = null;
  try {
    body = text === '' ? null : (JSON.parse(text) as Record<string, unknown>);
  } catch {
    body = { raw: text };
  }
  return { status: response.status, body };
}

function lastRawBody(api: Api): Buffer {
  const last = api.received.at(-1);
  assert.ok(last !== undefined, 'the verifier was handed no request');
  assert.ok(last.rawBody !== undefined, 'the request reached the verifier with no bytes');
  return Buffer.from(last.rawBody);
}

test('a callback without a JSON content type still reaches the verifier, body and headers', async () => {
  await withApi(async (api) => {
    const bytes = payloadBytes();

    const accepted = await post(api, signedCallback(bytes, { contentType: null }));
    assert.equal(accepted.status, 202);
    assert.equal(accepted.body?.status, 'accepted');
    assert.equal(accepted.body?.detail, `sha256:${sha256Hex(bytes)} thread.raw-body.1`);
    // The bytes the verifier authenticated are the bytes that were posted, not a re-encoding.
    assert.deepEqual(lastRawBody(api), bytes);

    assert.equal(api.received.at(-1)?.headers?.['content-type'], undefined);

    const noTimestamp = await post(
      api,
      signedCallback(bytes, { contentType: null, includeTimestamp: false }),
    );
    assert.equal(noTimestamp.status, 401);
    assert.equal(noTimestamp.body?.code, 'timestamp_invalid');

    const noProof = await post(
      api,
      signedCallback(bytes, { contentType: null, includeProof: false }),
    );
    assert.equal(noProof.status, 401);
    assert.equal(noProof.body?.code, 'merchant_proof_missing');

    const stale = await post(
      api,
      signedCallback(bytes, { contentType: null, at: String(Number(NOW_SECONDS) - 3600) }),
    );
    assert.equal(stale.status, 401);
    assert.equal(stale.body?.code, 'timestamp_stale');

    // The body was read either way: these are answered for the header, never for the body.
    assert.equal(api.received.length, 4);
  });
});

test('signed bytes that are not UTF-8 are authenticated, then refused for their encoding', async () => {
  await withApi(async (api) => {
    const bytes = nonUtf8Bytes();
    const refused = await post(api, signedCallback(bytes, { contentType: null }));
    assert.equal(refused.status, 400);
    // Not `signature_mismatch`: the signature matched the bytes exactly, so a reader that
    // decoded and re-encoded them would have answered differently.
    assert.equal(refused.body?.code, 'payload_not_utf8');
    assert.deepEqual(lastRawBody(api), bytes);
  });
});

test('signed bytes with a byte-order mark keep it, and are refused as JSON', async () => {
  await withApi(async (api) => {
    const bytes = bomJsonBytes();
    const refused = await post(api, signedCallback(bytes));
    assert.equal(refused.status, 400);
    assert.equal(refused.body?.code, 'payload_not_json');
    assert.deepEqual(lastRawBody(api), bytes);
  });
});

test('signed bytes that are not JSON are refused for their format, not by the parser', async () => {
  await withApi(async (api) => {
    const bytes = Buffer.from('this is not json', 'utf8');
    // Both with and without the content type the parser would claim: the reader is the one
    // that decides, so the answer is the verifier's code either way.
    for (const contentType of [null, 'application/json']) {
      const refused = await post(api, signedCallback(bytes, { contentType }));
      assert.equal(refused.status, 400, `content type ${String(contentType)}`);
      assert.equal(refused.body?.code, 'payload_not_json', `content type ${String(contentType)}`);
      assert.deepEqual(lastRawBody(api), bytes);
    }
  });
});

test('a body at the limit is read whole, and one byte over is refused without buffering', async () => {
  await withApi(async (api) => {
    const atLimit = payloadOfBytes(MAX_BYTES);
    const accepted = await post(api, signedCallback(atLimit, { contentType: null }));
    assert.equal(accepted.status, 202);
    assert.deepEqual(lastRawBody(api), atLimit);

    const before = api.received.length;
    const overLimit = Buffer.concat([atLimit, Buffer.from(' ', 'utf8')]);
    const refused = await post(api, signedCallback(overLimit, { contentType: null }));
    assert.equal(refused.status, 413);
    assert.equal(refused.body?.code, 'payload_too_large');
    assert.equal(refused.body?.detail, `the callback exceeds ${MAX_BYTES} bytes`);
    // Refused at the transport: the verifier was never handed the oversized body.
    assert.equal(api.received.length, before);
  });
});

test('a body far over the limit is refused promptly and leaves the route usable', async () => {
  await withApi(async (api) => {
    const huge = payloadBytes({ body: 'y'.repeat(1_000_000) });
    assert.ok(huge.length > MAX_BYTES * 100);
    const refused = await post(api, signedCallback(huge, { contentType: null }));
    assert.equal(refused.status, 413);
    assert.equal(refused.body?.code, 'payload_too_large');
    assert.equal(api.received.length, 0);

    const accepted = await post(api, signedCallback(payloadBytes(), { contentType: null }));
    assert.equal(accepted.status, 202);
    assert.equal(api.received.length, 1);
  });
});

test('a compressed callback is refused rather than inflated', async () => {
  await withApi(async (api) => {
    const gzipped = gzipSync(payloadBytes());
    const signed = signedCallback(gzipped, { contentType: null });
    const refused = await post(api, signed, { 'content-encoding': 'gzip' });
    assert.equal(refused.status, 400);
    assert.equal(refused.body?.code, 'payload_encoding_unsupported');
    // No decompressed body was ever authenticated, and the bytes were not echoed.
    assert.equal(api.received.length, 0);
    assert.equal(JSON.stringify(refused.body).includes('gzip'), false);
  });
});

test('a callback whose transport dies is answered without ending the process', async () => {
  await withApi(async (api) => {
    const port = Number(new URL(api.url).port);
    const partial = Buffer.from('{"eventId":"evt.raw-body.half', 'utf8');

    const received = await new Promise<string>((resolve) => {
      let text = '';
      const socket = connect({ host: '127.0.0.1', port }, () => {
        socket.write(
          `POST ${MERCHANT_CALLBACK_PATH} HTTP/1.1\r\n` +
            `host: 127.0.0.1:${port}\r\n` +
            'content-type: application/json\r\n' +
            `content-length: ${MAX_BYTES}\r\n` +
            '\r\n',
        );
        socket.write(partial);
        // Half a body and then the write side closes: the reader must not wait for bytes that
        // will never arrive, and must not answer with what it did receive.
        socket.end();
      });
      socket.on('data', (chunk: Buffer) => {
        text += chunk.toString('latin1');
      });
      socket.on('error', () => resolve(text));
      socket.on('close', () => resolve(text));
    });

    assert.equal(received.includes(partial.toString('latin1')), false);

    // The listener is still answering callbacks, with the protocol's own code.
    const accepted = await post(api, signedCallback(payloadBytes(), { contentType: null }));
    assert.equal(accepted.status, 202);
  });
});

test('ordinary POST routes keep the default JSON parser', async () => {
  await withApi(async (api) => {
    const parsed = await fetch(`${api.url}/ordinary/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    });
    assert.equal(parsed.status, 200);
    assert.deepEqual(await parsed.json(), { body: { hello: 'world' } });

    // The parser still refuses malformed JSON on a normal route, as it always did.
    const malformed = await fetch(`${api.url}/ordinary/echo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"hello":',
    });
    assert.equal(malformed.status, 400);

    // The reader is scoped to POST on the callback path: another method there is the 404 it
    // always was, not a callback answer.
    const notPost = await fetch(`${api.url}${MERCHANT_CALLBACK_PATH}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: '{"eventId":"evt.raw-body.put"}',
    });
    assert.equal(notPost.status, 404);
    assert.equal(api.received.length, 0);
  });
});
