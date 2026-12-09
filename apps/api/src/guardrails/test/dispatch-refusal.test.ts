import assert from 'node:assert/strict';
import test from 'node:test';

import { buildGuardDecision } from '@teekirol/guardrails';
import { GUARD_RULESET_RELEASE } from '@teekirol/shared-types';
import type { GuardDecision } from '@teekirol/shared-types';

import { appendDispatchRefusal, type DispatchRefusalRecordInput, type GuardDecisionLedgerPort } from '../dispatch-refusal.js';

/**
 * The record a refused dispatch leaves in the decision ledger.
 *
 * The business decision and its approval are already their own records; this one says what the
 * platform did with the effect attempt — it was stopped, on which bounded rule, under which
 * settings revision, for which proposal and operation, and against which business decision. The
 * ledger here is an in-memory copy of the scope's contract: append-only, one row per natural
 * key, equal replay answered as a duplicate and a conflicting reuse answered, not replaced.
 */

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const CASE = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928';
const PROPOSAL = 'cccccccc-0000-4000-8000-000000000001';
const OPERATION = 'bbbbbbbb-0000-4000-8000-000000000001';
const BUSINESS = 'dddddddd-0000-4000-8000-000000000001';
const NOW = '2026-03-04T02:19:30.000Z';

interface FakeLedger extends GuardDecisionLedgerPort {
  readonly rows: GuardDecision[];
}

/**
 * Equality of the recorded facts, not of the derived identifier.
 *
 * The identifier is derived from the natural key alone, so two different decisions at the same
 * key share it. That is deliberate: the ledger answers equality from what the rows say, and a
 * different decision at the same key is a conflict that never replaces the original.
 */
function sameFacts(left: GuardDecision, right: GuardDecision): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function ledger(seed: readonly GuardDecision[] = [], options: { readonly staleRead?: boolean } = {}): FakeLedger {
  const rows = [...seed];
  return {
    rows,
    async latest(companyId, logicalRequestId, stage) {
      // A stale read models the real race: the sequence is read and the row is appended in one
      // transaction, but two attempts on the same operation are separate transactions, so the
      // read a retry sees may predate the row another attempt just committed.
      if (options.staleRead === true) return null;
      const matching = rows.filter(
        (row) =>
          row.companyId === companyId && row.logicalRequestId === logicalRequestId && row.stage === stage,
      );
      return matching.length === 0 ? null : (matching[matching.length - 1] as GuardDecision);
    },
    async append(decision) {
      const byId = rows.find(
        (row) => row.companyId === decision.companyId && row.decisionId === decision.decisionId,
      );
      if (byId !== undefined) return { kind: sameFacts(byId, decision) ? 'duplicate' : 'conflict' };
      const bySequence = rows.find(
        (row) =>
          row.companyId === decision.companyId &&
          row.logicalRequestId === decision.logicalRequestId &&
          row.stage === decision.stage &&
          row.evaluationSequence === decision.evaluationSequence,
      );
      if (bySequence !== undefined) {
        return { kind: sameFacts(bySequence, decision) ? 'duplicate' : 'conflict' };
      }
      rows.push(decision);
      return { kind: 'appended' };
    },
  };
}

function refusal(overrides: Partial<DispatchRefusalRecordInput> = {}): DispatchRefusalRecordInput {
  return {
    companyId: COMPANY,
    caseId: CASE,
    proposalId: PROPOSAL,
    operationId: OPERATION,
    action: 'booking.update',
    reasonCode: 'dispatch_policy_denied',
    businessDecisionId: BUSINESS,
    occurredAt: NOW,
    settingsRevision: 4,
    ...overrides,
  };
}

