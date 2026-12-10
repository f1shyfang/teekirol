import assert from 'node:assert/strict';
import test from 'node:test';

import { bookingWorld, dispatchRequest } from './support.js';

/**
 * Recovery of writes whose worker or provider stopped mid-flight. The tests assert what a
 * customer can observe: at most one backend change, an honest pending state, and no retry
 * that the provider's guarantee does not make safe.
 */

test('a crash after the claim but before the request is recovered without a duplicate write', async () => {
  const world = await bookingWorld();
  // Die on the claim boundary itself: the claim, its lease and the case projection commit, and
  // the request is never issued, whatever transactions the dispatch opens before the claim.
  world.store.crashAfterNextClaimCommit = true;

  await assert.rejects(async () => world.execution.dispatch(dispatchRequest(world)), /died after committing/);
  assert.equal(world.connector.calls.length, 0);
  assert.equal(world.connector.appliedWrites, 0);

  const claimed = world.store.operation(world.operation.operationId);
  assert.equal(claimed?.status, 'in_flight');
  assert.equal(claimed?.attempts.length, 0);
  assert.equal(world.store.serviceCase(world.caseId)?.status, 'awaiting_backend');
  assert.equal(world.store.serviceCase(world.caseId)?.lastConfirmedStep.step, 'dispatched');

  // While the lease is live, recovery must not race the worker.
  const early = await world.recovery.recover({
    companyId: world.companyId,
    operationId: world.operation.operationId,
    actorId: world.customer.actorId,
  });
  assert.equal(early.kind, 'in_progress');
  assert.equal(world.connector.calls.length, 0);

  world.clock.advance(60_000);
  const recovered = await world.recovery.recover({
    companyId: world.companyId,
    operationId: world.operation.operationId,
    actorId: world.customer.actorId,
  });
  assert.equal(recovered.kind, 'redispatched');
  if (recovered.kind !== 'redispatched') return;
  assert.equal(recovered.dispatch.kind, 'confirmed');

  const operation = world.store.operation(world.operation.operationId);
  assert.equal(operation?.operationId, world.operation.operationId);
  assert.equal(operation?.operationKey, world.operation.operationKey);
  assert.equal(operation?.status, 'confirmed');
  assert.equal(operation?.attempts.length, 1);
  assert.equal(operation?.attempts[0]?.operationKey, world.operation.operationKey);
  assert.equal(world.connector.calls.length, 1);
  assert.equal(world.connector.appliedWrites, 1);
});

test('a crash after the provider applied the write is deduplicated by the operation key', async () => {
  const world = await bookingWorld();
  // The provider applies the write, then the process dies before the attempt is recorded.
  world.store.crashBeforeRecordingResult = true;

  await assert.rejects(
    async () => world.execution.dispatch(dispatchRequest(world)),
    /died before recording the attempt result/,
  );
  assert.equal(world.connector.appliedWrites, 1);
  const interrupted = world.store.operation(world.operation.operationId);
  assert.equal(interrupted?.status, 'in_flight');
  assert.equal(interrupted?.attempts.length, 0);

  world.clock.advance(60_000);
  const recovered = await world.recovery.recover({
    companyId: world.companyId,
    operationId: world.operation.operationId,
    actorId: world.customer.actorId,
  });
  assert.equal(recovered.kind, 'redispatched');
  if (recovered.kind !== 'redispatched' || recovered.dispatch.kind !== 'confirmed') return;

  // The provider deduplicated the key: the customer sees one change and one reference.
  assert.equal(world.connector.appliedWrites, 1);
  assert.equal(world.connector.calls.length, 2);
  assert.equal(recovered.dispatch.externalReference, 'BK-9001');
  assert.equal(world.store.operation(world.operation.operationId)?.externalReference, 'BK-9001');
  assert.equal(world.store.operation(world.operation.operationId)?.attempts.length, 1);
});

test('a timeout after the write is reconciled by recovery, not retried', async () => {
  const world = await bookingWorld();
  world.connector.behaviour = 'timeout_after_apply';

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'unknown');
  assert.equal(world.connector.appliedWrites, 1);

  const recovered = await world.recovery.recover({
    companyId: world.companyId,
    operationId: world.operation.operationId,
    actorId: world.customer.actorId,
  });
  assert.equal(recovered.kind, 'reconciled');
  if (recovered.kind !== 'reconciled') return;
  assert.equal(recovered.reconcile.kind, 'reconciled');
  assert.equal(recovered.operation.status, 'confirmed');
  assert.equal(recovered.operation.externalReference, 'BK-9001');
  assert.equal(world.connector.lookups.length, 1);
  assert.equal(world.connector.calls.length, 1);
  assert.equal(world.connector.appliedWrites, 1);
});

