import type { DeliveryOutcome, InboundDeliveryRepository, RecordInboundDeliveryInput } from '@teekirol/shared-types';

import { signCallback } from './authenticator.js';
import { normaliseEmailAddress } from './identifiers.js';
import { InMemoryEmailThreadStore } from './threading.js';
import type {
  EmailCallbackRequest,
  EmailDeliveryPort,
  EmailDispatch,
  EmailInboundEnvelope,
  EmailMailbox,
  EmailMailboxRegistry,
  EmailParseResult,
  EmailProviderPort,
  EmailSendResult,
} from './ports.js';

/**
 * Fakes and a fixture provider port.
 *
 * The pilot has not selected an inbound email provider, so these stand in for it: a
 * provider that parses its own callback shape and can sign a callback, a delivery port that
 * records what would have been sent, and in-memory implementations of the shared
 * repositories. Nothing here performs network I/O, and nothing here is used outside tests
 * and local composition.
 */

/** One delivery the fixture repo claimed, with the scope it was claimed under. */
export interface EmailDeliveryRecord {
  readonly companyId: string;
  readonly channel: string;
  readonly endpointRef: string;
  readonly address: string;
  readonly deliveryId: string;
  readonly messageId: string;
  readonly firstReceivedAt: string;
}

/**
 * In-memory implementation of A's `InboundDeliveryRepository` contract.
 *
 * A delivery is identified by company, channel, endpoint, address and delivery id, exactly as
 * the PostgreSQL constraint does. A call that names no endpoint of its own is answered from the
 * one row that already holds its provider id and sender, and is refused as ambiguous when two
 * endpoint scopes claim it: it cannot prove it is a third delivery, and it can never be answered
 * with a second row for work that was already claimed.
 */
export class InMemoryDeliveryRepository implements InboundDeliveryRepository {
  private readonly deliveries = new Map<string, EmailDeliveryRecord>();

  async recordDelivery(input: RecordInboundDeliveryInput): Promise<DeliveryOutcome> {
    if (input.endpointRef === undefined) {
      const matches = [...this.deliveries.values()].filter(
        (row) =>
          row.companyId === input.companyId &&
          row.channel === input.subscription.channel &&
          row.address === input.subscription.address &&
          row.deliveryId === input.subscription.deliveryId,
      );
      if (matches.length > 1) {
        throw new Error('the delivery matches more than one endpoint scope');
      }
      const only = matches[0];
      if (only !== undefined) {
        return { kind: 'duplicate', messageId: only.messageId, firstReceivedAt: only.firstReceivedAt };
      }
    }
    const key = InMemoryDeliveryRepository.key(input);
    const existing = this.deliveries.get(key);
    if (existing !== undefined) {
      return { kind: 'duplicate', messageId: existing.messageId, firstReceivedAt: existing.firstReceivedAt };
    }
    this.deliveries.set(key, {
      companyId: input.companyId,
      channel: input.subscription.channel,
      endpointRef: input.endpointRef ?? '',
      address: input.subscription.address,
      deliveryId: input.subscription.deliveryId,
      messageId: input.messageId,
      firstReceivedAt: input.subscription.receivedAt,
    });
    return { kind: 'accepted', messageId: input.messageId };
  }

  /** Number of distinct deliveries claimed. */
  get size(): number {
    return this.deliveries.size;
  }

  /** The deliveries claimed, in the order they were claimed, for assertions. */
  get records(): readonly EmailDeliveryRecord[] {
    return [...this.deliveries.values()];
  }

  private static key(input: RecordInboundDeliveryInput): string {
    return [
      input.companyId,
      input.subscription.channel,
      input.endpointRef ?? '',
      input.subscription.address,
      input.subscription.deliveryId,
    ].join('|');
  }
}

/** Static, company-scoped mailbox lookup. */
export class StaticMailboxRegistry implements EmailMailboxRegistry {
  private readonly mailboxes: readonly EmailMailbox[];

  constructor(mailboxes: readonly EmailMailbox[]) {
    this.mailboxes = mailboxes;
  }

  async resolveMailbox(recipientAddress: string): Promise<EmailMailbox | null> {
    const wanted = normaliseEmailAddress(recipientAddress);
    if (wanted === null) return null;
    for (const mailbox of this.mailboxes) {
      if (normaliseEmailAddress(mailbox.address) === wanted) return mailbox;
    }
    return null;
  }
}

/**
 * Records every dispatch instead of sending it. A queued response is returned for the next
 * call, so a test can script a rejection or an unknown outcome; otherwise the port reports
 * a successful send with a provider message id derived from the outbound message id.
 */
export class RecordingEmailDeliveryPort implements EmailDeliveryPort {
  readonly dispatches: EmailDispatch[] = [];
  private readonly queued: EmailSendResult[] = [];
  private readonly now: () => string;

  constructor(now: () => string = () => new Date().toISOString()) {
    this.now = now;
  }

  queueResponse(...results: readonly EmailSendResult[]): void {
    this.queued.push(...results);
  }

