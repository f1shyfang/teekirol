import assert from 'node:assert/strict';
import test from 'node:test';

import { isIdentityEstablished, outboundMessageSchema, type AuthenticatedActor } from '@teekirol/shared-types';

import { FIXTURE_ENDPOINT } from '../fixture.js';
import { assessOutboundReply, buildOutboundMessage, isEstablishedAssurance } from '../reply.js';
import type { SmsIdentityAssurance, SmsReplyInstruction } from '../types.js';

const CONVERSATION = '+61412345678';
const CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const VERIFICATION_ID = '55555555-0000-4000-8000-000000000001';
const CONSENT_ID = '33333333-0000-4000-8000-000000000001';
const CREATED_AT = '2026-03-04T02:22:00.000Z';

const ASSURANCES: SmsIdentityAssurance[] = [
  'unverified',
  'contact_evidence',
  'challenge_verified',
  'operator_sso',
  'service_attested',
];

function reply(overrides: Partial<Extract<SmsReplyInstruction, { kind: 'reply' }>> = {}): Extract<SmsReplyInstruction, { kind: 'reply' }> {
  return {
    kind: 'reply',
    caseId: CASE_ID,
    content: { kind: 'text', text: 'Your booking has been moved to Friday at 10:00.' },
    resolutionClaim: { kind: 'none' },
    identity: { assurance: 'challenge_verified', verificationId: VERIFICATION_ID },
    purpose: 'transactional_reply',
    ...overrides,
  };
}

function assess(instruction: Extract<SmsReplyInstruction, { kind: 'reply' }>, maxSegments?: number) {
  return assessOutboundReply({
    instruction,
    endpoint: FIXTURE_ENDPOINT,
    conversationAddress: CONVERSATION,
    maxSegments,
  });
}

test('the channel agrees with the shared contract about which assurance levels are established', () => {
  for (const assurance of ASSURANCES) {
    const actor: AuthenticatedActor = {
      contractVersion: '1.0',
      actorId: 'aaaaaaaa-0000-4000-8000-000000000001',
      companyId: FIXTURE_ENDPOINT.companyId,
      kind: 'customer',
      authenticatedAt: '2026-03-04T02:10:00.000Z',
      identityAssurance: assurance,
      authorities: [
        { resourceType: 'booking', resourceId: '99999999-0000-4000-8000-000000000001', permissions: ['read', 'write'] },
      ],
    };
    assert.equal(
      isEstablishedAssurance(assurance),
      isIdentityEstablished(actor),
      `${assurance} must be judged the same way as @teekirol/shared-types`,
    );
  }
});

test('a plain reply is allowed on the conversation it belongs to', () => {
  const decision = assess(reply());
  assert.equal(decision.allowed, true);
  if (!decision.allowed) return;
  assert.equal(decision.recipient, CONVERSATION);
  assert.equal(decision.basis, 'customer_initiated');
  assert.equal(decision.segments, 1);
});

test('a reply that reports the customer account needs an established identity', () => {
  const decision = assess(
    reply({
      resolutionClaim: { kind: 'answer_from_record', sourceRecord: 'booking', readAt: CREATED_AT },
      identity: { assurance: 'contact_evidence' },
    }),
  );
  assert.equal(decision.allowed, false);
  if (decision.allowed) return;
  assert.equal(decision.block.reason, 'identity_insufficient');
});

test('phone possession alone cannot confirm an action', () => {
  for (const claim of [
    { kind: 'action_confirmed' as const, operationId: '77777777-0000-4000-8000-000000000001', externalReference: 'BK-1042' },
    { kind: 'pending_update' as const, operationId: '77777777-0000-4000-8000-000000000001', reason: 'backend_pending' as const },
  ]) {
    const decision = assess(reply({ resolutionClaim: claim, identity: { assurance: 'contact_evidence' } }));
    assert.equal(decision.allowed, false, `${claim.kind} must not be authorised by a phone number`);
    if (!decision.allowed) assert.equal(decision.block.reason, 'identity_insufficient');
  }
});

