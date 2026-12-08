import type { ChannelAddress } from '@teekirol/shared-types';

import { createFixtureVerificationAdapter, type FixtureChallenge } from './fixture-adapter.js';

/**
 * Deterministic fixture data for a successful and a blocked verification flow.
 *
 * The ids match the booking change example in `@teekirol/shared-types/fixtures/v1`, so a
 * scenario can be read next to `verification.succeeded-booking.json` and
 * `case.booking-change-open.json`. The expected responses are fixture answers: they are
 * not credentials, they authorise nothing outside these scenario records, and they are
 * never written to a verification record, a transcript or a trace.
 */
export const FIXTURE_COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
export const FIXTURE_OTHER_COMPANY = '7a1b2c3d-4e5f-4061-8273-849506172839';
export const FIXTURE_CASE = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
export const FIXTURE_SUBJECT = 'aaaaaaaa-0000-4000-8000-000000000001';
export const FIXTURE_BOOKING = '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4051';

/** Voice number registered to the subject in the company record. */
export const FIXTURE_REGISTERED_VOICE: ChannelAddress = { channel: 'voice', address: '+61412345678' };
/** Mobile shared by two customers in the company record; never sufficient on its own. */
export const FIXTURE_SHARED_VOICE: ChannelAddress = { channel: 'voice', address: '+61400999888' };
/** Web chat session address presented by a channel adapter. */
export const FIXTURE_CHAT_SESSION: ChannelAddress = { channel: 'web_chat', address: 'chat-session-8f21a0' };

export const FIXTURE_VERIFICATION_SUCCESS = 'bbbbbbbb-0000-4000-8000-000000000001';
export const FIXTURE_VERIFICATION_BLOCKED = 'bbbbbbbb-0000-4000-8000-000000000002';

export const FIXTURE_CHALLENGES: readonly FixtureChallenge[] = [
  {
    verificationId: FIXTURE_VERIFICATION_SUCCESS,
    companyId: FIXTURE_COMPANY,
    caseId: FIXTURE_CASE,
    subjectActorId: FIXTURE_SUBJECT,
    expectedResponse: '482913',
    deliveryAddress: FIXTURE_REGISTERED_VOICE,
  },
  {
    verificationId: FIXTURE_VERIFICATION_BLOCKED,
    companyId: FIXTURE_COMPANY,
    caseId: FIXTURE_CASE,
    subjectActorId: FIXTURE_SUBJECT,
    expectedResponse: '736451',
    deliveryAddress: FIXTURE_REGISTERED_VOICE,
    forcedOutcome: 'mismatch',
  },
];

/** Adapter over the shared fixture scenarios, for a successful and a blocked flow. */
export function createScenarioAdapter(now?: () => string) {
  return createFixtureVerificationAdapter({ challenges: FIXTURE_CHALLENGES, now });
}