test('a refused dispatch records one content-free effect-claim decision with its links', async () => {
  const decisions = ledger();

  const recorded = await appendDispatchRefusal(decisions, refusal());
  assert.equal(recorded.kind, 'appended');

  assert.equal(decisions.rows.length, 1);
  const decision = decisions.rows[0];
  assert.ok(decision !== undefined);
  assert.equal(decision.decisionId, recorded.decisionId);
  assert.equal(decision.stage, 'effect_claim');
  assert.equal(decision.outcome, 'block');
  assert.equal(decision.winningRule, 'dispatch_policy_denied');
  assert.deepEqual(decision.reasonCodes, ['dispatch_policy_denied']);
  assert.deepEqual(decision.checkedRules, ['dispatch_policy_denied']);
  assert.equal(decision.evaluationSequence, 1);
  assert.equal(decision.previousDecisionId, undefined);
  assert.equal(decision.logicalRequestId, OPERATION);
  assert.equal(decision.companyId, COMPANY);
  assert.equal(decision.caseId, CASE);
  assert.equal(decision.proposalId, PROPOSAL);
  assert.equal(decision.operationId, OPERATION);
  // The business disposition stays its own evidence: the gate result only links to it.
  assert.equal(decision.businessDecisionId, BUSINESS);
  assert.equal(decision.actor.kind, 'automation');
  assert.equal(decision.settingsRevision, 4);
  assert.equal(decision.rulesetRelease, GUARD_RULESET_RELEASE);
  assert.equal(decision.occurredAt, NOW);

  // Nothing beyond the bounded typed fields and internal references reaches the record.
  for (const forbidden of ['detail', 'message', 'note', 'externalReference', 'providerDetail', 'explanation']) {
    assert.equal(forbidden in decision, false, `${forbidden} must not be recorded`);
  }
});

test('an equal replay returns the recorded decision instead of appending again', async () => {
  const decisions = ledger([], { staleRead: true });

  const first = await appendDispatchRefusal(decisions, refusal());
  const replay = await appendDispatchRefusal(decisions, refusal());

  assert.equal(first.kind, 'appended');
  assert.equal(replay.kind, 'duplicate');
  assert.equal(replay.decisionId, first.decisionId);
  assert.equal(decisions.rows.length, 1);
});

test('a retried refusal continues the sequence and names the decision it follows', async () => {
  const decisions = ledger();

  const first = await appendDispatchRefusal(decisions, refusal());
  assert.equal(first.kind, 'appended');
  const latest = await decisions.latest(COMPANY, OPERATION, 'effect_claim');
  assert.ok(latest !== null);
  const second = await appendDispatchRefusal(
    decisions,
    refusal({ reasonCode: 'dispatch_approval_missing' }),
  );

  assert.equal(second.kind, 'appended');
  assert.equal(decisions.rows.length, 2);
  assert.deepEqual(
    decisions.rows.map((row) => row.evaluationSequence),
    [1, 2],
  );
  assert.equal(decisions.rows[1]?.previousDecisionId, first.decisionId);
  assert.equal(decisions.rows[1]?.winningRule, 'dispatch_approval_missing');
});

test('another decision already holding the slot is reported, never overwritten', async () => {
  const taken = buildGuardDecision({
    companyId: COMPANY,
    logicalRequestId: OPERATION,
    evaluationSequence: 1,
    stage: 'effect_claim',
    action: 'booking.update',
    actor: { kind: 'automation' },
    caseId: CASE,
    proposalId: PROPOSAL,
    operationId: OPERATION,
    settingsRevision: 2,
    outcome: 'allow',
    winningRule: 'allowed',
    reasonCodes: ['allowed'],
    checkedRules: ['quote_fee_mismatch', 'allowed'],
    occurredAt: NOW,
  });
  // The read that produced the refusal predates the row another attempt committed, so the
  // append targets the same sequence: the ledger answers a conflict and keeps the original.
  const decisions = ledger([taken], { staleRead: true });

  const recorded = await appendDispatchRefusal(decisions, refusal());

  assert.equal(recorded.kind, 'conflict');
  assert.equal(decisions.rows.length, 1);
  assert.equal(decisions.rows[0]?.decisionId, taken.decisionId);
  assert.equal(decisions.rows[0]?.outcome, 'allow');
});

test('a refusal with no recorded business decision still records its own typed gate result', async () => {
  const decisions = ledger();

  const recorded = await appendDispatchRefusal(
    decisions,
    refusal({ reasonCode: 'fee_above_ceiling', businessDecisionId: undefined }),
  );

  assert.equal(recorded.kind, 'appended');
  assert.equal(decisions.rows[0]?.winningRule, 'fee_above_ceiling');
  assert.equal(decisions.rows[0]?.businessDecisionId, undefined);
});
