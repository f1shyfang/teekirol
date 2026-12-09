import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import { GUARD_DETECTOR_RELEASE, type GuardSettingsRevision } from '@teekirol/shared-types';

import {
  GuardDecisionService,
  GuardUnavailableError,
  completePiiRules,
  createChannelContentGuard,
  createInMemoryGuardStore,
  type ChannelGuardScope,
  type GuardFingerprintKey,
  type GuardUnitOfWork,
} from '../src/index.js';

/**
 * The intake disposition: durable completion against pending work.
 *
 * These tests exercise the shared store and the channel-facing guard the real adapters use.
 * They are about the transition itself — one fenced completion per delivery, a completed
 * intake that is never returned to pending, a replay that reports which side of the transition
 * it is on — and about the operator lookup that follows an unknown send outcome.
 */

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const OTHER_COMPANY = '5d4c3b2a-1908-4f7e-8d6c-5b4a39281706';
const NOW = '2026-03-04T02:15:00.000Z';
const KEY: GuardFingerprintKey = { keyVersion: 'fixture-key-1', secret: 'synthetic-fixture-key-material-0001' };
const SCOPE: ChannelGuardScope = { companyId: COMPANY, channel: 'whatsapp', endpointRef: '109876543210987' };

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

function harness(
  outage: { pending: Error | null } = { pending: null },
  now: () => string = () => NOW,
) {
  const store = createInMemoryGuardStore();
  store.seedRevision(revision);
  const unitOfWork: GuardUnitOfWork = {
    async transaction(companyId, work) {
      if (outage.pending !== null) {
        const failure = outage.pending;
        outage.pending = null;
        throw failure;
      }
      return store.unitOfWork.transaction(companyId, work);
    },
  };
  const service = new GuardDecisionService({
    store: unitOfWork,
    clock: { now },
    ids: { next: () => randomUUID() },
  });
  const guard = createChannelContentGuard({ service, clock: { now }, key: KEY });
  return { store, service, guard, outage };
}

test('an admitted delivery is pending until exactly one attempt completes it', async () => {
  const { store, guard } = harness();

  const first = await guard.admitInbound({ ...SCOPE, eventId: 'wamid.INTAKE0001', text: 'Move my booking', at: NOW });
  assert.equal(first.kind, 'admit');
  if (first.kind !== 'admit') return;
  assert.equal(first.pending, true);
  assert.equal(first.replayed, false);
  assert.equal(store.checkpoints().length, 1);
  assert.equal(store.checkpoints()[0]?.status, 'pending');

  const completed = await guard.completeInbound({
    ...SCOPE,
    eventId: 'wamid.INTAKE0001',
    completionRef: 'message:canonical-1',
    at: NOW,
  });
  assert.equal(completed.kind, 'completed');
  assert.equal(store.checkpoints()[0]?.status, 'completed');
  assert.equal(store.checkpoints()[0]?.completedAt, NOW);
  assert.equal(store.checkpoints()[0]?.completionToken !== undefined, true);

  // The completion token is a derived digest, never the reference that produced it.
  assert.equal(JSON.stringify(store.checkpoints()).includes('canonical-1'), false);

  const again = await guard.completeInbound({
    ...SCOPE,
    eventId: 'wamid.INTAKE0001',
    completionRef: 'message:canonical-1',
    at: '2026-03-04T02:16:00.000Z',
  });
  assert.equal(again.kind, 'already_completed');
  assert.equal(store.checkpoints()[0]?.completedAt, NOW, 'the first completion stands');
});

