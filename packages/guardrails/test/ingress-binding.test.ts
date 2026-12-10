import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { GUARD_DETECTOR_RELEASE, type GuardSettingsRevision } from '@teekirol/shared-types';

import {
  GuardDecisionService,
  completePiiRules,
  createChannelContentGuard,
  createInMemoryGuardStore,
  type ChannelGuardScope,
  type GuardFingerprintKey,
  type GuardUnitOfWork,
  replayFingerprint,
} from '../src/index.js';

/**
 * Ingress binding and the effective envelope cap.
 *
 * A delivery is not only its text. The trusted sender, the route it was addressed on, the
 * attachments it declares, the consent it asserts and the references it carries are the facts
 * the downstream message, the delivery ledger and a later customer action are built from. They
 * are bound with the intake decision and kept in the restricted checkpoint, so a retry either
 * proves it is the same delivery or is refused, and the routing it acts on is the one the first
 * attempt was admitted for.
 *
 * The envelope cap is the second subject here: the size measured on the signed original is the
 * smallest of the code ceiling and the tenant's own limit, decided before any content work, and
 * recorded as a typed scoped refusal rather than acknowledged into a channel that never saw it.
 */

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const NOW = '2026-03-04T02:15:00.000Z';
const KEY: GuardFingerprintKey = { keyVersion: 'fixture-key-1', secret: 'synthetic-fixture-key-material-0001' };
const SCOPE: ChannelGuardScope = { companyId: COMPANY, channel: 'sms', endpointRef: 'sms-endpoint-au' };
const CODE_ENVELOPE_BYTES = 262_144;

function revision(limits: GuardSettingsRevision['limits']): GuardSettingsRevision {
  return {
    contractVersion: '1.0',
    companyId: COMPANY,
    revision: 1,
    publishedAt: NOW,
    publishedBy: { kind: 'operator' },
    previousRevision: null,
    limits,
    pii: completePiiRules(() => 'redact'),
    detectorRelease: GUARD_DETECTOR_RELEASE,
  };
}

function harness(
  options: { readonly limits?: GuardSettingsRevision['limits']; readonly outage?: Error } = {},
) {
  const store = createInMemoryGuardStore();
  if (options.limits !== undefined) store.seedRevision(revision(options.limits));
  let outage: Error | null = options.outage ?? null;
  const unitOfWork: GuardUnitOfWork = {
    async transaction(companyId, work) {
      if (outage !== null) {
        const failure = outage;
        outage = null;
        throw failure;
      }
      return store.unitOfWork.transaction(companyId, work);
    },
  };
  const clock = { now: () => NOW };
  const service = new GuardDecisionService({ store: unitOfWork, clock, ids: { next: () => randomUUID() } });
  const guard = createChannelContentGuard({ service, clock, key: KEY });
  return {
    store,
    service,
    guard,
    failNext(): void {
      outage = new Error('the decision ledger is down');
    },
  };
}

const SENDER = { channel: 'sms', address: '+61412345678' } as const;

function inbound(overrides: Record<string, unknown> = {}) {
  return {
    ...SCOPE,
    eventId: 'sms-provider-0001',
    text: 'Move my booking to Friday',
    delivery: {
      sender: SENDER,
      route: ['+61412345678'],
      consent: { status: 'granted' as const, consentId: '33333333-0000-4000-8000-000000000001' },
    },
    at: NOW,
    ...overrides,
  };
}

test('a retry that keeps the event and text but changes the trusted sender is a conflicting reuse', async () => {
  const { store, guard } = harness();

  const first = await guard.admitInbound(inbound());
  assert.equal(first.kind, 'admit');
  assert.equal(store.checkpoints().length, 1);

  // The same provider event and the same text, presented as another customer of the same
  // company. The ledger (company, channel, sender address, delivery id) would call this a fresh
  // delivery, so the refusal has to happen here, before any of it.
  const changed = await guard.admitInbound(
    inbound({ delivery: { sender: { channel: 'sms', address: '+61400000000' } } }),
  );
  assert.equal(changed.kind, 'refuse');
  if (changed.kind !== 'refuse') return;
  assert.equal(changed.code, 'replay_conflict');

  // One checkpoint, still holding the originally admitted sender, and a second decision that is
  // the linked refusal rather than a replacement.
  assert.equal(store.checkpoints().length, 1);
  assert.equal(store.checkpoints()[0]?.deliveryFacts?.sender?.address, '+61412345678');
  assert.equal(store.decisions().length, 2);
  assert.equal(store.decisions()[1]?.outcome, 'block');
});