  async send(dispatch: EmailDispatch): Promise<EmailSendResult> {
    this.dispatches.push(dispatch);
    const scripted = this.queued.shift();
    if (scripted !== undefined) return scripted;
    return {
      kind: 'sent',
      providerMessageId: `<${dispatch.messageId}@fixture.email.test>`,
      sentAt: this.now(),
    };
  }
}

/** Signature and clock settings shared by the fixture provider and its tests. */
export interface FixtureProviderOptions {
  readonly secret: string;
  readonly providerId?: string;
  readonly timestampHeader?: string;
  readonly signatureHeader?: string;
}

export interface FixtureCallbackOptions {
  /** Unix seconds used both in the timestamp header and in the signature. */
  readonly signedAtSeconds?: number;
  readonly omitSignature?: boolean;
  readonly omitTimestamp?: boolean;
  /** Overrides the signature header, e.g. to send a tampered value. */
  readonly signature?: string;
  readonly extraHeaders?: Readonly<Record<string, string>>;
  /** Replaces the raw body after signing settings are applied, e.g. to send broken JSON. */
  readonly rawBodyOverride?: string;
}

/**
 * Provider port for fixtures.
 *
 * The callback body is the canonical envelope as JSON, which keeps the fixture honest: the
 * adapter only ever sees what a provider port would produce. A real provider implements
 * `parseCallback` for its own payload and is authenticated by its own signature scheme.
 */
export class FixtureEmailProvider implements EmailProviderPort {
  readonly providerId: string;
  private readonly options: FixtureProviderOptions;

  constructor(options: FixtureProviderOptions) {
    this.options = options;
    this.providerId = options.providerId ?? 'fixture-email';
  }

  parseCallback(request: EmailCallbackRequest): EmailParseResult {
    let raw: unknown;
    try {
      raw = JSON.parse(request.rawBody) as unknown;
    } catch {
      return { kind: 'invalid', code: 'malformed_body', detail: 'callback body is not JSON' };
    }
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { kind: 'invalid', code: 'malformed_body', detail: 'callback body is not an object' };
    }

    const fields = raw as Record<string, unknown>;
    const required = ['provider', 'providerMessageId', 'recipient', 'sender', 'receivedAt', 'text'] as const;
    for (const field of required) {
      if (typeof fields[field] !== 'string') {
        return { kind: 'invalid', code: 'missing_field', detail: `callback body has no string ${field}` };
      }
    }

    const envelope: {
      -readonly [Key in keyof EmailInboundEnvelope]: EmailInboundEnvelope[Key];
    } = {
      provider: fields.provider as string,
      providerMessageId: fields.providerMessageId as string,
      recipient: fields.recipient as string,
      sender: fields.sender as string,
      subject: typeof fields.subject === 'string' ? fields.subject : '',
      text: fields.text as string,
      receivedAt: fields.receivedAt as string,
    };
    if (typeof fields.deliveryAttempt === 'number') envelope.deliveryAttempt = fields.deliveryAttempt;
    if (typeof fields.inReplyTo === 'string') envelope.inReplyTo = fields.inReplyTo;
    if (Array.isArray(fields.references)) {
      envelope.references = fields.references.filter((value): value is string => typeof value === 'string');
    }
    if (fields.consent !== undefined && fields.consent !== null && typeof fields.consent === 'object') {
      envelope.consent = fields.consent as EmailInboundEnvelope['consent'];
    }

    return { kind: 'parsed', envelope };
  }

  /** Produces a callback a test can hand to the adapter, signed unless told otherwise. */
  async createCallback(
    envelope: EmailInboundEnvelope,
    options: FixtureCallbackOptions = {},
  ): Promise<EmailCallbackRequest> {
    const rawBody = options.rawBodyOverride ?? JSON.stringify(envelope);
    const signedAtSeconds = options.signedAtSeconds ?? Math.floor(Date.parse(envelope.receivedAt) / 1000);
    const timestampSeconds = String(signedAtSeconds);

    const headers: Record<string, string> = {
      'content-type': 'application/json',
      [this.options.timestampHeader ?? 'x-teekirol-timestamp']: timestampSeconds,
    };
    if (options.omitTimestamp === true) {
      delete headers[this.options.timestampHeader ?? 'x-teekirol-timestamp'];
    }
    if (options.omitSignature !== true) {
      headers[this.options.signatureHeader ?? 'x-teekirol-signature'] =
        options.signature ?? (await signCallback(this.options.secret, timestampSeconds, rawBody));
    }
    Object.assign(headers, options.extraHeaders ?? {});

    return { headers, rawBody, receivedAt: envelope.receivedAt };
  }
}

/** A thread store and delivery port pair for a single test case. */
export interface FixtureChannel {
  readonly threads: InMemoryEmailThreadStore;
  readonly deliveries: RecordingEmailDeliveryPort;
  readonly deliveryRepository: InMemoryDeliveryRepository;
}

export function createFixtureChannel(now: () => string): FixtureChannel {
  return {
    threads: new InMemoryEmailThreadStore(),
    deliveries: new RecordingEmailDeliveryPort(now),
    deliveryRepository: new InMemoryDeliveryRepository(),
  };
}
