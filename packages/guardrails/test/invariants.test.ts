import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import {
  CODE_CEILINGS,
  GUARD_DETECTOR_RELEASE,
  parametersDigest,
  type AuthoritativeQuote,
  type GuardSettingsRevision,
} from '@teekirol/shared-types';

import {
  GuardDecisionService,
  completePiiRules,
  createInMemoryGuardStore,
  decisionsFor,
  evaluateBookingChange,
  evaluateChallengeUse,
  evaluateContentPolicy,
  checkMinorUnits,
  resolveGuardSettings,
  DEFAULT_GUARD_SETTINGS,
} from '../src/index.js';

/**
 * Invariants from the coordinator review.
 *
 * Each test names the property rather than a behaviour: an unbounded detector, a normalization
 * gap or a two-disposition commit would show up here as a distinct failure.
 */

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const OTHER_COMPANY = '5d4c3b2a-1908-4f7e-8d6c-5b4a39281706';
const CASE = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const BOOKING = '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4051';
const SERVICE = '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d';
const PROPOSAL = 'cccccccc-0000-4000-8000-000000000001';
const QUOTE = '99999999-0000-4000-8000-000000000009';
const NOW = '2026-03-04T02:15:00.000Z';
const KEY = { keyVersion: 'fixture-key-1', secret: 'synthetic-fixture-key-material-0001' };
const ACTOR = { kind: 'customer' as const };

const TO_SLOT = { date: '2026-03-06', startTime: '10:00' };
const FROM_SLOT = { date: '2026-03-05', startTime: '09:00' };

const settings = resolveGuardSettings(null);

function policy(text: string, overrides: Parameters<typeof evaluateContentPolicy>[0] extends infer T ? Partial<T> : never = {}) {
  return evaluateContentPolicy({
    settings,
    direction: 'inbound',
    text,
    ...overrides,
  } as Parameters<typeof evaluateContentPolicy>[0]);
}

const CHECKED_DETECTOR_RULES = [
  'payment_credential',
  'verification_secret',
  'pii_email',
  'pii_phone',
  'pii_postal_address',
  'pii_person_name',
] as const;

// --------------------------------------------------------------- detector coverage

test('every reserved-domain email in a dense run is replaced, not just the first 64', () => {
  const emails = Array.from({ length: 70 }, (_, index) => `guest${index}@example.invalid`);
  const result = policy(`Forward these: ${emails.join(' ')}`);
  assert.equal(result.outcome, 'redact');
  assert.ok(result.fields !== undefined);
  assert.equal(result.fields.text.includes('@'), false);
  assert.equal(result.fields.text.includes('example.invalid'), false);
  assert.equal(result.fields.text.split('[email]').length - 1, 70);
  // The recorded count is bounded by the contract, never unbounded.
  const emailCount = result.matchCounts.find((entry) => entry.piiClass === 'email');
  assert.ok(emailCount !== undefined && emailCount.count <= 1_000);
});

test('repeated structured names are all masked', () => {
  const name = 'Aroha Ngata';
  const text = `Notes: ${Array.from({ length: 80 }, () => name).join(', ')}`;
  const result = policy(text, { structuredNames: [name] });
  assert.equal(result.outcome, 'redact');
  assert.ok(result.fields !== undefined);
  assert.equal(result.fields.text.toLowerCase().includes('aroha'), false);
  assert.equal(result.fields.text.split('[name]').length - 1, 80);
});

test('a preflight refusal skips detection and never claims a detector ran', () => {
  const oversized = `${'a'.repeat(CODE_CEILINGS.messageBodyCodeUnits + 1)} guest@example.invalid`;
  const result = policy(oversized);
  assert.equal(result.outcome, 'block');
  assert.equal(result.winningRule, 'body_too_large');
  assert.deepEqual(result.matchCounts, []);
  for (const rule of CHECKED_DETECTOR_RULES) {
    assert.equal(result.checkedRules.includes(rule), false, `${rule} must not be reported`);
  }

  const malformed = policy(`ok ${String.fromCharCode(0xd800)} guest@example.invalid`);
  assert.equal(malformed.winningRule, 'malformed_unicode');
  assert.equal(malformed.checkedRules.includes('pii_email'), false);
});

