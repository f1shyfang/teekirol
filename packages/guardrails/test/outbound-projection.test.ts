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
  deterministicGuardId,
  outboxBindingDigest,
  createChannelContentGuard,
  createInMemoryGuardStore,
  authorizeOutboundProjection,
  outboundProjectionFields,
  projectClaimedMessage,
  withProjectedFields,
  type ChannelContentGuard,
  type ChannelGuardScope,
  type GuardFingerprintKey,
  type GuardUnitOfWork,
  type InMemoryGuardStore,
} from '../src/index.js';

/**
 * One decision for the whole outbound projection.
 *
 * A reply delivers more than its body: its whole resolution claim — the discriminator, a
 * next-step summary, a record label and its read time, an external reference, the operation it
 * names and the reason an update is still pending — and a template identity all reach the
 * addressee. These are normal-path invariants for the standalone send shape the transport
 * package ships — the body and every field are one candidate, decided under one revision, bound
 * by one keyed digest and claimed by one dispatch attempt — with the refusals that follow from
 * that: a maskable reference stops the send, a changed field on a pending or sent effect is a
 * linked refusal, a claim the stored projection does not reconstruct is withheld, and an
 * unchanged retry is a known duplicate rather than a second decision.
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
    'resolutionClaim.kind': 'next_step',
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
    'resolutionClaim.kind': 'next_step',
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
    'resolutionClaim.kind': 'next_step',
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
      'resolutionClaim.kind': 'next_step',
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
    { key: 'resolutionClaim.kind', text: 'action_confirmed', exact: true },
    { key: 'resolutionClaim.operationId', text: '1d2c3b4a-5061-4728-9a0b-1c2d3e4f5061', exact: true },
    { key: 'resolutionClaim.externalReference', text: 'BK-88213', exact: true },
    { key: 'content.templateId', text: 'chat.readback', exact: true },
  ]);
});

/** One legitimate pending claim: an operation id and a reason the contract allows. */
function pending(reason: 'backend_pending' | 'outcome_unknown' | 'awaiting_approval'): OutboundMessage {
  return reply({
    resolutionClaim: {
      kind: 'pending_update',
      operationId: '1d2c3b4a-5061-4728-9a0b-1c2d3e4f5061',
      reason,
    },
  });
}

test('the discriminator and the operation facts are stored with the claim, not just its prose', async () => {
  const { guard, store } = harness();
  const message = pending('backend_pending');

  const projection = await authorizeOutboundProjection(guard, { message, scope: SCOPE, at: NOW });
  assert.equal(projection.kind, 'projected');

  // Two claims that differ only in why the update is pending now produce different field
  // tuples, so they can neither compare equal nor share one recorded decision.
  assert.deepEqual(store.intents()[0]?.fields.values, {
    'resolutionClaim.kind': 'pending_update',
    'resolutionClaim.operationId': '1d2c3b4a-5061-4728-9a0b-1c2d3e4f5061',
    'resolutionClaim.reason': 'backend_pending',
  });
  assert.notDeepEqual(
    outboundProjectionFields(pending('backend_pending')),
    outboundProjectionFields(pending('outcome_unknown')),
  );
});

test('a resumed pending send cannot publish a different recorded reason', async () => {
  const { guard, store } = harness();
  const message = pending('backend_pending');
  const first = await authorizeOutboundProjection(guard, { message, scope: SCOPE, at: NOW });
  assert.equal(first.kind, 'projected');
  const [before] = store.intents();
  assert.ok(before !== undefined);
  const recordedValues = { ...before.fields.values };

  // The second attempt is a legitimate claim in its own right — a different pending reason on
  // the same operation — but it is not the candidate the recorded decision read, so it is a
  // linked refusal instead of a resumed send of the recorded one.
  const changed = await authorizeOutboundProjection(guard, {
    message: pending('awaiting_approval'),
    scope: SCOPE,
    at: NOW,
  });
  assert.equal(changed.kind, 'refused');
  if (changed.kind !== 'refused') return;
  assert.equal(changed.code, 'replay_conflict');

  // The stored record is exactly what it was: one intent, still waiting for its provider
  // answer, with the same values and the same claim token.
  const [after] = store.intents();
  assert.equal(store.intents().length, 1);
  assert.ok(after !== undefined);
  assert.deepEqual(after.fields.values, recordedValues);
  assert.equal(after.status, 'claimed');
  assert.equal(after.claimToken, before.claimToken);
});

test('a settled duplicate keeps its recorded operation facts, and a changed reason is refused', async () => {
  const { guard, store } = harness();
  const message = pending('outcome_unknown');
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
  const recordedValues = { ...(store.intents()[0]?.fields.values ?? {}) };

  // The unchanged retry is the same claim: a known duplicate, never a second decision.
  const retry = await authorizeOutboundProjection(guard, { message, scope: SCOPE, at: NOW });
  assert.equal(retry.kind, 'known_sent');

  // The same effect reporting a different operation fact is not that duplicate.
  const changed = await authorizeOutboundProjection(guard, {
    message: pending('backend_pending'),
    scope: SCOPE,
    at: NOW,
  });
  assert.equal(changed.kind, 'refused');
  if (changed.kind !== 'refused') return;
  assert.equal(changed.code, 'replay_conflict');

  const [after] = store.intents();
  assert.equal(store.intents().length, 1);
  assert.ok(after !== undefined);
  assert.equal(after.status, 'sent');
  assert.deepEqual(after.fields.values, recordedValues);
});