test('a replay reports the pending work, then the durable completion, and decides once', async () => {
  const { store, guard } = harness();
  const inbound = { ...SCOPE, eventId: 'wamid.INTAKE0002', text: 'Move my booking to Friday', at: NOW };

  const first = await guard.admitInbound(inbound);
  assert.equal(first.kind, 'admit');
  const pending = await guard.admitInbound(inbound);
  assert.equal(pending.kind, 'admit');
  if (pending.kind !== 'admit') return;
  // A retry before the work is finished is work to resume, not a finished delivery.
  assert.equal(pending.replayed, true);
  assert.equal(pending.pending, true);
  assert.equal(store.decisions().length, 1);

  await guard.completeInbound({ ...SCOPE, eventId: 'wamid.INTAKE0002', completionRef: 'message:canonical-2', at: NOW });

  const finished = await guard.admitInbound(inbound);
  assert.equal(finished.kind, 'admit');
  if (finished.kind !== 'admit') return;
  assert.equal(finished.replayed, true);
  assert.equal(finished.pending, false);
  // The durable outcome keeps serving the recorded sanitized projection.
  assert.equal(finished.text, 'Move my booking to Friday');
  assert.equal(store.decisions().length, 1);
  assert.equal(store.checkpoints().length, 1);
});

test('two attempts racing to complete one delivery produce one completion', async () => {
  const { store, guard } = harness();
  await guard.admitInbound({ ...SCOPE, eventId: 'wamid.INTAKE0003', text: 'Move my booking', at: NOW });

  const [left, right] = await Promise.all([
    guard.completeInbound({ ...SCOPE, eventId: 'wamid.INTAKE0003', completionRef: 'message:a', at: NOW }),
    guard.completeInbound({ ...SCOPE, eventId: 'wamid.INTAKE0003', completionRef: 'message:b', at: NOW }),
  ]);

  const kinds = [left.kind, right.kind].sort();
  assert.deepEqual(kinds, ['already_completed', 'completed']);
  assert.equal(store.checkpoints().length, 1);
  assert.equal(store.checkpoints()[0]?.status, 'completed');
});

test('two attempts racing with the same completion reference still produce one winner', async () => {
  const { store, guard } = harness();
  await guard.admitInbound({ ...SCOPE, eventId: 'wamid.INTAKE0003', text: 'Move my booking', at: NOW });

  // A retry of one delivery names the same downstream reference both times. The winner is the
  // attempt whose transition matched, never the attempt whose derived token happens to equal the
  // stored one, so both attempts cannot report that they finished the work.
  const completion = { ...SCOPE, eventId: 'wamid.INTAKE0003', completionRef: 'message:same-ref', at: NOW };
  const [left, right] = await Promise.all([
    guard.completeInbound(completion),
    guard.completeInbound(completion),
  ]);

  const kinds = [left.kind, right.kind].sort();
  assert.deepEqual(kinds, ['already_completed', 'completed']);
  assert.equal(store.checkpoints().length, 1);
  assert.equal(store.checkpoints()[0]?.status, 'completed');
});

test('a completion names no checkpoint the admission did not write', async () => {
  const { guard } = harness();

  const missing = await guard.completeInbound({
    ...SCOPE,
    eventId: 'wamid.UNKNOWN0001',
    completionRef: 'message:canonical-9',
    at: NOW,
  });

  assert.equal(missing.kind, 'not_found');
});

test('a delivery of another endpoint or company cannot complete this intake', async () => {
  const { guard } = harness();
  await guard.admitInbound({ ...SCOPE, eventId: 'wamid.INTAKE0004', text: 'Move my booking', at: NOW });

  const otherEndpoint = await guard.completeInbound({
    companyId: COMPANY,
    channel: 'whatsapp',
    endpointRef: '109876543210999',
    eventId: 'wamid.INTAKE0004',
    completionRef: 'message:canonical-4',
    at: NOW,
  });
  const otherTenant = await guard.completeInbound({
    companyId: OTHER_COMPANY,
    channel: 'whatsapp',
    endpointRef: SCOPE.endpointRef,
    eventId: 'wamid.INTAKE0004',
    completionRef: 'message:canonical-4',
    at: NOW,
  });

  assert.equal(otherEndpoint.kind, 'not_found');
  assert.equal(otherTenant.kind, 'not_found');
});

