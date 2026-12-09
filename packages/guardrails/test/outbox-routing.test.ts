import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import {
  GUARD_DETECTOR_RELEASE,
  checkedProjectionSchema,
  guardOutboxFieldsSchema,
  guardOutboundProviderRoutingSchema,
  guardSanitizedFieldsOf,
  type GuardSettingsRevision,
} from '@teekirol/shared-types';

import {
  GuardDecisionService,
  completePiiRules,
  createChannelContentGuard,
  createInMemoryGuardStore,
  outboxBindingDigest,
  replayFingerprint,
  type ChannelGuardScope,
  type ChannelOutboundGuardInput,
  type ChannelOutboundVerdict,
  type GuardFingerprintKey,
  type GuardUnitOfWork,
  type InMemoryGuardStore,
} from '../src/index.js';

/**
 * The restricted provider route of one outbound effect.
 *
 * A spoken reply leaves through one call on one provisioned number, and a mail reply leaves from
 * one authorised mailbox under one reply target. Those are routing facts, not customer content:
 * they are bound with the send intent in the restricted outbox document, handed back with the won
 * claim, and never written into a decision, an audit event or a detector input. These tests pin
 * the three properties that make the binding worth having:
 *
 * - the route round-trips through the keyed candidate, the stored digest and the won claim;
 * - a route that changes under the same effect is a linked refusal, and a route for another
 *   channel records one scoped routing_material_missing block and no intent or claim;
 * - an intent that carries no route is still an intent (an old digest still proves it), and its
 *   claim reports the absence instead of inventing a route.
 */

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const CASE = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const NUMBER_ID = '5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const MAILBOX_ID = '6b2c3d4e-5f6a-4b7c-8d9e-0f1a2b3c4d5e';
const NOW = '2026-03-04T02:15:00.000Z';
const EFFECT = '44444444-0000-4000-8000-000000000011';

/** Synthetic route values. Neither may appear in a decision, a projection or a detector input. */
const SERVICE_NUMBER = '+61299990001';
const CALL_SENTINEL = 'voice-call-route-sentinel7';
const SMTP_SENTINEL = 'support-route-sentinel@acme.example.test';
const REPLY_TARGET = '<route-sentinel-parent@acme.example.test>';

const KEY: GuardFingerprintKey = {
  keyVersion: 'fixture-key-1',
  secret: 'synthetic-fixture-key-material-0001',
};

const VOICE_SCOPE: ChannelGuardScope = {
  companyId: COMPANY,
  channel: 'voice',
  endpointRef: NUMBER_ID,
};
const EMAIL_SCOPE: ChannelGuardScope = {
  companyId: COMPANY,
  channel: 'email',
  endpointRef: MAILBOX_ID,
};
const VOICE_RECIPIENT = { channel: 'voice' as const, address: '+61412345678' };
const EMAIL_RECIPIENT = { channel: 'email' as const, address: 'customer@example.test' };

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

function harness(): { store: InMemoryGuardStore; guard: ReturnType<typeof createChannelContentGuard> } {
  const store = createInMemoryGuardStore();
  store.seedRevision(revision);
  const unitOfWork: GuardUnitOfWork = {
    async transaction(companyId, work) {
      return store.unitOfWork.transaction(companyId, work);
    },
  };
  const service = new GuardDecisionService({
    store: unitOfWork,
    clock: { now: () => NOW },
    ids: { next: () => randomUUID() },
  });
  return {
    store,
    guard: createChannelContentGuard({ service, clock: { now: () => NOW }, key: KEY }),
  };
}

function voiceRouting(callId = CALL_SENTINEL) {
  return { channel: 'voice' as const, serviceNumber: SERVICE_NUMBER, callId };
}

function emailRouting(inReplyTo = REPLY_TARGET) {
  return {
    channel: 'email' as const,
    from: SMTP_SENTINEL,
    inReplyTo,
    references: [inReplyTo],
  };
}

function authorized(verdict: ChannelOutboundVerdict): Extract<ChannelOutboundVerdict, { kind: 'authorized' }> {
  assert.equal(verdict.kind, 'authorized');
  if (verdict.kind !== 'authorized') throw new Error('unreachable: asserted authorized');
  return verdict;
}

function voiceInput(overrides: Partial<ChannelOutboundGuardInput> = {}): ChannelOutboundGuardInput {
  return {
    ...VOICE_SCOPE,
    effectId: EFFECT,
    recipient: VOICE_RECIPIENT,
    text: 'Your refund is still being settled.',
    providerRouting: voiceRouting(),
    at: NOW,
    ...overrides,
  };
}

