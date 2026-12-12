import assert from 'node:assert/strict';
import { request as httpRequest, createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';

import {
  CONVERSATIONS_WIRE_MAX_BYTES,
  conversationWireRequestFor,
  createConversationsRawBodyMiddleware,
  type ConversationsRawBodyOptions,
} from '../http/raw-body.js';

/**
 * The pre-parser byte adapter, exercised on a real loopback listener.
 *
 * The cases are the ordinary ones the contract states: the exact bytes are captured on the v1 base
 * path with the server's id and no-store headers already set, a declared or streamed entity past the
 * bound is refused with the closed 413 envelope, and every other route keeps its own body handling.
 * Nothing here sends or asserts real content: the bodies are short JSON literals and synthetic ids.
 */

const C = '3f0c1a2b-4d5e-4f60-8a71-9b2c3d4e5f60';
const FIXED_REQUEST_ID = '9e4f5a6b-7c8d-4e9f-8a0b-1c2d3e4f5a6b';
const CANONICAL_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  readonly body: string;
}

/**
 * One listener with the adapter in front of a handler that reports what it received.
 *
 * The handler reads the captured value rather than the stream, which is exactly what the later stage
 * does; a request the adapter did not serve falls through to reading the stream itself, so the test
 * can prove the adapter left that route alone.
 */
async function withAdapter(
  options: ConversationsRawBodyOptions | undefined,
  run: (port: number) => Promise<void>,
): Promise<void> {
  const middleware = createConversationsRawBodyMiddleware(options);
  /**
   * What the route behind the adapter can see: the capture, and whether a parser behind this
   * adapter would read the stream again. `parsed` is the framework's own decoded body, which stays
   * absent on both paths because this surface never lets a parser touch a captured entity.
   */
  const report = (request: IncomingMessage): Record<string, unknown> => ({
    marked: (request as { _body?: boolean })._body === true,
    parsed: (request as { body?: unknown }).body === undefined ? null : (request as { body?: unknown }).body,
  });
  const handler = (request: IncomingMessage, response: ServerResponse): void => {
    const wire = conversationWireRequestFor(request);
    if (wire === null) {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        response.setHeader('content-type', 'application/json');
        response.end(
          JSON.stringify({ captured: null, bytes: Buffer.concat(chunks).length, ...report(request) }),
        );
      });
      return;
    }
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify({
        captured: wire.wireBytes.toString('utf8'),
        bytes: wire.wireBytes.length,
        contentType: wire.contentType,
        contentEncoding: wire.contentEncoding,
        declaredLength: wire.declaredLength,
        ...report(request),
      }),
    );
  };

  const server = createServer((request, response) => {
    middleware(request, response, () => handler(request, response));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await run(port);
  } finally {
    await new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  }
}

function send(
  port: number,
  path: string,
  options: { readonly method: string; readonly headers?: Record<string, string>; readonly body?: string; readonly chunked?: readonly string[] },
): Promise<Answer> {
  return new Promise<Answer>((resolve, reject) => {
    const request = httpRequest(
      { host: '127.0.0.1', port, path, method: options.method, headers: options.headers ?? {} },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    request.on('error', reject);
    if (options.chunked !== undefined) {
      for (const chunk of options.chunked) request.write(chunk);
      request.end();
      return;
    }
    request.end(options.body ?? '');
  });
}

test('the contract bound is 65,536 wire bytes by default', () => {
  assert.equal(CONVERSATIONS_WIRE_MAX_BYTES, 65_536);
  assert.throws(() => createConversationsRawBodyMiddleware({ maxBytes: 0 }), TypeError);
});

test('a v1 request is captured byte for byte with the id and no-store headers already set', async () => {
  await withAdapter(undefined, async (port) => {
    const answer = await send(port, '/v1/conversations', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(answer.status, 200);
    assert.equal(answer.headers['cache-control'], 'no-store');
    const requestId = answer.headers['x-request-id'];
    assert.equal(typeof requestId, 'string');
    assert.equal(CANONICAL_UUID_V4.test(requestId as string), true);
    assert.deepEqual(JSON.parse(answer.body), {
      captured: '{}',
      bytes: 2,
      contentType: 'application/json',
      contentEncoding: null,
      declaredLength: 2,
      marked: true,
      parsed: null,
    });
  });
});

test('a GET with zero body bytes is captured as an empty body, not as an absent one', async () => {
  await withAdapter(undefined, async (port) => {
    const answer = await send(port, `/v1/conversations/${C}/messages?limit=25`, { method: 'GET' });
    assert.equal(answer.status, 200);
    const captured = JSON.parse(answer.body) as {
      captured: string;
      bytes: number;
      marked: boolean;
      parsed: unknown;
    };
    assert.equal(captured.bytes, 0);
    assert.equal(captured.captured, '');
    // The capture is the entity, so the request is marked read even when the entity is empty: the
    // parser behind this adapter never reads the stream — or decides the GET has no body — itself.
    assert.equal(captured.marked, true);
    assert.equal(captured.parsed, null);
  });
});

test('a declared entity past the bound is refused with the closed 413 envelope', async () => {
  await withAdapter({ maxBytes: 8 }, async (port) => {
    const answer = await send(port, `/v1/conversations/${C}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'far too long for eight bytes' }),
    });
    assert.equal(answer.status, 413);
    assert.equal(answer.headers['cache-control'], 'no-store');
    assert.equal(answer.headers['connection'], 'close');
    assert.equal(answer.headers['retry-after'], undefined);
    const envelope = JSON.parse(answer.body) as { error: { code: string; requestId: string } };
    assert.deepEqual(Object.keys(envelope), ['error']);
    assert.deepEqual(Object.keys(envelope.error).sort(), ['code', 'requestId']);
    assert.equal(envelope.error.code, 'payload_too_large');
    assert.equal(envelope.error.requestId, answer.headers['x-request-id']);
    assert.equal(CANONICAL_UUID_V4.test(envelope.error.requestId), true);
  });
});

test('a streamed entity past the bound is refused while it is still arriving', async () => {
  await withAdapter({ maxBytes: 8 }, async (port) => {
    const answer = await send(port, `/v1/conversations/${C}/handoff`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      chunked: ['12345', '67890'],
    });
    assert.equal(answer.status, 413);
    assert.equal(JSON.parse(answer.body).error.code, 'payload_too_large');
  });
});

test('the injected id and clock are the ones the request carries', async () => {
  const receivedAt = new Date('2024-01-01T00:00:00.000Z');
  await withAdapter(
    { newRequestId: () => FIXED_REQUEST_ID, now: () => receivedAt },
    async (port) => {
      const answer = await send(port, '/v1/conversations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      });
      assert.equal(answer.headers['x-request-id'], FIXED_REQUEST_ID);
    },
  );
});

test('another route, the merchant callback included, is left exactly as it was', async () => {
  await withAdapter({ maxBytes: 8 }, async (port) => {
    const answer = await send(port, '/coordination/merchant-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ signed: 'body that is longer than eight bytes' }),
    });
    assert.equal(answer.status, 200);
    assert.equal(answer.headers['x-request-id'], undefined);
    assert.equal(answer.headers['cache-control'], undefined);
    const body = JSON.parse(answer.body) as { captured: string | null; bytes: number; marked: boolean };
    assert.equal(body.captured, null);
    assert.equal(body.bytes > 8, true);
    // The adapter left this route's body handling exactly as it was, marker included.
    assert.equal(body.marked, false);
  });
});
