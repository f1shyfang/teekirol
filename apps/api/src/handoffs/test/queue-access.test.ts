import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { CaseQueueSource } from '../domain/ports.js';
import { buildQueueView, queueWaitReason, type CaseQueueQuery } from '../domain/queue.js';
import {
  FIXED_NOW,
  approvingOperator,
  automationOwnedBookingCase,
  operatorWithoutCaseAuthority,
  principalFor,
  resolvedBookingCase,
  uncertainHandoffSnapshot,
} from './support.js';
import { createHarness } from './harness.js';
import { RogueOperatorCaseStore } from './fakes.js';

function source(overrides: {
  case: CaseQueueSource['case'];
  handoff?: CaseQueueSource['handoff'];
  pendingApprovalCount?: number;
  uncertainOperationCount?: number;
}): CaseQueueSource {
  return {
    case: overrides.case,
    handoff: overrides.handoff ?? null,
    pendingOperationCount: 0,
    inFlightOperationCount: 0,
    uncertainOperationCount: overrides.uncertainOperationCount ?? 0,
    pendingApprovalCount: overrides.pendingApprovalCount ?? 0,
  };
}

describe('operator queue ordering', () => {
  it('puts an uncertain operation first, then approvals, then a waiting customer', () => {
    const base = automationOwnedBookingCase();
    const query: CaseQueueQuery = {};
    const sources: CaseQueueSource[] = [
      source({
        case: {
          ...base.case,
          caseId: '00000000-0000-4000-8000-000000000001',
          status: 'awaiting_customer',
          updatedAt: '2026-03-04T02:10:00.000Z',
        },
      }),
      source({
        case: {
          ...base.case,
          caseId: '00000000-0000-4000-8000-000000000002',
          updatedAt: '2026-03-04T02:05:00.000Z',
        },
        pendingApprovalCount: 1,
      }),
      source({
        case: {
          ...base.case,
          caseId: '00000000-0000-4000-8000-000000000003',
          updatedAt: '2026-03-04T02:01:00.000Z',
        },
        uncertainOperationCount: 1,
      }),
    ];

    const view = buildQueueView({
      companyId: base.case.companyId,
      generatedAt: FIXED_NOW,
      sources,
      query,
      operatorId: approvingOperator().actorId,
    });

    assert.deepEqual(
      view.entries.map((entry) => entry.waitReason),
      ['uncertain_operation', 'approval_required', 'awaiting_customer'],
    );
  });

  it('orders equally consequential cases by the longest wait', () => {
    const base = automationOwnedBookingCase();
    const sources: CaseQueueSource[] = [
      source({
        case: {
          ...base.case,
          caseId: '00000000-0000-4000-8000-000000000002',
          status: 'awaiting_operator',
          updatedAt: '2026-03-04T02:10:00.000Z',
        },
      }),
      source({
        case: {
          ...base.case,
          caseId: '00000000-0000-4000-8000-000000000001',
          status: 'awaiting_operator',
          updatedAt: '2026-03-04T02:20:00.000Z',
        },
      }),
    ];
    const view = buildQueueView({
      companyId: base.case.companyId,
      generatedAt: FIXED_NOW,
      sources,
      query: {},
      operatorId: approvingOperator().actorId,
    });
    assert.deepEqual(
      view.entries.map((entry) => entry.caseId),
      ['00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000001'],
    );
  });
});

describe('queue reasons', () => {
  it('labels a customer-requested transfer as such', () => {
    const base = automationOwnedBookingCase();
    const handoff = uncertainHandoffSnapshot().handoff;
    assert.ok(handoff !== undefined);
    const reason = queueWaitReason(
      source({
        case: { ...base.case, status: 'awaiting_operator' },
        handoff: {
          ...handoff,
          status: 'requested',
          reason: 'customer_request',
          automationPaused: false,
          requestedBy: { kind: 'customer' },
        },
      }),
    );
    assert.equal(reason, 'customer_requested_transfer');
  });

  it('keeps a resolved case out of the actionable reasons', () => {
    const base = automationOwnedBookingCase();
    assert.equal(queueWaitReason(source({ case: { ...base.case, status: 'resolved' } })), 'resolved');
  });
});

