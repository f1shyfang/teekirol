import 'reflect-metadata';

import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpException } from '@nestjs/common';

import {
  FIXTURE_INBOUND_BOOKING_CHANGE,
  createFixtureAdapter,
  type EmailCallbackRequest,
  type EmailInboundHandler,
  type EmailInboundResult,
} from '@teekirol/integrations/channels/email';

import { readCallbackBody } from '../callback-host.js';
import { hostCallbackRequest } from '../test/support/fixture-callback-host.js';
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

/**
 * The fixture provider signs the exact bytes, and the host bounds them; the route only ever sees
 * the read the host recorded, exactly as the composed callback host produces it.
 */
function hosted(callback: EmailCallbackRequest) {
  return hostCallbackRequest(
    { headers: callback.headers, receivedAt: callback.receivedAt },
    callback.rawBody,
  );
}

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

  const response = delivered(await controller.receive(await hosted(callback)));

  assert.equal(response.status, 'accepted');
  assert.match(response.messageId, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.match(response.deliveryKey, /^email:priya@example\.test:/);
});

test('a duplicate delivery is acknowledged so the provider stops retrying', async () => {
  const bundle = createFixtureAdapter();
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE);
  const controller = new EmailCallbackController(bundle.adapter);

  const first = delivered(await controller.receive(await hosted(callback)));
  const second = delivered(await controller.receive(await hosted(callback)));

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

  const exception = await expectHttpError(controller.receive(await hosted(callback)));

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

  const exception = await expectHttpError(controller.receive(await hosted(callback)));

  assert.equal(exception.getStatus(), 400);
  assert.equal(responseBody(exception).code, 'unknown_mailbox');
});

test('a callback the bounded host never read fails closed instead of using a parsed body', async () => {
  const controller = new EmailCallbackController(new StubHandler({
    kind: 'invalid',
    code: 'malformed_body',
    detail: 'should not be reached',
  }));
  // Exactly what a bootstrap with the global parser enabled would hand the route: a parsed
  // document and no bounded read. Re-encoding it would sign different bytes.
  const request = { headers: { 'x-teekirol-signature': 'sha256=abc' }, body: { hello: 'world' } };

  const exception = await expectHttpError(controller.receive(request));

  assert.equal(exception.getStatus(), 503);
  assert.equal(responseBody(exception).code, 'callback_reader_unavailable');
});

test('a scoped refusal is acknowledged with its safe reason code and nothing else', async () => {
  const controller = new EmailCallbackController(
    new StubHandler({ kind: 'guard_refused', code: 'pii_email', decisionId: 'guard-decision-internal' }),
  );

  const response = await controller.receive(await hostCallbackRequest({ headers: {} }, '{}'));

  assert.equal(response.status, 'refused');
  assert.equal(response.code, 'pii_email');
  assert.equal(JSON.stringify(response).includes('guard-decision-internal'), false);
});

test('an unavailable guard asks the provider to retry instead of acknowledging', async () => {
  const controller = new EmailCallbackController(new StubHandler({ kind: 'guard_unavailable' }));

  const exception = await expectHttpError(
    controller.receive(await hostCallbackRequest({ headers: {} }, '{}')),
  );

  assert.equal(exception.getStatus(), 503);
  assert.deepEqual(responseBody(exception), { code: 'handler_unavailable' });
});

test('an admitted message no consumer holds is retried, not acknowledged with an id', async () => {
  // The real adapter, composed without a durable consumer: the message is admitted and the
  // delivery recorded, but no intake is completed, so the route must not claim it.
  const bundle = createFixtureAdapter({ withoutConsumer: true });
  const callback = await bundle.provider.createCallback(FIXTURE_INBOUND_BOOKING_CHANGE);
  const controller = new EmailCallbackController(bundle.adapter);

  const exception = await expectHttpError(controller.receive(await hosted(callback)));

  assert.equal(exception.getStatus(), 503);
  assert.deepEqual(responseBody(exception), { code: 'handler_unavailable' });
  // The delivery was claimed, so the provider's retry resumes the same checkpoint rather than
  // creating a second delivery.
  assert.equal(bundle.deliveryRepository.size, 1);
});

test('a handler failure is retryable and its exception text is never returned', async () => {
  const controller = new EmailCallbackController(
    new StubHandler(new Error('priya@example.test body: "move my booking to Friday"')),
  );

  const exception = await expectHttpError(
    controller.receive(await hostCallbackRequest({ headers: {} }, '{}')),
  );

  assert.equal(exception.getStatus(), 503);
  assert.deepEqual(responseBody(exception), { code: 'handler_unavailable' });
  assert.equal(JSON.stringify(exception.getResponse()).includes('priya'), false);
});

test('the bounded read is the exact bytes the adapter authenticates', async () => {
  const request = await hostCallbackRequest({ headers: { 'content-type': 'application/json' } }, '{"a":1}');
  const read = readCallbackBody(request);
  assert.equal(read.kind, 'verified');
  if (read.kind !== 'verified') return;
  assert.equal(read.text, '{"a":1}');
  assert.equal(read.byteLength, 7);

  const resolution = toCallbackRequest(request, RECEIVED_AT);
  assert.equal(resolution.kind, 'usable');
  if (resolution.kind !== 'usable') return;
  assert.equal(resolution.request.rawBody, '{"a":1}');
  assert.equal(resolution.request.receivedAt, RECEIVED_AT);
});

test('a request with no headers is refused', async () => {
  const resolution = toCallbackRequest(await hostCallbackRequest({}, '{}'), RECEIVED_AT);

  assert.equal(resolution.kind, 'unusable');
  if (resolution.kind !== 'unusable') return;
  assert.equal(resolution.code, 'headers_unavailable');
});
