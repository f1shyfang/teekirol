import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import {
  GUARD_DETECTOR_RELEASE,
  parametersDigest,
  type AuthoritativeQuote,
  type GuardSettingsRevision,
} from '@teekirol/shared-types';

import {
  GuardDecisionService,
  buildGuardDecision,
  createInMemoryGuardStore,
  completePiiRules,
  decisionsFor,
  type ContentRecordRequest,
} from '../src/index.js';

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const OTHER_COMPANY = '5d4c3b2a-1908-4f7e-8d6c-5b4a39281706';
const CASE = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const BOOKING = '1f2e3d4c-5b6a-4978-8a9b-0c1d2e3f4051';
const SERVICE = '2a3b4c5d-6e7f-4a8b-9c0d-1e2f3a4b5c6d';
const PROPOSAL = 'cccccccc-0000-4000-8000-000000000001';
const QUOTE = '99999999-0000-4000-8000-000000000009';
const NOW = '2026-03-04T02:15:00.000Z';
const LOGICAL = 'aaaaaaaa-1111-4111-8111-000000000001';
const KEY = { keyVersion: 'fixture-key-1', secret: 'synthetic-fixture-key-material-0001' };
const ACTOR = { kind: 'customer' as const, actorId: 'aaaaaaaa-0000-4000-8000-000000000001' };

const TO_SLOT = { date: '2026-03-06', startTime: '10:00' };
const FROM_SLOT = { date: '2026-03-05', startTime: '09:00' };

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

const parameters = {
  bookingId: BOOKING,
  serviceId: SERVICE,
  fromSlot: FROM_SLOT,
  toSlot: TO_SLOT,
  feeMinor: 1500,
  currency: 'AUD',
};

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
  const decisions = new GuardDecisionService({
    store: store.unitOfWork,
    clock: { now: () => NOW },
    ids: { next: () => randomUUID() },
  });
  return { store, decisions };
}

test('an admitted body commits the decision and its sanitized checkpoint together', async () => {
  const { store, decisions } = service();
  const result = await decisions.evaluateContent({
    companyId: COMPANY,
    logicalRequestId: LOGICAL,
    stage: 'intake',
    direction: 'inbound',
    channel: 'web_chat',
    actor: ACTOR,
    caseId: CASE,
    text: 'Send the options to guest@example.invalid',
    effects: {
      fingerprint: { scope: 'inbound.intake', key: KEY, expiresAt: '2026-03-05T00:00:00.000Z' },
      inbox: { channel: 'web_chat', deliveryRef: 'delivery-1' },
    },
  });

  assert.equal(result.decision.outcome, 'redact');
  assert.equal(result.replayed, false);
  assert.equal(result.fields?.text, 'Send the options to [email]');
  assert.equal(store.decisions().length, 1);
  assert.equal(store.checkpoints().length, 1);
  assert.equal(store.checkpoints()[0].decisionId, result.decision.decisionId);
  assert.equal(store.checkpoints()[0].fields.text, 'Send the options to [email]');
  assert.equal(JSON.stringify(store.decisions()).includes('guest@example.invalid'), false);
  assert.equal(JSON.stringify(store.checkpoints()).includes('guest@example.invalid'), false);
});

test('an equal replay returns the recorded disposition and does not duplicate it', async () => {
  const { store, decisions } = service();
  const request = {
    companyId: COMPANY,
    logicalRequestId: LOGICAL,
    stage: 'intake' as const,
    direction: 'inbound' as const,
    channel: 'web_chat' as const,
    actor: ACTOR,
    text: 'Move me to Friday',
    effects: {
      fingerprint: { scope: 'inbound.intake', key: KEY, expiresAt: '2026-03-05T00:00:00.000Z' },
      inbox: { channel: 'web_chat' as const, deliveryRef: 'delivery-1' },
    },
  };
  const first = await decisions.evaluateContent(request);
  const second = await decisions.evaluateContent(request);

  assert.equal(first.replayed, false);
  assert.equal(second.replayed, true);
  assert.equal(second.decision.decisionId, first.decision.decisionId);
  assert.equal(second.decision.outcome, first.decision.outcome);
  assert.equal(second.fields?.text, 'Move me to Friday');
  assert.equal(store.decisions().length, 1);
  assert.equal(store.checkpoints().length, 1);
});