test('an unknown outcome from a provider that cannot report it stays pending for a human', async () => {
  const world = await bookingWorld();
  world.connector.behaviour = 'timeout_after_apply';
  // A provider that can neither deduplicate the key nor report its outcome.
  world.connector.setGuarantees({ idempotentWrite: false, lookupSupported: false });
  world.store.seed({
    operations: [
      {
        ...world.operation,
        connector: { ...world.operation.connector, idempotentWrite: false, lookupSupported: false },
      },
    ],
  });

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'unknown');
  if (outcome.kind !== 'unknown') return;
  assert.equal(outcome.nextStep, 'manual_review');
  assert.equal(outcome.operation.requiresReconciliation, true);

  const recovered = await world.recovery.recover({
    companyId: world.companyId,
    operationId: world.operation.operationId,
    actorId: world.customer.actorId,
  });
  assert.equal(recovered.kind, 'pending_review');
  if (recovered.kind !== 'pending_review') return;
  assert.match(recovered.reason, /cannot report/);
  // Nothing was retried: the customer still has exactly one change and an honest status.
  assert.equal(world.connector.calls.length, 1);
  assert.equal(world.connector.appliedWrites, 1);
  assert.equal(recovered.operation.status, 'unknown');
  assert.equal(world.store.serviceCase(world.caseId)?.status, 'awaiting_operator');
});

test('a provider that cannot deduplicate is asked instead of repeated', async () => {
  const world = await bookingWorld();
  // Prepare the operation against a provider that can only report, never deduplicate.
  world.store.seed({
    operations: [
      {
        ...world.operation,
        connector: { ...world.operation.connector, idempotentWrite: false, lookupSupported: true },
      },
    ],
  });
  // Interrupt after the claim commits and before the request is issued, so the operation is
  // claimed by a worker that died and the provider was never asked.
  world.store.crashAfterNextClaimCommit = true;

  await assert.rejects(
    async () => world.execution.dispatch(dispatchRequest(world)),
    /died after committing the dispatch claim/,
  );
  assert.equal(world.connector.calls.length, 0);

  world.clock.advance(60_000);
  const recovered = await world.recovery.recover({
    companyId: world.companyId,
    operationId: world.operation.operationId,
    actorId: world.customer.actorId,
  });
  assert.equal(recovered.kind, 'reconciled');
  if (recovered.kind !== 'reconciled') return;
  assert.equal(world.connector.lookups.length, 1);
  // The provider had no record, so the operation is recorded as failed and nothing is
  // written; a fresh confirmation is needed before another attempt.
  assert.equal(recovered.operation.status, 'failed');
  assert.equal(world.connector.calls.length, 0);
  assert.equal(world.connector.appliedWrites, 0);
});

test('recovery never authorises a repeat without the verified subject', async () => {
  const world = await bookingWorld();
  world.store.crashAfterNextClaimCommit = true;
  await assert.rejects(async () => world.execution.dispatch(dispatchRequest(world)), /died after committing/);
  world.clock.advance(60_000);

  const recovered = await world.recovery.recover({
    companyId: world.companyId,
    operationId: world.operation.operationId,
  });
  assert.equal(recovered.kind, 'pending_review');
  assert.equal(world.connector.calls.length, 0);
});

test('a settled operation is left alone by recovery', async () => {
  const world = await bookingWorld();
  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'confirmed');

  const recovered = await world.recovery.recover({
    companyId: world.companyId,
    operationId: world.operation.operationId,
    actorId: world.customer.actorId,
  });
  assert.equal(recovered.kind, 'settled');
  assert.equal(world.connector.calls.length, 1);
});

test('a sweep recovers the interrupted operations for one company only', async () => {
  const world = await bookingWorld();
  world.store.crashAfterNextClaimCommit = true;
  await assert.rejects(async () => world.execution.dispatch(dispatchRequest(world)), /died after committing/);
  world.clock.advance(60_000);
  world.store.resetFaults();

  const outcomes = await world.recovery.recoverDue({
    companyId: world.companyId,
    actorId: world.customer.actorId,
  });
  assert.equal(outcomes.length, 1);
  assert.equal(outcomes[0]?.kind, 'redispatched');
  assert.equal(world.connector.appliedWrites, 1);

  const second = await world.recovery.recoverDue({
    companyId: world.companyId,
    actorId: world.customer.actorId,
  });
  assert.deepEqual(second, []);

  const otherCompany = await world.recovery.recoverDue({
    companyId: '00000000-0000-4000-8000-0000000000ff',
    actorId: world.customer.actorId,
  });
  assert.deepEqual(otherCompany, []);
});
