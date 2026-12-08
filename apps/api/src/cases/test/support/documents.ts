import { caseSchema, type ChannelAddress, type ServiceCase } from '@teekirol/shared-types';

/**
 * Deterministic documents for the identity tests. Ids match the booking change fixture in
 * `@teekirol/shared-types/fixtures/v1`, and every document is parsed with the published
 * schema so a change in the shared contract fails here rather than in production.
 */
export const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
export const OTHER_COMPANY = '7a1b2c3d-4e5f-4061-8273-849506172839';
export const CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
export const SECOND_CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3929';
export const SUBJECT = 'aaaaaaaa-0000-4000-8000-000000000001';
export const OTHER_SUBJECT = 'aaaaaaaa-0000-4000-8000-000000000002';
export const BOOKING = '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4051';
export const OTHER_BOOKING = '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4052';
export const VERIFICATION = 'bbbbbbbb-0000-4000-8000-000000000001';
export const OPERATION = 'ffffffff-0000-4000-8000-000000000001';

export const REGISTERED_VOICE: ChannelAddress = { channel: 'voice', address: '+61412345678' };
export const SHARED_VOICE: ChannelAddress = { channel: 'voice', address: '+61400999888' };
export const CHAT_SESSION: ChannelAddress = { channel: 'web_chat', address: 'chat-session-8f21a0' };

export const START = '2026-03-04T02:15:00.000Z';
export const EXPIRES = '2026-03-04T03:15:00.000Z';
export const FIXTURE_RESPONSE = '482913';

export function bookingCase(overrides: Partial<ServiceCase> = {}): ServiceCase {
  return caseSchema.parse({
    contractVersion: '1.0',
    caseId: CASE_ID,
    companyId: COMPANY,
    status: 'awaiting_customer',
    createdAt: START,
    updatedAt: START,
    workflow: 'update_booking',
    request: {
      summary: 'Customer asked to move booking BK-88213 to Friday 6 March at 10:00.',
      details: { bookingId: BOOKING },
    },
    primaryChannel: 'voice',
    owner: { kind: 'automation', claimVersion: 1, automationPaused: false },
    participants: [
      {
        participantId: '77777777-0000-4000-8000-000000000001',
        actorId: SUBJECT,
        role: 'customer',
        channelAddress: REGISTERED_VOICE,
        verifiedAt: START,
        verificationId: VERIFICATION,
      },
    ],
    linkedChannels: [],
    verification: { verificationId: VERIFICATION, status: 'pending', expiresAt: EXPIRES },
    decisions: [],
    pendingActions: [],
    lastConfirmedStep: { stepId: 'step-identity', step: 'identity_verified', recordedAt: START },
    ...overrides,
  });
}

/** A case that already reached a confirmed outcome, to prove a resume does not regress it. */
export function confirmedBookingCase(): ServiceCase {
  return bookingCase({
    caseId: SECOND_CASE_ID,
    status: 'awaiting_backend',
    lastConfirmedStep: {
      stepId: 'step-confirmed',
      step: 'outcome_confirmed',
      recordedAt: '2026-03-04T02:17:00.000Z',
    },
    pendingActions: [
      {
        operationId: OPERATION,
        action: 'booking.update',
        status: 'unknown',
        requiresReconciliation: true,
      },
    ],
  });
}