test('an equal replay that now exceeds an immutable bound is refused on its own evidence', async () => {
  const { store, decisions } = service();
  const base = {
    companyId: COMPANY,
    logicalRequestId: LOGICAL,
    stage: 'intake' as const,
    direction: 'inbound' as const,
    channel: 'email' as const,
    actor: ACTOR,
    text: 'Move me to Friday',
    effects: {
      fingerprint: { scope: 'inbound.intake', key: KEY, expiresAt: '2026-03-05T00:00:00.000Z' },
    },
  };

  const first = await decisions.evaluateContent({ ...base, measuredCodeUnits: 16 });
  assert.equal(first.decision.outcome, 'allow');

  // The same content, a different attempt: the provider re-encoded the envelope and the
  // complete submitted body is now over the ceiling. The replay tuple omits measurements so a
  // re-encoded retry still compares equal, which is exactly why the bound is re-applied here.
  const overLimit = await decisions.evaluateContent({ ...base, measuredCodeUnits: 8_001 });
  assert.equal(overLimit.replayed, false);
  assert.equal(overLimit.decision.outcome, 'block');
  assert.equal(overLimit.decision.winningRule, 'body_too_large');
  assert.equal(overLimit.decision.previousDecisionId, first.decision.decisionId);
  assert.equal(overLimit.decision.evaluationSequence, 2);
  // The original disposition stands untouched beside its linked refusal.
  const stored = [...decisionsFor(store, COMPANY)].sort(
    (left, right) => left.evaluationSequence - right.evaluationSequence,
  );
  assert.equal(stored.length, 2);
  assert.equal(stored[0]?.outcome, 'allow');

  // The same over-limit attempt retried is answered with the refusal it already has.
  const repeated = await decisions.evaluateContent({ ...base, measuredCodeUnits: 8_001 });
  assert.equal(repeated.replayed, true);
  assert.equal(repeated.decision.decisionId, overLimit.decision.decisionId);
  assert.equal(decisionsFor(store, COMPANY).length, 2);

  // A retry that stays inside the bound still replays the recorded allow.
  const legitimate = await decisions.evaluateContent({ ...base, measuredCodeUnits: 8_000 });
  assert.equal(legitimate.replayed, true);
  assert.equal(legitimate.decision.decisionId, first.decision.decisionId);
});

test('a re-encoded retry inside every cap still replays the recorded disposition', async () => {
  const { store, decisions } = service();
  const base = {
    companyId: COMPANY,
    logicalRequestId: LOGICAL,
    stage: 'preparation' as const,
    direction: 'outbound' as const,
    channel: 'email' as const,
    actor: { kind: 'automation' as const },
    text: 'Friday 6 March at 09:00 is available.',
    subject: 'Your booking',
    effects: {
      fingerprint: { scope: 'outbound.email', key: KEY, expiresAt: '2026-03-05T00:00:00.000Z' },
    },
  };

  const first = await decisions.evaluateContent({ ...base, subjectCodeUnits: 12 });
  assert.equal(first.decision.outcome, 'allow');

  // A provider retry re-encodes the same subject and adds a fresh signature: the measurement
  // moves but stays inside the cap, so the delivery is not turned into a conflict with itself.
  const retried = await decisions.evaluateContent({ ...base, subjectCodeUnits: 40 });
  assert.equal(retried.replayed, true);
  assert.equal(retried.decision.decisionId, first.decision.decisionId);
  assert.equal(decisionsFor(store, COMPANY).length, 1);
});

test('conflicting reuse of one logical request appends a block and leaves the original', async () => {
  const { store, decisions } = service();
  const base = {
    companyId: COMPANY,
    logicalRequestId: LOGICAL,
    stage: 'intake' as const,
    direction: 'inbound' as const,
    actor: ACTOR,
    effects: {
      fingerprint: { scope: 'inbound.intake', key: KEY, expiresAt: '2026-03-05T00:00:00.000Z' },
    },
  };
  const first = await decisions.evaluateContent({ ...base, text: 'Move me to Friday' });
  const second = await decisions.evaluateContent({ ...base, text: 'Send money to guest@example.invalid' });

  assert.equal(first.decision.outcome, 'allow');
  assert.equal(second.decision.outcome, 'block');
  assert.equal(second.decision.winningRule, 'replay_conflict');
  const stored = decisionsFor(store, COMPANY);
  assert.equal(stored.length, 2);
  assert.equal(stored[0].decisionId, first.decision.decisionId);
  assert.equal(stored[0].outcome, 'allow');
  assert.equal(store.checkpoints().length, 0);
});

test('a different decision at the same sequence cannot replace the stored one', async () => {
  const { store, decisions } = service();
  const base = {
    companyId: COMPANY,
    logicalRequestId: LOGICAL,
    stage: 'intake' as const,
    direction: 'inbound' as const,
    actor: ACTOR,
    evaluationSequence: 1,
  };
  await decisions.evaluateContent({ ...base, text: 'Move me to Friday' });
  // An over-length body has a different outcome, so it builds a different decision for the
  // same sequence. The store refuses to replace the original and the service appends a
  // replay block at the next sequence.
  const conflicting = await decisions.evaluateContent({ ...base, text: 'a'.repeat(8001) });

  assert.equal(conflicting.decision.outcome, 'block');
  assert.equal(conflicting.decision.winningRule, 'replay_conflict');
  const stored = decisionsFor(store, COMPANY);
  assert.equal(stored.length, 2);
  assert.equal(stored[0].outcome, 'allow');
});

/**
 * The replay tuple is the whole delivered request, so a stored intent can only be resumed by
 * the request that wrote it. Each variant below is a legitimate change to one part of the
 * request that the first decision never read.
 */
