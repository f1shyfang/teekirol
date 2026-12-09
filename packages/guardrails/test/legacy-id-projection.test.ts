import assert from 'node:assert/strict';
import test from 'node:test';

import { GUARD_DETECTOR_RELEASE, LEGACY_GUARD_RULESET_RELEASES } from '@teekirol/shared-types';

import {
  GuardDecisionService,
  GuardIdentifierAliasMissingError,
  buildGuardDecision,
  createInMemoryGuardStore,
  type GuardIdAliasStore,
  type GuardScope,
  type GuardUnitOfWork,
} from '../src/index.js';

/**
 * Outward projection of prior identifiers.
 *
 * The stored row keeps the logical request and decision identifier the earlier web projection
 * path derived from text. What a reader receives is an independently generated reference, and
 * `previousDecisionId` and the pagination cursor are projected the same way. These tests drive
 * the read the API serves, so the mapping is exercised where a caller actually sees it.
 */

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const NOW = '2026-03-04T02:15:00.000Z';
const LEGACY_LOGICAL = 'aaaaaaaa-1111-4111-8111-0000000000a1';
const PUBLIC_LOGICAL = 'bbbbbbbb-2222-4222-8222-0000000000b1';
const PUBLIC_DECISION_1 = 'cccccccc-3333-4333-8333-0000000000c1';
const PUBLIC_DECISION_2 = 'dddddddd-4444-4444-8444-0000000000d1';

function aliasedStore() {
  const store = createInMemoryGuardStore();
  const decisions = new Map<string, string>();
  const logical = new Map<string, string>();
  const aliases: GuardIdAliasStore = {
    async publicIds(_companyId, kind, storedIds) {
      const source = kind === 'decision' ? decisions : logical;
      return new Map(
        storedIds.filter((id) => source.has(id)).map((id) => [id, source.get(id) as string]),
      );
    },
    async storedIds(_companyId, kind, publicIds) {
      const source = kind === 'decision' ? decisions : logical;
      const inverted = new Map([...source.entries()].map(([stored, publicId]) => [publicId, stored]));
      return new Map(
        publicIds.filter((id) => inverted.has(id)).map((id) => [id, inverted.get(id) as string]),
      );
    },
  };
  const unitOfWork: GuardUnitOfWork = {
    transaction: (companyId, work) =>
      store.unitOfWork.transaction(companyId, (scope: GuardScope) =>
        work({ ...scope, aliases }),
      ),
  };
  const service = new GuardDecisionService({
    store: unitOfWork,
    clock: { now: () => NOW },
    ids: { next: () => 'eeeeeeee-5555-4555-8555-0000000000e1' },
  });
  return { store, service, decisions, logical };
}

function decision(sequence: number, previous?: string) {
  return buildGuardDecision({
    companyId: COMPANY,
    logicalRequestId: LEGACY_LOGICAL,
    evaluationSequence: sequence,
    stage: 'legacy_projection',
    direction: 'outbound',
    actor: { kind: 'service' },
    ...(previous === undefined ? {} : { previousDecisionId: previous }),
    settingsRevision: 0,
    detectorRelease: GUARD_DETECTOR_RELEASE,
    outcome: sequence === 1 ? 'allow' : 'block',
    winningRule: sequence === 1 ? 'allowed' : 'replay_conflict',
    reasonCodes: [sequence === 1 ? 'allowed' : 'replay_conflict'],
    checkedRules: [sequence === 1 ? 'allowed' : 'replay_conflict'],
    matchCounts: [],
    occurredAt: sequence === 1 ? NOW : '2026-03-04T02:16:00.000Z',
  });
}

test('a page serves public identifiers and translates its cursor both ways', async () => {
  const { store, service, decisions, logical } = aliasedStore();
  const first = decision(1);
  const second = decision(2, first.decisionId);
  await store.unitOfWork.transaction(COMPANY, async (scope) => {
    await scope.decisions.append(first);
    await scope.decisions.append(second);
  });
  decisions.set(first.decisionId, PUBLIC_DECISION_1);
  decisions.set(second.decisionId, PUBLIC_DECISION_2);
  logical.set(LEGACY_LOGICAL, PUBLIC_LOGICAL);

  const page = await service.readDecisions(COMPANY, { stage: 'legacy_projection', limit: 1 });
  assert.equal(page.decisions.length, 1);
  const served = page.decisions[0];
  assert.ok(served);
  assert.equal(served.decisionId, PUBLIC_DECISION_1);
  assert.equal(served.logicalRequestId, PUBLIC_LOGICAL);
  assert.ok(page.nextCursor);
  // The cursor names the public decision, never the stored one.
  assert.ok(page.nextCursor.endsWith(PUBLIC_DECISION_1));
  assert.equal(page.nextCursor.includes(first.decisionId), false);

  const next = await service.readDecisions(COMPANY, {
    stage: 'legacy_projection',
    limit: 1,
    cursor: page.nextCursor,
  });
  assert.equal(next.decisions.length, 1);
  assert.equal(next.decisions[0]?.decisionId, PUBLIC_DECISION_2);
  // The linked reference is projected too, so the chain stays readable without stored ids.
  assert.equal(next.decisions[0]?.previousDecisionId, PUBLIC_DECISION_1);
});

