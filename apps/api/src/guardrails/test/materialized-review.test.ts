import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { GuardDecisionService, createInMemoryGuardStore } from '@teekirol/guardrails';
import {
  GUARD_DETECTOR_RELEASE,
  type GuardSettingsRevision,
} from '@teekirol/shared-types';

import { createWebContentGate } from '../content-gate.js';

/**
 * The audited identifier of a re-read value must never depend on the value.
 *
 * A materialized review records a `legacy_projection` decision for text that is about to be
 * shown again. The review's finding was that the logical request id was derived from the raw
 * text, which turned the served identifier into an oracle: hashing a guess reproduced it. These
 * tests pin the corrected behaviour against the real gate and the in-memory guard store.
 */

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const CASE = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const NOW = '2026-03-04T02:15:00.000Z';
const KEY = { keyVersion: 'fixture.v1', secret: 'fixture-only-guard-fingerprint-secret-not-for-deployment' };
const SENTINEL = 'fixture-sentinel-hidden-in-a-stored-field';

const revision: GuardSettingsRevision = {
  contractVersion: '1.0',
  companyId: COMPANY,
  revision: 1,
  publishedAt: NOW,
  publishedBy: { kind: 'operator' },
  previousRevision: null,
  limits: {},
  pii: [
    { direction: 'inbound', piiClass: 'email', handling: 'redact' },
    { direction: 'outbound', piiClass: 'email', handling: 'redact' },
    { direction: 'outbound', piiClass: 'phone', handling: 'redact' },
    { direction: 'outbound', piiClass: 'postal_address', handling: 'redact' },
    { direction: 'outbound', piiClass: 'person_name', handling: 'redact' },
  ],
  detectorRelease: GUARD_DETECTOR_RELEASE,
};

function harness() {
  const store = createInMemoryGuardStore();
  store.seedRevision(revision);
  let now = NOW;
  const service = new GuardDecisionService({
    store: store.unitOfWork,
    clock: { now: () => now },
    ids: { next: () => randomUUID() },
  });
  const gate = createWebContentGate({ service, key: KEY });
  return {
    store,
    gate,
    setNow: (value: string) => {
      now = value;
    },
  };
}

function digestForms(value: string): string[] {
  const sha256 = (input: string): string => createHash('sha256').update(input, 'utf8').digest('hex');
  const forms = [
    sha256(value),
    createHmac('sha256', KEY.secret).update(value, 'utf8').digest('hex'),
    sha256(`${value}\u001f`),
  ];
  return forms.flatMap((form) => [form, form.slice(0, 16), form.slice(0, 32)]);
}

test('a re-read field is never named by a digest of its value', async () => {
  const { store, gate } = harness();
  const field = {
    companyId: COMPANY,
    sessionId: 'session-identifier-0001',
    fieldKey: 'transcript:message-0001',
    direction: 'outbound' as const,
    at: NOW,
    caseId: CASE,
  };

  const first = await gate.reviewMaterialized({ ...field, text: `Note ${SENTINEL}` });
  assert.equal(first.kind, 'keep');

  const decisions = store.decisions();
  assert.equal(decisions.length, 1);
  const [recorded] = decisions;
  assert.ok(recorded);

  // Both identifiers the ledger exposes are free of every digest form of the value, and of
  // the value itself.
  const serialized = JSON.stringify(recorded);
  for (const form of digestForms(`Note ${SENTINEL}`)) {
    assert.equal(serialized.includes(form), false, 'an audited identifier carried a value digest');
  }
  assert.equal(serialized.includes(SENTINEL), false);

  // The logical request it was recorded under is a function of scope only, so the same field
  // and revision of another conversation names a different slot and the same conversation is
  // stable across reads.
  const second = await gate.reviewMaterialized({ ...field, text: `Note ${SENTINEL}` });
  assert.equal(second.kind, 'keep');
  assert.equal(store.decisions().length, 1);
});

test('a changed value takes the next sequence at the same content-free slot', async () => {
  const { store, gate, setNow } = harness();
  const field = {
    companyId: COMPANY,
    sessionId: 'session-identifier-0002',
    fieldKey: 'transcript:message-0002',
    direction: 'outbound' as const,
    at: NOW,
    caseId: CASE,
  };

  const first = await gate.reviewMaterialized({ ...field, text: 'Your booking is confirmed.' });
  assert.equal(first.kind, 'keep');

  setNow('2026-03-04T02:45:00.000Z');
  const changed = await gate.reviewMaterialized({ ...field, text: 'Your booking is confirmed for Friday.' });
  assert.equal(changed.kind, 'keep');

  const recorded = store.decisions();
  assert.equal(recorded.length, 2);
  // Both decisions name one slot: the field and the revision, never the value.
  assert.equal(recorded[0]?.logicalRequestId, recorded[1]?.logicalRequestId);
  assert.deepEqual(
    recorded.map((decision) => decision.evaluationSequence),
    [1, 2],
  );
  // Re-reading the changed value reuses its recorded sequence instead of growing the ledger.
  const again = await gate.reviewMaterialized({
    ...field,
    text: 'Your booking is confirmed for Friday.',
  });
  assert.equal(again.kind, 'keep');
  assert.equal(store.decisions().length, 2);

  // A value the policy refuses is still withheld, with fixed copy and no echo of the text.
  const refused = await gate.reviewMaterialized({
    ...field,
    text: 'Card 4111 1111 1111 1111 was charged.',
  });
  assert.equal(refused.kind, 'withhold');
  assert.equal(store.decisions().length, 3);

  // No read ever became a transport effect.
  assert.equal(store.intents().length, 0);
});

test('a reply field decision keeps one slot for the reply and field', async () => {
  const { store, gate } = harness();
  const field = {
    companyId: COMPANY,
    messageId: '00000000-0000-4000-8000-0000000000aa',
    fieldKey: 'resolutionClaim.summary',
    at: NOW,
    caseId: CASE,
  };

  const kept = await store.unitOfWork.transaction(COMPANY, (scope) =>
    gate.reviewFieldWithin(scope, { ...field, text: 'Moved to Thursday.' }),
  );
  assert.equal(kept.kind, 'keep');

  const repeated = await store.unitOfWork.transaction(COMPANY, (scope) =>
    gate.reviewFieldWithin(scope, { ...field, text: 'Moved to Thursday.' }),
  );
  assert.equal(repeated.kind, 'keep');
  assert.equal(store.decisions().length, 1);

  const serialized = JSON.stringify(store.decisions());
  for (const form of digestForms('Moved to Thursday.')) {
    assert.equal(serialized.includes(form), false);
  }

  const changed = await store.unitOfWork.transaction(COMPANY, (scope) =>
    gate.reviewFieldWithin(scope, { ...field, text: 'Moved to Thursday afternoon.' }),
  );
  assert.equal(changed.kind, 'keep');
  assert.equal(store.decisions().length, 2);
  assert.equal(store.decisions()[0]?.logicalRequestId, store.decisions()[1]?.logicalRequestId);
});