test('a retry that changes one delivered part of the request is a linked refusal', async () => {
  const variants: readonly ((base: ContentRecordRequest) => ContentRecordRequest)[] = [
    (base) => ({
      ...base,
      effects: {
        ...base.effects,
        fingerprint: base.effects?.fingerprint,
        outbox: {
          channel: 'web_chat',
          recipient: { channel: 'web_chat', address: 'session-0002' },
        },
      },
    }),
    (base) => ({ ...base, caseId: CASE }),
    (base) => ({ ...base, template: { templateId: 'approved.booking.update', version: '3' } }),
    (base) => ({ ...base, attachments: ['attachment:receipt-0001'] }),
    (base) => ({ ...base, protectedTerms: ['AUD 50.00'] }),
    (base) => ({
      ...base,
      effects: {
        ...base.effects,
        fingerprint: base.effects?.fingerprint,
        outbox: { channel: 'sms', recipient: { channel: 'sms', address: 'session-0002' } },
      },
    }),
  ];

  for (const [index, change] of variants.entries()) {
    const { store, decisions } = service();
    const first = await decisions.evaluateContent(outbound);
    assert.equal(first.decision.outcome, 'allow', `variant ${index}`);

    const changed = await decisions.evaluateContent(change(outbound));

    assert.equal(changed.decision.outcome, 'block', `variant ${index}`);
    assert.equal(changed.decision.winningRule, 'replay_conflict', `variant ${index}`);
    assert.equal(changed.decision.previousDecisionId, first.decision.decisionId, `variant ${index}`);
    assert.equal(changed.fields, undefined, `variant ${index}`);

    // The recorded intent keeps the recipient and the projection the original decision read.
    const [intent] = store.intents();
    assert.ok(intent !== undefined, `variant ${index}`);
    assert.deepEqual(intent.recipient, outbound.effects.outbox.recipient, `variant ${index}`);
    assert.equal(intent.status, 'pending', `variant ${index}`);
  }
});

test('an intent is never replayed when its fingerprint can no longer prove this request', async () => {
  const store = createInMemoryGuardStore();
  store.seedRevision(revision);
  let now = NOW;
  const decisions = new GuardDecisionService({
    store: store.unitOfWork,
    clock: { now: () => now },
    ids: { next: () => randomUUID() },
  });
  const first = await decisions.evaluateContent(outbound);
  assert.equal(first.decision.outcome, 'allow');

  // The comparison window closed, so the same scope no longer holds a live candidate. The
  // stored intent cannot be shown to belong to this request, and resuming it would authorize
  // a send nobody decided: the only disposition is a linked refusal.
  now = '2026-03-06T00:00:00.000Z';
  const expired = await decisions.evaluateContent(outbound);

  assert.equal(expired.decision.outcome, 'block');
  assert.equal(expired.decision.winningRule, 'replay_conflict');
  assert.equal(expired.decision.previousDecisionId, first.decision.decisionId);
  assert.equal(store.intents().length, 1);
  assert.equal(store.intents()[0].decisionId, first.decision.decisionId);
});

test('the approved template identity is admitted with the projection and stored with the intent', async () => {
  const { store, decisions } = service();
  const result = await decisions.evaluateContent({
    ...outbound,
    template: { templateId: 'approved.booking.update', version: '3' },
  });

  assert.equal(result.decision.outcome, 'allow');
  assert.deepEqual(result.fields?.template, { templateId: 'approved.booking.update', version: '3' });
  assert.deepEqual(store.intents()[0].fields.template, {
    templateId: 'approved.booking.update',
    version: '3',
  });
  // Nothing in the decision, its identifiers or the fingerprint scope carries the template.
  assert.equal(JSON.stringify(store.decisions()).includes('approved.booking.update'), false);
  assert.equal(
    store.decisions().some((row) => row.logicalRequestId.includes('approved.booking.update')),
    false,
  );

  // An equal replay returns the stored projection, template included.
  const replay = await decisions.evaluateContent({
    ...outbound,
    template: { templateId: 'approved.booking.update', version: '3' },
  });
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.fields?.template, { templateId: 'approved.booking.update', version: '3' });
});

test('a missing subject and an empty subject are different candidates for one scope', async () => {
  const { decisions } = service();
  const base = {
    companyId: COMPANY,
    logicalRequestId: LOGICAL,
    stage: 'preparation' as const,
    direction: 'outbound' as const,
    channel: 'email' as const,
    actor: { kind: 'service' as const },
    text: 'Your change is confirmed.',
    effects: {
      fingerprint: { scope: 'outbound.email', key: KEY, expiresAt: '2026-03-05T00:00:00.000Z' },
    },
  };

  const first = await decisions.evaluateContent(base);
  const emptySubject = await decisions.evaluateContent({ ...base, subject: '' });

  assert.equal(first.decision.outcome, 'allow');
  assert.equal(emptySubject.decision.outcome, 'block');
  assert.equal(emptySubject.decision.winningRule, 'replay_conflict');
  assert.equal(emptySubject.decision.previousDecisionId, first.decision.decisionId);
});

test('admission with a durable effect requires a key rather than an unkeyed hash', async () => {
  const { store, decisions } = service();
  const result = await decisions.evaluateContent({
    companyId: COMPANY,
    logicalRequestId: LOGICAL,
    stage: 'intake',
    direction: 'inbound',
    actor: ACTOR,
    text: 'Move me to Friday',
    effects: { inbox: { channel: 'web_chat', deliveryRef: 'delivery-1' } },
  });
  assert.equal(result.decision.outcome, 'block');
  assert.equal(result.decision.winningRule, 'guard_key_missing');
  assert.equal(store.checkpoints().length, 0);
});

