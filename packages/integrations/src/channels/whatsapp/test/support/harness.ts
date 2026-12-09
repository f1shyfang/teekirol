import type { ChannelAddress } from '@teekirol/shared-types';

import type { CaseContinuityPort, ContinuityDecision, InboundContinuityRequest } from '../../continuity.js';
import { createInMemoryDeliveryRepository, type InMemoryDeliveryRepository } from '../../delivery.js';
import type { RawCallbackRequest } from '../../http.js';
import { createWhatsAppInboundService, type InboundOutcome, type WhatsAppInboundService } from '../../inbound.js';
import { createNumberRegistry, type WhatsAppBusinessNumber, type WhatsAppNumberRegistry } from '../../numbers.js';
import { signCallbackBody } from '../../signature.js';
import {
  createFixtureChannelGuard,
  type FixtureChannelGuard,
} from '../../../../testing/guard.js';
import {
  createInMemoryIntakeConsumer,
  type InMemoryIntakeConsumer,
} from '../../../../testing/intake.js';

/** Shared fixture constants for the WhatsApp channel tests. */
export const COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
export const APP_SECRET = 'fixture-app-secret';
export const VERIFY_TOKEN = 'fixture-verify-token';
export const PHONE_NUMBER_ID = '109876543210987';
export const MESSAGE_RECEIVED_AT = '2026-03-04T02:15:00.000Z';
export const CALLBACK_RECEIVED_AT = '2026-03-04T02:21:00.000Z';

/** Epoch seconds as the provider sends them, for `MESSAGE_RECEIVED_AT`. */
export const MESSAGE_EPOCH_SECONDS = '1772590500';
export const CUSTOMER_DIGITS = '61412345679';
export const CUSTOMER_ADDRESS: ChannelAddress = { channel: 'whatsapp', address: '+61412345679' };
export const PROVIDER_MESSAGE_ID = 'wamid.HBgLNjE0MTIzNDU2Nzg5FQIAEhggABCDEF0123456789';

export const BUSINESS_NUMBER: WhatsAppBusinessNumber = {
  phoneNumberId: PHONE_NUMBER_ID,
  companyId: COMPANY_ID,
  displayPhoneNumber: '+61412345678',
};

export interface CallbackMessage {
  readonly id?: string;
  readonly from?: string;
  readonly epochSeconds?: string;
  readonly text?: string;
  readonly type?: string;
}

export interface BuildCallbackOptions {
  readonly messages?: readonly CallbackMessage[];
  readonly statuses?: readonly { readonly id: string; readonly status: string }[];
  readonly field?: string;
  readonly phoneNumberId?: string;
  readonly displayPhoneNumber?: string;
  readonly object?: string;
}

/** A WhatsApp Cloud API callback body, with the shape the provider publishes. */
export function buildCallback(options: BuildCallbackOptions = {}): Record<string, unknown> {
  const messages = (options.messages ?? [{}]).map((message) => {
    const type = message.type ?? 'text';
    const base: Record<string, unknown> = {
      from: message.from ?? CUSTOMER_DIGITS,
      id: message.id ?? PROVIDER_MESSAGE_ID,
      timestamp: message.epochSeconds ?? MESSAGE_EPOCH_SECONDS,
      type,
    };
    if (type === 'text') base.text = { body: message.text ?? 'I need to move my booking to Friday.' };
    return base;
  });

  const value: Record<string, unknown> = {
    messaging_product: 'whatsapp',
    metadata: {
      display_phone_number: options.displayPhoneNumber ?? BUSINESS_NUMBER.displayPhoneNumber.replace('+', ''),
      phone_number_id: options.phoneNumberId ?? PHONE_NUMBER_ID,
    },
  };
  if (messages.length > 0) value.messages = messages;
  if (options.statuses !== undefined) value.statuses = options.statuses;

  return {
    object: options.object ?? 'whatsapp_business_account',
    entry: [
      {
        id: '102290129340398',
        changes: [{ field: options.field ?? 'messages', value }],
      },
    ],
  };
}

