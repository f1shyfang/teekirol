import 'reflect-metadata';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { BadRequestException, ForbiddenException, HttpException, UnauthorizedException } from '@nestjs/common';
import {
  GuardDecisionService,
  createChannelContentGuard,
  createInMemoryGuardStore,
} from '@teekirol/guardrails';

import {
  createInMemoryDeliveryRepository,
  createNumberRegistry,
  createWhatsAppInboundService,
  signCallbackBody,
  type ChannelAddress,
  type InboundIntakeConsumer,
  type InboundMessage,
  type InMemoryDeliveryRepository,
  type OutboundMessage,
  type WhatsAppBusinessNumber,
  type WhatsAppInboundService,
  type WhatsAppReplyService,
  type CaseContinuityPort,
} from '../channel-package.js';
import { hostCallbackRequest } from '../../test/support/fixture-callback-host.js';
import { readWhatsAppConfig, selectTransport } from '../config.js';
import { WHATSAPP_INBOUND_SERVICE, WHATSAPP_REPLY_SERVICE } from '../tokens.js';
import { WhatsAppChannelModule, type WhatsAppChannelModuleOptions } from '../whatsapp-channel.module.js';
import { WhatsAppInboundGateway } from '../whatsapp-gateways.js';
import { WhatsAppWebhookController, type WhatsAppHttpRequest } from '../whatsapp-webhook.controller.js';

const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
const CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const APP_SECRET = 'fixture-app-secret';
const VERIFY_TOKEN = 'fixture-verify-token';
const RECEIVED_AT = '2026-03-04T02:21:00.000Z';
const MESSAGE_EPOCH_SECONDS = '1772590500';
const PROVIDER_MESSAGE_ID = 'wamid.HBgLNjE0MTIzNDU2Nzg5FQIAEhggABCDEF0123456789';

const BUSINESS: WhatsAppBusinessNumber = {
  phoneNumberId: '109876543210987',
  companyId: COMPANY_ID,
  displayPhoneNumber: '+61412345678',
};
const CUSTOMER: ChannelAddress = { channel: 'whatsapp', address: '+61412345679' };

const REPLY: OutboundMessage = {
  contractVersion: '1.0',
  messageId: '44444444-0000-4000-8000-000000000001',
  companyId: COMPANY_ID,
  caseId: CASE_ID,
  to: CUSTOMER,
  createdAt: RECEIVED_AT,
  status: 'queued',
  content: { kind: 'text', text: 'Your booking is moved to Friday 6 March at 10:00. Reference BK-88213.' },
  resolutionClaim: {
    kind: 'action_confirmed',
    operationId: 'ffffffff-0000-4000-8000-000000000001',
    externalReference: 'BK-88213',
  },
};

const CONVERSATION = { business: BUSINESS, customer: CUSTOMER, lastInboundAt: RECEIVED_AT };

/**
 * The channel guard the fixture exercises.
 *
 * It is the real decision service over an explicitly scoped local store, so the callback path
 * runs the same limits, detectors and checkpoint code the pilot uses. A service with no guard
 * fails closed, which is why every accepted-callback fixture supplies one.
 */
function fixtureGuard(): ReturnType<typeof createChannelContentGuard> {
  const store = createInMemoryGuardStore();
  const service = new GuardDecisionService({
    store: store.unitOfWork,
    clock: { now: () => RECEIVED_AT },
    ids: { next: () => randomUUID() },
  });
  return createChannelContentGuard({
    service,
    clock: { now: () => RECEIVED_AT },
    key: { keyVersion: 'fixture.v1', secret: 'fixture-only-channel-guard-fingerprint-key' },
  });
}

/**
 * The durable consumer the callback path hands each admitted message to.
 *
 * It behaves like the case store's inbound boundary in the one way that matters: the item is keyed
 * by its stable message identity, so a repeat is answered `already_committed` and stores nothing
 * twice. Without a consumer the channel completes no intake, which is also worth exercising — but
 * a composed route supplies one.
 */