test('a malformed stored settings revision blocks instead of falling back to the default', async () => {
  const { store, decisions } = service();
  // Seed a revision that violates the ceiling as if an older writer had stored it.
  store.seedRevision({ ...revision, limits: { messageBodyCodeUnits: 9000 } } as unknown as GuardSettingsRevision);
  const result = await decisions.evaluateContent({
    companyId: COMPANY,
    logicalRequestId: LOGICAL,
    stage: 'intake',
    direction: 'inbound',
    actor: ACTOR,
    text: 'hello',
  });
  assert.equal(result.decision.outcome, 'block');
  assert.equal(result.decision.winningRule, 'guard_settings_unavailable');
});

test('a failed transaction leaves no decision or checkpoint behind', async () => {
  const { store } = service();
  const decision = buildGuardDecision({
    companyId: COMPANY,
    logicalRequestId: LOGICAL,
    evaluationSequence: 1,
    stage: 'intake',
    direction: 'inbound',
    actor: ACTOR,
    settingsRevision: 0,
    detectorRelease: GUARD_DETECTOR_RELEASE,
    outcome: 'allow',
    winningRule: 'allowed',
    reasonCodes: ['allowed'],
    checkedRules: ['allowed'],
    occurredAt: NOW,
  });
  await assert.rejects(
    store.unitOfWork.transaction(COMPANY, async (scope) => {
      await scope.decisions.append(decision);
      throw new Error('simulated crash before commit');
    }),
    /simulated crash/,
  );
  assert.equal(store.decisions().length, 0);
});

test('an allowed booking records one decision and the authoritative quote binding', async () => {
  const { store, decisions } = service();
  const request = {
    proposal: {
      companyId: COMPANY,
      caseId: CASE,
      proposalId: PROPOSAL,
      action: 'booking.update' as const,
      parameters,
      parametersDigest: parametersDigest(parameters),
    },
    quote,
    logicalRequestId: LOGICAL,
    actor: { kind: 'automation' as const },
    now: NOW,
    tenantLimitMinor: 5000,
  };
  const first = await decisions.evaluateBooking(request);
  const second = await decisions.evaluateBooking(request);

  assert.equal(first.result.outcome, 'allow');
  assert.equal(first.decision.outcome, 'allow');
  assert.equal(first.decision.stage, 'preparation');
  assert.equal(first.decision.businessDecisionId, undefined);
  assert.equal(store.quotes().length, 1);
  assert.equal(store.quotes()[0].feeMinor, 1500);
  assert.equal(second.replayed, true);
  assert.equal(second.decision.decisionId, first.decision.decisionId);
});

test('an over-ceiling booking is refused and records no quote binding', async () => {
  const { store, decisions } = service();
  const over = { ...parameters, feeMinor: 5001 };
  const result = await decisions.evaluateBooking({
    proposal: {
      companyId: COMPANY,
      caseId: CASE,
      proposalId: PROPOSAL,
      action: 'booking.update',
      parameters: over,
      parametersDigest: parametersDigest(over),
    },
    quote: { ...quote, fee: { amountMinor: 5001, currency: 'AUD' } },
    logicalRequestId: LOGICAL,
    actor: { kind: 'automation' },
    now: NOW,
  });
  assert.equal(result.decision.outcome, 'block');
  assert.equal(result.decision.winningRule, 'fee_above_ceiling');
  assert.equal(store.quotes().length, 0);
});

const proposal = {
  companyId: COMPANY,
  caseId: CASE,
  proposalId: PROPOSAL,
  action: 'booking.update' as const,
  parameters,
  parametersDigest: parametersDigest(parameters),
};

/** The same terms as `quote`, read again after the first evaluation. */
const reread: AuthoritativeQuote = {
  ...quote,
  quoteId: '99999999-0000-4000-8000-000000000010',
  issuedAt: '2026-03-04T02:16:00.000Z',
  expiresAt: '2026-03-04T02:36:00.000Z',
};

const LATER = '2026-03-04T02:16:00.000Z';

function booking(over: Partial<Parameters<GuardDecisionService['evaluateBooking']>[0]> = {}) {
  return {
    proposal,
    quote,
    logicalRequestId: LOGICAL,
    actor: { kind: 'automation' as const },
    now: NOW,
    tenantLimitMinor: 5000,
    ...over,
  };
}

test('re-reading unchanged terms recovers the recorded preparation disposition and binding', async () => {
  const { store, decisions } = service();
  const first = await decisions.evaluateBooking(booking());
  // A later turn re-reads the same slot: a new per-slot quote id, a new validity window and a
  // new read timestamp, with no change of terms, booking revision or availability revision.
  const second = await decisions.evaluateBooking(booking({ quote: reread, now: LATER }));

  assert.equal(first.result.outcome, 'allow');
  assert.equal(second.result.outcome, 'allow');
  assert.equal(second.replayed, true);
  assert.equal(second.decision.decisionId, first.decision.decisionId);
  assert.equal(second.result.binding?.quoteId, QUOTE);
  assert.equal(store.decisions().length, 1);
  assert.equal(store.quotes().length, 1);
  assert.equal(store.quotes()[0].quoteId, QUOTE);
  assert.equal(store.quotes()[0].recordedAt, NOW);
});

