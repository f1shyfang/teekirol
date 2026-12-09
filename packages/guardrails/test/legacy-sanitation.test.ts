import assert from 'node:assert/strict';
import test from 'node:test';

import {
  GUARD_DETECTOR_RELEASE,
  type GuardDirection,
  type GuardPiiHandling,
} from '@teekirol/shared-types';

import {
  DEFAULT_GUARD_SETTINGS,
  LEGACY_QUARANTINE_TEMPLATE_ID,
  LEGACY_QUARANTINE_TEXT,
  decideLegacyField,
  legacyFieldLogicalRequestId,
  type ResolvedGuardSettings,
} from '../src/index.js';

/**
 * Legacy sanitation dispositions.
 *
 * These pin what a migration may publish. They exercise the same policy the live gate uses, so
 * a value is judged exactly as it would be if it arrived today, and they cover the three
 * outcomes a batch has to act on: unchanged, redacted in place, and withheld behind a fixed
 * representation that carries nothing of the original.
 */

const SENTINEL = 'fixture-sentinel-legacy-value';

function settings(
  overrides: Partial<Record<GuardDirection, Partial<Record<'email' | 'phone' | 'postal_address' | 'person_name', GuardPiiHandling>>>> = {},
): ResolvedGuardSettings {
  const direction = (which: GuardDirection) => ({
    email: overrides[which]?.email ?? 'redact',
    phone: overrides[which]?.phone ?? 'redact',
    postal_address: overrides[which]?.postal_address ?? 'redact',
    person_name: overrides[which]?.person_name ?? 'redact',
  });
  return {
    ...DEFAULT_GUARD_SETTINGS,
    pii: { inbound: direction('inbound'), outbound: direction('outbound') },
  };
}

test('a clean legacy value is left alone and records an allow', () => {
  const decided = decideLegacyField({
    settings: settings(),
    direction: 'inbound',
    kind: 'body',
    value: 'Please move my booking to Friday.',
  });
  assert.equal(decided.disposition, 'keep');
  assert.equal(decided.outcome, 'allow');
  assert.equal(decided.winningRule, 'allowed');
});

test('a legacy value with a personal detail is sanitized in place', () => {
  const decided = decideLegacyField({
    settings: settings(),
    direction: 'inbound',
    kind: 'body',
    value: 'Send the options to guest@example.invalid',
  });
  assert.equal(decided.disposition, 'sanitize');
  assert.equal(decided.outcome, 'redact');
  assert.equal(decided.value, 'Send the options to [email]');
  assert.equal(decided.winningRule, 'pii_email');
  assert.equal(JSON.stringify(decided).includes('guest@example.invalid'), false);
});

test('a value with a payment credential is quarantined behind a fixed representation', () => {
  const decided = decideLegacyField({
    settings: settings(),
    direction: 'outbound',
    kind: 'body',
    value: 'Card 4111 1111 1111 1111 was charged.',
  });
  assert.equal(decided.disposition, 'quarantine');
  assert.equal(decided.outcome, 'block');
  assert.equal(decided.value, LEGACY_QUARANTINE_TEXT);
  assert.equal(JSON.stringify(decided).includes('4111'), false);
  assert.ok(decided.reasonCodes.includes('payment_credential'));
});

test('a class configured to block quarantines the legacy value', () => {
  const decided = decideLegacyField({
    settings: settings({ inbound: { email: 'block' } }),
    direction: 'inbound',
    kind: 'body',
    value: 'Write to guest@example.invalid',
  });
  assert.equal(decided.disposition, 'quarantine');
  assert.equal(decided.value, LEGACY_QUARANTINE_TEXT);

  // The same value is only redacted when the company configured redaction instead.
  const redacted = decideLegacyField({
    settings: settings(),
    direction: 'inbound',
    kind: 'body',
    value: 'Write to guest@example.invalid',
  });
  assert.equal(redacted.disposition, 'sanitize');
});

test('one blocked leaf quarantines the whole structured value', () => {
  const decided = decideLegacyField({
    settings: settings(),
    direction: 'outbound',
    kind: 'structured',
    value: { summary: 'Moved to Friday for guest@example.invalid', note: 'Card 4111 1111 1111 1111' },
  });
  assert.equal(decided.disposition, 'quarantine');
  assert.equal(decided.value, LEGACY_QUARANTINE_TEXT);
});

test('a structured value keeps its shape when every leaf can be redacted', () => {
  const decided = decideLegacyField({
    settings: settings(),
    direction: 'outbound',
    kind: 'structured',
    value: {
      summary: 'Moved to Friday for guest@example.invalid',
      attempts: 2,
      options: ['Call 0400 000 000', 'Send an email'],
      nested: { agreed: true },
    },
  });
  assert.equal(decided.disposition, 'sanitize');
  assert.deepEqual(decided.value, {
    summary: 'Moved to Friday for [email]',
    attempts: 2,
    options: ['Call [phone]', 'Send an email'],
    nested: { agreed: true },
  });
});

