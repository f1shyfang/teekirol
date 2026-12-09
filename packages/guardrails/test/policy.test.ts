import assert from 'node:assert/strict';
import test from 'node:test';

import {
  CODE_CEILINGS,
  GUARD_DETECTOR_RELEASE,
  parametersDigest,
  type AuthoritativeQuote,
  type GuardSettingsRevision,
} from '@teekirol/shared-types';

import {
  assertPublishableGuardSettings,
  completePiiRules,
  evaluateBookingChange,
  evaluateChallengeUse,
  evaluateContentPolicy,
  effectiveCeiling,
  resolveChallengePolicy,
  resolveGuardSettings,
  DEFAULT_GUARD_SETTINGS,
  GuardSettingsError,
} from '../src/index.js';

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const OTHER_COMPANY = '5d4c3b2a-1908-4f7e-8d6c-5b4a39281706';
const BOOKING = '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4051';
const SERVICE = '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d';
const PROPOSAL = 'cccccccc-0000-4000-8000-000000000001';
const QUOTE = '99999999-0000-4000-8000-000000000009';
const CASE = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const NOW = '2026-03-04T02:15:00.000Z';

const TO_SLOT = { date: '2026-03-06', startTime: '10:00' };
const FROM_SLOT = { date: '2026-03-05', startTime: '09:00' };

function quote(overrides: Partial<AuthoritativeQuote> = {}): AuthoritativeQuote {
  return {
    companyId: COMPANY,
    bookingId: BOOKING,
    quoteId: QUOTE,
    serviceId: SERVICE,
    fromSlot: FROM_SLOT,
    toSlot: TO_SLOT,
    fee: { amountMinor: 1500, currency: 'AUD' },
    available: true,
    changeable: true,
    bookingRevision: 4,
    availabilityRevision: 7,
    issuedAt: '2026-03-04T02:00:00.000Z',
    expiresAt: '2026-03-04T02:20:00.000Z',
    ...overrides,
  };
}

function proposal(overrides: Record<string, unknown> = {}) {
  const parameters: Record<string, unknown> = {
    bookingId: BOOKING,
    serviceId: SERVICE,
    fromSlot: FROM_SLOT,
    toSlot: TO_SLOT,
    feeMinor: 1500,
    currency: 'AUD',
    ...overrides,
  };
  // A fractional amount cannot be digested by the canonical encoder. The guard is still
  // tested directly, so a non-integer never reaches a real proposal in the first place.
  let digest: string;
  try {
    digest = parametersDigest(parameters);
  } catch {
    digest = `sha256:${'0'.repeat(64)}`;
  }
  return {
    companyId: COMPANY,
    caseId: CASE,
    proposalId: PROPOSAL,
    action: 'booking.update' as const,
    parameters,
    parametersDigest: digest,
  };
}

// --------------------------------------------------------------------------- limits

test('the effective limit is the smallest of the code, endpoint and tenant maxima', () => {
  assert.equal(effectiveCeiling({ code: 8000 }), 8000);
  assert.equal(effectiveCeiling({ code: 8000, endpoint: 2000 }), 2000);
  assert.equal(effectiveCeiling({ code: 8000, endpoint: 9000, tenant: 4000 }), 4000);
});

test('body arithmetic is inclusive and counts supplementary characters as two units', () => {
  const at = (length: number) => 'a'.repeat(length);
  const result = (text: string) => evaluateContentPolicy({ settings: DEFAULT_GUARD_SETTINGS, direction: 'inbound', text });

  assert.equal(result(at(7999)).outcome, 'allow');
  assert.equal(result(at(8000)).outcome, 'allow');
  const over = result(at(8001));
  assert.equal(over.outcome, 'block');
  assert.equal(over.winningRule, 'body_too_large');
  assert.deepEqual(over.ruleUnit, { unit: 'utf16_units', checked: 8001, ceiling: 8000 });

  // One supplementary character is two UTF-16 code units.
  const supplementary = '\u{1F600}'.repeat(4000);
  assert.equal(result(supplementary).outcome, 'allow');
  assert.equal(result(`${supplementary}\u{1F600}`).outcome, 'block');
});