test('a current quote whose terms moved appends a linked refusal and keeps the original binding', async () => {
  const { store, decisions } = service();
  const first = await decisions.evaluateBooking(booking());
  const changed: AuthoritativeQuote = { ...reread, fee: { amountMinor: 1600, currency: 'AUD' } };
  const second = await decisions.evaluateBooking(booking({ quote: changed, now: LATER }));

  assert.equal(second.result.outcome, 'block');
  assert.equal(second.replayed, false);
  assert.deepEqual(second.result.reasonCodes, ['quote_fee_mismatch']);
  assert.equal(second.decision.evaluationSequence, 2);
  assert.equal(second.decision.previousDecisionId, first.decision.decisionId);
  const stored = decisionsFor(store, COMPANY);
  assert.equal(stored.length, 2);
  assert.equal(stored[0].decisionId, first.decision.decisionId);
  assert.equal(stored[0].outcome, 'allow');
  assert.equal(store.quotes().length, 1);
  assert.equal(store.quotes()[0].quoteId, QUOTE);
});

test('a stored binding at its expiry is refused instead of being re-admitted', async () => {
  const { store, decisions } = service();
  const first = await decisions.evaluateBooking(booking());
  const second = await decisions.evaluateBooking({
    ...booking({ quote: reread, now: quote.expiresAt }),
  });

  assert.equal(second.result.outcome, 'block');
  assert.deepEqual(second.result.reasonCodes, ['quote_expired']);
  assert.equal(second.decision.evaluationSequence, 2);
  assert.equal(second.decision.previousDecisionId, first.decision.decisionId);
  assert.equal(store.quotes()[0].quoteId, QUOTE);
});

test('a changed proposal against a recorded binding is refused rather than rebound', async () => {
  const { store, decisions } = service();
  const first = await decisions.evaluateBooking(booking());
  const raised = { ...parameters, feeMinor: 1600 };
  const second = await decisions.evaluateBooking({
    ...booking({ quote: { ...reread, fee: { amountMinor: 1600, currency: 'AUD' } }, now: LATER }),
    proposal: { ...proposal, parameters: raised, parametersDigest: parametersDigest(raised) },
  });

  assert.equal(second.result.outcome, 'block');
  assert.deepEqual(second.result.reasonCodes, ['quote_not_authoritative']);
  assert.equal(second.decision.previousDecisionId, first.decision.decisionId);
  assert.equal(store.quotes()[0].feeMinor, 1500);
});

test('a re-evaluation under a new settings revision records a fresh allow and keeps the binding', async () => {
  const { store, decisions } = service();
  const first = await decisions.evaluateBooking(booking());
  store.seedRevision({ ...revision, revision: 2, previousRevision: 1 });
  const second = await decisions.evaluateBooking(booking({ quote: reread, now: LATER }));

  assert.equal(second.result.outcome, 'allow');
  assert.equal(second.replayed, false);
  assert.equal(second.decision.settingsRevision, 2);
  assert.equal(second.decision.evaluationSequence, 2);
  assert.equal(second.decision.previousDecisionId, first.decision.decisionId);
  assert.notEqual(second.decision.decisionId, first.decision.decisionId);
  assert.equal(store.decisions().length, 2);
  assert.equal(store.quotes().length, 1);
  assert.equal(store.quotes()[0].quoteId, QUOTE);
  assert.equal(store.quotes()[0].recordedAt, NOW);
});

const outbound = {
  companyId: COMPANY,
  logicalRequestId: LOGICAL,
  stage: 'preparation' as const,
  direction: 'outbound' as const,
  channel: 'web_chat' as const,
  actor: { kind: 'service' as const },
  text: 'Your change is confirmed.',
  effects: {
    fingerprint: { scope: 'outbound.send', key: KEY, expiresAt: '2026-03-05T00:00:00.000Z' },
    outbox: { channel: 'web_chat' as const, recipient: { channel: 'web_chat' as const, address: 'session-0001' } },
  },
};

async function admittedIntent(over: { caseId?: string } = {}) {
  const helpers = service();
  const evaluation = await helpers.decisions.evaluateContent({
    ...outbound,
    ...(over.caseId === undefined ? {} : { caseId: over.caseId }),
  });
  assert.equal(evaluation.decision.outcome, 'allow');
  assert.ok(evaluation.intentId !== undefined);
  return { ...helpers, evaluation };
}

function claim(over: { claimToken?: string; key?: typeof KEY } = {}) {
  return {
    companyId: COMPANY,
    logicalRequestId: LOGICAL,
    claimToken: over.claimToken ?? 'claim-0001',
    claimedAt: NOW,
    leaseExpiresAt: '2026-03-04T02:16:00.000Z',
    ...(over.key === undefined ? { key: KEY } : { key: over.key }),
  };
}

test('a dispatch claim is won once and a live lease is never reclaimed', async () => {
  const { decisions, store } = await admittedIntent();
  const first = await decisions.claimIntent(claim());
  const second = await decisions.claimIntent(claim({ claimToken: 'claim-0002' }));

  assert.equal(first.kind, 'winner');
  assert.equal(second.kind, 'already_claimed');
  assert.equal(store.intents()[0].status, 'claimed');
});