test('compatibility forms cannot evade a detector', () => {
  // Fullwidth letters, at-sign, dot and digits.
  const fullwidth = '\uff47\uff55\uff45\uff53\uff54\uff20\uff45\uff58\uff41\uff4d\uff50\uff4c\uff45\uff0e\uff43\uff4f\uff4d';
  const result = policy(`Send it to ${fullwidth} please`);
  assert.equal(result.outcome, 'redact');
  assert.ok(result.fields !== undefined);
  assert.equal(result.fields.text, 'Send it to [email] please');

  const digitForm = policy('Call ０４１２ ３４５ ６７８ now');
  assert.equal(digitForm.outcome, 'redact');
  assert.ok(digitForm.fields?.text.includes('[phone]'));
});

test('case conversion cannot shift the replacement', () => {
  // U+0130 lowercases to two code units under a whole-string conversion.
  const result = policy('\u0130stanbul guest@example.invalid and back');
  assert.equal(result.outcome, 'redact');
  assert.ok(result.fields !== undefined);
  assert.equal(result.fields.text.endsWith(' and back'), true);
  assert.equal(result.fields.text.includes('guest@example.invalid'), false);
  assert.equal(result.fields.text.startsWith('\u0130stanbul '), true);
});

test('labelled addresses without a state or postcode are still recognized, prose is not', () => {
  const labelled = policy('Ship it to address: 12 Baker Street please');
  assert.equal(labelled.outcome, 'redact');
  assert.ok(labelled.fields?.text.includes('[postal_address]'));

  const prose = policy('A verification code was sent to your phone.');
  assert.equal(prose.outcome, 'allow');

  const proseAddress = policy('Please address the issue with the booking.');
  assert.equal(proseAddress.outcome, 'allow');
});

test('labelled secrets, forbidden structured keys and a configured proof all block', () => {
  assert.equal(policy('my password: hunter2 is that').winningRule, 'verification_secret');
  assert.equal(policy('the otp is 483920').winningRule, 'verification_secret');
  assert.equal(
    policy('payload {"otp": "483920"} end').winningRule,
    'verification_secret',
  );

  const proof = 'SYNTHETICPROOF0042';
  const configured = policy(`here it is ${proof}`, { configuredProofs: [proof] });
  assert.equal(configured.winningRule, 'verification_secret');
  // The value is never echoed into the result.
  assert.equal(JSON.stringify(configured).includes(proof), false);
});

test('the subject and the body both contribute to masks and to the counts', () => {
  const result = policy('Body is clean here', {
    subject: 'Re: guest@example.invalid',
  });
  assert.equal(result.outcome, 'redact');
  assert.ok(result.fields?.subject === 'Re: [email]');
  const emailCount = result.matchCounts.find((entry) => entry.piiClass === 'email');
  assert.equal(emailCount?.count, 1);
});

test('a non-ASCII message is not mistaken for a placeholder-only body', () => {
  const result = policy('こんにちは guest@example.invalid');
  assert.equal(result.outcome, 'redact');
  assert.ok(result.fields?.text.startsWith('こんにちは '));
});

test('SMS is measured on the exact final text', () => {
  // One email becomes a longer placeholder; the segments are measured after substitution.
  const result = policy('Hi a@b.co', {
    measureSegments: (text) => (text.includes('[email]') ? 7 : 1),
  });
  assert.equal(result.outcome, 'block');
  assert.equal(result.winningRule, 'sms_segments_exceeded');
  assert.equal(result.ruleUnit?.unit, 'segments');
});

test('a near-miss body is bounded and deterministic', () => {
  const nearMiss = 'a'.repeat(4_000) + '@' + '.'.repeat(3_999);
  const started = process.hrtime.bigint();
  const first = policy(nearMiss);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1_000_000;
  const second = policy(nearMiss);
  assert.deepEqual(first, second);
  assert.equal(first.outcome, 'allow');
  // Linear scanning: a pathological regex walk would take orders of magnitude longer.
  assert.ok(elapsedMs < 1_000, `took ${elapsedMs}ms`);
});

// ------------------------------------------------------------------ booking limits

const quote: AuthoritativeQuote = {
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
};

function proposal(feeMinor: number): Parameters<typeof evaluateBookingChange>[0]['proposal'] {
  const parameters = {
    bookingId: BOOKING,
    serviceId: SERVICE,
    fromSlot: FROM_SLOT,
    toSlot: TO_SLOT,
    feeMinor,
    currency: 'AUD',
  };
  return {
    companyId: COMPANY,
    caseId: CASE,
    proposalId: PROPOSAL,
    action: 'booking.update',
    parameters,
    parametersDigest: parametersDigest(parameters),
  };
}