test('a tenant limit below the code ceiling wins and a malformed one is rejected', () => {
  const settings = resolveGuardSettings({
    contractVersion: '1.0',
    companyId: COMPANY,
    revision: 1,
    publishedAt: NOW,
    publishedBy: { kind: 'operator' },
    previousRevision: null,
    limits: { messageBodyCodeUnits: 10 },
    pii: completePiiRules(() => 'redact'),
    detectorRelease: GUARD_DETECTOR_RELEASE,
  });
  const result = evaluateContentPolicy({ settings, direction: 'inbound', text: 'a'.repeat(11) });
  assert.equal(result.outcome, 'block');
  assert.deepEqual(result.ruleUnit, { unit: 'utf16_units', checked: 11, ceiling: 10 });
  assert.throws(() => effectiveCeiling({ code: 8000, tenant: 0 }), /positive integer/);
});

test('ill-formed Unicode is blocked before any other content decision', () => {
  const result = evaluateContentPolicy({
    settings: DEFAULT_GUARD_SETTINGS,
    direction: 'inbound',
    text: 'hello \uD800 world',
  });
  assert.equal(result.outcome, 'block');
  assert.equal(result.winningRule, 'malformed_unicode');
});

// ------------------------------------------------------------------------- content

test('a clean body is allowed and records the evaluated rules', () => {
  const result = evaluateContentPolicy({
    settings: DEFAULT_GUARD_SETTINGS,
    direction: 'inbound',
    text: 'Can I move my appointment to Friday?',
  });
  assert.equal(result.outcome, 'allow');
  assert.deepEqual(result.reasonCodes, ['allowed']);
  assert.ok(result.checkedRules.includes('body_too_large'));
  assert.equal(result.matchCounts.find((entry) => entry.piiClass === 'email')?.count, 0);
});

test('recognizable PII is redacted with fixed placeholders and no original value', () => {
  const text = 'Send the options to guest@example.invalid or call 0412 345 678.';
  const result = evaluateContentPolicy({ settings: DEFAULT_GUARD_SETTINGS, direction: 'inbound', text });
  assert.equal(result.outcome, 'redact');
  assert.equal(result.winningRule, 'pii_email');
  assert.ok(result.reasonCodes.includes('pii_phone'));
  assert.ok(result.fields !== undefined);
  assert.equal(result.fields.text.includes('guest@example.invalid'), false);
  assert.equal(result.fields.text.includes('0412 345 678'), false);
  assert.ok(result.fields.text.includes('[email]'));
  assert.ok(result.fields.text.includes('[phone]'));
  assert.equal(JSON.stringify(result).includes('guest@example.invalid'), false);
});

test('a plus-prefixed international number is recognized as a phone number', () => {
  const result = evaluateContentPolicy({
    settings: DEFAULT_GUARD_SETTINGS,
    direction: 'outbound',
    text: 'Call +61412345678 or +44 20 7946 0958 about the booking.',
  });
  assert.equal(result.outcome, 'redact');
  assert.ok(result.reasonCodes.includes('pii_phone'));
  assert.equal(result.fields?.text.includes('+61412345678'), false);
  assert.equal(result.fields?.text.includes('+44 20 7946 0958'), false);
  assert.equal(result.fields?.text, 'Call [phone] or [phone] about the booking.');
});

test('overlapping matches are replaced as one union placeholder', () => {
  const result = evaluateContentPolicy({
    settings: DEFAULT_GUARD_SETTINGS,
    direction: 'outbound',
    text: 'Contact guest@example.invalid immediately',
  });
  assert.equal(result.outcome, 'redact');
  assert.equal(result.fields?.text, 'Contact [email] immediately');
});