test('an expired claim lease stays fenced and is not resent', async () => {
  const store = createInMemoryGuardStore();
  store.seedRevision(revision);
  let now = NOW;
  const decisions = new GuardDecisionService({
    store: store.unitOfWork,
    clock: { now: () => now },
    ids: { next: () => randomUUID() },
  });
  const evaluation = await decisions.evaluateContent(outbound);
  assert.equal(evaluation.decision.outcome, 'allow');

  const first = await decisions.claimIntent(claim());
  assert.equal(first.kind, 'winner');

  // The lease has run out, but a provider may already hold the message. An expired claim is
  // still fenced: only `pending -> claimed` ever wins, and the intent is left for lookup or
  // operator reconciliation rather than a second send.
  now = '2026-03-04T02:16:01.000Z';
  const second = await decisions.claimIntent(claim({ claimToken: 'claim-0002' }));
  assert.equal(second.kind, 'already_claimed');
  if (second.kind !== 'already_claimed') return;
  assert.equal(second.intent.claimToken, 'claim-0001');
  assert.equal(second.intent.claimExpiresAt, '2026-03-04T02:16:00.000Z');

  const intent = store.intents()[0];
  assert.equal(intent.status, 'claimed');
  assert.equal(intent.claimToken, 'claim-0001');
  assert.equal(decisionsFor(store, COMPANY).filter((row) => row.stage === 'effect_claim').length, 1);
});

test('a claim without the binding key is fenced rather than sent unverified', async () => {
  const { decisions, store } = await admittedIntent();
  const result = await decisions.claimIntent({
    companyId: COMPANY,
    logicalRequestId: LOGICAL,
    claimToken: 'claim-0001',
    claimedAt: NOW,
    leaseExpiresAt: '2026-03-04T02:16:00.000Z',
  });

  assert.deepEqual(result, { kind: 'fenced', reason: 'guard_key_missing' });
  assert.equal(store.intents()[0].status, 'pending');
});

test('a claim under a different key does not match the recorded binding', async () => {
  const { decisions, store } = await admittedIntent();
  const result = await decisions.claimIntent(
    claim({ key: { keyVersion: 'fixture-key-2', secret: 'synthetic-fixture-key-material-0002' } }),
  );

  assert.deepEqual(result, { kind: 'fenced', reason: 'replay_conflict' });
  assert.equal(store.intents()[0].status, 'pending');
});

test('a claim after the active revision changed is fenced and sends nothing', async () => {
  const { decisions, store, evaluation } = await admittedIntent({ caseId: CASE });
  store.seedRevision({ ...revision, revision: 2, previousRevision: 1 });
  const result = await decisions.claimIntent(claim());

  assert.deepEqual(result, { kind: 'fenced', reason: 'authority_missing' });
  assert.equal(store.intents()[0].status, 'pending');

  // The refusal is durable and linked to the preparation decision it contradicts, so a
  // fenced dispatch is visible in the audit instead of being a silent absence.
  const fence = decisionsFor(store, COMPANY).find((row) => row.stage === 'effect_claim');
  assert.ok(fence !== undefined);
  assert.equal(fence.outcome, 'block');
  assert.equal(fence.winningRule, 'authority_missing');
  assert.equal(fence.caseId, CASE);
  assert.equal(fence.previousDecisionId, evaluation.decision.decisionId);
  assert.equal(fence.settingsRevision, 2);
});

test('a claim on a redacted preparation is admitted and records the effect decision', async () => {
  const { store, decisions } = service();
  store.seedRevision(revision);
  const prepared = await decisions.evaluateContent({
    ...outbound,
    caseId: CASE,
    text: 'The change is booked. We will write to guest@example.invalid.',
  });
  assert.equal(prepared.decision.outcome, 'redact');
  assert.ok(prepared.intentId !== undefined);

  const result = await decisions.claimIntent(claim());
  assert.equal(result.kind, 'winner');
  if (result.kind !== 'winner') return;
  // The masked projection is what the intent carries and what the dispatch may send.
  assert.equal(result.intent.fields.text, 'The change is booked. We will write to [email].');

  const effect = decisionsFor(store, COMPANY).find((row) => row.stage === 'effect_claim');
  assert.ok(effect !== undefined);
  assert.equal(effect.decisionId, result.decisionId);
  assert.equal(effect.outcome, 'redact');
  assert.equal(effect.winningRule, 'pii_email');
  assert.equal(effect.caseId, CASE);
  assert.equal(effect.previousDecisionId, prepared.decision.decisionId);
  assert.equal(effect.settingsRevision, 1);
  assert.equal(effect.channel, 'web_chat');
  assert.equal(JSON.stringify(effect).includes('guest@example.invalid'), false);

  // A second attempt is never resubmitted: the live lease is reported, not reclaimed.
  const second = await decisions.claimIntent(claim({ claimToken: 'claim-0002' }));
  assert.equal(second.kind, 'already_claimed');
  assert.equal(decisionsFor(store, COMPANY).filter((row) => row.stage === 'effect_claim').length, 1);
});

test('decision reads are company-scoped and stably paginated', async () => {
  const { decisions } = service();
  for (let index = 0; index < 3; index += 1) {
    await decisions.evaluateContent({
      companyId: COMPANY,
      logicalRequestId: `aaaaaaaa-1111-4111-8111-00000000000${index}`,
      stage: 'intake',
      direction: 'inbound',
      actor: ACTOR,
      text: `message ${index}`,
    });
  }
  await decisions.evaluateContent({
    companyId: OTHER_COMPANY,
    logicalRequestId: 'bbbbbbbb-1111-4111-8111-000000000001',
    stage: 'intake',
    direction: 'inbound',
    actor: ACTOR,
    text: 'other company',
  });

  const firstPage = await decisions.readDecisions(COMPANY, { limit: 2 });
  assert.equal(firstPage.decisions.length, 2);
  assert.ok(firstPage.nextCursor !== undefined);
  const secondPage = await decisions.readDecisions(COMPANY, {
    limit: 2,
    ...(firstPage.nextCursor === undefined ? {} : { cursor: firstPage.nextCursor }),
  });
  assert.equal(secondPage.decisions.length, 1);
  assert.ok(firstPage.decisions.concat(secondPage.decisions).every((row) => row.companyId === COMPANY));

  const other = await decisions.readDecisions(OTHER_COMPANY, { limit: 10 });
  assert.equal(other.decisions.length, 1);
});

