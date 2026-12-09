import assert from 'node:assert/strict';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import test from 'node:test';

import {
  GUARD_DETECTOR_RELEASE,
  canonicalJson,
  type GuardSettingsRevision,
} from '@teekirol/shared-types';

import {
  GuardDecisionService,
  buildGuardDecision,
  completePiiRules,
  createInMemoryGuardStore,
  type ContentRecordRequest,
} from '../src/index.js';

/**
 * A guard decision identifier must never depend on the candidate it decides.
 *
 * These tests pin the property from the review: the public decision UUID and every other
 * identifier on the decided path are a function of the natural key and of scope metadata
 * only. Nothing here compares text, so a reader holding an identifier cannot confirm a guess
 * at what a customer wrote, and two candidates that share a slot share the identifier while
 * their equality is established by the restricted keyed fingerprint and by exact typed
 * agreement with the recorded decision.
 */

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const CASE = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const NOW = '2026-03-04T02:15:00.000Z';
const LOGICAL = 'aaaaaaaa-1111-4111-8111-000000000001';
const KEY = { keyVersion: 'fixture-key-1', secret: 'synthetic-fixture-key-material-0001' };
const ACTOR = { kind: 'customer' as const };

/** A synthetic sentinel. Any form of it inside an identifier fails the assertion below. */
const SENTINEL = 'fixture-sentinel-please-do-not-publish';
const OTHER_SENTINEL = 'another-fixture-sentinel-unpublished';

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

/** Every plain and keyed digest form of a value that a decision must never carry. */
function digestForms(value: string): string[] {
  const sha256 = (input: string): string => createHash('sha256').update(input, 'utf8').digest('hex');
  const forms = [
    sha256(value),
    sha256(canonicalJson(value)),
    createHmac('sha256', KEY.secret).update(value, 'utf8').digest('hex'),
    createHmac('sha256', KEY.secret)
      .update(
        canonicalJson({
          text: value,
          companyId: COMPANY,
          logicalRequestId: LOGICAL,
        }),
        'utf8',
      )
      .digest('hex'),
  ];
  // A prefix of any digest is enough to compare one guess, so fragments count too.
  return forms.flatMap((form) => [form, form.slice(0, 16), form.slice(0, 32)]);
}

function assertContentFree(document: unknown, sentinel: string): void {
  const serialized = JSON.stringify(document);
  for (const form of digestForms(sentinel)) {
    assert.equal(
      serialized.includes(form),
      false,
      'a decision document carried a digest derived from the candidate',
    );
  }
  assert.equal(serialized.includes(sentinel), false);
}

function baseInput() {
  return {
    companyId: COMPANY,
    logicalRequestId: LOGICAL,
    evaluationSequence: 1,
    stage: 'intake' as const,
    direction: 'inbound' as const,
    actor: ACTOR,
    settingsRevision: 1,
    detectorRelease: GUARD_DETECTOR_RELEASE,
    occurredAt: NOW,
  } as const;
}

test('the same natural key yields the same identifier whatever the outcome', () => {
  const allow = buildGuardDecision({
    ...baseInput(),
    outcome: 'allow',
    winningRule: 'allowed',
    reasonCodes: ['allowed'],
    checkedRules: ['allowed'],
    matchCounts: [],
  });
  const redact = buildGuardDecision({
    ...baseInput(),
    outcome: 'redact',
    winningRule: 'pii_email',
    reasonCodes: ['pii_email'],
    checkedRules: ['pii_email', 'pii_phone'],
    matchCounts: [{ piiClass: 'email', count: 2 }],
  });
  const block = buildGuardDecision({
    ...baseInput(),
    outcome: 'block',
    winningRule: 'payment_credential',
    reasonCodes: ['payment_credential'],
    checkedRules: ['payment_credential'],
  });

  assert.equal(allow.decisionId, redact.decisionId);
  assert.equal(redact.decisionId, block.decisionId);
  assertContentFree(allow, SENTINEL);
});