test('the stored voice route round-trips through the won claim and stays out of the decision', async () => {
  const { store, guard } = harness();

  const verdict = authorized(await guard.authorizeOutbound(voiceInput()));

  assert.deepEqual(verdict.providerRouting, voiceRouting());
  // The admitted content document is exactly the sanitized projection: the route is a sibling of
  // the content, never a member of it.
  assert.equal('providerRouting' in verdict.fields, false);
  assert.equal(verdict.fields.text, 'Your refund is still being settled.');

  const [intent] = store.intents();
  assert.ok(intent !== undefined);
  assert.deepEqual(intent.fields.providerRouting, voiceRouting());
  assert.equal(intent.channel, 'voice');

  // No decision, no audit event and no detector input can carry the route: the ledger is
  // content-free and route-free, and the route values appear nowhere in it.
  const ledger = JSON.stringify(store.decisions());
  assert.equal(ledger.includes(CALL_SENTINEL), false);
  assert.equal(ledger.includes(SERVICE_NUMBER), false);
  // The checked projection is a content document: a route inside its fields is not a shape it
  // accepts, so a writer cannot smuggle one in beside the admitted body.
  const smuggled = checkedProjectionSchema.safeParse({
    contractVersion: '1.0',
    projectionId: '11111111-0000-4000-8000-000000000001',
    companyId: COMPANY,
    direction: 'outbound',
    stage: 'preparation',
    logicalRequestId: '22222222-0000-4000-8000-000000000002',
    settingsRevision: 1,
    rulesetRelease: 'guard.rules.2',
    detectorRelease: GUARD_DETECTOR_RELEASE,
    fields: {
      text: 'Your refund is still being settled.',
      providerRouting: voiceRouting(),
    },
    decisionIds: ['33333333-0000-4000-8000-000000000003'],
    bindingDigest: `hmac-sha256:${'a'.repeat(64)}`,
    issuedAt: NOW,
  });
  assert.equal(smuggled.success, false);
});

test('the stored email route round-trips with its exact reply target and references', async () => {
  const { store, guard } = harness();

  const verdict = authorized(
    await guard.authorizeOutbound({
      ...EMAIL_SCOPE,
      effectId: EFFECT,
      recipient: EMAIL_RECIPIENT,
      subject: 'Re: Your booking',
      text: 'Friday 6 March at 09:00 is available.',
      providerRouting: emailRouting(),
      caseId: CASE,
      at: NOW,
    }),
  );

  assert.deepEqual(verdict.providerRouting, emailRouting());
  const [intent] = store.intents();
  assert.deepEqual(intent?.fields.providerRouting, emailRouting());
  assert.equal(JSON.stringify(store.decisions()).includes(REPLY_TARGET), false);
  assert.equal(JSON.stringify(store.decisions()).includes(SMTP_SENTINEL), false);
});

test('a route that changes under the same effect is a linked refusal, not a second send', async () => {
  const { store, guard } = harness();
  authorized(await guard.authorizeOutbound(voiceInput()));

  // Same effect, same body, same recipient — a different call. The keyed candidate proves this is
  // another send, so the recorded intent stands and nothing second is stored or claimed.
  const drifted = await guard.authorizeOutbound({
    ...voiceInput(),
    providerRouting: voiceRouting('voice-call-route-sentinel8'),
  });
  assert.equal(drifted.kind, 'withhold');
  if (drifted.kind === 'withhold') assert.equal(drifted.code, 'replay_conflict');
  assert.equal(store.intents().length, 1);
  assert.equal(store.intents()[0]?.status, 'claimed');

  // The same effect re-presented unchanged is the attempt already in flight, never a resend.
  const again = await guard.authorizeOutbound(voiceInput());
  assert.equal(again.kind, 'in_flight');
});

test('a route for another channel records one scoped refusal and no intent or claim', async () => {
  const { store, guard } = harness();

  const verdict = await guard.authorizeOutbound({
    ...EMAIL_SCOPE,
    effectId: EFFECT,
    recipient: EMAIL_RECIPIENT,
    text: 'Friday 6 March at 09:00 is available.',
    // A spoken route presented for a mail send.
    providerRouting: voiceRouting(),
    at: NOW,
  });

  assert.equal(verdict.kind, 'withhold');
  if (verdict.kind === 'withhold') assert.equal(verdict.code, 'routing_material_missing');

  // The refusal is durable before the caller is answered, and it is the only record: the route
  // is refused in the effect's own scope, so the block is attributable and nothing downstream —
  // no intent, no claim — was ever created.
  const decisions = store.decisions();
  assert.equal(decisions.length, 1);
  const [refusal] = decisions;
  assert.equal(refusal?.companyId, COMPANY);
  assert.equal(refusal?.channel, 'email');
  assert.equal(refusal?.stage, 'effect_claim');
  assert.equal(refusal?.direction, 'outbound');
  assert.equal(refusal?.outcome, 'block');
  assert.equal(refusal?.winningRule, 'routing_material_missing');
  assert.deepEqual(refusal?.reasonCodes, ['routing_material_missing']);
  assert.equal(store.intents().length, 0);
});

