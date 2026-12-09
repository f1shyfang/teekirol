import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import {
  GUARD_DETECTOR_RELEASE,
  outboundMessageSchema,
  type GuardSettingsRevision,
  type OutboundMessage,
} from '@teekirol/shared-types';

import {
  GuardDecisionService,
  completePiiRules,
  createChannelContentGuard,
  createInMemoryGuardStore,
  authorizeOutboundProjection,
  outboundProjectionFields,
  projectClaimedMessage,
  type ChannelContentGuard,
  type ChannelGuardScope,
  type GuardFingerprintKey,
  type GuardUnitOfWork,
  type InMemoryGuardStore,
} from '../src/index.js';

/**
 * One decision for the whole outbound projection.
 *
 * A reply delivers more than its body: a next-step summary, a record label, an external
 * reference and a template identity all reach the addressee. These are normal-path invariants
 * for the standalone send shape the transport package ships — the body and every field are one
 * candidate, decided under one revision, bound by one keyed digest and claimed by one dispatch
 * attempt — with the refusals that follow from that: a maskable reference stops the send, a
 * changed field on a sent effect is a linked refusal, and an unchanged retry is a known
 * duplicate rather than a second decision.
 */

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const CASE_ID = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const NOW = '2026-03-04T02:15:00.000Z';
const KEY: GuardFingerprintKey = {
  keyVersion: 'fixture-key-1',
  secret: 'synthetic-fixture-key-material-0001',
};
const SCOPE: ChannelGuardScope = { companyId: COMPANY, channel: 'web_chat', endpointRef: 'chat-session-8f21a0' };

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

interface Harness {
  readonly guard: ChannelContentGuard;
  readonly store: InMemoryGuardStore;
}

function harness(): Harness {
  const store = createInMemoryGuardStore();
  store.seedRevision(revision);
  const unitOfWork: GuardUnitOfWork = {
    transaction: (companyId, work) => store.unitOfWork.transaction(companyId, work),
  };
  const service = new GuardDecisionService({
    store: unitOfWork,
    clock: { now: () => NOW },
    ids: { next: () => randomUUID() },
  });
  return {
    guard: createChannelContentGuard({ service, clock: { now: () => NOW }, key: KEY }),
    store,
  };
}

function reply(overrides: Partial<OutboundMessage> = {}): OutboundMessage {
  return outboundMessageSchema.parse({
    contractVersion: '1.0',
    messageId: '44444444-0000-4000-8000-0000000000ff',
    companyId: COMPANY,
    caseId: CASE_ID,
    to: { channel: 'web_chat', address: 'chat-session-8f21a0' },
    createdAt: NOW,
    status: 'queued',
    content: { kind: 'readback', text: 'Your booking is moved to Friday 6 March at 10:00.' },
    resolutionClaim: {
      kind: 'next_step',
      summary: 'Choose another option or ask to speak with an adviser.',
    },
    ...overrides,
  });
}

test('one decision covers the body and every delivered field, and the claim stores them', async () => {
  const { guard, store } = harness();
  const message = reply();

  const projection = await authorizeOutboundProjection(guard, { message, scope: SCOPE, at: NOW });
  assert.equal(projection.kind, 'projected');
  if (projection.kind !== 'projected') return;

  // The body and the summary are one candidate: one preparation decision and the effect claim
  // that admits the single dispatch attempt, and nothing else — no decision per field.
  assert.deepEqual(
    store.decisions().map((decision) => decision.stage),
    ['preparation', 'effect_claim'],
  );
  const [intent] = store.intents();
  assert.ok(intent !== undefined);
  assert.deepEqual(intent.fields.values, {
    'resolutionClaim.summary': 'Choose another option or ask to speak with an adviser.',
  });
  assert.equal(intent.status, 'claimed');

  // The message handed on is rebuilt from the claim: the stored body, destination and values.
  assert.equal(projection.message.content.text, 'Your booking is moved to Friday 6 March at 10:00.');
  assert.equal(
    projection.message.resolutionClaim.kind === 'next_step'
      ? projection.message.resolutionClaim.summary
      : null,
    'Choose another option or ask to speak with an adviser.',
  );
});

test('a masked prose field is published masked instead of dropping the reply', async () => {
  const { guard, store } = harness();
  const message = reply({
    resolutionClaim: { kind: 'next_step', summary: 'We emailed guest@example.invalid about the change.' },
  });

  const projection = await authorizeOutboundProjection(guard, { message, scope: SCOPE, at: NOW });
  assert.equal(projection.kind, 'projected');
  if (projection.kind !== 'projected') return;

  assert.equal(projection.message.resolutionClaim.kind === 'next_step' && projection.message.resolutionClaim.summary,
    'We emailed [email] about the change.');
  assert.deepEqual(store.intents()[0]?.fields.values, {
    'resolutionClaim.summary': 'We emailed [email] about the change.',
  });
});