test('a tenant ceiling of zero refuses every non-zero fee and is not read as unset', () => {
  const blocked = evaluateBookingChange({
    proposal: proposal(1500),
    quote,
    tenantLimitMinor: 0,
    now: NOW,
  });
  assert.equal(blocked.outcome, 'block');
  assert.equal(blocked.winningRule, 'fee_above_ceiling');
  assert.equal(blocked.ruleUnit?.ceiling, 0);

  const zeroFee = evaluateBookingChange({
    proposal: proposal(0),
    quote: { ...quote, fee: { amountMinor: 0, currency: 'AUD' } },
    tenantLimitMinor: 0,
    now: NOW,
  });
  assert.equal(zeroFee.outcome, 'allow');
});

test('a malformed tenant ceiling blocks instead of relaxing to the code maximum', () => {
  for (const tenantLimitMinor of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const result = evaluateBookingChange({
      proposal: proposal(1500),
      quote,
      tenantLimitMinor,
      now: NOW,
    });
    assert.equal(result.outcome, 'block', `tenant limit ${tenantLimitMinor}`);
    assert.equal(result.winningRule, 'guard_settings_unavailable');
  }
});

test('an invalid clock or expiry cannot read as not-yet-expired, and expiry itself is stale', () => {
  const badClock = evaluateBookingChange({ proposal: proposal(1500), quote, now: 'not-a-time' });
  assert.equal(badClock.winningRule, 'quote_expired');

  const atExpiry = evaluateBookingChange({
    proposal: proposal(1500),
    quote,
    now: quote.expiresAt,
  });
  assert.equal(atExpiry.winningRule, 'quote_expired');
});

test('minor units compare the raw value before any clamping', () => {
  assert.equal(checkMinorUnits(-1, CODE_CEILINGS.bookingChangeFeeMinor).allowed, false);
  assert.equal(checkMinorUnits(1.5, CODE_CEILINGS.bookingChangeFeeMinor).allowed, false);
  assert.equal(checkMinorUnits(Number.NaN, CODE_CEILINGS.bookingChangeFeeMinor).allowed, false);
  assert.equal(checkMinorUnits(0, 0).allowed, true);
  assert.equal(checkMinorUnits(1, 0).allowed, false);
});

test('a fractional stored attempt limit is a malformed challenge, not an unlimited one', () => {
  const result = evaluateChallengeUse({
    status: 'pending',
    issuedAt: '2026-03-04T02:10:00.000Z',
    expiresAt: '2026-03-04T02:25:00.000Z',
    attemptsUsed: 0,
    attemptsLimit: 2.5,
    now: NOW,
  });
  assert.equal(result.kind, 'block');
  if (result.kind === 'block') {
    assert.equal(result.code, 'challenge_ceiling_invalid');
    assert.deepEqual([...result.checkedRules].sort(), [
      'challenge_attempts_exhausted',
      'challenge_ceiling_invalid',
      'challenge_expired',
      'challenge_not_pending',
    ]);
  }
});

// ------------------------------------------------------------------ durable behaviour

const revision: GuardSettingsRevision = {
  contractVersion: '1.0',
  companyId: COMPANY,
  revision: 1,
  publishedAt: NOW,
  publishedBy: { kind: 'operator' },
  previousRevision: null,
  limits: {},
  pii: completePiiRules(() => 'redact'),
  detectorRelease: GUARD_DETECTOR_RELEASE,
};

function service() {
  const store = createInMemoryGuardStore();
  store.seedRevision(revision);
  const decisions = new GuardDecisionService({
    store: store.unitOfWork,
    clock: { now: () => NOW },
    ids: { next: () => randomUUID() },
  });
  return { store, decisions };
}

function effects(scope = 'web_chat:intake:abc') {
  return {
    fingerprint: { scope, key: KEY, expiresAt: '2026-03-05T02:15:00.000Z' },
    inbox: { channel: 'web_chat' as const, deliveryRef: 'delivery-1' },
  };
}