test('an intent that carries no route keeps the digest and candidate it already had', async () => {
  const scope = 'ch-out:fixture';
  const candidate = {
    companyId: COMPANY,
    logicalRequestId: 'aaaaaaaa-1111-4111-8111-000000000001',
    stage: 'preparation' as const,
    direction: 'outbound' as const,
    channel: 'email' as const,
    endpointRef: MAILBOX_ID,
    recipient: EMAIL_RECIPIENT,
    text: 'Friday 6 March at 09:00 is available.',
  };
  const digestInput = {
    companyId: COMPANY,
    logicalRequestId: candidate.logicalRequestId,
    channel: 'email' as const,
    recipient: EMAIL_RECIPIENT,
    decisionId: '33333333-0000-4000-8000-000000000003',
    fields: { text: 'Friday 6 March at 09:00 is available.' },
  };

  // The digest a row written before this member existed carries is byte-for-byte the digest the
  // current code computes for the same intent, so an unaffected record still verifies.
  assert.equal(
    outboxBindingDigest(digestInput, KEY),
    outboxBindingDigest({ ...digestInput, providerRouting: undefined }, KEY),
  );
  assert.equal(
    replayFingerprint(scope, candidate, KEY),
    replayFingerprint(scope, { ...candidate, providerRouting: undefined }, KEY),
  );
  // A recorded route is part of both bindings: removing it, or naming another one, is not equal.
  assert.notEqual(
    outboxBindingDigest({ ...digestInput, providerRouting: emailRouting() }, KEY),
    outboxBindingDigest(digestInput, KEY),
  );
  assert.notEqual(
    replayFingerprint(scope, { ...candidate, providerRouting: emailRouting() }, KEY),
    replayFingerprint(scope, candidate, KEY),
  );
});

test('an old pending intent with no recorded route reports its absence instead of a route', async () => {
  const { store, guard } = harness();

  // Written by a build before routes were bound: the intent itself, its digest and its candidate
  // are exactly what that build stored.
  const verdict = authorized(
    await guard.authorizeOutbound({
      ...EMAIL_SCOPE,
      effectId: EFFECT,
      recipient: EMAIL_RECIPIENT,
      text: 'Friday 6 March at 09:00 is available.',
      at: NOW,
    }),
  );
  assert.equal(verdict.providerRouting, undefined);
  assert.equal('providerRouting' in verdict.fields, false);
  assert.equal(store.intents().length, 1);

  // Presenting a route now cannot be absorbed into that intent: it is a different candidate.
  const routed = await guard.authorizeOutbound({
    ...EMAIL_SCOPE,
    effectId: EFFECT,
    recipient: EMAIL_RECIPIENT,
    text: 'Friday 6 March at 09:00 is available.',
    providerRouting: emailRouting(),
    at: NOW,
  });
  assert.equal(routed.kind, 'withhold');
  if (routed.kind === 'withhold') assert.equal(routed.code, 'replay_conflict');
  assert.equal(store.intents().length, 1);
  assert.equal(store.intents()[0]?.fields.providerRouting, undefined);
});

test('the route shapes are bounded and typed, and the outbox document accepts only a known route', () => {
  assert.equal(guardOutboundProviderRoutingSchema.safeParse(voiceRouting()).success, true);
  assert.equal(guardOutboundProviderRoutingSchema.safeParse(emailRouting()).success, true);

  // An unbounded or unknown value is not a route: a national-format number, a call id that is not
  // log-safe, an extra member, and a reference chain past its bound are all refused.
  assert.equal(
    guardOutboundProviderRoutingSchema.safeParse({ ...voiceRouting(), serviceNumber: '0299990001' }).success,
    false,
  );
  assert.equal(
    guardOutboundProviderRoutingSchema.safeParse({ ...voiceRouting(), callId: 'bad call id\r\n' }).success,
    false,
  );
  assert.equal(
    guardOutboundProviderRoutingSchema.safeParse({ ...voiceRouting(), extra: 'nope' }).success,
    false,
  );
  assert.equal(
    guardOutboundProviderRoutingSchema.safeParse({
      ...emailRouting(),
      references: Array.from({ length: 11 }, (_value, index) => `<ref-${index}@acme.example.test>`),
    }).success,
    false,
  );

  // The restricted outbox document is the sanitized projection plus one optional route.
  assert.equal(
    guardOutboxFieldsSchema.safeParse({
      text: 'Friday 6 March at 09:00 is available.',
      providerRouting: emailRouting(),
    }).success,
    true,
  );
  assert.equal(
    guardOutboxFieldsSchema.safeParse({
      text: 'Friday 6 March at 09:00 is available.',
      providerRouting: { channel: 'sms', from: SMTP_SENTINEL },
    }).success,
    false,
  );
  // The content document a projection reader consumes still has no route member.
  assert.equal(
    JSON.stringify(
      guardSanitizedFieldsOf({
        text: 'Friday 6 March at 09:00 is available.',
        providerRouting: emailRouting(),
      }),
    ),
    JSON.stringify({ text: 'Friday 6 March at 09:00 is available.' }),
  );
});