test('a completion that cannot be committed is retryable, not an acknowledgement', async () => {
  const { guard, outage } = harness();
  await guard.admitInbound({ ...SCOPE, eventId: 'wamid.INTAKE0005', text: 'Move my booking', at: NOW });

  outage.pending = new Error('the decision ledger is down');
  const failed = await guard.completeInbound({
    ...SCOPE,
    eventId: 'wamid.INTAKE0005',
    completionRef: 'message:canonical-5',
    at: NOW,
  });
  assert.equal(failed.kind, 'unavailable');

  const retried = await guard.completeInbound({
    ...SCOPE,
    eventId: 'wamid.INTAKE0005',
    completionRef: 'message:canonical-5',
    at: NOW,
  });
  assert.equal(retried.kind, 'completed');
});

test('a scoped permit reads the active revision without deciding or writing', async () => {
  const { store, guard, outage } = harness();

  const permitted = await guard.permit(SCOPE);
  assert.equal(permitted.kind, 'permitted');
  if (permitted.kind !== 'permitted') return;
  assert.equal(permitted.settingsRevision, 1);
  assert.equal(store.decisions().length, 0);
  assert.equal(store.checkpoints().length, 0);

  outage.pending = new Error('the settings ledger is down');
  assert.equal((await guard.permit(SCOPE)).kind, 'unavailable');
  // A company with no published revision still answers: the default profile is in force.
  assert.equal((await guard.permit({ ...SCOPE, companyId: OTHER_COMPANY })).kind, 'permitted');
});

test('a permit is refused when the ledger is unreachable, even though the settings read', async () => {
  const store = createInMemoryGuardStore();
  store.seedRevision(revision);
  // A store whose policy is readable but whose decision ledger cannot answer: the window in which
  // a channel would otherwise hand a trusted recording to speech-to-text and only then discover
  // that the admission cannot be recorded.
  const unitOfWork: GuardUnitOfWork = {
    async transaction(companyId, work) {
      return store.unitOfWork.transaction(companyId, (scope) =>
        work({
          ...scope,
          decisions: {
            ...scope.decisions,
            async latest() {
              throw new Error('the decision ledger is down');
            },
          },
        }),
      );
    },
  };
  const service = new GuardDecisionService({
    store: unitOfWork,
    clock: { now: () => NOW },
    ids: { next: () => randomUUID() },
  });
  const guard = createChannelContentGuard({ service, clock: { now: () => NOW }, key: KEY });

  const permitted = await guard.permit(SCOPE);
  assert.equal(permitted.kind, 'unavailable');
  // Nothing was decided or written by the probe.
  assert.equal(store.decisions().length, 0);
  assert.equal(store.checkpoints().length, 0);
});

