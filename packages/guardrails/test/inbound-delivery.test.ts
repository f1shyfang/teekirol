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
  type ChannelInboundDeliveryInput,
  type GuardFingerprintKey,
  type GuardUnitOfWork,
  type InMemoryGuardStore,
} from '../src/index.js';

/**
 * The witness of one inbound original, against the checkpoint that original admitted.
 *
 * A delivery is bound before any provider I/O, and the checkpoint an admission commits is only
 * ever resumed against the witness *that admission* recorded. These tests are about the boundary
 * between the two: a retry with a checkpoint in front of it compares, it never claims, so an
 * absent, lapsed or rotated-key row leaves the delivery unproven for good instead of being
 * replaced by a witness that would name the older checkpoint afterwards.
 */

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const NUMBER_ID = '5a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d';
const EVENT = 'voice-event-0042';
const CALL = 'voice-call-fixture01';
const NOW = '2026-03-04T02:15:00.000Z';
/** Two days on: past the day a witness row is comparable for. */
const LATER = '2026-03-06T02:15:00.000Z';
const WITNESS_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The delivery witness scope the channel derives, for counting the claims it makes. */
const WITNESS_SCOPE = 'ch-delivery:';

const KEY: GuardFingerprintKey = {
  keyVersion: 'fixture-key-1',
  secret: 'synthetic-fixture-key-material-0001',
};
const SCOPE: ChannelGuardScope = { companyId: COMPANY, channel: 'voice', endpointRef: NUMBER_ID };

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

/** The exact original one voice callback presents: call, event, asset, duration, format, offset. */
function delivery(at: string): ChannelInboundDeliveryInput {
  return {
    ...SCOPE,
    callId: CALL,
    eventId: EVENT,
    audio: { assetId: 'rec-fixture-0001', durationMs: 8000, format: 'audio/wav', offsetMs: 1600 },
    at,
  };
}

function harness(
  options: {
    readonly store?: InMemoryGuardStore;
    readonly key?: GuardFingerprintKey;
    readonly now?: () => string;
    /**
     * Present the delivery witness as gone, as retention trimming the row or a restore can
     * leave it: the checkpoint is still there and no row can prove the original it was taken
     * for.
     */
    readonly withoutWitness?: boolean;
  } = {},
) {
  const store = options.store ?? createInMemoryGuardStore();
  store.seedRevision(revision);
  const now = options.now ?? (() => NOW);
  const claims: string[] = [];
  const unitOfWork: GuardUnitOfWork = {
    async transaction(companyId, work) {
      return store.unitOfWork.transaction(companyId, (scope) =>
        work({
          ...scope,
          fingerprints: {
            find: (callCompanyId, witnessScope) =>
              options.withoutWitness === true && witnessScope.startsWith(WITNESS_SCOPE)
                ? Promise.resolve(null)
                : scope.fingerprints.find(callCompanyId, witnessScope),
            claim: (input) => {
              claims.push(input.scope);
              return scope.fingerprints.claim(input);
            },
          },
        }),
      );
    },
  };
  const service = new GuardDecisionService({
    store: unitOfWork,
    clock: { now },
    ids: { next: () => randomUUID() },
  });
  const guard = createChannelContentGuard({ service, clock: { now }, key: options.key ?? KEY });
  /** The claims made against the delivery witness only; the intake content has its own scope. */
  const witnessClaims = () => claims.filter((scope) => scope.startsWith(WITNESS_SCOPE));
  return { store, guard, witnessClaims };
}

/** Admit one turn under the original, so the delivery has a durable checkpoint. */
async function admit(guard: ReturnType<typeof harness>['guard']): Promise<void> {
  const admitted = await guard.admitInbound({
    ...SCOPE,
    eventId: EVENT,
    text: 'Move my booking to Friday',
    at: NOW,
  });
  assert.equal(admitted.kind, 'admit');
}