test('a resumed delivery acts on the routing the checkpoint recorded, not the retry copy', async () => {
  const { guard } = harness();

  const first = await guard.admitInbound(inbound());
  assert.equal(first.kind, 'admit');
  if (first.kind !== 'admit') return;
  assert.equal(first.delivery?.sender?.address, '+61412345678');

  // The consent evidence is part of the bound tuple: the evidence reference and the instant the
  // consent was captured are what authorize a later customer action, so a retry that asserts
  // different evidence for the same delivery is a conflicting reuse rather than the same one.
  const otherEvidence = await guard.admitInbound(
    inbound({
      delivery: {
        sender: SENDER,
        route: ['+61412345678'],
        consent: { status: 'granted', consentId: '44444444-0000-4000-8000-000000000002' },
      },
    }),
  );
  assert.equal(otherEvidence.kind, 'refuse');
  if (otherEvidence.kind !== 'refuse') return;
  assert.equal(otherEvidence.code, 'replay_conflict');

  // The same evidence again is the same delivery, and what it acts on is what the checkpoint
  // recorded rather than the copy it presented.
  const retry = await guard.admitInbound(
    inbound({
      delivery: {
        sender: SENDER,
        route: ['+61412345678'],
        consent: { status: 'granted', consentId: '33333333-0000-4000-8000-000000000001' },
      },
    }),
  );
  assert.equal(retry.kind, 'admit');
  if (retry.kind !== 'admit') return;
  assert.equal(retry.replayed, true);
  assert.equal(retry.delivery?.consent?.consentId, '33333333-0000-4000-8000-000000000001');
  assert.equal(retry.delivery?.route?.[0], '+61412345678');
});

test('a deferred consent keeps its evidence reference and capture instant across a resume', async () => {
  const { store, guard } = harness();
  const evidence = {
    status: 'granted' as const,
    consentId: '33333333-0000-4000-8000-000000000001',
    capturedAt: '2026-03-04T02:10:00.000Z',
  };

  const first = await guard.admitInbound(
    inbound({ delivery: { sender: SENDER, route: ['+61412345678'], consent: evidence } }),
  );
  assert.equal(first.kind, 'admit');
  if (first.kind !== 'admit') return;
  assert.deepEqual(first.delivery?.consent, evidence);

  // A retry that keeps the status but moves the capture instant is asserting different evidence.
  const moved = await guard.admitInbound(
    inbound({
      delivery: {
        sender: SENDER,
        route: ['+61412345678'],
        consent: { ...evidence, capturedAt: '2026-03-04T02:12:00.000Z' },
      },
    }),
  );
  assert.equal(moved.kind, 'refuse');

  // The recorded evidence is what the checkpoint hands back, so a later send is authorized by
  // the consent that was actually captured.
  const resumed = await guard.admitInbound(
    inbound({ delivery: { sender: SENDER, route: ['+61412345678'], consent: evidence } }),
  );
  assert.equal(resumed.kind, 'admit');
  if (resumed.kind !== 'admit') return;
  assert.equal(resumed.replayed, true);
  assert.deepEqual(resumed.delivery?.consent, evidence);
  assert.deepEqual(store.checkpoints()[0]?.deliveryFacts?.consent, evidence);
});

test('a reply target and a reference chain are separate facts of one delivery', async () => {
  const { guard } = harness();
  const reference = '<CAF1a2b3c4d5e6f7@mail.example.test>';

  // The normal acceptance case: no In-Reply-To at all, one reference this mailbox threads.
  const first = await guard.admitInbound(
    inbound({
      delivery: {
        sender: SENDER,
        route: ['+61412345678'],
        references: [reference],
      },
    }),
  );
  assert.equal(first.kind, 'admit');
  if (first.kind !== 'admit') return;
  assert.equal(first.delivery?.inReplyTo, undefined);
  assert.deepEqual(first.delivery?.references, [reference]);

  // Reading the chain back as a reply target would describe a different delivery, so it is not
  // an equal retry: the reply target is a fact of its own.
  const misread = await guard.admitInbound(
    inbound({
      delivery: {
        sender: SENDER,
        route: ['+61412345678'],
        inReplyTo: reference,
      },
    }),
  );
  assert.equal(misread.kind, 'refuse');

  // The same chain in the same order is the same delivery again.
  const retry = await guard.admitInbound(
    inbound({
      delivery: { sender: SENDER, route: ['+61412345678'], references: [reference] },
    }),
  );
  assert.equal(retry.kind, 'admit');
  if (retry.kind !== 'admit') return;
  assert.equal(retry.replayed, true);
  assert.equal(retry.delivery?.inReplyTo, undefined);
  assert.deepEqual(retry.delivery?.references, [reference]);
});