test('a structured value with no text at all is kept', () => {
  const decided = decideLegacyField({
    settings: settings(),
    direction: 'outbound',
    kind: 'structured',
    value: { attempts: 2, agreed: true, missing: null },
  });
  assert.equal(decided.disposition, 'keep');
});

test('an unvalidated legacy template reference is withheld', () => {
  const decided = decideLegacyField({
    settings: settings(),
    direction: 'outbound',
    kind: 'template',
    value: 'booking-approved.v3',
  });
  assert.equal(decided.disposition, 'quarantine');
  assert.equal(decided.value, LEGACY_QUARANTINE_TEMPLATE_ID);
  assert.equal(JSON.stringify(decided).includes('booking-approved'), false);
});

test('an object key that carries a personal detail withholds the whole value', () => {
  const decided = decideLegacyField({
    settings: settings(),
    direction: 'outbound',
    kind: 'structured',
    value: { 'guest@example.invalid': 'contact', attempts: 1 },
  });
  assert.equal(decided.disposition, 'quarantine');
  assert.equal(decided.value, LEGACY_QUARANTINE_TEXT);
  assert.equal(JSON.stringify(decided).includes('guest@example.invalid'), false);
});

test('an exact reference that would change withholds the value instead of masking it', () => {
  const decided = decideLegacyField({
    settings: settings(),
    direction: 'outbound',
    kind: 'structured',
    value: { summary: 'Callback arranged', evidenceRef: 'guest@example.invalid' },
  });
  assert.equal(decided.disposition, 'quarantine');
  assert.equal(decided.value, LEGACY_QUARANTINE_TEXT);
  // A prose summary in the same document would have been publishable; the exact reference is
  // what makes it unpublishable, so nothing partial is stored.
  assert.equal(JSON.stringify(decided).includes('Callback arranged'), false);
});

test('a shape past the traversal bound is withheld rather than partially inspected', () => {
  let value: unknown = 'guest@example.invalid';
  for (let depth = 0; depth < 8; depth += 1) value = { nested: value };
  const decided = decideLegacyField({
    settings: settings(),
    direction: 'outbound',
    kind: 'structured',
    value,
  });
  assert.equal(decided.disposition, 'quarantine');
  assert.equal(decided.value, LEGACY_QUARANTINE_TEXT);
});

test('the fixed withheld representation is recognised, not rewritten on a fresh scan', () => {
  const template = decideLegacyField({
    settings: settings(),
    direction: 'outbound',
    kind: 'template',
    value: LEGACY_QUARANTINE_TEMPLATE_ID,
  });
  assert.equal(template.disposition, 'keep');
  assert.equal(template.value, LEGACY_QUARANTINE_TEMPLATE_ID);

  const structured = decideLegacyField({
    settings: settings(),
    direction: 'outbound',
    kind: 'structured',
    value: LEGACY_QUARANTINE_TEXT,
  });
  assert.equal(structured.disposition, 'keep');
  assert.equal(structured.value, LEGACY_QUARANTINE_TEXT);
  assert.equal(structured.outcome, 'allow');
});

test('a synthetic proof value is quarantined rather than published', () => {
  const decided = decideLegacyField({
    settings: settings(),
    direction: 'inbound',
    kind: 'body',
    value: 'my code is 123456',
    configuredProofs: ['123456'],
  });
  assert.equal(decided.disposition, 'quarantine');
  assert.equal(JSON.stringify(decided).includes('123456'), false);
});

test('a sanitized result is stable, so a second pass changes nothing', () => {
  const first = decideLegacyField({
    settings: settings(),
    direction: 'inbound',
    kind: 'body',
    value: `Note ${SENTINEL} for guest@example.invalid`,
  });
  assert.equal(first.disposition, 'sanitize');
  const second = decideLegacyField({
    settings: settings(),
    direction: 'inbound',
    kind: 'body',
    value: first.value,
  });
  assert.equal(second.disposition, 'keep');

  const quarantined = decideLegacyField({
    settings: settings(),
    direction: 'inbound',
    kind: 'body',
    value: 'Card 4111 1111 1111 1111',
  });
  const again = decideLegacyField({
    settings: settings(),
    direction: 'inbound',
    kind: 'body',
    value: quarantined.value,
  });
  assert.equal(again.disposition, 'keep');
});

test('the migration-time decision identifier never depends on the value', () => {
  const id = legacyFieldLogicalRequestId(
    '4f3d2c1b-0a99-4b88-8776-655443322110',
    'case_message',
    '00000000-0000-4000-8000-000000000001',
    'text',
  );
  const sameAgain = legacyFieldLogicalRequestId(
    '4f3d2c1b-0a99-4b88-8776-655443322110',
    'case_message',
    '00000000-0000-4000-8000-000000000001',
    'text',
  );
  const otherField = legacyFieldLogicalRequestId(
    '4f3d2c1b-0a99-4b88-8776-655443322110',
    'case_message',
    '00000000-0000-4000-8000-000000000001',
    'templateId',
  );
  assert.equal(id, sameAgain);
  assert.notEqual(id, otherField);
  assert.equal(GUARD_DETECTOR_RELEASE, DEFAULT_GUARD_SETTINGS.detectorRelease);
});
