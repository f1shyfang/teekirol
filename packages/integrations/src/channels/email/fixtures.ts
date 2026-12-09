import type { OutboundMessage, Consent } from '@teekirol/shared-types';

import { EmailChannelAdapter } from './adapter.js';
import { HmacCallbackAuthenticator } from './authenticator.js';
import {
  FixtureEmailProvider,
  RecordingEmailDeliveryPort,
  StaticMailboxRegistry,
  InMemoryDeliveryRepository,
  createFixtureChannel,
  type FixtureChannel,
} from './fakes.js';
import type { EmailInboundEnvelope, EmailMailbox } from './ports.js';
import { createFixtureChannelGuard, type FixtureChannelGuard } from '../../testing/guard.js';
import { createInMemoryIntakeConsumer, type InMemoryIntakeConsumer } from '../../testing/intake.js';

/**
 * Sample data for the email channel.
 *
 * Company, case and customer values match `packages/shared-types/fixtures/v1` so an email
 * conversation can be replayed beside the shared contract fixtures. The provider
 * identifiers are fixture values: no provider has been selected for the pilot.
 */

/** Secret for the fixture callback scheme. Test value only, never a real credential. */
export const FIXTURE_SECRET = 'fixture-email-callback-secret';

/** Company from the shared fixtures. */
export const FIXTURE_COMPANY_ID = '4f3d2c1b-0a99-4b88-8776-655443322110';
/** A second company, used to show that a mailbox cannot read across the boundary. */
export const FIXTURE_OTHER_COMPANY_ID = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
/** Case from the shared fixtures. */
export const FIXTURE_CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
/** Instant the fixtures are evaluated at. */
export const FIXTURE_NOW = '2026-03-04T02:15:00.000Z';

export const FIXTURE_MAILBOX: EmailMailbox = {
  mailboxId: 'mailbox-support-au',
  companyId: FIXTURE_COMPANY_ID,
  address: 'support@acme.example.test',
};

export const FIXTURE_OTHER_MAILBOX: EmailMailbox = {
  mailboxId: 'mailbox-other-support',
  companyId: FIXTURE_OTHER_COMPANY_ID,
  address: 'support@other.example.test',
};

export const FIXTURE_MAILBOXES: readonly EmailMailbox[] = [FIXTURE_MAILBOX, FIXTURE_OTHER_MAILBOX];

/** The first email of the pilot conversation: a booking change request. */
export const FIXTURE_INBOUND_BOOKING_CHANGE: EmailInboundEnvelope = {
  provider: 'fixture-email',
  providerMessageId: '<CAF1a2b3c4d5e6f7@mail.example.test>',
  recipient: FIXTURE_MAILBOX.address,
  sender: 'Priya Raman <priya@example.test>',
  subject: 'Move my booking to Friday',
  text: 'I need to move my booking to Friday, the same time of day please.',
  receivedAt: '2026-03-04T02:15:00.000Z',
};

/** A customer reply to our confirmation, asking for the change to be confirmed by email. */
export const FIXTURE_INBOUND_REPLY: EmailInboundEnvelope = {
  provider: 'fixture-email',
  providerMessageId: '<CAF1a2b3c4d5e6f8@mail.example.test>',
  recipient: FIXTURE_MAILBOX.address,
  sender: 'Priya Raman <priya@example.test>',
  subject: 'Re: Move my booking to Friday',
  text: 'Friday at 9am works. Please email me the reference.',
  receivedAt: '2026-03-04T02:21:00.000Z',
  inReplyTo: '<out-0001@fixture.email.test>',
  references: ['<out-0001@fixture.email.test>'],
  deliveryAttempt: 1,
};

/** Consent captured elsewhere and attached to a case, used for channel-change tests. */
export const FIXTURE_CONSENT_GRANTED: Consent = {
  status: 'granted',
  capturedAt: '2026-03-04T02:17:00.000Z',
  consentId: '33333333-0000-4000-8000-000000000001',
};

export const FIXTURE_CONSENT_WITHHELD: Consent = { status: 'withheld' };

let outboundCounter = 0;

