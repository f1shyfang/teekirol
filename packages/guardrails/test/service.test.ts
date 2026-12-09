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

async function admittedIntent() {
  const helpers = service();
  const evaluation = await helpers.decisions.evaluateContent(outbound);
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
  const { decisions, store, evaluation } = await admittedIntent();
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
  assert.equal(fence.previousDecisionId, evaluation.decision.decisionId);
  assert.equal(fence.settingsRevision, 2);
});

test('a claim on a redacted preparation is admitted and records the effect decision', async () => {
  const { store, decisions } = service();
  store.seedRevision(revision);
  const prepared = await decisions.evaluateContent({
    ...outbound,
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