test('an exact reference that would be masked blocks the whole projection before the claim', async () => {
  const { guard, store } = harness();
  const message = reply({
    resolutionClaim: {
      kind: 'action_confirmed',
      operationId: '1d2c3b4a-5061-4728-9a0b-1c2d3e4f5061',
      externalReference: 'Reference guest@example.invalid',
    },
  });

  const projection = await authorizeOutboundProjection(guard, { message, scope: SCOPE, at: NOW });

  // A masking of the grounding value would assert something else, so the reply is refused and
  // the only dispatch attempt is never claimed.
  assert.equal(projection.kind, 'refused');
  if (projection.kind !== 'refused') return;
  assert.equal(projection.code, 'protected_term_masked');
  assert.equal(store.intents().length, 0);
  assert.deepEqual(
    store.decisions().map((decision) => [decision.stage, decision.outcome, decision.winningRule]),
    [['preparation', 'block', 'protected_term_masked']],
  );
});

test('a changed field on a sent effect is a linked refusal, and the recorded send stands', async () => {
  const { guard, store } = harness();
  const message = reply();
  const first = await authorizeOutboundProjection(guard, { message, scope: SCOPE, at: NOW });
  assert.equal(first.kind, 'projected');
  if (first.kind !== 'projected') return;
  const settled = await guard.settleOutbound({
    companyId: COMPANY,
    channel: SCOPE.channel,
    endpointRef: SCOPE.endpointRef,
    effectId: message.messageId,
    claimToken: first.claimToken,
    outcome: 'sent',
  });
  assert.equal(settled.kind, 'settled');

  // An unchanged retry is a known duplicate of a definitive send, not a new attempt.
  const retry = await authorizeOutboundProjection(guard, { message, scope: SCOPE, at: NOW });
  assert.equal(retry.kind, 'known_sent');

  // The same reply id delivering a different summary is a conflicting reuse: a linked refusal,
  // with the recorded projection untouched.
  const changed = reply({
    resolutionClaim: { kind: 'next_step', summary: 'The change was not made. Ask us again.' },
  });
  const refused = await authorizeOutboundProjection(guard, { message: changed, scope: SCOPE, at: NOW });
  assert.equal(refused.kind, 'refused');
  if (refused.kind !== 'refused') return;
  assert.equal(refused.code, 'replay_conflict');

  const [preparation, claim] = store.decisions().filter((decision) => decision.direction === 'outbound');
  const refusal = store
    .decisions()
    .find((decision) => decision.outcome === 'block' && decision.stage === 'preparation');
  assert.ok(preparation !== undefined);
  assert.ok(claim !== undefined);
  assert.ok(refusal !== undefined);
  assert.equal(refusal.previousDecisionId, preparation.decisionId);
  assert.deepEqual(store.intents()[0]?.fields.values, {
    'resolutionClaim.summary': 'Choose another option or ask to speak with an adviser.',
  });
});

test('an ambiguous outcome stays a claim, and the unchanged retry is never resent', async () => {
  const { guard, store } = harness();
  const message = reply();
  const first = await authorizeOutboundProjection(guard, { message, scope: SCOPE, at: NOW });
  assert.equal(first.kind, 'projected');

  const retry = await authorizeOutboundProjection(guard, { message, scope: SCOPE, at: NOW });
  assert.equal(retry.kind, 'in_flight');
  assert.equal(store.intents().length, 1);
  const parked = await guard.listParkedOutbound(SCOPE);
  assert.equal(parked.kind, 'listed');
  if (parked.kind !== 'listed') return;
  assert.equal(parked.dispatches.length, 1);
});

test('a claim without the decided value of a delivered field is refused rather than filled in', () => {
  const message = reply();
  const projected = projectClaimedMessage(message, {
    recipient: { channel: 'web_chat', address: 'chat-session-8f21a0' },
    text: message.content.text,
  });
  assert.equal(projected.kind, 'refused');
  if (projected.kind !== 'refused') return;
  assert.equal(projected.code, 'authority_missing');
});

test('a substituted exact value is refused even when the claim carries a value for it', () => {
  const message = reply({
    content: { kind: 'template', text: 'Booking BK-88213 is confirmed.', templateId: 'chat.readback' },
  });
  const projected = projectClaimedMessage(message, {
    recipient: { channel: 'web_chat', address: 'chat-session-8f21a0' },
    text: message.content.text,
    values: {
      'resolutionClaim.summary': 'Choose another option or ask to speak with an adviser.',
      'content.templateId': 'chat.readback.v2',
    },
  });
  assert.equal(projected.kind, 'refused');
  if (projected.kind !== 'refused') return;
  assert.equal(projected.code, 'protected_term_masked');
});

test('the field tuple is stable, ordered and names its exactness', () => {
  const message = reply({
    content: { kind: 'template', text: 'Booking BK-88213 is confirmed.', templateId: 'chat.readback' },
    resolutionClaim: {
      kind: 'action_confirmed',
      operationId: '1d2c3b4a-5061-4728-9a0b-1c2d3e4f5061',
      externalReference: 'BK-88213',
    },
  });
  assert.deepEqual(outboundProjectionFields(message), [
    { key: 'resolutionClaim.externalReference', text: 'BK-88213', exact: true },
    { key: 'content.templateId', text: 'chat.readback', exact: true },
  ]);
});