test('a parked dispatch is listed for review with safe references only', async () => {
  const { store, guard } = harness();
  const effect = {
    ...SCOPE,
    effectId: 'reply-1',
    recipient: { channel: 'whatsapp' as const, address: '+61412345679' },
    text: 'Your booking is moved to Friday.',
    at: NOW,
  };

  const authorized = await guard.authorizeOutbound(effect);
  assert.equal(authorized.kind, 'authorized');
  if (authorized.kind !== 'authorized') return;

  const listed = await guard.listParkedOutbound(SCOPE);
  assert.equal(listed.kind, 'listed');
  if (listed.kind !== 'listed') return;
  assert.equal(listed.dispatches.length, 1);
  const [parked] = listed.dispatches;
  assert.equal(parked?.intentId, authorized.intentId);
  assert.equal(parked?.status, 'claimed');
  assert.equal(parked?.channel, 'whatsapp');
  assert.equal(parked?.needsReview, true);
  assert.equal(parked?.reason, 'unknown_outcome');
  assert.equal(parked?.claimedAt, NOW);

  // Safe references and timestamps only: no address, no body, no claim token.
  const dump = JSON.stringify(listed);
  assert.equal(dump.includes('+61412345679'), false);
  assert.equal(dump.includes('Friday'), false);
  assert.equal(dump.includes(authorized.claimToken), false);
  assert.equal(dump.includes('"recipient"'), false);
  assert.equal(dump.includes('"fields"'), false);

  // A pending intent has not been dispatched, so it is not a parked attempt.
  const second = await guard.authorizeOutbound({
    ...effect,
    effectId: 'reply-2',
    text: 'A second reply.',
  });
  assert.equal(second.kind === 'authorized' || second.kind === 'withhold', true);
  const onlyClaimed = await guard.listParkedOutbound({ ...SCOPE, limit: 10 });
  assert.equal(onlyClaimed.kind, 'listed');
  if (onlyClaimed.kind !== 'listed') return;
  assert.equal(onlyClaimed.dispatches.every((entry) => entry.status !== 'pending'), true);

  // Another tenant sees nothing.
  const other = await guard.listParkedOutbound({ ...SCOPE, companyId: OTHER_COMPANY });
  assert.equal(other.kind, 'listed');
  if (other.kind !== 'listed') return;
  assert.equal(other.dispatches.length, 0);
  assert.equal(store.intents().length, 2);
});

test('only the claim that dispatched an effect may record its definitive outcome', async () => {
  const { store, guard } = harness();
  const effect = {
    ...SCOPE,
    effectId: 'reply-settled',
    recipient: { channel: 'whatsapp' as const, address: '+61412345679' },
    text: 'Your booking is moved to Friday.',
    at: NOW,
  };
  const authorized = await guard.authorizeOutbound(effect);
  assert.equal(authorized.kind, 'authorized');
  if (authorized.kind !== 'authorized') return;

  // A stale or foreign attempt cannot relabel this dispatch: the outcome is written only for the
  // attempt the claim was granted to, so an operator never reads another attempt's answer.
  const foreign = await guard.settleOutbound({
    ...SCOPE,
    effectId: 'reply-settled',
    claimToken: '00000000-0000-4000-8000-000000000000',
    outcome: 'sent',
  });
  assert.equal(foreign.kind, 'fenced');
  const stillParked = await guard.listParkedOutbound(SCOPE);
  assert.equal(stillParked.kind, 'listed');
  if (stillParked.kind !== 'listed') return;
  assert.equal(stillParked.dispatches.length, 1);
  assert.equal(stillParked.dispatches[0]?.status, 'claimed');
  assert.equal(stillParked.dispatches[0]?.settlement, 'claim_only');

  const settled = await guard.settleOutbound({
    ...SCOPE,
    effectId: 'reply-settled',
    claimToken: authorized.claimToken,
    outcome: 'sent',
  });
  assert.equal(settled.kind, 'settled');
  assert.equal(store.intents()[0]?.status, 'sent');

  // A definitive result leaves the review list instead of being described as an unknown outcome,
  // and a later settlement cannot overwrite it.
  const parked = await guard.listParkedOutbound(SCOPE);
  assert.equal(parked.kind, 'listed');
  if (parked.kind !== 'listed') return;
  assert.equal(parked.dispatches.length, 0);
  const rewritten = await guard.settleOutbound({
    ...SCOPE,
    effectId: 'reply-settled',
    claimToken: authorized.claimToken,
    outcome: 'failed',
  });
  assert.equal(rewritten.kind, 'fenced');
  assert.equal(store.intents()[0]?.status, 'sent');
});