test('an exact retry of one case attachment returns the recorded event unchanged', async () => {
  const { store, decisions } = service();
  const messageId = 'aaaaaaaa-0000-4000-8000-000000000002';
  const intake = await decisions.evaluateContent({
    companyId: COMPANY,
    logicalRequestId: LOGICAL,
    stage: 'intake',
    direction: 'inbound',
    channel: 'web_chat',
    actor: ACTOR,
    text: 'Move me to Friday',
    messageId,
    effects: {
      fingerprint: { scope: 'inbound.intake', key: KEY, expiresAt: '2026-03-05T00:00:00.000Z' },
      inbox: { channel: 'web_chat', deliveryRef: 'delivery-1', messageId },
    },
  });
  const first = await decisions.recordAttachment({
    companyId: COMPANY,
    caseId: CASE,
    messageId,
    intakeDecisionId: intake.decision.decisionId,
    at: NOW,
  });
  assert.equal(first.created, true);
  assert.equal(first.decision.previousDecisionId, intake.decision.decisionId);
  assert.equal(first.decision.outcome, intake.decision.outcome);

  // A later retry of the same linkage carries another instant. The recorded row is returned
  // exactly as it was written, so the retry cannot conflict with itself or restate history.
  const retry = await decisions.recordAttachment({
    companyId: COMPANY,
    caseId: CASE,
    messageId,
    intakeDecisionId: intake.decision.decisionId,
    at: '2026-03-04T02:45:00.000Z',
  });
  assert.equal(retry.created, false);
  assert.equal(retry.decision.decisionId, first.decision.decisionId);
  assert.equal(retry.decision.occurredAt, NOW, 'the recorded instant is not regenerated');
  assert.equal(retry.decision.settingsRevision, first.decision.settingsRevision);
  assert.equal(decisionsFor(store, COMPANY).length, 2, 'the intake decision and one attachment');

  // The same message and case can only be linked to the admission that recorded it.
  const otherIntake = await decisions.evaluateContent({
    companyId: COMPANY,
    logicalRequestId: 'aaaaaaaa-1111-4111-8111-000000000009',
    stage: 'intake',
    direction: 'inbound',
    channel: 'web_chat',
    actor: ACTOR,
    text: 'Move me to Friday',
  });
  await assert.rejects(
    decisions.recordAttachment({
      companyId: COMPANY,
      caseId: CASE,
      messageId,
      intakeDecisionId: otherIntake.decision.decisionId,
      at: NOW,
    }),
    /lost a race/,
  );
  assert.equal(decisionsFor(store, COMPANY).length, 3, 'the refused linkage appends nothing');
});

test('the attachment is bound to the message the cited admission covers', async () => {
  const { store, decisions } = service();
  const legacyMessageId = 'aaaaaaaa-0000-4000-8000-000000000011';
  // An admission written before the decision recorded its message id: the durable checkpoint
  // beside the delivery still names the message, which is the evidence a retry can rely on.
  const legacy = await decisions.evaluateContent({
    companyId: COMPANY,
    logicalRequestId: 'aaaaaaaa-1111-4111-8111-00000000000a',
    stage: 'intake',
    direction: 'inbound',
    channel: 'web_chat',
    actor: ACTOR,
    text: 'Move me to Friday',
    effects: {
      fingerprint: { scope: 'inbound.intake.legacy', key: KEY, expiresAt: '2026-03-05T00:00:00.000Z' },
      inbox: { channel: 'web_chat', deliveryRef: 'delivery-legacy', messageId: legacyMessageId },
    },
  });
  assert.equal(legacy.decision.messageId, undefined, 'the decision itself predates the field');
  const legacyLink = await decisions.recordAttachment({
    companyId: COMPANY,
    caseId: CASE,
    messageId: legacyMessageId,
    intakeDecisionId: legacy.decision.decisionId,
    at: NOW,
  });
  assert.equal(legacyLink.created, true);
  // Another message in the same conversation is not what that admission covers.
  await assert.rejects(
    decisions.recordAttachment({
      companyId: COMPANY,
      caseId: CASE,
      messageId: 'aaaaaaaa-0000-4000-8000-000000000012',
      intakeDecisionId: legacy.decision.decisionId,
      at: NOW,
    }),
    /unavailable/,
  );

  // An admission that names no message anywhere cannot substantiate a linkage, so it never
  // attaches one on the caller's word.
  const unscoped = await decisions.evaluateContent({
    companyId: COMPANY,
    logicalRequestId: 'aaaaaaaa-1111-4111-8111-00000000000b',
    stage: 'intake',
    direction: 'inbound',
    channel: 'web_chat',
    actor: ACTOR,
    text: 'Move me to Friday',
  });
  await assert.rejects(
    decisions.recordAttachment({
      companyId: COMPANY,
      caseId: CASE,
      messageId: 'aaaaaaaa-0000-4000-8000-000000000013',
      intakeDecisionId: unscoped.decision.decisionId,
      at: NOW,
    }),
    /unavailable/,
  );
  assert.equal(
    decisionsFor(store, COMPANY).filter((row) => row.previousDecisionId !== undefined).length,
    1,
    'only the substantiated linkage was recorded',
  );
});