test('a missing key produces one block disposition, never an admitted row beside it', async () => {
  const { store, decisions } = service();
  const evaluation = await decisions.evaluateContent({
    companyId: COMPANY,
    logicalRequestId: 'aaaaaaaa-1111-4111-8111-000000000001',
    stage: 'intake',
    direction: 'inbound',
    actor: ACTOR,
    text: 'clean text',
    effects: { inbox: { channel: 'web_chat', deliveryRef: 'delivery-1' } },
  });
  assert.equal(evaluation.decision.winningRule, 'guard_key_missing');
  const rows = decisionsFor(store, COMPANY);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.outcome, 'block');
  assert.equal(store.checkpoints().length, 0);
});

test('a changed body on the same delivery scope is a linked conflict, and the original stays', async () => {
  const { store, decisions } = service();
  const logicalRequestId = 'aaaaaaaa-1111-4111-8111-000000000002';
  const first = await decisions.evaluateContent({
    companyId: COMPANY,
    logicalRequestId,
    stage: 'intake',
    direction: 'inbound',
    actor: ACTOR,
    text: 'first body',
    effects: effects(),
  });
  assert.equal(first.decision.outcome, 'allow');

  const second = await decisions.evaluateContent({
    companyId: COMPANY,
    logicalRequestId,
    stage: 'intake',
    direction: 'inbound',
    actor: ACTOR,
    text: 'a different body',
    effects: effects(),
  });
  assert.equal(second.decision.outcome, 'block');
  assert.equal(second.decision.winningRule, 'replay_conflict');
  assert.equal(second.decision.previousDecisionId, first.decision.decisionId);
  assert.notEqual(second.decision.evaluationSequence, first.decision.evaluationSequence);

  const rows = decisionsFor(store, COMPANY);
  assert.equal(rows.length, 2);
  assert.equal(rows[0]?.outcome, 'allow');
  assert.equal(store.checkpoints().length, 1);
});

test('an equal replay returns the linked checkpoint and a block never yields fields', async () => {
  const { decisions } = service();
  const request = {
    companyId: COMPANY,
    logicalRequestId: 'aaaaaaaa-1111-4111-8111-000000000003',
    stage: 'intake' as const,
    direction: 'inbound' as const,
    actor: ACTOR,
    text: 'mail guest@example.invalid now',
    effects: effects('web_chat:intake:def'),
  };
  const first = await decisions.evaluateContent(request);
  assert.equal(first.decision.outcome, 'redact');
  const replay = await decisions.evaluateContent(request);
  assert.equal(replay.replayed, true);
  assert.equal(replay.fields?.text, first.fields?.text);
  assert.equal(replay.checkpointId, first.checkpointId);

  const blocked = await decisions.evaluateContent({
    ...request,
    logicalRequestId: 'aaaaaaaa-1111-4111-8111-000000000004',
    text: 'card 4111 1111 1111 1111',
    effects: effects('web_chat:intake:ghi'),
  });
  assert.equal(blocked.decision.outcome, 'block');
  assert.equal(blocked.fields, undefined);
});

test('concurrent transactions are serialized, so neither writer loses its row', async () => {
  const { store, decisions } = service();
  const base = {
    companyId: COMPANY,
    stage: 'intake' as const,
    direction: 'inbound' as const,
    actor: ACTOR,
    text: 'clean body',
  };
  const [left, right] = await Promise.all([
    decisions.evaluateContent({ ...base, logicalRequestId: 'aaaaaaaa-1111-4111-8111-000000000005' }),
    decisions.evaluateContent({ ...base, logicalRequestId: 'aaaaaaaa-1111-4111-8111-000000000006' }),
  ]);
  assert.equal(left.decision.outcome, 'allow');
  assert.equal(right.decision.outcome, 'allow');
  assert.equal(decisionsFor(store, COMPANY).length, 2);
});

test('the local store refuses a read scoped to another company', async () => {
  const { store } = service();
  await assert.rejects(
    store.unitOfWork.transaction(OTHER_COMPANY, async (scope) =>
      scope.decisions.list(COMPANY, {}),
    ),
  );
});

test('the default profile masks every configurable class and admits nothing', () => {
  assert.equal(DEFAULT_GUARD_SETTINGS.revision, 0);
  for (const direction of ['inbound', 'outbound'] as const) {
    for (const piiClass of ['email', 'phone', 'postal_address', 'person_name'] as const) {
      assert.equal(DEFAULT_GUARD_SETTINGS.pii[direction][piiClass], 'redact');
    }
  }
});