test('a configured block class wins over redaction', () => {
  const settings = resolveGuardSettings({
    contractVersion: '1.0',
    companyId: COMPANY,
    revision: 1,
    publishedAt: NOW,
    publishedBy: { kind: 'operator' },
    previousRevision: null,
    limits: {},
    pii: completePiiRules((_direction, piiClass) => (piiClass === 'email' ? 'block' : 'redact')),
    detectorRelease: GUARD_DETECTOR_RELEASE,
  });
  const result = evaluateContentPolicy({
    settings,
    direction: 'inbound',
    text: 'Mail guest@example.invalid and call 0412 345 678',
  });
  assert.equal(result.outcome, 'block');
  assert.equal(result.winningRule, 'pii_email');
  assert.equal(result.fields, undefined);
});

test('full payment credentials and labelled secrets are blocked', () => {
  const card = evaluateContentPolicy({
    settings: DEFAULT_GUARD_SETTINGS,
    direction: 'inbound',
    text: 'my card is 4111 1111 1111 1111',
  });
  assert.equal(card.outcome, 'block');
  assert.equal(card.winningRule, 'payment_credential');

  const secret = evaluateContentPolicy({
    settings: DEFAULT_GUARD_SETTINGS,
    direction: 'inbound',
    text: 'the verification code: 918273',
  });
  assert.equal(secret.outcome, 'block');
  assert.equal(secret.winningRule, 'verification_secret');
});

test('unsupported attachments block without any body fetch', () => {
  const result = evaluateContentPolicy({
    settings: DEFAULT_GUARD_SETTINGS,
    direction: 'inbound',
    text: 'see attached',
    attachments: ['application/pdf'],
  });
  assert.equal(result.outcome, 'block');
  assert.equal(result.winningRule, 'attachment_unsupported');
});

test('subject and SMS segment ceilings are inclusive', () => {
  const subject = (length: number) =>
    evaluateContentPolicy({
      settings: DEFAULT_GUARD_SETTINGS,
      direction: 'outbound',
      text: 'hello',
      subject: 'a'.repeat(length),
    });
  assert.equal(subject(180).outcome, 'allow');
  assert.equal(subject(181).winningRule, 'subject_too_large');

  const segments = (count: number) =>
    evaluateContentPolicy({
      settings: DEFAULT_GUARD_SETTINGS,
      direction: 'outbound',
      text: 'hello',
      smsSegments: count,
    });
  assert.equal(segments(6).outcome, 'allow');
  assert.equal(segments(7).winningRule, 'sms_segments_exceeded');
});

test('a body that would be only placeholders, or would mask a protected term, is blocked', () => {
  const onlyPlaceholder = evaluateContentPolicy({
    settings: DEFAULT_GUARD_SETTINGS,
    direction: 'outbound',
    text: 'guest@example.invalid',
  });
  assert.equal(onlyPlaceholder.outcome, 'block');
  assert.equal(onlyPlaceholder.winningRule, 'content_only_placeholders');

  const protectedTerm = evaluateContentPolicy({
    settings: DEFAULT_GUARD_SETTINGS,
    direction: 'outbound',
    text: 'your reference is guest@example.invalid and the fee is AUD 15.00',
    protectedTerms: ['guest@example.invalid', 'AUD 15.00'],
  });
  assert.equal(protectedTerm.outcome, 'block');
  assert.equal(protectedTerm.winningRule, 'protected_term_masked');
});

test('structured names are masked only when a trusted schema marks them', () => {
  const result = evaluateContentPolicy({
    settings: DEFAULT_GUARD_SETTINGS,
    direction: 'outbound',
    text: 'Appointment for Alex Taylor at 10:00',
    structuredNames: ['Alex Taylor'],
  });
  assert.equal(result.outcome, 'redact');
  assert.ok(result.fields?.text.includes('[name]'));
});

// ------------------------------------------------------------------------ settings

test('an absent revision selects the code default profile', () => {
  const settings = resolveGuardSettings(null);
  assert.equal(settings.revision, 0);
  assert.equal(settings.limits.messageBodyCodeUnits, CODE_CEILINGS.messageBodyCodeUnits);
  assert.equal(settings.pii.inbound.email, 'redact');
  assert.equal(settings.pii.outbound.postal_address, 'redact');
});