test('a candidate that binds no delivery facts keeps the fingerprint it always had', async () => {
  const { store, service } = harness();
  // The web intake surface binds no delivery facts. Its candidate is compared by exactly the
  // tuple it was compared by before those facts existed.
  const logicalRequestId = '11111111-1111-4111-8111-111111111111';
  const request = {
    companyId: COMPANY,
    logicalRequestId,
    stage: 'intake' as const,
    direction: 'inbound' as const,
    actor: { kind: 'customer' as const },
    channel: 'web_chat' as const,
    text: 'Where is my booking?',
    at: NOW,
    effects: {
      fingerprint: {
        scope: `web-intake:${logicalRequestId}`,
        key: KEY,
        expiresAt: '2026-03-05T02:15:00.000Z',
      },
      inbox: { channel: 'web_chat' as const, deliveryRef: 'delivery-web-0001', endpointRef: 'chat-session-1' },
    },
  };

  const first = await service.evaluateContent(request);
  assert.equal(first.replayed, false);

  // The recorded digest is the one the same fields produce without a delivery member, so no
  // delivery-absent slot was added to a surface that never bound the facts.
  const legacyTuple = replayFingerprint(
    `web-intake:${logicalRequestId}`,
    {
      companyId: COMPANY,
      logicalRequestId,
      stage: 'intake',
      direction: 'inbound',
      channel: 'web_chat',
      endpointRef: 'chat-session-1',
      text: 'Where is my booking?',
    },
    KEY,
  );
  assert.equal(store.fingerprints()[0]?.candidate, legacyTuple);

  // Binding facts for the same fields is a different candidate, so the two can never be confused.
  const boundTuple = replayFingerprint(
    `web-intake:${logicalRequestId}`,
    {
      companyId: COMPANY,
      logicalRequestId,
      stage: 'intake',
      direction: 'inbound',
      channel: 'web_chat',
      endpointRef: 'chat-session-1',
      text: 'Where is my booking?',
      delivery: { sender: { channel: 'sms', address: '+61412345678' } },
    },
    KEY,
  );
  assert.notEqual(boundTuple, legacyTuple);

  // The same request is an equal replay, not a conflicting reuse.
  const retry = await service.evaluateContent(request);
  assert.equal(retry.replayed, true);
  assert.equal(retry.decision.decisionId, first.decision.decisionId);
});

test('the effective envelope cap is the smallest of the code ceiling and the tenant limit', async () => {
  const { store, guard } = harness({ limits: { callbackEnvelopeBytes: 512 } });

  // Under both caps: permitted, and nothing written.
  const within = await guard.permit({
    ...SCOPE,
    envelopeBytes: 512,
    subjectRef: 'sms-provider-0003',
    at: NOW,
  });
  assert.equal(within.kind, 'permitted');
  assert.equal(store.decisions().length, 0);

  // Between the tenant limit and the code ceiling: the tenant cap is the effective one, and the
  // refusal is durable and scoped under its own immutable code.
  const refused = await guard.permit({
    ...SCOPE,
    envelopeBytes: 513,
    subjectRef: 'sms-provider-0004',
    at: NOW,
  });
  assert.equal(refused.kind, 'refused');
  if (refused.kind !== 'refused') return;
  assert.equal(refused.code, 'callback_envelope_too_large');
  assert.notEqual(refused.decisionId, undefined);
  const [decision] = store.decisions();
  assert.equal(decision?.outcome, 'block');
  assert.deepEqual(decision?.reasonCodes, ['callback_envelope_too_large']);
  assert.equal(decision?.channel, 'sms');
});

test('the code ceiling still refuses a body the tenant never tightened', async () => {
  const { store, guard } = harness();

  const permitted = await guard.permit({
    ...SCOPE,
    envelopeBytes: CODE_ENVELOPE_BYTES,
    subjectRef: 'sms-provider-0005',
    at: NOW,
  });
  assert.equal(permitted.kind, 'permitted');

  const refused = await guard.permit({
    ...SCOPE,
    envelopeBytes: CODE_ENVELOPE_BYTES + 1,
    subjectRef: 'sms-provider-0006',
    at: NOW,
  });
  assert.equal(refused.kind, 'refused');
  assert.equal(store.decisions().length, 1);
});

test('a cap refusal that cannot be recorded is a retry, never an acknowledgement', async () => {
  const { guard, failNext } = harness({ limits: { callbackEnvelopeBytes: 512 } });

  failNext();
  const verdict = await guard.permit({
    ...SCOPE,
    envelopeBytes: 4_096,
    subjectRef: 'sms-provider-0007',
    at: NOW,
  });
  assert.equal(verdict.kind, 'unavailable');
});

test('a scoped refusal on a measured callback records the envelope code, not the content reason', async () => {
  const { store, guard } = harness({ limits: { callbackEnvelopeBytes: 512 } });

  // An over-cap callback whose normalisation refusal would otherwise be recorded as a content
  // rule: the immutable bound is what stopped it, so that is what the ledger says.
  const over = await guard.recordRefusal({
    ...SCOPE,
    subjectRef: 'wamid.OVERSIZE0001',
    reason: 'content_only_placeholders',
    direction: 'inbound',
    envelopeBytes: 4_096,
    at: NOW,
  });
  assert.equal(over.kind, 'recorded');
  assert.deepEqual(store.decisions()[0]?.reasonCodes, ['callback_envelope_too_large']);

  // Under the cap the channel's own reason stands.
  const within = await guard.recordRefusal({
    ...SCOPE,
    subjectRef: 'wamid.OVERSIZE0002',
    reason: 'content_only_placeholders',
    direction: 'inbound',
    envelopeBytes: 512,
    at: NOW,
  });
  assert.equal(within.kind, 'recorded');
  assert.deepEqual(store.decisions()[1]?.reasonCodes, ['content_only_placeholders']);
});