test('the claim is reconstructed from the decided values, never from the caller copy', () => {
  const message = pending('backend_pending');

  // A recorded reason that disagrees with the message is a substituted exact fact: the reply is
  // refused rather than published with either value.
  const substituted = projectClaimedMessage(message, {
    recipient: { channel: 'web_chat', address: 'chat-session-8f21a0' },
    text: message.content.text,
    values: {
      'resolutionClaim.kind': 'pending_update',
      'resolutionClaim.operationId': '1d2c3b4a-5061-4728-9a0b-1c2d3e4f5061',
      'resolutionClaim.reason': 'awaiting_approval',
    },
  });
  assert.equal(substituted.kind, 'refused');
  if (substituted.kind !== 'refused') return;
  assert.equal(substituted.code, 'protected_term_masked');

  // A projection that decided a different claim cannot lend its members to this message.
  const switched = projectClaimedMessage(message, {
    recipient: { channel: 'web_chat', address: 'chat-session-8f21a0' },
    text: message.content.text,
    values: {
      'resolutionClaim.kind': 'next_step',
      'resolutionClaim.summary': 'Choose another option or ask to speak with an adviser.',
    },
  });
  assert.equal(switched.kind, 'refused');
  if (switched.kind !== 'refused') return;
  assert.equal(switched.code, 'protected_term_masked');
});

test('a value the shared contract does not accept is refused rather than typed into a claim', () => {
  const message = pending('backend_pending');

  // The stored values decide the claim on their own. A reason the union does not have, or an
  // operation reference that is not a uuid, is refused instead of being admitted because the
  // TypeScript type of the field happens to be a string.
  const unknownReason = withProjectedFields(
    message,
    new Map([
      ['resolutionClaim.kind', 'pending_update'],
      ['resolutionClaim.operationId', '1d2c3b4a-5061-4728-9a0b-1c2d3e4f5061'],
      ['resolutionClaim.reason', 'rejected_by_backend'],
    ]),
  );
  assert.equal(unknownReason.kind, 'refused');
  if (unknownReason.kind !== 'refused') return;
  assert.equal(unknownReason.code, 'invalid_request_shape');

  const notAnId = withProjectedFields(
    message,
    new Map([
      ['resolutionClaim.kind', 'pending_update'],
      ['resolutionClaim.operationId', 'not-a-uuid'],
      ['resolutionClaim.reason', 'backend_pending'],
    ]),
  );
  assert.equal(notAnId.kind, 'refused');
  if (notAnId.kind !== 'refused') return;
  assert.equal(notAnId.code, 'invalid_request_shape');

  // A discriminator outside the contract is not a claim this build can reconstruct at all.
  const unknownKind = withProjectedFields(
    message,
    new Map([
      ['resolutionClaim.kind', 'refund_settled'],
      ['resolutionClaim.operationId', '1d2c3b4a-5061-4728-9a0b-1c2d3e4f5061'],
      ['resolutionClaim.reason', 'backend_pending'],
    ]),
  );
  assert.equal(unknownKind.kind, 'refused');
  if (unknownKind.kind !== 'refused') return;
  assert.equal(unknownKind.code, 'invalid_request_shape');
});

test('an intent written before claims were typed is withheld, not completed from the caller', async () => {
  const { guard, store } = harness();
  const message = reply({
    resolutionClaim: {
      kind: 'answer_from_record',
      sourceRecord: 'booking-sandbox.bookings',
      readAt: NOW,
    },
  });
  // The record an earlier release wrote for this effect: the record label only, because the
  // discriminator, the read time and the operation facts were not part of its field tuple.
  const logicalRequestId = deterministicGuardId('channel-effect', [
    COMPANY,
    SCOPE.channel,
    SCOPE.endpointRef,
    message.messageId,
  ]);
  const legacyFields = {
    text: message.content.text,
    values: { 'resolutionClaim.sourceRecord': 'booking-sandbox.bookings' },
  };
  const decisionId = randomUUID();
  const recipient = { channel: SCOPE.channel, address: 'chat-session-8f21a0' } as const;
  await store.unitOfWork.transaction(COMPANY, async (scope) => {
    await scope.outbox.put({
      intentId: randomUUID(),
      companyId: COMPANY,
      logicalRequestId,
      channel: SCOPE.channel,
      recipient,
      settingsRevision: 1,
      decisionId,
      fields: legacyFields,
      bindingDigest: outboxBindingDigest(
        { companyId: COMPANY, logicalRequestId, channel: SCOPE.channel, recipient, decisionId, fields: legacyFields },
        KEY,
      ),
      createdAt: NOW,
    });
  });
  const [legacy] = store.intents();
  assert.ok(legacy !== undefined);
  const stored = { ...legacy, fields: { ...legacy.fields } };

  // The complete claim is not in the stored projection, so the retry is a linked refusal: the
  // caller's own claim is not consulted and the legacy row is left exactly as it was.
  const resumed = await authorizeOutboundProjection(guard, { message, scope: SCOPE, at: NOW });
  assert.equal(resumed.kind, 'refused');
  if (resumed.kind !== 'refused') return;
  assert.equal(resumed.code, 'replay_conflict');
  const [after] = store.intents();
  assert.equal(store.intents().length, 1);
  assert.deepEqual(after, stored);

  // And the projection itself never fills the missing members in from the message.
  const projected = projectClaimedMessage(message, {
    recipient: { channel: 'web_chat', address: 'chat-session-8f21a0' },
    text: message.content.text,
    values: { 'resolutionClaim.sourceRecord': 'booking-sandbox.bookings' },
  });
  assert.equal(projected.kind, 'refused');
  if (projected.kind !== 'refused') return;
  assert.equal(projected.code, 'authority_missing');
});