test('an unmapped decision recorded under the current release is served as it is', async () => {
  const { store, service } = aliasedStore();
  const only = decision(1);
  await store.unitOfWork.transaction(COMPANY, (scope) => scope.decisions.append(only));
  const page = await service.readDecisions(COMPANY, { stage: 'legacy_projection' });
  assert.equal(page.decisions[0]?.decisionId, only.decisionId);
  assert.equal(page.decisions[0]?.logicalRequestId, LEGACY_LOGICAL);
});

/**
 * A row the prior web path recorded: an older release, a web stage, and an actor that is not this
 * platform's own migration-time disposition. Both web stages count.
 */
function priorDecision(stage: 'legacy_projection' | 'preparation', sequence = 1) {
  return {
    ...decision(sequence),
    stage,
    rulesetRelease: LEGACY_GUARD_RULESET_RELEASES[0],
  };
}

test('both prior web stages are projected, and an unmapped one fails closed', async () => {
  const { store, service, decisions: aliases, logical } = aliasedStore();
  const prior = priorDecision('preparation');
  await store.unitOfWork.transaction(COMPANY, async (scope) => {
    await scope.decisions.append(prior);
  });

  // No mapping exists for an affected row: the read refuses instead of publishing the stored id.
  await assert.rejects(
    () => service.readDecisions(COMPANY, { stage: 'preparation' }),
    (error: unknown) => error instanceof GuardIdentifierAliasMissingError,
  );

  // The same page is served through the public reference once the mapping exists.
  const PUBLIC_DECISION = 'ffffffff-6666-4666-8666-0000000000f1';
  aliases.set(prior.decisionId, PUBLIC_DECISION);
  logical.set(prior.logicalRequestId, PUBLIC_LOGICAL);
  const page = await service.readDecisions(COMPANY, { stage: 'preparation' });
  assert.equal(page.decisions[0]?.decisionId, PUBLIC_DECISION);
  assert.equal(page.decisions[0]?.logicalRequestId, PUBLIC_LOGICAL);
});

test('a migration-time disposition needs no alias and is served as recorded', async () => {
  const { store, service } = aliasedStore();
  const system = {
    ...decision(1),
    actor: { kind: 'system' as const },
  };
  await store.unitOfWork.transaction(COMPANY, async (scope) => {
    await scope.decisions.append(system);
  });
  // A content-free identifier needs no mapping, so the fail-closed rule does not apply.
  const page = await service.readDecisions(COMPANY, { stage: 'legacy_projection' });
  assert.equal(page.decisions[0]?.decisionId, system.decisionId);
});

test('the parked dispatch review serves public identifiers for a prior decision', async () => {
  const { store, service, decisions: aliases, logical } = aliasedStore();
  const prior = priorDecision('preparation');
  const intentId = '12121212-7777-4777-8777-000000000121';
  await store.unitOfWork.transaction(COMPANY, async (scope) => {
    await scope.decisions.append(prior);
    await scope.outbox.put({
      intentId,
      companyId: COMPANY,
      logicalRequestId: prior.logicalRequestId,
      channel: 'web_chat',
      recipient: { channel: 'web_chat', address: 'web-chat:legacy-session' },
      settingsRevision: 0,
      decisionId: prior.decisionId,
      fields: { text: 'Your booking is moved.' },
      bindingDigest: `hmac-sha256:${'a'.repeat(64)}`,
      createdAt: NOW,
    });
    await scope.outbox.claim({
      companyId: COMPANY,
      logicalRequestId: prior.logicalRequestId,
      claimToken: 'claim-legacy-1',
      claimedAt: '2026-03-04T02:10:00.000Z',
      leaseExpiresAt: '2026-03-04T02:14:00.000Z',
    });
  });

  // An affected row with no mapping fails closed instead of publishing the stored identifier.
  await assert.rejects(
    () => service.readParkedDispatches(COMPANY),
    (error: unknown) => error instanceof GuardIdentifierAliasMissingError,
  );

  const PUBLIC_DECISION = 'ffffffff-6666-4666-8666-0000000000f2';
  aliases.set(prior.decisionId, PUBLIC_DECISION);
  logical.set(prior.logicalRequestId, PUBLIC_LOGICAL);
  const parked = await service.readParkedDispatches(COMPANY);
  assert.equal(parked.length, 1);
  assert.equal(parked[0]?.decisionId, PUBLIC_DECISION);
  assert.equal(parked[0]?.logicalRequestId, PUBLIC_LOGICAL);
  assert.equal(parked[0]?.reason, 'claim_expired', 'an expired lease stays an unknown outcome');
  assert.equal(parked[0]?.needsReview, true);
});