const publishable = (overrides: Partial<GuardSettingsRevision> = {}): GuardSettingsRevision =>
  ({
    contractVersion: '1.0',
    companyId: COMPANY,
    revision: 1,
    publishedAt: NOW,
    publishedBy: { kind: 'operator' },
    previousRevision: null,
    limits: {},
    pii: completePiiRules(() => 'redact'),
    detectorRelease: GUARD_DETECTOR_RELEASE,
    ...overrides,
  }) as GuardSettingsRevision;

test('publication rejects values above a code ceiling with a content-free code', () => {
  assert.throws(
    () => assertPublishableGuardSettings(publishable({ limits: { messageBodyCodeUnits: 8001 } })),
    (error: unknown) => error instanceof GuardSettingsError && error.code === 'limit_above_ceiling',
  );
  assert.throws(
    () => assertPublishableGuardSettings(publishable({ limits: { challengeAttempts: 4 } })),
    (error: unknown) => error instanceof GuardSettingsError && error.code === 'limit_above_ceiling',
  );
});

test('publication rejects unknown fields, duplicates and incomplete PII coverage', () => {
  assert.throws(
    () => assertPublishableGuardSettings({ ...publishable(), extra: true }),
    (error: unknown) => error instanceof GuardSettingsError && error.code === 'unknown_field',
  );
  const rules = completePiiRules(() => 'redact');
  assert.throws(
    () => assertPublishableGuardSettings(publishable({ pii: [...rules, rules[0]] })),
    (error: unknown) => error instanceof GuardSettingsError && error.code === 'duplicate_pii_rule',
  );
  assert.throws(
    () => assertPublishableGuardSettings(publishable({ pii: rules.slice(1) })),
    (error: unknown) => error instanceof GuardSettingsError && error.code === 'pii_coverage_incomplete',
  );
  assert.equal(assertPublishableGuardSettings(publishable()).revision, 1);
});

// ------------------------------------------------------------------------- booking

test('the booking ceiling is inclusive at AUD 5,000 minor units', () => {
  for (const fee of [0, 4999, 5000]) {
    const result = evaluateBookingChange({
      proposal: proposal({ feeMinor: fee }),
      quote: quote({ fee: { amountMinor: fee, currency: 'AUD' } }),
      now: NOW,
    });
    assert.equal(result.outcome, 'allow', `fee ${fee}`);
    assert.equal(result.ruleUnit?.unit, 'minor_units');
    assert.equal(result.binding?.feeMinor, fee);
  }
  const over = evaluateBookingChange({
    proposal: proposal({ feeMinor: 5001 }),
    quote: quote({ fee: { amountMinor: 5001, currency: 'AUD' } }),
    now: NOW,
  });
  assert.equal(over.outcome, 'block');
  assert.equal(over.winningRule, 'fee_above_ceiling');
  assert.deepEqual(over.ruleUnit, { unit: 'minor_units', checked: 5001, ceiling: 5000 });
});

test('a tenant limit tightens the ceiling and never relaxes the code maximum', () => {
  const tightened = evaluateBookingChange({
    proposal: proposal({ feeMinor: 1500 }),
    quote: quote(),
    tenantLimitMinor: 1000,
    now: NOW,
  });
  assert.equal(tightened.winningRule, 'fee_above_ceiling');
  assert.equal(tightened.ruleUnit?.ceiling, 1000);

  const relaxed = evaluateBookingChange({
    proposal: proposal({ feeMinor: 1500 }),
    quote: quote(),
    tenantLimitMinor: 9000,
    now: NOW,
  });
  assert.equal(relaxed.outcome, 'allow');
  assert.equal(relaxed.ruleUnit?.ceiling, 5000);
});

test('missing, fractional, negative and wrong-currency fees are refused without coercion', () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ feeMinor: '1500' }, 'fee_not_integer'],
    [{ feeMinor: 1500.5 }, 'fee_not_integer'],
    [{ feeMinor: -1 }, 'fee_negative'],
    [{ currency: 'NZD' }, 'currency_not_supported'],
    [{ currency: 'aud' }, 'currency_not_supported'],
  ];
  for (const [overrides, code] of cases) {
    const result = evaluateBookingChange({ proposal: proposal(overrides), quote: quote(), now: NOW });
    assert.equal(result.winningRule, code, JSON.stringify(overrides));
  }
});