test('the parked query applies the status filter before the limit', async () => {
  const { guard } = harness();
  const effect = {
    ...SCOPE,
    effectId: 'reply-older',
    recipient: { channel: 'whatsapp' as const, address: '+61412345679' },
    text: 'An older reply.',
    at: NOW,
  };

  // An older attempt with a definitive answer is recorded first, so it would occupy the page if
  // the limit were applied before the status filter.
  const older = await guard.authorizeOutbound(effect);
  assert.equal(older.kind, 'authorized');
  if (older.kind !== 'authorized') return;
  await guard.settleOutbound({
    ...SCOPE,
    effectId: 'reply-older',
    claimToken: older.claimToken,
    outcome: 'sent',
  });
  const parked = await guard.authorizeOutbound({ ...effect, effectId: 'reply-newer', text: 'A newer reply.' });
  assert.equal(parked.kind, 'authorized');
  if (parked.kind !== 'authorized') return;

  const page = await guard.listParkedOutbound({ ...SCOPE, limit: 1 });
  assert.equal(page.kind, 'listed');
  if (page.kind !== 'listed') return;
  assert.equal(page.dispatches.length, 1);
  assert.equal(page.dispatches[0]?.intentId, parked.intentId);
  assert.equal(page.dispatches[0]?.status, 'claimed');
});

test('a lease that ran out is still an unknown outcome, named for what it is', async () => {
  let now = NOW;
  const { guard } = harness(undefined, () => now);
  const effect = {
    ...SCOPE,
    effectId: 'reply-expiring',
    recipient: { channel: 'whatsapp' as const, address: '+61412345679' },
    text: 'Your booking is moved to Friday.',
    at: NOW,
  };
  const authorized = await guard.authorizeOutbound(effect);
  assert.equal(authorized.kind, 'authorized');

  const live = await guard.listParkedOutbound(SCOPE);
  assert.equal(live.kind, 'listed');
  if (live.kind !== 'listed') return;
  assert.equal(live.dispatches[0]?.reason, 'unknown_outcome');

  // The lease running out is not evidence that nothing was sent: the attempt is still parked, and
  // the read says which kind of unknown it is rather than calling it sent or failed.
  now = '2026-03-04T02:30:00.000Z';
  const expired = await guard.listParkedOutbound(SCOPE);
  assert.equal(expired.kind, 'listed');
  if (expired.kind !== 'listed') return;
  assert.equal(expired.dispatches.length, 1);
  assert.equal(expired.dispatches[0]?.status, 'claimed');
  assert.equal(expired.dispatches[0]?.reason, 'claim_expired');
  assert.equal(expired.dispatches[0]?.needsReview, true);

  // And the expired claim is never reclaimed for a resend.
  const resent = await guard.authorizeOutbound(effect);
  assert.equal(resent.kind, 'in_flight');
});

test('a completed intake keeps the sanitized fields the decision admitted', async () => {
  const { store, guard } = harness();
  const sentinel = 'sentinel.person@reserved-sentinel.example';

  const admitted = await guard.admitInbound({
    ...SCOPE,
    eventId: 'wamid.INTAKE0006',
    text: `Move my booking and email ${sentinel}`,
    at: NOW,
  });
  assert.equal(admitted.kind, 'admit');
  if (admitted.kind !== 'admit') return;
  assert.equal(admitted.redacted, true);
  assert.equal(admitted.text.includes(sentinel), false);

  await guard.completeInbound({
    ...SCOPE,
    eventId: 'wamid.INTAKE0006',
    completionRef: 'message:canonical-6',
    at: NOW,
  });

  const [checkpoint] = store.checkpoints();
  assert.equal(checkpoint?.status, 'completed');
  assert.equal(checkpoint?.fields.text.includes(sentinel), false);
  assert.equal(JSON.stringify(store.checkpoints()).includes(sentinel), false);
  assert.equal(JSON.stringify(store.decisions()).includes(sentinel), false);
});