function fixtureConsumer(): InboundIntakeConsumer & { messages(): readonly InboundMessage[] } {
  const stored = new Map<string, InboundMessage>();
  return {
    messages: () => [...stored.values()],
    async commitInbound(message) {
      if (stored.has(message.messageId)) return { kind: 'already_committed' };
      stored.set(message.messageId, message);
      return { kind: 'committed' };
    },
  };
}

function callbackBody(): Record<string, unknown> {
  return {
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
                display_phone_number: '61412345678',
                phone_number_id: BUSINESS.phoneNumberId,
              },
              messages: [
                {
                  from: '61412345679',
                  id: PROVIDER_MESSAGE_ID,
                  timestamp: MESSAGE_EPOCH_SECONDS,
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
}

interface RequestOptions {
  readonly rawBody?: string;
  readonly signature?: string;
  readonly method?: string;
  readonly query?: Record<string, string | undefined>;
  /** Skip the bounded read, to prove the route fails closed without the callback host. */
  readonly unbounded?: boolean;
}

/** The request object Nest hands the controller, without an HTTP server in the way. */
async function webhookRequest(
  payload: unknown,
  options: RequestOptions = {},
): Promise<WhatsAppHttpRequest> {
  const rawBody = options.rawBody ?? JSON.stringify(payload);
  const request = {
    method: options.method ?? 'POST',
    headers: {
      'content-type': 'application/json',
      'x-hub-signature-256': options.signature ?? signCallbackBody(rawBody, APP_SECRET),
    },
    query: options.query ?? {},
    body: payload,
  };
  if (options.unbounded === true) return request;
  // The composed callback host bounds the original bytes before any parser; the route only
  // accepts that read. The fixture host runs the deployed middleware over the signed bytes.
  return hostCallbackRequest(request, rawBody);
}

interface InboundHarness {
  readonly controller: WhatsAppWebhookController;
  readonly deliveries: InMemoryDeliveryRepository;
  readonly service: WhatsAppInboundService;
  readonly consumer: InboundIntakeConsumer & { messages(): readonly InboundMessage[] };
}

function createInboundHarness(
  options: {
    readonly appSecret?: string;
    readonly continuity?: CaseContinuityPort;
    /** Compose the channel with no durable consumer, so no intake can complete. */
    readonly withoutConsumer?: boolean;
  } = {},
): InboundHarness {
  const deliveries = createInMemoryDeliveryRepository();
  const consumer = fixtureConsumer();
  const service = createWhatsAppInboundService({
    numbers: createNumberRegistry([BUSINESS]),
    deliveries,
    ...(options.withoutConsumer === true ? {} : { consumer }),
    ...(options.continuity === undefined ? {} : { continuity: options.continuity }),
    appSecret: 'appSecret' in options ? options.appSecret : APP_SECRET,
    verifyToken: VERIFY_TOKEN,
    guard: fixtureGuard(),
  });
  const controller = new WhatsAppWebhookController(new WhatsAppInboundGateway(service), {
    now: () => RECEIVED_AT,
  });
  return { controller, deliveries, service, consumer };
}

function thrown(work: () => unknown): Error {
  try {
    work();
  } catch (error) {
    return error as Error;
  }
  return assert.fail('the call was expected to throw');
}

async function thrownAsync(work: () => Promise<unknown>): Promise<Error> {
  try {
    await work();
  } catch (error) {
    return error as Error;
  }
  return assert.fail('the call was expected to throw');
}

test('the subscription handshake answers the provider challenge', async () => {
  const { controller } = createInboundHarness();
  const request = await webhookRequest(
    {},
    {
      method: 'GET',
      rawBody: '',
      query: { 'hub.mode': 'subscribe', 'hub.verify_token': VERIFY_TOKEN, 'hub.challenge': '1158201444' },
    },
  );

  assert.equal(controller.verifySubscription(request), '1158201444');
});

test('the subscription handshake is refused with 403 for a wrong token', async () => {
  const { controller } = createInboundHarness();
  const request = await webhookRequest(
    {},
    {
      method: 'GET',
      rawBody: '',
      query: { 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': '1' },
    },
  );

  const error = thrown(() => controller.verifySubscription(request));
  assert.equal(error instanceof ForbiddenException, true);
  assert.equal((error as ForbiddenException).getStatus(), 403);
});

test('a signed callback is accepted and its delivery recorded once', async () => {
  const { controller, deliveries } = createInboundHarness();

  const response = await controller.receiveCallback(await webhookRequest(callbackBody()));

  assert.equal(response.status, 'processed');
  assert.equal(response.accepted, 1);
  assert.equal(response.duplicates, 0);
  assert.equal(response.rejected, 0);
  assert.equal(response.ignored, 0);
  assert.equal(response.acceptedMessageIds.length, 1);
  assert.match(response.acceptedMessageIds[0], /^[0-9a-f-]{36}$/);
  assert.equal(deliveries.records.length, 1);
  assert.equal(deliveries.records[0].deliveryId, PROVIDER_MESSAGE_ID);
});

test('an admitted item no consumer holds is retried, never answered with accepted ids', async () => {
  // Composed without a durable consumer: the item is admitted and its delivery recorded, but no
  // intake commitment exists, so acknowledging would publish an id the provider never resends.
  const { controller, deliveries } = createInboundHarness({ withoutConsumer: true });

  const error = await thrownAsync(async () => controller.receiveCallback(await webhookRequest(callbackBody())));

  assert.equal(error instanceof HttpException, true);
  assert.equal((error as HttpException).getStatus(), 503);
  const body = (error as HttpException).getResponse() as Record<string, unknown>;
  assert.equal(body.status, 'retry');
  assert.deepEqual(body.acceptedMessageIds, []);
  assert.equal(body.accepted, 0);
  // The delivery is claimed, so the provider's retry resumes this checkpoint instead of opening
  // a second delivery.
  assert.equal(deliveries.records.length, 1);
});

test('a callback the host did not bound is refused instead of being re-serialised', async () => {
  const { controller, deliveries } = createInboundHarness();
  const error = await thrownAsync(async () =>
    controller.receiveCallback(await webhookRequest(callbackBody(), { unbounded: true })),
  );
  assert.equal(error instanceof HttpException, true);
  assert.equal((error as HttpException).getStatus(), 503);
  assert.equal(deliveries.records.length, 0);
});

test('an infrastructure fault asks the provider to retry, and the retry finishes the delivery', async () => {
  let failing = true;
  const continuity: CaseContinuityPort = {
    async resolveInbound() {
      if (failing) throw new Error('the identity store is down');
      return { kind: 'new_request' };
    },
  };
  const { controller, deliveries } = createInboundHarness({ continuity });

  const error = await thrownAsync(async () => controller.receiveCallback(await webhookRequest(callbackBody())));

  // Mapped to the provider's retry answer, with no trace of the underlying failure.
  assert.equal(error instanceof HttpException, true);
  assert.equal((error as HttpException).getStatus(), 503);
  assert.deepEqual((error as HttpException).getResponse(), {
    status: 'retry',
    accepted: 0,
    duplicates: 0,
    rejected: 0,
    ignored: 0,
    acceptedMessageIds: [],
  });
  assert.equal(deliveries.records.length, 1);

  failing = false;
  const retried = await controller.receiveCallback(await webhookRequest(callbackBody()));
  assert.equal(retried.status, 'processed');
  assert.equal(retried.accepted, 1);
  assert.equal(retried.duplicates, 0);
  assert.equal(deliveries.records.length, 1);
});

test('an unsigned callback is refused with 401 and records nothing', async () => {
  const { controller, deliveries } = createInboundHarness();
  const error = await thrownAsync(async () => controller.receiveCallback(await webhookRequest(callbackBody(), { signature: '' })));

  assert.equal(error instanceof UnauthorizedException, true);
  assert.equal((error as UnauthorizedException).getStatus(), 401);
  assert.equal(deliveries.records.length, 0);
});

test('a callback signed with another secret is refused', async () => {
  const { controller } = createInboundHarness();
  const rawBody = JSON.stringify(callbackBody());
  const error = await thrownAsync(async () =>
    controller.receiveCallback(await webhookRequest(callbackBody(), { signature: signCallbackBody(rawBody, 'not-the-secret') })),
  );
  assert.equal(error instanceof UnauthorizedException, true);
});

test('a deployment with no app secret refuses every callback', async () => {
  const { controller, deliveries } = createInboundHarness({ appSecret: undefined });
  const error = await thrownAsync(async () => controller.receiveCallback(await webhookRequest(callbackBody())));
  assert.equal(error instanceof UnauthorizedException, true);
  assert.equal(deliveries.records.length, 0);
});

test('a provider retry is acknowledged without a second case event', async () => {
  const { controller, deliveries, consumer } = createInboundHarness();

  const first = await controller.receiveCallback(await webhookRequest(callbackBody()));
  const retry = await controller.receiveCallback(await webhookRequest(callbackBody()));

  assert.equal(first.accepted, 1);
  assert.equal(retry.accepted, 0);
  assert.equal(retry.duplicates, 1);
  assert.equal(deliveries.records.length, 1);
  // The item the first callback acknowledged is downstream, once, under the identity the delivery
  // ledger recorded — a duplicate says "already delivered", not "this message was dropped".
  assert.deepEqual(
    consumer.messages().map((message) => message.messageId),
    [deliveries.records[0]?.messageId],
  );
});

test('a body that is not JSON is refused with 400', async () => {
  const { controller, deliveries } = createInboundHarness();
  const rawBody = '{"object": "whatsapp_business_account",';
  const error = await thrownAsync(async () =>
    controller.receiveCallback(await webhookRequest(null, { rawBody })),
  );

  assert.equal(error instanceof BadRequestException, true);
  assert.equal((error as BadRequestException).getStatus(), 400);
  assert.equal(deliveries.records.length, 0);
});

function providerFactories(module: WhatsAppChannelModuleOptions) {
  const dynamic = WhatsAppChannelModule.register(module);
  const providers = (dynamic.providers ?? []) as Array<{
    provide?: unknown;
    useFactory?: (options: unknown) => unknown;
  }>;
  const resolve = (token: string): ((options: unknown) => unknown) => {
    const provider = providers.find((candidate) => candidate.provide === token);
    if (provider?.useFactory === undefined) throw new Error(`no factory provided for ${token}`);
    return provider.useFactory;
  };
  return { dynamic, resolve };
}

test('the module wires a fixture transport that records the reply instead of sending it', async () => {
  const options: WhatsAppChannelModuleOptions = {
    config: { appSecret: APP_SECRET, verifyToken: VERIFY_TOKEN, numbers: [BUSINESS], transportMode: 'fixture' },
    deliveries: createInMemoryDeliveryRepository(),
    clock: { now: () => RECEIVED_AT },
    guard: fixtureGuard(),
  };
  const { dynamic, resolve } = providerFactories(options);
  assert.deepEqual(dynamic.controllers, [WhatsAppWebhookController]);
  assert.ok((dynamic.exports ?? []).includes(WhatsAppInboundGateway));

  const reply = resolve(WHATSAPP_REPLY_SERVICE)(options) as WhatsAppReplyService;
  const outcome = await reply.sendReply({ outbound: REPLY, conversation: CONVERSATION });
  assert.equal(outcome.kind, 'sent');

  const inbound = resolve(WHATSAPP_INBOUND_SERVICE)(options) as WhatsAppInboundService;
  const rawBody = JSON.stringify(callbackBody());
  const accepted = await inbound.acceptCallback({
    method: 'POST',
    headers: { 'x-hub-signature-256': signCallbackBody(rawBody, APP_SECRET) },
    query: {},
    rawBody,
    receivedAt: RECEIVED_AT,
  });
  assert.equal(accepted.kind === 'processed' && accepted.accepted.length, 1);
});

test('the module refuses to answer when no transport is configured', async () => {
  const options: WhatsAppChannelModuleOptions = {
    config: { appSecret: APP_SECRET, verifyToken: VERIFY_TOKEN, numbers: [BUSINESS], transportMode: 'disabled' },
    deliveries: createInMemoryDeliveryRepository(),
    clock: { now: () => RECEIVED_AT },
    guard: fixtureGuard(),
  };
  const reply = providerFactories(options).resolve(WHATSAPP_REPLY_SERVICE)(options) as WhatsAppReplyService;
  const outcome = await reply.sendReply({ outbound: REPLY, conversation: CONVERSATION });
  assert.equal(outcome.kind === 'rejected' && outcome.reason, 'transport_unconfigured');
});

test('the module requires a delivery repository', () => {
  const error = thrown(() =>
    WhatsAppChannelModule.register({
      config: { numbers: [BUSINESS], transportMode: 'disabled' },
    } as unknown as WhatsAppChannelModuleOptions),
  );
  assert.match(error.message, /delivery repository/i);
});

test('configuration reports missing values without exposing them', () => {
  const empty = readWhatsAppConfig({});
  assert.equal(empty.config.appSecret, undefined);
  assert.equal(empty.config.transportMode, 'disabled');
  const variables = empty.issues.map((issue) => issue.variable);
  assert.ok(variables.includes('WHATSAPP_APP_SECRET'));
  assert.ok(variables.includes('WHATSAPP_VERIFY_TOKEN'));
  assert.ok(variables.some((variable) => variable.includes('WHATSAPP_PHONE_NUMBER_ID')));

  const complete = readWhatsAppConfig({
    WHATSAPP_APP_SECRET: APP_SECRET,
    WHATSAPP_VERIFY_TOKEN: VERIFY_TOKEN,
    WHATSAPP_COMPANY_ID: COMPANY_ID,
    WHATSAPP_PHONE_NUMBER_ID: BUSINESS.phoneNumberId,
    WHATSAPP_DISPLAY_NUMBER: BUSINESS.displayPhoneNumber,
    WHATSAPP_TRANSPORT: 'fixture',
  });
  assert.deepEqual(complete.issues, []);
  assert.equal(complete.config.numbers.length, 1);
  assert.equal(complete.config.numbers[0].displayPhoneNumber, BUSINESS.displayPhoneNumber);
  assert.equal(complete.config.transportMode, 'fixture');
});

test('an unimplemented transport mode falls back to disabled and says why', () => {
  const result = readWhatsAppConfig({
    WHATSAPP_APP_SECRET: APP_SECRET,
    WHATSAPP_VERIFY_TOKEN: VERIFY_TOKEN,
    WHATSAPP_COMPANY_ID: COMPANY_ID,
    WHATSAPP_PHONE_NUMBER_ID: BUSINESS.phoneNumberId,
    WHATSAPP_DISPLAY_NUMBER: BUSINESS.displayPhoneNumber,
    WHATSAPP_TRANSPORT: 'live',
  });
  assert.equal(result.config.transportMode, 'disabled');
  assert.ok(result.issues.some((issue) => issue.variable === 'WHATSAPP_TRANSPORT'));
});

test('a display number that is not E.164 is reported and not registered', () => {
  const result = readWhatsAppConfig({
    WHATSAPP_COMPANY_ID: COMPANY_ID,
    WHATSAPP_PHONE_NUMBER_ID: BUSINESS.phoneNumberId,
    WHATSAPP_DISPLAY_NUMBER: '0412 345 678',
  });
  assert.equal(result.config.numbers.length, 0);
  assert.ok(result.issues.some((issue) => issue.variable === 'WHATSAPP_DISPLAY_NUMBER'));
});

test('the disabled transport fails every send closed', async () => {
  const result = await selectTransport('disabled').send({
    companyId: COMPANY_ID,
    caseId: CASE_ID,
    business: BUSINESS,
    to: CUSTOMER,
    content: { kind: 'text', text: 'hello' },
    correlationId: REPLY.messageId,
  });
  assert.equal(result.status === 'failed' && result.code, 'not_configured');
});