test('every part of the natural key changes the identifier and nothing else does', () => {
  const base = buildGuardDecision({
    ...baseInput(),
    outcome: 'allow',
    winningRule: 'allowed',
    reasonCodes: ['allowed'],
    checkedRules: ['allowed'],
  });
  const again = buildGuardDecision({
    ...baseInput(),
    outcome: 'allow',
    winningRule: 'allowed',
    reasonCodes: ['allowed'],
    checkedRules: ['allowed'],
  });
  assert.equal(again.decisionId, base.decisionId);

  const otherStage = buildGuardDecision({
    ...baseInput(),
    stage: 'preparation',
    outcome: 'allow',
    winningRule: 'allowed',
    reasonCodes: ['allowed'],
    checkedRules: ['allowed'],
  });
  const otherSequence = buildGuardDecision({
    ...baseInput(),
    evaluationSequence: 2,
    outcome: 'allow',
    winningRule: 'allowed',
    reasonCodes: ['allowed'],
    checkedRules: ['allowed'],
  });
  const otherRequest = buildGuardDecision({
    ...baseInput(),
    logicalRequestId: 'aaaaaaaa-1111-4111-8111-000000000002',
    outcome: 'allow',
    winningRule: 'allowed',
    reasonCodes: ['allowed'],
    checkedRules: ['allowed'],
  });
  assert.notEqual(otherStage.decisionId, base.decisionId);
  assert.notEqual(otherSequence.decisionId, base.decisionId);
  assert.notEqual(otherRequest.decisionId, base.decisionId);
});

test('two candidates for one slot share an identifier and never a content digest', async () => {
  const store = createInMemoryGuardStore();
  store.seedRevision(revision);
  const decisions = new GuardDecisionService({
    store: store.unitOfWork,
    clock: { now: () => NOW },
    ids: { next: () => randomUUID() },
  });

  const request = (text: string): ContentRecordRequest => ({
    companyId: COMPANY,
    logicalRequestId: LOGICAL,
    stage: 'intake',
    direction: 'inbound',
    channel: 'web_chat',
    actor: ACTOR,
    caseId: CASE,
    text,
  });

  const first = await decisions.evaluateContent(request(`Send it to ${SENTINEL}@example.invalid`));
  const second = await decisions.evaluateContent(request(`Quote the reference ${OTHER_SENTINEL}`));

  // The admitted candidate owns the identifier for this slot. The differing candidate cannot
  // take a second identifier for the same slot: it is recorded as a linked refusal one
  // sequence later, so the ledger names one slot per (request, stage, sequence).
  assert.equal(first.decision.outcome, 'redact');
  assert.equal(second.decision.outcome, 'block');
  assert.notEqual(second.decision.decisionId, first.decision.decisionId);
  assert.equal(second.decision.previousDecisionId, first.decision.decisionId);
  assert.equal(second.decision.evaluationSequence, 2);

  const stored = store.decisions();
  assert.equal(stored.length, 2);
  for (const decision of stored) {
    assertContentFree(decision, SENTINEL);
    assertContentFree(decision, OTHER_SENTINEL);
  }
});

test('a repeated identical refusal is answered with the row it already has', async () => {
  const store = createInMemoryGuardStore();
  store.seedRevision(revision);
  const decisions = new GuardDecisionService({
    store: store.unitOfWork,
    clock: { now: () => NOW },
    ids: { next: () => randomUUID() },
  });

  const request = (text: string): ContentRecordRequest => ({
    companyId: COMPANY,
    logicalRequestId: LOGICAL,
    stage: 'intake',
    direction: 'inbound',
    channel: 'web_chat',
    actor: ACTOR,
    caseId: CASE,
    text,
  });

  await decisions.evaluateContent(request('hello'));
  const refused = await decisions.evaluateContent(request('Card 4111 1111 1111 1111 was charged.'));
  const repeated = await decisions.evaluateContent(request('Card 4111 1111 1111 1111 was charged.'));

  assert.equal(refused.decision.outcome, 'block');
  assert.equal(repeated.decision.outcome, 'block');
  assert.equal(repeated.decision.decisionId, refused.decision.decisionId);
  assert.equal(repeated.replayed, true);
  // One admitted row and one refusal, however often the refusal is re-read.
  assert.equal(store.decisions().length, 2);
});