test('the store rejects a completion for another company rather than answering it', async () => {
  const { store } = harness();
  await store.unitOfWork.transaction(COMPANY, (scope) =>
    scope.inbox.put({
      checkpointId: randomUUID(),
      companyId: COMPANY,
      logicalRequestId: randomUUID(),
      channel: 'whatsapp',
      deliveryRef: 'evt_scope',
      settingsRevision: 1,
      decisionId: randomUUID(),
      fields: { text: 'Move my booking' },
      bindingDigest: 'digest',
      createdAt: NOW,
    }),
  );

  // Naming another company inside this transaction is refused outright.
  await assert.rejects(
    store.unitOfWork.transaction(COMPANY, (scope) =>
      scope.inbox.complete({
        companyId: OTHER_COMPANY,
        channel: 'whatsapp',
        deliveryRef: 'evt_scope',
        completionToken: 'token',
        completedAt: NOW,
      }),
    ),
    /belongs to another company/,
  );

  // And the other company's own transaction cannot see or complete this delivery at all.
  const foreign = await store.unitOfWork.transaction(OTHER_COMPANY, (scope) =>
    scope.inbox.complete({
      companyId: OTHER_COMPANY,
      channel: 'whatsapp',
      deliveryRef: 'evt_scope',
      completionToken: 'token',
      completedAt: NOW,
    }),
  );
  assert.equal(foreign.kind, 'not_found');
  assert.equal(store.checkpoints()[0]?.status, 'pending');
});

test('the admitted verdict carries the message identity the handoff recorded', async () => {
  const { store, guard } = harness();
  const messageId = 'aaaaaaaa-0000-4000-8000-000000000021';

  const first = await guard.admitInbound({
    ...SCOPE,
    eventId: 'wamid.HANDOFF001',
    // The identity the channel derived for this delivery: it belongs to the checkpoint, so a
    // retry consumes the same message instead of forking a second one.
    messageId,
    text: 'Move my booking',
    at: NOW,
  });
  assert.equal(first.kind, 'admit');
  if (first.kind !== 'admit') return;
  assert.equal(first.messageId, messageId);
  assert.equal(first.pending, true);
  assert.equal(store.checkpoints()[0]?.messageId, messageId);

  // The replay of an unchanged delivery answers from the checkpoint, so the resumed attempt has
  // the same identity and knows the work is still pending.
  const replay = await guard.admitInbound({
    ...SCOPE,
    eventId: 'wamid.HANDOFF001',
    messageId,
    text: 'Move my booking',
    at: '2026-03-04T02:16:00.000Z',
  });
  assert.equal(replay.kind, 'admit');
  if (replay.kind !== 'admit') return;
  assert.equal(replay.messageId, messageId);
  assert.equal(replay.pending, true);
  assert.equal(replay.replayed, true);

  // Once a consumer has committed the item the same delivery is a finished one.
  await guard.completeInbound({
    ...SCOPE,
    eventId: 'wamid.HANDOFF001',
    completionRef: `message:${messageId}`,
    at: NOW,
  });
  const settled = await guard.admitInbound({
    ...SCOPE,
    eventId: 'wamid.HANDOFF001',
    messageId,
    text: 'Move my booking',
    at: '2026-03-04T02:17:00.000Z',
  });
  assert.equal(settled.kind, 'admit');
  if (settled.kind !== 'admit') return;
  assert.equal(settled.messageId, messageId);
  assert.equal(settled.pending, false);
});

test('an admission that names no message identity records none', async () => {
  const { store, guard } = harness();
  const admitted = await guard.admitInbound({
    ...SCOPE,
    eventId: 'wamid.HANDOFF002',
    text: 'Move my booking',
    at: NOW,
  });
  assert.equal(admitted.kind, 'admit');
  if (admitted.kind !== 'admit') return;
  // A channel that derives no identity leaves it absent rather than inventing one: the adapter
  // then falls back to its own derivation and never to a value the checkpoint does not hold.
  assert.equal(admitted.messageId, undefined);
  assert.equal(store.checkpoints()[0]?.messageId, undefined);
});

test('an unavailable service read is a typed guard fault, never a silent allow', () => {
  const error = new GuardUnavailableError('settings_unavailable');
  assert.equal(error.reason, 'settings_unavailable');
  assert.match(error.message, /unavailable/);
});
