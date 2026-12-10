import assert from 'node:assert/strict';
import test from 'node:test';

import { parametersDigest } from '@teekirol/shared-types';

import { ExecutionUnavailableError } from '../errors.js';
import { bookingWorld, dispatchRequest, type ExecutionWorld } from './support.js';

/**
 * The booking dispatch gate keeps a typed record of every refusal.
 *
 * A business disposition — deny, require approval, allow — keeps its own `PolicyDecision` and
 * approval records; the dispatch appends a separate, content-free gate decision at the effect
 * claim before it returns a terminal refusal. These tests read what dispatch writes for the
 * ordinary booking workflow: one decision per attempt, the bounded rule that stopped it, the
 * opaque proposal/operation/business links, no provider call and no free text.
 */

const STAGE = 'effect_claim';

function decisions(world: ExecutionWorld) {
  return world.store.guardDecisions();
}

test('a denied booking records one typed gate decision before the refusal and writes nothing', async () => {
  const world = await bookingWorld({ outcome: 'deny' });

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'blocked');
  if (outcome.kind !== 'blocked') return;
  // The caller still sees the existing business refusal: the ledger is added evidence, not a
  // new result kind.
  assert.equal(outcome.block.code, 'contract_guard');
  assert.equal(outcome.block.reason, 'policy_not_allowing');

  const recorded = decisions(world);
  assert.equal(recorded.length, 1);
  const [decision] = recorded;
  assert.ok(decision !== undefined);
  assert.equal(decision.stage, STAGE);
  assert.equal(decision.outcome, 'block');
  assert.equal(decision.winningRule, 'dispatch_policy_denied');
  assert.deepEqual(decision.reasonCodes, ['dispatch_policy_denied']);
  assert.deepEqual(decision.checkedRules, ['dispatch_policy_denied']);
  assert.equal(decision.evaluationSequence, 1);
  assert.equal(decision.companyId, world.companyId);
  assert.equal(decision.caseId, world.caseId);
  assert.equal(decision.proposalId, world.proposal.proposalId);
  assert.equal(decision.operationId, world.operation.operationId);
  assert.equal(decision.logicalRequestId, world.operation.operationId);
  assert.equal(decision.previousDecisionId, undefined);
  // The business decision stays the authority and is linked, not restated.
  assert.equal(decision.businessDecisionId, world.decision.decisionId);
  assert.equal(decision.actor.kind, 'automation');

  assert.equal(world.connector.calls.length, 0);
  assert.equal(world.connector.appliedWrites, 0);
  assert.equal(world.store.operation(world.operation.operationId)?.status, 'pending');
});

test('a booking awaiting its approval records the approval rule, not the approval itself', async () => {
  const world = await bookingWorld({ outcome: 'require_approval' });

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'blocked');
  if (outcome.kind !== 'blocked') return;
  assert.equal(outcome.block.reason, 'awaiting_approval');

  const recorded = decisions(world);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.winningRule, 'dispatch_approval_missing');
  assert.equal(recorded[0]?.businessDecisionId, world.decision.decisionId);
  assert.equal(world.connector.calls.length, 0);
});

test('a pending approval is still a refusal, recorded once on its own rule', async () => {
  const world = await bookingWorld({ outcome: 'require_approval', approval: 'pending' });

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'blocked');
  if (outcome.kind !== 'blocked') return;
  assert.equal(outcome.block.reason, 'awaiting_approval');

  const recorded = decisions(world);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.winningRule, 'dispatch_approval_missing');
  assert.equal(world.connector.appliedWrites, 0);
});

test('an approved booking is written once and records no refusal', async () => {
  const world = await bookingWorld({ outcome: 'require_approval', approval: 'approved' });

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'confirmed');
  if (outcome.kind !== 'confirmed') return;
  assert.equal(outcome.externalReference, 'BK-9001');
  assert.equal(world.connector.calls.length, 1);
  assert.equal(world.connector.appliedWrites, 1);
  // Nothing was refused, so there is nothing for the ledger to add: the approval is the
  // business evidence for this release.
  assert.equal(decisions(world).length, 0);
});

test('a retried denial appends the next decision and links it to the previous one', async () => {
  const world = await bookingWorld({ outcome: 'deny' });

  const first = await world.execution.dispatch(dispatchRequest(world, 'voice-1'));
  assert.equal(first.kind, 'blocked');
  const second = await world.execution.dispatch(dispatchRequest(world, 'web-chat-1'));
  assert.equal(second.kind, 'blocked');

  const recorded = decisions(world);
  assert.equal(recorded.length, 2);
  assert.deepEqual(
    recorded.map((decision) => decision.evaluationSequence),
    [1, 2],
  );
  assert.equal(recorded[1]?.previousDecisionId, recorded[0]?.decisionId);
  assert.equal(recorded[1]?.winningRule, 'dispatch_policy_denied');
  assert.equal(world.connector.calls.length, 0);
  assert.equal(world.connector.appliedWrites, 0);
});

test('a refusal above the immutable ceiling records the fee rule that refused it', async () => {
  const world = await bookingWorld();
  const changed = { ...world.proposal.parameters, feeMinor: 9500 };
  const digest = parametersDigest(changed);
  const confirmation = world.proposal.confirmation;
  world.store.seed({
    proposals: [
      {
        ...world.proposal,
        parameters: changed,
        parametersDigest: digest,
        ...(confirmation === undefined
          ? {}
          : { confirmation: { ...confirmation, parametersDigest: digest } }),
      },
    ],
  });

  const outcome = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(outcome.kind, 'blocked');
  if (outcome.kind !== 'blocked') return;
  assert.equal(outcome.block.code, 'booking_ceiling_refused');

  const recorded = decisions(world);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.winningRule, 'fee_above_ceiling');
  assert.equal(recorded[0]?.businessDecisionId, world.decision.decisionId);
  assert.equal(world.connector.appliedWrites, 0);
});

test('an unavailable decision ledger fails the dispatch retryably instead of acknowledging it', async () => {
  const world = await bookingWorld({ outcome: 'deny' });
  world.store.guardLedgerUnavailable = true;

  await assert.rejects(
    () => world.execution.dispatch(dispatchRequest(world)),
    (error: unknown) =>
      error instanceof ExecutionUnavailableError && error.retryable === true,
  );

  // Nothing was refused on the record, because nothing could be recorded: no decision, no
  // audit acknowledgement and no claim survives the rolled-back transaction.
  assert.equal(decisions(world).length, 0);
  assert.deepEqual(world.store.auditKinds(), []);
  assert.equal(world.store.operation(world.operation.operationId)?.status, 'pending');
  assert.equal(world.connector.calls.length, 0);
  assert.equal(world.connector.appliedWrites, 0);
});

test('the same refusal can be retried once the ledger is back', async () => {
  const world = await bookingWorld({ outcome: 'deny' });
  world.store.guardLedgerUnavailable = true;
  await assert.rejects(() => world.execution.dispatch(dispatchRequest(world)));

  world.store.guardLedgerUnavailable = false;
  const retried = await world.execution.dispatch(dispatchRequest(world));
  assert.equal(retried.kind, 'blocked');
  if (retried.kind !== 'blocked') return;
  assert.equal(retried.block.reason, 'policy_not_allowing');

  const recorded = decisions(world);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0]?.evaluationSequence, 1);
  assert.equal(recorded[0]?.winningRule, 'dispatch_policy_denied');
  assert.equal(world.connector.appliedWrites, 0);
});
