import assert from 'node:assert/strict';
import test from 'node:test';

import { bookingWorld, dispatchRequest, handoffRequest } from './support.js';

/**
 * The handoff interlock: an operator who owns the case stops automated writes, a write that
 * was already issued still records its outcome, and ownership returns only through an
 * explicit release.
 */

test('a handoff between the claim and the request stops the write', async () => {
  const world = await bookingWorld();
  // The operator takes the case in the window the engine leaves between the committed claim and
  // its own lease precheck; the fault names that boundary rather than a transaction ordinal.
  world.store.hookAfterNextClaimCommit(async () => {
    await world.handoff.open(handoffRequest(world));
  });

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'handoff_interrupted');
  if (outcome.kind === 'handoff_interrupted') {
    assert.equal(outcome.handoffId, '11111111-0000-4000-8000-0000000000aa');
  }

  assert.equal(world.connector.calls.length, 0);
  assert.equal(world.connector.appliedWrites, 0);
  assert.equal(world.store.serviceCase(world.caseId)?.status, 'handed_off');
  assert.equal(world.store.serviceCase(world.caseId)?.owner.kind, 'operator');
  assert.equal(world.store.operation(world.operation.operationId)?.status, 'in_flight');
  assert.equal(world.store.operation(world.operation.operationId)?.attempts.length, 0);
});

test('no automated dispatch starts after a handoff', async () => {
  const world = await bookingWorld();
  const opened = await world.handoff.open({
    ...handoffRequest(world),
    reason: 'customer_request',
    summary: {
      request: 'Customer asked to speak to someone about the change fee.',
      nextStep: 'Explain the fee and confirm whether to proceed.',
    },
  });
  assert.equal(opened.kind, 'handed_off');
  if (opened.kind !== 'handed_off') return;
  assert.equal(opened.cancelledOperationIds.length, 0);
  assert.equal(opened.handoff.summary.verificationStatus, 'verified');
  assert.equal(opened.handoff.summary.attemptedOperationIds.length, 0);
  assert.equal(opened.handoff.automationPaused, true);
  assert.equal(opened.serviceCase.status, 'handed_off');
  assert.equal(opened.serviceCase.lastConfirmedStep.step, 'handoff');

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'blocked');
  if (outcome.kind !== 'blocked') return;
  assert.equal(outcome.block.reason, 'ownership_handoff');
  assert.equal(world.connector.calls.length, 0);
  assert.equal(world.connector.appliedWrites, 0);
});

test('a handoff during the provider call still records the outcome the provider gave', async () => {
  const world = await bookingWorld();

  let release: () => void = () => {};
  world.connector.gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  const dispatch = world.execution.dispatch(dispatchRequest(world));
  await new Promise((resolve) => setTimeout(resolve, 0));

  const opened = await world.handoff.open(handoffRequest(world));
  assert.equal(opened.kind, 'handed_off');
  if (opened.kind !== 'handed_off') return;
  assert.deepEqual(opened.cancelledOperationIds, [world.operation.operationId]);

  release();
  const outcome = await dispatch;
  assert.equal(outcome.kind, 'confirmed');

  const operation = world.store.operation(world.operation.operationId);
  assert.equal(operation?.status, 'confirmed');
  assert.equal(operation?.externalReference, 'BK-9001');
  assert.equal(world.connector.appliedWrites, 1);

  // The operator owns the case, so the automated status projection did not overwrite it,
  // and the confirmed change is visible on the pending action for the operator to read.
  const serviceCase = world.store.serviceCase(world.caseId);
  assert.equal(serviceCase?.status, 'handed_off');
  assert.equal(serviceCase?.owner.kind, 'operator');
  assert.equal(serviceCase?.pendingActions[0]?.status, 'confirmed');

  // No new automated dispatch, and the confirmed operation is already settled.
  const again = await world.execution.dispatch(dispatchRequest(world, 'web-chat-1'));
  assert.equal(again.kind, 'blocked');
  const recovered = await world.recovery.recover({
    companyId: world.companyId,
    operationId: world.operation.operationId,
    actorId: world.customer.actorId,
  });
  assert.equal(recovered.kind, 'settled');
  assert.equal(world.connector.calls.length, 1);
});

test('an accepted handoff leaves the interrupted operation recoverable but not redispatched', async () => {
  const world = await bookingWorld();
  // The operator takes the case in the window the engine leaves between the committed claim and
  // its own lease precheck; the fault names that boundary rather than a transaction ordinal.
  world.store.hookAfterNextClaimCommit(async () => {
    await world.handoff.open(handoffRequest(world));
  });
  await world.execution.dispatch(dispatchRequest(world));
  world.clock.advance(60_000);

  const recovered = await world.recovery.recover({
    companyId: world.companyId,
    operationId: world.operation.operationId,
    actorId: world.customer.actorId,
  });
  assert.equal(recovered.kind, 'pending_review');
  if (recovered.kind === 'pending_review') {
    assert.match(recovered.reason, /cancelled by operator_handoff/);
  }
  assert.equal(world.connector.calls.length, 0);
  assert.equal(world.connector.appliedWrites, 0);
});

test('two operators taking the case at once cannot both win', async () => {
  const world = await bookingWorld();
  const first = await world.handoff.open(handoffRequest(world, { expectedClaimVersion: 1 }));
  assert.equal(first.kind, 'handed_off');
  if (first.kind !== 'handed_off') return;
  assert.equal(first.serviceCase.owner.claimVersion, 2);

  const second = await world.handoff.open(
    handoffRequest(world, {
      handoffId: '11111111-0000-4000-8000-0000000000bb',
      expectedClaimVersion: 1,
    }),
  );
  assert.equal(second.kind, 'conflict');
  if (second.kind === 'conflict') {
    assert.equal(second.currentOwner.kind, 'operator');
    assert.equal(second.currentOwner.claimVersion, 2);
  }
});

test('releasing a handoff returns ownership and the confirmed change proceeds once', async () => {
  const world = await bookingWorld();
  const opened = await world.handoff.open(handoffRequest(world));
  assert.equal(opened.kind, 'handed_off');
  if (opened.kind !== 'handed_off') return;

  const closed = await world.handoff.close({
    handoff: opened.handoff,
    operatorId: world.operator.actorId,
    expectedClaimVersion: 2,
    resumeStatus: 'open',
  });
  assert.equal(closed.kind, 'returned');
  if (closed.kind !== 'returned') return;
  assert.equal(closed.handoff.status, 'completed');
  assert.equal(closed.handoff.automationPaused, false);
  assert.equal(closed.serviceCase.status, 'open');
  assert.equal(closed.serviceCase.owner.kind, 'automation');
  assert.equal(closed.serviceCase.owner.claimVersion, 3);

  const stale = await world.handoff.close({
    handoff: opened.handoff,
    operatorId: world.operator.actorId,
    expectedClaimVersion: 2,
  });
  assert.equal(stale.kind, 'conflict');

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'confirmed');
  assert.equal(world.connector.appliedWrites, 1);
});
