import type {
  SmsClock,
  SmsDeliveryLedger,
  SmsDeliveryRecordInput,
  SmsDeliveryRecordResult,
  SmsEndpointDirectory,
  SmsHmac,
  SmsOutboundTransport,
  SmsReplayGuard,
  SmsSigningSecretResolver,
  SmsConversationPort,
} from './ports.js';
import type {
  SmsEndpoint,
  SmsProviderAdapter,
  SmsProviderDelivery,
  SmsProviderSendRequest,
  SmsProviderSendResponse,
  SmsSendOutcome,
} from './types.js';
import { SmsChannelWorkflow } from './workflow.js';
import { createFixtureChannelGuard, type FixtureChannelGuard } from '../../testing/guard.js';

/**
 * Fixture transport for the SMS channel.
 *
 * This is the evidence harness, not a provider: it defines a documented wire format for an
 * inbound message and a delivery receipt, a signing scheme, a send call and an in-memory
 * ledger, so the whole inbound and outbound path can be exercised without a vendor, a
 * credential or a network. It sends no SMS and stores nothing outside the process.
 *
 * Fixture results are contract evidence only. A live provider still needs its own adapter,
 * its own authentication scheme and a real delivery before the corresponding release gate.
 */

export const FIXTURE_PROVIDER_ID = 'fixture-sms';
export const FIXTURE_SIGNATURE_VERSION = 'v1';
export const FIXTURE_SIGNATURE_HEADERS = {
  signature: 'x-sms-signature',
  timestamp: 'x-sms-timestamp',
  nonce: 'x-sms-nonce',
  version: 'x-sms-signature-version',
} as const;

/** The pilot endpoint used by every fixture: one company, one provisioned number. */
export const FIXTURE_ENDPOINT: SmsEndpoint = {
  endpointId: 'au-sms-pilot',
  companyId: '4f3d2c1b-0a99-4b88-8776-655443322110',
  address: '+61370000000',
  providerId: FIXTURE_PROVIDER_ID,
  secretId: 'fixture-signing-secret',
  label: 'Pilot number (fixture)',
};

export const FIXTURE_SECRET = 'fixture-signing-secret-value';

export interface FixtureInboundPayload {
  readonly type: 'sms.message';
  readonly message: {
    readonly id: string;
    readonly from: string;
    readonly to: string;
    readonly text: string;
    readonly sentAt: string;
    readonly segments?: number;
    readonly attempt?: number;
    readonly contentType?: 'text' | 'audio_transcript' | 'attachment' | 'system';
  };
}

export interface FixtureReceiptPayload {
  readonly type: 'sms.receipt';
  readonly receipt: {
    readonly messageId: string;
    readonly status: 'delivered' | 'failed' | 'unknown';
    readonly at: string;
    readonly detail?: string;
  };
}