test('a prior admission with no message id attaches only through its exact scoped delivery', async () => {
  const { store, decisions } = service();
  const priorMessageId = 'aaaaaaaa-0000-4000-8000-000000000021';
  const sessionId = 'session-fixture-01';
  const clientMessageId = 'aaaaaaaa-0000-4000-8000-000000000022';
  const deliveryRef = `${sessionId}:${clientMessageId}`;
  const logicalRequestId = 'aaaaaaaa-1111-4111-8111-00000000000c';
  // An admission written before either row recorded a message id: the delivery and the logical
  // request are all it names, which is exactly what an authenticated retry can prove.
  const prior = await decisions.evaluateContent({
    companyId: COMPANY,
    logicalRequestId,
    stage: 'intake',
    direction: 'inbound',
    channel: 'web_chat',
    actor: ACTOR,
    text: 'Move me to Friday',
    effects: {
      fingerprint: { scope: 'inbound.intake.prior', key: KEY, expiresAt: '2026-03-05T00:00:00.000Z' },
      inbox: { channel: 'web_chat', deliveryRef },
    },
  });
  const legacyDelivery = {
    channel: 'web_chat' as const,
    deliveryRef,
    logicalRequestId,
    messageId: priorMessageId,
  };

  // The same delivery, named from the session and client delivery the caller authenticated.
  const linked = await decisions.recordAttachment({
    companyId: COMPANY,
    caseId: CASE,
    messageId: priorMessageId,
    intakeDecisionId: prior.decision.decisionId,
    at: NOW,
    legacyDelivery,
  });
  assert.equal(linked.created, true);
  assert.equal(linked.decision.previousDecisionId, prior.decision.decisionId);

  // A different delivery of the same conversation is not this admission, even though the caller
  // asserts the same message: the scoped reference it names resolves to another record.
  const other = await decisions.evaluateContent({
    companyId: COMPANY,
    logicalRequestId: 'aaaaaaaa-1111-4111-8111-00000000000d',
    stage: 'intake',
    direction: 'inbound',
    channel: 'web_chat',
    actor: ACTOR,
    text: 'Move me to Friday',
    effects: {
      fingerprint: { scope: 'inbound.intake.prior2', key: KEY, expiresAt: '2026-03-05T00:00:00.000Z' },
      inbox: { channel: 'web_chat', deliveryRef: `${sessionId}:another-client-message` },
    },
  });
  await assert.rejects(
    decisions.recordAttachment({
      companyId: COMPANY,
      caseId: CASE,
      messageId: 'aaaaaaaa-0000-4000-8000-000000000023',
      intakeDecisionId: other.decision.decisionId,
      at: NOW,
    }),
    /unavailable/,
    'a prior admission with no provenance is never attached on the caller word',
  );
  await assert.rejects(
    decisions.recordAttachment({
      companyId: COMPANY,
      caseId: CASE,
      messageId: 'aaaaaaaa-0000-4000-8000-000000000023',
      intakeDecisionId: other.decision.decisionId,
      at: NOW,
      legacyDelivery: { ...legacyDelivery, messageId: 'aaaaaaaa-0000-4000-8000-000000000023' },
    }),
    /unavailable/,
    'the delivery resolves to another checkpoint, so the cited admission is not the one',
  );
  assert.equal(
    decisionsFor(store, COMPANY).filter((row) => row.previousDecisionId !== undefined).length,
    1,
    'only the substantiated linkage was recorded',
  );
});

test('an attachment whose cited rows name different messages is refused', async () => {
  const { store, decisions } = service();
  const citedMessageId = 'aaaaaaaa-0000-4000-8000-000000000031';
  const admitted = await decisions.evaluateContent({
    companyId: COMPANY,
    logicalRequestId: 'aaaaaaaa-1111-4111-8111-00000000000e',
    stage: 'intake',
    direction: 'inbound',
    channel: 'web_chat',
    actor: ACTOR,
    text: 'Move me to Friday',
    messageId: citedMessageId,
    effects: {
      fingerprint: { scope: 'inbound.intake.conflict', key: KEY, expiresAt: '2026-03-05T00:00:00.000Z' },
      inbox: {
        channel: 'web_chat',
        deliveryRef: 'session-fixture-02:client-message-02',
        messageId: 'aaaaaaaa-0000-4000-8000-000000000032',
      },
    },
  });

  // The decision and the checkpoint beside it disagree, so this admission substantiates neither
  // message and nothing is linked on the strength of one of them.
  await assert.rejects(
    decisions.recordAttachment({
      companyId: COMPANY,
      caseId: CASE,
      messageId: citedMessageId,
      intakeDecisionId: admitted.decision.decisionId,
      at: NOW,
    }),
    /unavailable/,
  );
  assert.equal(
    decisionsFor(store, COMPANY).filter((row) => row.previousDecisionId !== undefined).length,
    0,
    'no linkage was recorded',
  );
});
