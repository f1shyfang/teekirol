import 'reflect-metadata';

import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpException } from '@nestjs/common';

import {
  FIXTURE_INBOUND_BOOKING_CHANGE,
  createFixtureAdapter,
  type EmailInboundHandler,
  type EmailInboundResult,
} from '@teekirol/integrations/channels/email';

import { EmailCallbackController, type EmailCallbackResponse } from './email-callback.controller.js';
import { toCallbackRequest } from './email-callback.request.js';

/**
 * The callback route: authentication, status codes and the handler contract.
 *
 * The last two tests wire the real email adapter from `@teekirol/integrations/channels/email`
 * behind the route, which is the composition the integration owner repeats with a configured
 * provider.
 */

class StubHandler implements EmailInboundHandler {
  constructor(private readonly outcome: EmailInboundResult | Error) {}

  async receive(): Promise<EmailInboundResult> {
    if (this.outcome instanceof Error) throw this.outcome;
    return this.outcome;
  }
}

const RECEIVED_AT = '2026-03-04T02:15:00.000Z';

async function expectHttpError(promise: Promise<unknown>): Promise<HttpException> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof HttpException) return error;
    throw error;
  }
  return assert.fail('expected the route to reject the callback');
}

function responseBody(exception: HttpException): Record<string, unknown> {
  const body = exception.getResponse();
  assert.equal(typeof body, 'object');
  return body as Record<string, unknown>;
}

/** The delivery fields an acknowledged callback carries; a refusal carries a code only. */
function delivered(response: EmailCallbackResponse): {
  status: 'accepted' | 'duplicate';
  messageId: string;
  deliveryKey: string;
} {
  if (response.status === 'refused') return assert.fail('the callback was refused, not acknowledged');
  return response;
}

test('an accepted callback is acknowledged with 202 and its deduplication key', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE);
  const controller = new EmailCallbackController(bundle.adapter);

  const response = delivered(await controller.receive(callback));

  assert.equal(response.status, 'accepted');
  assert.match(response.messageId, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(response.deliveryKey, /^email:priya@example\.test:/);
});

test('a duplicate delivery is acknowledged so the provider stops retrying', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE);
  const controller = new EmailCallbackController(bundle.adapter);

  const first = delivered(await controller.receive(callback));
  const second = delivered(await controller.receive(callback));

  assert.equal(first.status, 'accepted');
  assert.equal(second.status, 'duplicate');
  assert.equal(second.messageId, first.messageId);
  assert.equal(second.deliveryKey, first.deliveryKey);
});

test('an unauthenticated callback is refused with 401 and claims no delivery', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE, {
    omitSignature: true,
  });
  const controller = new EmailCallbackController(bundle.adapter);

  const exception = await expectHttpError(controller.receive(callback));

  assert.equal(exception.getStatus(), 401);
  assert.equal(responseBody(exception).code, 'signature_missing');
  assert.equal(bundle.deliveryRepository.size, 0);
});

test('an authenticated but unusable callback is refused with 400', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback({
    ...FIXTURE_INBOUND_BOOKING_CHANGE,
    recipient: 'hello@not-configured.example.test',
  });
  const controller = new EmailCallbackController(bundle.adapter);

  const exception = await expectHttpError(controller.receive(callback));

  assert.equal(exception.getStatus(), 400);
  assert.equal(responseBody(exception).code, 'unknown_mailbox');
});

test('a callback without a captured raw body is refused instead of verified against a re-encoded body', async () => {
  const controller = new EmailCallbackController(new StubHandler({
    kind: 'invalid',
    code: 'malformed_body',
    detail: 'should not be reached',
  }));
  const request = { headers: { 'x-teekirol-signature': 'sha256=abc' }, body: { hello: 'world' } };

  const exception = await expectHttpError(controller.receive(request));

  assert.equal(exception.getStatus(), 400);
  assert.equal(responseBody(exception).code, 'raw_body_unavailable');
});

test('a scoped refusal is acknowledged with its safe reason code and nothing else', async () => {
  const controller = new EmailCallbackController(
    new StubHandler({ kind: 'guard_refused', code: 'pii_email', decisionId: 'guard-decision-internal' }),
  );

  const response = await controller.receive({ headers: {}, rawBody: '{}' });

  assert.equal(response.status, 'refused');
  assert.equal(response.code, 'pii_email');
  assert.equal(JSON.stringify(response).includes('guard-decision-internal'), false);
});

test('an unavailable guard asks the provider to retry instead of acknowledging', async () => {
  const controller = new EmailCallbackController(new StubHandler({ kind: 'guard_unavailable' }));

  const exception = await expectHttpError(controller.receive({ headers: {}, rawBody: '{}' }));

  assert.equal(exception.getStatus(), 503);
  assert.deepEqual(responseBody(exception), { code: 'handler_unavailable' });
});

test('a handler failure is retryable and its exception text is never returned', async () => {
  const controller = new EmailCallbackController(
    new StubHandler(new Error('priya@example.test body: "move my booking to Friday"')),
  );

  const exception = await expectHttpError(
    controller.receive({ headers: {}, rawBody: '{}' }),
  );

  assert.equal(exception.getStatus(), 503);
  assert.deepEqual(responseBody(exception), { code: 'handler_unavailable' });
  assert.equal(JSON.stringify(exception.getResponse()).includes('priya'), false);
});

test('unsigned bytes are decoded before the adapter authenticates them', () => {
  const resolution = toCallbackRequest(
    { headers: {}, rawBody: new Uint8Array([123, 125]) },
    RECEIVED_AT,
  );

  assert.equal(resolution.kind, 'usable');
  if (resolution.kind !== 'usable') return;
  assert.equal(resolution.request.rawBody, '{}');
  assert.equal(resolution.request.receivedAt, RECEIVED_AT);
});

test('a request with no headers is refused', () => {
  const resolution = toCallbackRequest({ rawBody: '{}' }, RECEIVED_AT);

  assert.equal(resolution.kind, 'unusable');
  if (resolution.kind !== 'unusable') return;
  assert.equal(resolution.code, 'headers_unavailable');
});