/** An outbound contract message with the fields this adapter cares about filled in. */
export function outboundReply(overrides: Partial<OutboundMessage> = {}): OutboundMessage {
  outboundCounter += 1;
  return {
    contractVersion: '1.0',
    messageId: `44444444-0000-4000-8000-0000000${String(outboundCounter).padStart(5, '0')}`,
    companyId: FIXTURE_COMPANY_ID,
    caseId: FIXTURE_CASE_ID,
    to: { channel: 'email', address: 'priya@example.test' },
    createdAt: FIXTURE_NOW,
    status: 'queued',
    content: {
      kind: 'text',
      text: 'Friday 6 March at 09:00 is available. Shall I move the booking?',
    },
    resolutionClaim: {
      kind: 'answer_from_record',
      sourceRecord: 'booking-sandbox.bookings',
      readAt: FIXTURE_NOW,
    },
    ...overrides,
  };
}

export interface FixtureAdapterOptions {
  readonly now?: () => string;
  readonly mailboxes?: readonly EmailMailbox[];
  readonly defaultSubject?: string;
  readonly maxBodyBytes?: number;
  readonly secret?: string;
  /** A prepared guard, so a test can inspect decisions or make storage fail. */
  readonly guard?: FixtureChannelGuard;
  /** Build the adapter with no guard at all, to prove it fails closed. */
  readonly withoutGuard?: boolean;
  /**
   * The durable consumer the admitted message is handed to. Defaults to an in-memory consumer
   * that stores each identity once, so the fixture path records an intake as finished only after
   * a real commit.
   */
  readonly consumer?: InMemoryIntakeConsumer;
  /** Build the adapter with no consumer, to prove nothing is completed and nothing is lost. */
  readonly withoutConsumer?: boolean;
}

export interface FixtureAdapterBundle {
  readonly adapter: EmailChannelAdapter;
  readonly provider: FixtureEmailProvider;
  readonly deliveries: RecordingEmailDeliveryPort;
  readonly channel: FixtureChannel;
  readonly mailboxes: StaticMailboxRegistry;
  readonly deliveryRepository: InMemoryDeliveryRepository;
  /** The guard every fixture callback and send passes through. */
  readonly guard: FixtureChannelGuard;
  /** The consumer that receives each admitted message exactly once, when one is composed. */
  readonly consumer: InMemoryIntakeConsumer;
}

/**
 * Builds the adapter with the fixture provider, an in-memory delivery repository and a
 * recording delivery port. Tests pass a fixed clock so identifier and timestamp
 * expectations are stable.
 */
export function createFixtureAdapter(options: FixtureAdapterOptions = {}): FixtureAdapterBundle {
  const now = options.now ?? (() => FIXTURE_NOW);
  const secret = options.secret ?? FIXTURE_SECRET;
  const channel = createFixtureChannel(now);
  const provider = new FixtureEmailProvider({ secret });
  const mailboxes = new StaticMailboxRegistry(options.mailboxes ?? FIXTURE_MAILBOXES);
  const guard = options.guard ?? createFixtureChannelGuard({ now });
  const consumer = options.consumer ?? createInMemoryIntakeConsumer();

  const adapter = new EmailChannelAdapter({
    authenticator: new HmacCallbackAuthenticator({ signerId: provider.providerId, secret }),
    provider,
    mailboxes,
    deliveries: channel.deliveryRepository,
    threads: channel.threads,
    delivery: channel.deliveries,
    now,
    ...(options.withoutGuard === true ? {} : { guard: guard.guard }),
    ...(options.withoutConsumer === true ? {} : { consumer }),
    ...(options.defaultSubject !== undefined ? { defaultSubject: options.defaultSubject } : {}),
    ...(options.maxBodyBytes !== undefined ? { maxBodyBytes: options.maxBodyBytes } : {}),
    // The fixture provider issues its own Message-IDs from `fixture.email.test`, so that domain
    // is one this deployment's threads live in, besides the receiving mailbox's own.
    threadingDomains: ['fixture.email.test'],
  });

  return {
    adapter,
    provider,
    deliveries: channel.deliveries,
    channel,
    mailboxes,
    deliveryRepository: channel.deliveryRepository,
    guard,
    consumer,
  };
}