export function fixtureInboundPayload(
  input: Omit<FixtureInboundPayload['message'], 'to'> & { readonly to?: string },
): FixtureInboundPayload {
  return { type: 'sms.message', message: { to: FIXTURE_ENDPOINT.address, ...input } };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** A provider adapter for the documented fixture wire format. */
export function createFixtureSmsProvider(): SmsProviderAdapter {
  return {
    providerId: FIXTURE_PROVIDER_ID,
    signature: {
      algorithm: 'hmac-sha256',
      encoding: 'hex',
      headers: FIXTURE_SIGNATURE_HEADERS,
      requiredVersion: FIXTURE_SIGNATURE_VERSION,
      maxSkewSeconds: 300,
      signedPayload: ({ rawBody, timestamp, nonce }) => `${timestamp}.${nonce}.${rawBody}`,
    },
    parseDelivery(payload: unknown): SmsProviderDelivery {
      const body = asRecord(payload);
      if (!body) return { kind: 'unsupported', reason: 'the fixture payload is not an object' };

      if (body.type === 'sms.message') {
        const message = asRecord(body.message);
        if (!message) return { kind: 'unsupported', reason: 'sms.message has no message object' };
        const id = asString(message, 'id');
        const from = asString(message, 'from');
        const to = asString(message, 'to');
        const text = asString(message, 'text');
        const sentAt = asString(message, 'sentAt');
        if (!id || !from || !to || text === null || !sentAt) {
          return { kind: 'unsupported', reason: 'sms.message is missing one of id, from, to, text or sentAt' };
        }
        const contentType = message.contentType;
        return {
          kind: 'message',
          providerMessageId: id,
          from,
          to,
          text,
          sentAt,
          contentType:
            contentType === 'audio_transcript' || contentType === 'attachment' || contentType === 'system'
              ? contentType
              : 'text',
          attempt: typeof message.attempt === 'number' ? message.attempt : 1,
          segments: typeof message.segments === 'number' ? message.segments : 1,
        };
      }

      if (body.type === 'sms.receipt') {
        const receipt = asRecord(body.receipt);
        if (!receipt) return { kind: 'unsupported', reason: 'sms.receipt has no receipt object' };
        const messageId = asString(receipt, 'messageId');
        const at = asString(receipt, 'at');
        const status = receipt.status;
        if (!messageId || !at || (status !== 'delivered' && status !== 'failed' && status !== 'unknown')) {
          return { kind: 'unsupported', reason: 'sms.receipt is missing messageId, at or a known status' };
        }
        return {
          kind: 'receipt',
          providerMessageId: messageId,
          status,
          observedAt: at,
          detail: typeof receipt.detail === 'string' ? receipt.detail : undefined,
        };
      }

      return { kind: 'unsupported', reason: `unsupported fixture payload type ${JSON.stringify(body.type)}` };
    },
    planSend(plan): SmsProviderSendRequest {
      return {
        providerId: FIXTURE_PROVIDER_ID,
        idempotencyKey: plan.idempotencyKey,
        body: JSON.stringify({
          from: plan.from,
          to: plan.to,
          text: plan.text,
          segments: plan.segments,
          templateId: plan.templateId,
          idempotencyKey: plan.idempotencyKey,
        }),
      };
    },
    interpretSendResponse(response): SmsSendOutcome {
      const body = asRecord(response.body);
      if (response.status === 200 || response.status === 201 || response.status === 202) {
        const id = body ? asString(body, 'id') : null;
        if (!id) return { kind: 'unknown', reason: 'unparsable_response' };
        return {
          kind: 'sent',
          providerMessageId: id,
          segments: body && typeof body.segments === 'number' ? body.segments : 1,
          acceptedAt: body && asString(body, 'acceptedAt') ? (asString(body, 'acceptedAt') as string) : response.observedAt,
        };
      }
      if (response.status === 429 || response.status >= 500) {
        return { kind: 'failed', reason: `provider returned ${response.status}`, retryable: true };
      }
      return {
        kind: 'rejected',
        reason: body && asString(body, 'error') ? (asString(body, 'error') as string) : `provider returned ${response.status}`,
      };
    },
  };
}

export interface FixtureSmsTransport extends SmsOutboundTransport {
  readonly sent: readonly { readonly request: SmsProviderSendRequest; readonly endpoint: SmsEndpoint }[];
  /** Queue the next responses, in order. An empty queue accepts with a generated id. */
  enqueue(...responses: (SmsProviderSendResponse | 'throw')[]): void;
}

/** Records every send and answers from a queue, so a failure path needs no network. */
export function createFixtureSmsTransport(
  initial: (SmsProviderSendResponse | 'throw')[] = [],
): FixtureSmsTransport {
  const sent: { request: SmsProviderSendRequest; endpoint: SmsEndpoint }[] = [];
  const queue = [...initial];
  let counter = 0;
  return {
    sent,
    enqueue(...responses) {
      queue.push(...responses);
    },
    async send(request, endpoint) {
      sent.push({ request, endpoint });
      const next = queue.shift();
      if (next === 'throw') throw new Error('fixture transport: connection reset');
      if (next) return next;
      counter += 1;
      return {
        status: 202,
        observedAt: new Date(Date.UTC(2026, 2, 4, 2, 20, counter)).toISOString(),
        body: { id: `sms-out-fixture-${counter}`, segments: 1, acceptedAt: new Date(Date.UTC(2026, 2, 4, 2, 20, counter)).toISOString() },
      };
    },
  };
}

export function createFixtureEndpointDirectory(endpoints: readonly SmsEndpoint[] = [FIXTURE_ENDPOINT]): SmsEndpointDirectory {
  return {
    async findByEndpointId(endpointId) {
      return endpoints.find((endpoint) => endpoint.endpointId === endpointId) ?? null;
    },
  };
}

export function createFixtureSecrets(
  secrets: Readonly<Record<string, string>> = { [FIXTURE_ENDPOINT.secretId]: FIXTURE_SECRET },
): SmsSigningSecretResolver {
  return {
    async resolve(secretId) {
      return secrets[secretId] ?? null;
    },
  };
}

export function createFixtureReplayGuard(): SmsReplayGuard & { readonly size: number } {
  const used = new Set<string>();
  return {
    get size() {
      return used.size;
    },
    async use(input) {
      const key = `${input.providerId}:${input.secretId}:${input.nonce}`;
      if (used.has(key)) return 'replayed';
      used.add(key);
      return 'first_use';
    },
  };
}

/**
 * Fixture ledger: the same uniqueness rule as the repository — one accepted delivery per
 * (company, channel, address, delivery id) — held in memory.
 */
export function createFixtureDeliveryLedger(): SmsDeliveryLedger & {
  readonly records: readonly SmsDeliveryRecordInput[];
} {
  const records: SmsDeliveryRecordInput[] = [];
  const firstSeen = new Map<string, string>();
  return {
    records,
    async record(input): Promise<SmsDeliveryRecordResult> {
      const key = `${input.companyId}:sms:${input.channelAddress.address}:${input.deliveryId}`;
      const existing = firstSeen.get(key);
      if (existing !== undefined) {
        return { kind: 'duplicate', messageId: input.messageId, firstReceivedAt: existing };
      }
      firstSeen.set(key, input.receivedAt);
      records.push(input);
      return { kind: 'accepted', messageId: input.messageId };
    },
  };
}

export function createFixedClock(now: string): SmsClock & { set(next: string): void } {
  let current = now;
  return {
    now: () => current,
    set(next) {
      current = next;
    },
  };
}

export interface FixtureSmsChannelOptions {
  readonly conversation: SmsConversationPort;
  readonly hmac: SmsHmac;
  readonly endpoints?: readonly SmsEndpoint[];
  readonly secrets?: Readonly<Record<string, string>>;
  readonly now?: string;
  readonly responses?: (SmsProviderSendResponse | 'throw')[];
  readonly maxReplySegments?: number;
  readonly maxCallbackBytes?: number;
  /** A prepared guard, so a test can inspect decisions or make storage fail. */
  readonly guard?: FixtureChannelGuard;
  /** Build the workflow with no guard at all, to prove it fails closed. */
  readonly withoutGuard?: boolean;
  /**
   * An already-built transport or ledger, for a run that reconstructs the workflow around the
   * same ports. A recovered process keeps the provider side it was talking to; the effect
   * identity, not a fresh object, is what stops a second dispatch.
   */
  readonly transport?: FixtureSmsTransport;
  readonly ledger?: SmsDeliveryLedger & { readonly records: readonly SmsDeliveryRecordInput[] };
}

export interface FixtureSmsChannel {
  readonly workflow: SmsChannelWorkflow;
  readonly guard: FixtureChannelGuard;
  readonly provider: SmsProviderAdapter;
  readonly transport: FixtureSmsTransport;
  readonly clock: SmsClock & { set(next: string): void };
  readonly ledger: SmsDeliveryLedger & { readonly records: readonly SmsDeliveryRecordInput[] };
  /** Signs a body the way the fixture provider signs its callbacks. */
  sign(
    rawBody: string,
    options?: { readonly endpointId?: string; readonly nonce?: string; readonly timestamp?: string },
  ): Promise<Record<string, string>>;
}

/**
 * Wires the workflow with fixture ports. `hmac` and `conversation` are injected because one
 * is a runtime capability and the other is the composition root's: neither can be faked
 * here without hiding the code under test.
 */
export function createFixtureSmsChannel(options: FixtureSmsChannelOptions): FixtureSmsChannel {
  const provider = createFixtureSmsProvider();
  const transport = options.transport ?? createFixtureSmsTransport(options.responses);
  const clock = createFixedClock(options.now ?? '2026-03-04T02:21:30.000Z');
  const ledger = options.ledger ?? createFixtureDeliveryLedger();
  const secrets = createFixtureSecrets(options.secrets);
  const endpoints = createFixtureEndpointDirectory(options.endpoints);
  const guard = options.guard ?? createFixtureChannelGuard({ now: () => clock.now() });

  // Nonces only have to be unique per signed callback; they are not message identity.
  let signed = 0;
  const workflow = new SmsChannelWorkflow({
    provider,
    transport,
    clock,
    endpoints,
    secrets,
    hmac: options.hmac,
    replay: createFixtureReplayGuard(),
    conversation: options.conversation,
    ledger,
    ...(options.withoutGuard === true ? {} : { guard: guard.guard }),
    ...(options.maxReplySegments === undefined ? {} : { maxReplySegments: options.maxReplySegments }),
    ...(options.maxCallbackBytes === undefined ? {} : { maxCallbackBytes: options.maxCallbackBytes }),
  });

  return {
    workflow,
    guard,
    provider,
    transport,
    clock,
    ledger,
    async sign(rawBody, signOptions = {}) {
      const timestamp = signOptions.timestamp ?? clock.now();
      signed += 1;
      const nonce = signOptions.nonce ?? `nonce-${signed}-${timestamp}`;
      // Sign for the endpoint the envelope names, so a multi-tenant fixture signs each
      // callback with the secret provisioned for that number.
      const endpoints = options.endpoints ?? [FIXTURE_ENDPOINT];
      const endpoint =
        endpoints.find((candidate) => candidate.endpointId === signOptions.endpointId) ??
        endpoints[0] ??
        FIXTURE_ENDPOINT;
      const secret = (options.secrets ?? { [endpoint.secretId]: FIXTURE_SECRET })[endpoint.secretId];
      const signature = await options.hmac.computeHex({
        secret: secret ?? FIXTURE_SECRET,
        message: provider.signature.signedPayload({ rawBody, timestamp, nonce }),
      });
      return {
        [FIXTURE_SIGNATURE_HEADERS.signature]: `v1=${signature}`,
        [FIXTURE_SIGNATURE_HEADERS.timestamp]: timestamp,
        [FIXTURE_SIGNATURE_HEADERS.nonce]: nonce,
        [FIXTURE_SIGNATURE_HEADERS.version]: 'v1',
      };
    },
  };
}