export interface CallbackRequestOptions {
  readonly rawBody?: string;
  readonly signature?: string;
  readonly secret?: string;
  readonly receivedAt?: string;
  readonly method?: 'GET' | 'POST';
  readonly query?: Record<string, string | undefined>;
}

/** Wrap a payload as the signed request the API layer would pass to the adapter. */
export function callbackRequest(payload: unknown, options: CallbackRequestOptions = {}): RawCallbackRequest {
  const rawBody = options.rawBody ?? JSON.stringify(payload);
  const signature = options.signature ?? signCallbackBody(rawBody, options.secret ?? APP_SECRET);
  return {
    method: options.method ?? 'POST',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature },
    query: options.query ?? {},
    rawBody,
    receivedAt: options.receivedAt ?? CALLBACK_RECEIVED_AT,
  };
}

export interface ContinuitySpy extends CaseContinuityPort {
  readonly requests: readonly InboundContinuityRequest[];
}

/** A continuity port that records what the adapter asked and answers from a script. */
export function createContinuitySpy(
  resolve?: (request: InboundContinuityRequest) => ContinuityDecision | Promise<ContinuityDecision>,
): ContinuitySpy {
  const requests: InboundContinuityRequest[] = [];
  return {
    get requests(): readonly InboundContinuityRequest[] {
      return requests;
    },
    async resolveInbound(request: InboundContinuityRequest): Promise<ContinuityDecision> {
      requests.push(request);
      return resolve === undefined ? { kind: 'new_request' } : resolve(request);
    },
  };
}

export interface HarnessOptions {
  readonly continuity?: CaseContinuityPort;
  readonly numbers?: WhatsAppNumberRegistry;
  readonly deliveries?: InMemoryDeliveryRepository;
  /** Pass `undefined` explicitly to model a deployment with no app secret. */
  readonly appSecret?: string | undefined;
  /** A prepared guard, so a test can inspect decisions or make storage fail. */
  readonly guard?: FixtureChannelGuard;
  /** Build the service with no guard at all, to prove it fails closed. */
  readonly withoutGuard?: boolean;
  /**
   * The durable consumer each admitted message is handed to. Defaults to an in-memory consumer
   * that stores each identity once, so the fixture path records an intake as finished only after
   * a real commit.
   */
  readonly consumer?: InMemoryIntakeConsumer;
  /** Build the service with no consumer, to prove nothing is completed and nothing is lost. */
  readonly withoutConsumer?: boolean;
}

export interface InboundHarness {
  readonly service: WhatsAppInboundService;
  readonly deliveries: InMemoryDeliveryRepository;
  readonly numbers: WhatsAppNumberRegistry;
  readonly guard: FixtureChannelGuard;
  /** The consumer that receives each admitted message exactly once, when one is composed. */
  readonly consumer: InMemoryIntakeConsumer;
  accept(payload: unknown, options?: CallbackRequestOptions): Promise<InboundOutcome>;
}

export function createInboundHarness(options: HarnessOptions = {}): InboundHarness {
  const deliveries = options.deliveries ?? createInMemoryDeliveryRepository();
  const numbers = options.numbers ?? createNumberRegistry([BUSINESS_NUMBER]);
  const guard = options.guard ?? createFixtureChannelGuard({ now: () => CALLBACK_RECEIVED_AT });
  const consumer = options.consumer ?? createInMemoryIntakeConsumer();
  const service = createWhatsAppInboundService({
    numbers,
    deliveries,
    continuity: options.continuity,
    appSecret: 'appSecret' in options ? options.appSecret : APP_SECRET,
    verifyToken: VERIFY_TOKEN,
    ...(options.withoutGuard === true ? {} : { guard: guard.guard }),
    ...(options.withoutConsumer === true ? {} : { consumer }),
  });
  return {
    service,
    deliveries,
    numbers,
    guard,
    consumer,
    accept(payload: unknown, requestOptions?: CallbackRequestOptions): Promise<InboundOutcome> {
      return service.acceptCallback(callbackRequest(payload, requestOptions));
    },
  };
}