describe('company scoping', () => {
  it('drops cases a misbehaving store returns from another company', async () => {
    const otherCompany = '11111111-2222-4333-8444-555555555555';
    const store = new RogueOperatorCaseStore();
    const mine = automationOwnedBookingCase();
    const theirs = uncertainHandoffSnapshot();
    const theirCaseId = '00000000-0000-4000-8000-000000000099';
    store.put(mine);
    store.put({
      ...theirs,
      case: { ...theirs.case, companyId: otherCompany, caseId: theirCaseId },
      operations: theirs.operations.map((operation) => ({
        ...operation,
        companyId: otherCompany,
        caseId: theirCaseId,
      })),
    });
    const harness = createHarness(store);
    const principal = principalFor(approvingOperator());

    const result = await harness.cases.listQueue(principal, {});

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.entries.length, 1);
    assert.equal(result.value.entries[0].companyId, mine.case.companyId);
  });

  it('never returns a case from another company by id', async () => {
    const harness = createHarness();
    const theirs = uncertainHandoffSnapshot();
    const otherCompany = '11111111-2222-4333-8444-555555555555';
    harness.store.put({ ...theirs, case: { ...theirs.case, companyId: otherCompany } });
    const principal = principalFor(approvingOperator());

    const result = await harness.cases.getCase(principal, theirs.case.caseId);

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'not_found');
  });

  it('refuses a claim for a case in another company without touching ownership', async () => {
    const harness = createHarness();
    const theirs = uncertainHandoffSnapshot();
    const otherCompany = '11111111-2222-4333-8444-555555555555';
    harness.store.put({ ...theirs, case: { ...theirs.case, companyId: otherCompany } });

    const result = await harness.cases.claimCase(
      principalFor(approvingOperator()),
      theirs.case.caseId,
      { expectedClaimVersion: 1 },
    );

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'not_found');
    assert.equal(harness.ownership.claims.length, 0);
  });

  it('refuses an operator with no authority over the case', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put(snapshot);

    const result = await harness.cases.getCase(
      principalFor(operatorWithoutCaseAuthority()),
      snapshot.case.caseId,
    );

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'forbidden');
  });

  it('rejects a customer actor as an operator', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put(snapshot);
    const customer = snapshot.actors.find((actor) => actor.kind === 'customer');
    assert.ok(customer !== undefined);

    const result = await harness.cases.getCase(
      { actor: customer, companyId: customer.companyId, sessionId: 'session' },
      snapshot.case.caseId,
    );

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'unauthenticated');
  });
});

describe('queue scope', () => {
  it('hides resolved cases unless the filter asks for them', async () => {
    const harness = createHarness();
    const active = automationOwnedBookingCase();
    const resolved = resolvedBookingCase();
    harness.store.put(active);
    harness.store.put({
      ...resolved,
      case: { ...resolved.case, caseId: '00000000-0000-4000-8000-000000000010' },
    });
    const principal = principalFor(approvingOperator());

    const defaults = await harness.cases.listQueue(principal, {});
    assert.equal(defaults.ok, true);
    if (!defaults.ok) return;
    assert.equal(defaults.value.entries.length, 1);
    assert.equal(harness.store.queueQueries.at(-1)?.statuses?.includes('resolved'), false);

    const filtered = await harness.cases.listQueue(principal, { statuses: ['resolved'] });
    assert.equal(filtered.ok, true);
    if (!filtered.ok) return;
    assert.equal(filtered.value.entries.length, 1);
    assert.equal(filtered.value.entries[0].waitReason, 'resolved');
  });
});

describe('case detail summary', () => {
  it('shows the uncertain operation, prior confirmation and blocked release', async () => {
    const harness = createHarness();
    const snapshot = uncertainHandoffSnapshot();
    harness.store.put(snapshot);
    const operator = snapshot.actors.find((actor) => actor.kind === 'operator');
    assert.ok(operator !== undefined);

    const result = await harness.cases.getCase(principalFor(operator), snapshot.case.caseId);

    assert.equal(result.ok, true);
    if (!result.ok) return;
    const detail = result.value;
    assert.equal(detail.uncertainOperations.length, 1);
    assert.equal(detail.uncertainOperations[0].retry, 'reconcile_first');
    assert.match(detail.nextStep, /unknown outcome/);
    assert.equal(detail.priorConfirmation?.confirmedByKind, 'customer');
    assert.equal(detail.priorConfirmation?.boundToCurrentParameters, true);
    assert.deepEqual(detail.priorConfirmation?.materialEffects, [
      'A change fee of AUD 15.00 applies.',
      'The existing slot on Thursday 5 March at 09:00 is released.',
    ]);
    assert.equal(detail.ownership.isYours, true);
    assert.equal(detail.ownership.release.allowed, false);
    assert.equal(detail.ownership.release.reason, 'uncertain_operation');
    assert.equal(detail.capabilities.canRelease, false);
    assert.equal(detail.capabilities.canRecordManualOutcome, true);
    assert.equal(detail.handoff?.status, 'in_progress');
    assert.equal(detail.verification?.status, 'succeeded');
  });

  it('flags a confirmation whose parameters changed', async () => {
    const harness = createHarness();
    const snapshot = uncertainHandoffSnapshot();
    assert.ok(snapshot.proposal !== undefined);
    harness.store.put({
      ...snapshot,
      proposal: {
        ...snapshot.proposal,
        parameters: { ...snapshot.proposal.parameters, feeMinor: 9900 },
      },
    });
    const operator = snapshot.actors.find((actor) => actor.kind === 'operator');
    assert.ok(operator !== undefined);

    const result = await harness.cases.getCase(principalFor(operator), snapshot.case.caseId);

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.priorConfirmation?.boundToCurrentParameters, false);
  });
});