test('a missing or changed quote blocks, including fee, slot, booking and expiry', () => {
  const missing = evaluateBookingChange({ proposal: proposal(), quote: null, now: NOW });
  assert.equal(missing.winningRule, 'quote_missing');

  const changedFee = evaluateBookingChange({
    proposal: proposal(),
    quote: quote({ fee: { amountMinor: 1600, currency: 'AUD' } }),
    now: NOW,
  });
  assert.equal(changedFee.winningRule, 'quote_fee_mismatch');

  const changedSlot = evaluateBookingChange({
    proposal: proposal(),
    quote: quote({ toSlot: { date: '2026-03-06', startTime: '14:00' } }),
    now: NOW,
  });
  assert.equal(changedSlot.winningRule, 'quote_slot_mismatch');

  const otherBooking = evaluateBookingChange({
    proposal: proposal(),
    quote: quote({ bookingId: '99999999-0000-4000-8000-000000000099' }),
    now: NOW,
  });
  assert.equal(otherBooking.winningRule, 'quote_booking_mismatch');

  const expired = evaluateBookingChange({ proposal: proposal(), quote: quote(), now: '2026-03-04T02:20:00.000Z' });
  assert.equal(expired.winningRule, 'quote_expired');

  const unavailable = evaluateBookingChange({
    proposal: proposal(),
    quote: quote({ available: false }),
    now: NOW,
  });
  assert.equal(unavailable.winningRule, 'quote_unavailable');

  const otherCompany = evaluateBookingChange({
    proposal: proposal(),
    quote: quote({ companyId: OTHER_COMPANY }),
    now: NOW,
  });
  assert.equal(otherCompany.winningRule, 'quote_not_authoritative');
});

// ----------------------------------------------------------------------- challenge

test('challenge limits are three attempts and 900 seconds, shorter configuration wins', () => {
  assert.deepEqual(resolveChallengePolicy(), { attempts: 3, lifetimeSeconds: 900 });
  assert.deepEqual(resolveChallengePolicy({ attempts: 2, lifetimeSeconds: 300 }), {
    attempts: 2,
    lifetimeSeconds: 300,
  });
  assert.throws(() => resolveChallengePolicy({ attempts: 4 }), /attempts_above_ceiling/);
  assert.throws(() => resolveChallengePolicy({ lifetimeSeconds: 901 }), /lifetime_above_ceiling/);
});

test('expiry is invalid at the instant and attempts stop at the cap', () => {
  const base = {
    status: 'pending' as const,
    issuedAt: '2026-03-04T02:00:00.000Z',
    expiresAt: '2026-03-04T02:15:00.000Z',
    attemptsUsed: 0,
    attemptsLimit: 3,
  };
  assert.equal(evaluateChallengeUse({ ...base, now: '2026-03-04T02:14:59.999Z' }).kind, 'usable');
  assert.equal(evaluateChallengeUse({ ...base, now: '2026-03-04T02:15:00.000Z' }).kind, 'block');

  assert.equal(
    evaluateChallengeUse({ ...base, attemptsUsed: 2, now: '2026-03-04T02:10:00.000Z' }).kind,
    'usable',
  );
  const exhausted = evaluateChallengeUse({ ...base, attemptsUsed: 3, now: '2026-03-04T02:10:00.000Z' });
  assert.equal(exhausted.kind, 'block');
  assert.equal(exhausted.kind === 'block' ? exhausted.code : '', 'challenge_attempts_exhausted');

  const legacy = evaluateChallengeUse({
    ...base,
    expiresAt: '2026-03-04T03:00:00.000Z',
    attemptsUsed: 3,
    now: '2026-03-04T02:10:00.000Z',
  });
  assert.equal(legacy.kind, 'block');
});