test('a checkpoint is resumed only against the live witness its own admission recorded', async () => {
  let now = NOW;
  const { store, guard, witnessClaims } = harness({ now: () => now });

  const first = await guard.bindInboundDelivery(delivery(NOW));
  assert.equal(first.kind, 'fresh');
  await admit(guard);

  // The delivery witness, alongside the scope the intake content is bound to, both bounded by
  // the one window a comparison is meaningful for.
  const admittedRows = store.fingerprints();
  assert.equal(admittedRows.length, 2);
  assert.equal(
    admittedRows.every(
      (row) => row.expiresAt === new Date(Date.parse(NOW) + WITNESS_WINDOW_MS).toISOString(),
    ),
    true,
  );
  assert.equal(witnessClaims().length, 1, 'the first sight of the original is recorded');

  // Inside the window the same original is proven, and the checked turn is what resumes.
  const resumed = await guard.bindInboundDelivery(delivery(NOW));
  assert.equal(resumed.kind, 'resume');
  if (resumed.kind !== 'resume') return;
  assert.equal(resumed.text, 'Move my booking to Friday');
  assert.equal(witnessClaims().length, 1, 'a retry compares the recorded witness, it does not claim');

  // Two days on, the row can no longer prove the original. The checkpoint it belongs to is not
  // resumed, and this attempt records no witness that could name it.
  now = LATER;
  const lapsed = await guard.bindInboundDelivery(delivery(LATER));
  assert.equal(lapsed.kind, 'unproven');
  assert.equal(witnessClaims().length, 1, 'an existing checkpoint is never re-witnessed');
  assert.deepEqual(
    store.fingerprints(),
    admittedRows,
    'the lapsed witness is neither replaced nor refreshed',
  );

  // And it is unproven again: the retry cannot be resumed against a row this attempt wrote.
  const again = await guard.bindInboundDelivery(delivery(LATER));
  assert.equal(again.kind, 'unproven');
  assert.equal(witnessClaims().length, 1);
  assert.deepEqual(store.fingerprints(), admittedRows);
  assert.equal(store.checkpoints()[0]?.status, 'pending', 'the admitted checkpoint is untouched');
});

test('a checkpoint with no witness row stays unproven and no row is created for it', async () => {
  const { store, guard, witnessClaims } = harness({ withoutWitness: true });

  assert.equal((await guard.bindInboundDelivery(delivery(NOW))).kind, 'fresh');
  await admit(guard);
  const admittedRows = store.fingerprints();

  // The row the admission wrote is gone. The checkpoint is still here, and nothing in this
  // store can now prove which original it was taken for — on every attempt, not just this one.
  assert.equal((await guard.bindInboundDelivery(delivery(NOW))).kind, 'unproven');
  assert.equal((await guard.bindInboundDelivery(delivery(NOW))).kind, 'unproven');

  assert.equal(witnessClaims().length, 1, 'no witness is written to replace the missing one');
  assert.deepEqual(store.fingerprints(), admittedRows, 'the store is left exactly as it was');
  assert.equal(store.checkpoints().length, 1, 'the admitted checkpoint is still the only one');
  assert.equal(store.checkpoints()[0]?.status, 'pending');
});

test('a checkpoint is not re-witnessed under a rotated key version', async () => {
  const admitted = harness();
  assert.equal((await admitted.guard.bindInboundDelivery(delivery(NOW))).kind, 'fresh');
  await admit(admitted.guard);
  const admittedRows = admitted.store.fingerprints();

  // The same store, read through a guard whose key version has moved on: the row cannot prove
  // this candidate, and the retry records nothing new under the new version either.
  const rotated = harness({
    store: admitted.store,
    key: { keyVersion: 'fixture-key-2', secret: KEY.secret },
  });

  assert.equal((await rotated.guard.bindInboundDelivery(delivery(NOW))).kind, 'unproven');
  assert.equal((await rotated.guard.bindInboundDelivery(delivery(NOW))).kind, 'unproven');
  assert.equal(rotated.witnessClaims().length, 0, 'the rotated key writes no witness');
  assert.deepEqual(admitted.store.fingerprints(), admittedRows);
});
