import assert from 'node:assert/strict';

import { CODE_CEILINGS, type ActionKind, type AuthenticatedActor, type ServiceCase } from '@teekirol/shared-types';

import { createCaseIdentityService, type CaseIdentityService, type StartVerificationOutcome } from '../../identity-service.js';
import type { ChallengeLimitsReader } from '../../ports.js';
import {
  BOOKING,
  CASE_ID,
  CHAT_SESSION,
  COMPANY,
  FIXTURE_RESPONSE,
  OTHER_BOOKING,
  OTHER_COMPANY,
  OTHER_SUBJECT,
  REGISTERED_VOICE,
  START,
  SUBJECT,
  bookingCase,
  confirmedBookingCase,
} from './documents.js';
import {
  FakeClock,
  FakeProvider,
  InMemoryCaseRepository,
  InMemoryResourceDirectory,
  InMemoryVerificationRepository,
  RecordingAudit,
  SequentialIds,
} from './fakes.js';

export interface HarnessOptions {
  readonly attemptLimit?: number;
  readonly ttlSeconds?: number;
  readonly cases?: readonly ServiceCase[];
  /**
   * The tenant's published challenge limits, wired to both the service (issue-time read) and
   * the store (reservation-time read), exactly as the composition root wires one reader.
   */
  readonly challengeLimits?: ChallengeLimitsReader;
}

export interface Harness {
  readonly service: CaseIdentityService;
  readonly cases: InMemoryCaseRepository;
  readonly verifications: InMemoryVerificationRepository;
  readonly resources: InMemoryResourceDirectory;
  readonly audit: RecordingAudit;
  readonly provider: FakeProvider;
  readonly clock: FakeClock;
  startBookingVerification(
    presentedAddress?: { channel: 'voice' | 'web_chat' | 'email' | 'sms' | 'whatsapp'; address: string },
    overrides?: { readonly caseId?: string; readonly resourceId?: string; readonly actions?: readonly ActionKind[] },
  ): Promise<StartVerificationOutcome>;
  verifyBooking(
    presentedAddress?: { channel: 'voice' | 'web_chat' | 'email' | 'sms' | 'whatsapp'; address: string },
    overrides?: { readonly caseId?: string; readonly resourceId?: string },
  ): Promise<{ verificationId: string; response: string; actor: AuthenticatedActor }>;
}

export function createHarness(options: HarnessOptions = {}): Harness {
  const clock = new FakeClock(START);
  const ids = new SequentialIds();
  const cases = new InMemoryCaseRepository(
    options.cases ?? [bookingCase(), confirmedBookingCase(), bookingCase({ caseId: '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3930' })],
  );
  const verifications = new InMemoryVerificationRepository(
    cases,
    options.challengeLimits === undefined ? {} : { challengeLimits: options.challengeLimits },
  );
  const audit = new RecordingAudit();
  const provider = new FakeProvider();
  const resources = new InMemoryResourceDirectory();

  resources.setResource({
    companyId: COMPANY,
    resourceType: 'booking',
    resourceId: BOOKING,
    ownerActorIds: [SUBJECT],
    registeredContacts: [REGISTERED_VOICE],
  });
  resources.setResource({
    companyId: COMPANY,
    resourceType: 'booking',
    resourceId: OTHER_BOOKING,
    ownerActorIds: [SUBJECT],
    registeredContacts: [REGISTERED_VOICE],
  });
  resources.setResource({
    companyId: OTHER_COMPANY,
    resourceType: 'booking',
    resourceId: BOOKING,
    ownerActorIds: [OTHER_SUBJECT],
    registeredContacts: [{ channel: 'voice', address: '+61400111222' }],
  });
  resources.setContact(COMPANY, REGISTERED_VOICE, [SUBJECT]);
  resources.setContact(COMPANY, CHAT_SESSION, [SUBJECT]);
  resources.setContact(OTHER_COMPANY, { channel: 'voice', address: '+61400111222' }, [OTHER_SUBJECT]);

  const service = createCaseIdentityService({
    cases,
    verifications,
    resources,
    audit,
    provider,
    clock,
    ids,
    config: {
      attemptLimit: options.attemptLimit ?? 3,
      // The fixture challenge uses the full code-allowed lifetime. A longer configured value
      // is refused by the identity service rather than clamped, so the harness cannot quietly
      // raise the platform ceiling for the tests either.
      ttlSeconds: options.ttlSeconds ?? CODE_CEILINGS.challengeLifetimeSeconds,
      level: 'challenge',
      factor: 'voice_otp',
    },
    ...(options.challengeLimits === undefined ? {} : { challengeLimits: options.challengeLimits }),
  });

  async function startBookingVerification(
    presentedAddress: { channel: 'voice' | 'web_chat' | 'email' | 'sms' | 'whatsapp'; address: string } = CHAT_SESSION,
    overrides: { readonly caseId?: string; readonly resourceId?: string; readonly actions?: readonly ActionKind[] } = {},
  ): Promise<StartVerificationOutcome> {
    return service.startVerification({
      companyId: COMPANY,
      caseId: overrides.caseId ?? CASE_ID,
      workflow: 'update_booking',
      resourceType: 'booking',
      resourceId: overrides.resourceId ?? BOOKING,
      actions: overrides.actions ?? ['booking.update'],
      presentedAddress,
      correlationId: 'correlation-1',
    });
  }

  async function verifyBooking(
    presentedAddress: { channel: 'voice' | 'web_chat' | 'email' | 'sms' | 'whatsapp'; address: string } = CHAT_SESSION,
    overrides: { readonly caseId?: string; readonly resourceId?: string } = {},
  ): Promise<{ verificationId: string; response: string; actor: AuthenticatedActor }> {
    const started = await startBookingVerification(presentedAddress, overrides);
    if (started.kind !== 'started') {
      assert.fail(`expected a started verification, received ${started.kind}: ${started.detail}`);
    }
    provider.expect(started.verification.verificationId, FIXTURE_RESPONSE);
    const submitted = await service.submitVerificationResult({
      companyId: COMPANY,
      verificationId: started.verification.verificationId,
      response: FIXTURE_RESPONSE,
      presentedAddress,
      correlationId: 'correlation-2',
    });
    if (submitted.kind !== 'verified') {
      assert.fail(`expected a verified result, received ${submitted.kind}`);
    }
    return {
      verificationId: started.verification.verificationId,
      response: FIXTURE_RESPONSE,
      actor: submitted.actor,
    };
  }

  return {
    service,
    cases,
    verifications,
    resources,
    audit,
    provider,
    clock,
    startBookingVerification,
    verifyBooking,
  };
}