test('an established identity must name the scoped verification that authorised the reply', () => {
  const decision = assess(
    reply({
      resolutionClaim: { kind: 'action_confirmed', operationId: '77777777-0000-4000-8000-000000000001', externalReference: 'BK-1042' },
      identity: { assurance: 'challenge_verified' },
    }),
  );
  assert.equal(decision.allowed, false);
  if (decision.allowed) return;
  assert.equal(decision.block.reason, 'identity_insufficient');

  const allowed = assess(
    reply({
      resolutionClaim: { kind: 'action_confirmed', operationId: '77777777-0000-4000-8000-000000000001', externalReference: 'BK-1042' },
      identity: { assurance: 'challenge_verified', verificationId: VERIFICATION_ID },
    }),
  );
  assert.equal(allowed.allowed, true);
});

test('a body the channel cannot send is refused, not truncated', () => {
  const long = assess(reply({ content: { kind: 'text', text: 'a'.repeat(2000) } }));
  assert.equal(long.allowed, false);
  if (long.allowed) return;
  assert.equal(long.block.reason, 'body_too_long');
  if (long.block.reason === 'body_too_long') {
    assert.equal(long.block.limit, 6);
    assert.ok(long.block.segments > long.block.limit);
  }

  const empty = assess(reply({ content: { kind: 'text', text: '  ' } }));
  assert.equal(empty.allowed, false);
  if (!empty.allowed) assert.equal(empty.block.reason, 'empty_body');
});

test('a reply addressed to our own number is refused, so it cannot loop back', () => {
  const decision = assess(reply({ recipient: FIXTURE_ENDPOINT.address }));
  assert.equal(decision.allowed, false);
  if (!decision.allowed) assert.equal(decision.block.reason, 'recipient_is_endpoint');
});

test('an unusable recipient is refused', () => {
  const decision = assess(reply({ recipient: 'chat-session-8f21a0' }));
  assert.equal(decision.allowed, false);
  if (!decision.allowed) assert.equal(decision.block.reason, 'recipient_not_sms_address');
});

test('sending a confirmation needs captured consent, and a plain reply elsewhere is not a workaround', () => {
  const withoutConsent = assess(reply({ purpose: 'sms_confirmation' }));
  assert.equal(withoutConsent.allowed, false);
  if (!withoutConsent.allowed) assert.equal(withoutConsent.block.reason, 'consent_required');

  const withConsent = assess(
    reply({
      purpose: 'sms_confirmation',
      consent: { status: 'granted', capturedAt: CREATED_AT, consentId: CONSENT_ID },
    }),
  );
  assert.equal(withConsent.allowed, true);
  if (withConsent.allowed) assert.equal(withConsent.basis, 'recorded_consent');

  const elsewhere = assess(reply({ recipient: '+61400000000' }));
  assert.equal(elsewhere.allowed, false);
  if (!elsewhere.allowed) assert.equal(elsewhere.block.reason, 'recipient_outside_conversation');
});

test('a withheld consent blocks the reply even when it reports nothing about the account', () => {
  const decision = assessOutboundReply({
    instruction: reply(),
    endpoint: FIXTURE_ENDPOINT,
    conversationAddress: CONVERSATION,
    inboundConsent: { status: 'withheld', capturedAt: CREATED_AT },
  });
  assert.equal(decision.allowed, false);
  if (!decision.allowed) assert.equal(decision.block.reason, 'consent_withheld');
});

test('the built reply satisfies the outbound-message contract', () => {
  const outbound = buildOutboundMessage({
    messageId: '22222222-0000-4000-8000-0000000000ff',
    caseId: CASE_ID,
    endpoint: FIXTURE_ENDPOINT,
    to: { channel: 'sms', address: CONVERSATION },
    createdAt: CREATED_AT,
    content: { kind: 'text', text: 'Your booking has been moved to Friday at 10:00.' },
    resolutionClaim: { kind: 'none' },
    status: 'sent',
  });
  assert.equal(outboundMessageSchema.safeParse(outbound).success, true);
  assert.equal(outbound.companyId, FIXTURE_ENDPOINT.companyId);
  assert.equal(outbound.to.channel, 'sms');
});

test('a reply cannot claim a confirmed action without a backend reference', () => {
  assert.throws(() =>
    buildOutboundMessage({
      messageId: '22222222-0000-4000-8000-0000000000ff',
      caseId: CASE_ID,
      endpoint: FIXTURE_ENDPOINT,
      to: { channel: 'sms', address: CONVERSATION },
      createdAt: CREATED_AT,
      content: { kind: 'text', text: 'All done.' },
      resolutionClaim: { kind: 'action_confirmed', operationId: '77777777-0000-4000-8000-000000000001' } as never,
      status: 'sent',
    }),
  );
});
