import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { HttpException } from '@nestjs/common';
import { caseSnapshotSchema } from '@teekirol/shared-types';

import { OperatorCasesController } from '../http/operator.controller.js';
import { createHarness } from './harness.js';
import { FakeCoordinationOperator, FakeOperatorCaseStore } from './fakes.js';
import {
  automationOwnedBookingCase,
  operatorAtOtherCompany,
  operatorWithoutApproval,
  operatorWithoutCaseAuthority,
  principalFor,
} from './support.js';

/**
 * The operator's explicit merchant-send reconciliation.
 *
 * The action names one authorized case and asks the transport about that case's own sends.
 * These tests check the decision the use case makes — who may ask, which case it reaches,
 * what it reports and what it audits — against the port boundary, so no database, transport
 * or other case is involved.
 */

function statusOf(error: unknown): number {
  assert.ok(error instanceof HttpException, 'expected an HttpException');
  return error.getStatus();
}

function reconcilableCase() {
  const snapshot = automationOwnedBookingCase();
  const store = new FakeOperatorCaseStore();
  store.put(snapshot);
  const coordination = new FakeCoordinationOperator();
  const harness = createHarness(store, coordination);
  const principal = principalFor(
    operatorWithoutApproval(snapshot.case.companyId, snapshot.case.caseId),
  );
  return { snapshot, store, coordination, harness, principal };
}

describe('operator reconciliation of a merchant send', () => {
  it('checks the selected case and reports what it settled', async () => {
    const { snapshot, harness, coordination, principal } = reconcilableCase();

    const result = await harness.cases.reconcileCoordination(principal, snapshot.case.caseId);

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.deliveryState, 'accepted');
    assert.equal(result.value.pendingEffect, false);
    assert.deepEqual(result.value.reconciliation, {
      caseId: snapshot.case.caseId,
      outstandingBefore: 1,
      outstandingAfter: 0,
      reconciled: 1,
    });
    assert.deepEqual(coordination.reconciles, [
      { caseId: snapshot.case.caseId, actorId: principal.actor.actorId },
    ]);
  });

  it('audits the counts, including a check that settled nothing', async () => {
    const { snapshot, harness, coordination, principal } = reconcilableCase();
    // Nothing was outstanding: the check is a no-op and must not read as a settlement.
    coordination.outstandingBefore = 0;
    coordination.outstandingAfter = 0;
    coordination.reconciled = 0;

    const result = await harness.cases.reconcileCoordination(principal, snapshot.case.caseId);

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.reconciliation.reconciled, 0);

    const audit = harness.audit.events.at(-1);
    assert.ok(audit !== undefined);
    assert.equal(audit.kind, 'operation_reconciled');
    assert.equal(audit.caseId, snapshot.case.caseId);
    assert.equal(audit.actorId, principal.actor.actorId);
    assert.equal(audit.details?.coordination, 'reconcile_requested');
    assert.equal(audit.details?.outstandingBefore, 0);
    assert.equal(audit.details?.outstandingAfter, 0);
    assert.equal(audit.details?.reconciled, 0);
  });

  it('records the settled state after a check that resolved the send', async () => {
    const { snapshot, harness, principal } = reconcilableCase();

    await harness.cases.reconcileCoordination(principal, snapshot.case.caseId);

    const audit = harness.audit.events.at(-1);
    assert.ok(audit !== undefined);
    assert.equal(audit.details?.outstandingBefore, 1);
    assert.equal(audit.details?.outstandingAfter, 0);
    assert.equal(audit.details?.reconciled, 1);
    assert.equal(audit.details?.pendingEffect, false);
  });

  it('does not credit a settlement the pass did not win', async () => {
    const { snapshot, harness, coordination, principal } = reconcilableCase();
    // The send was resolved while the operator was looking at the case: the case now holds
    // nothing, but this pass recorded no receipt of its own. The difference between the two
    // counts is not this click's settlement, so the reported and audited count stays zero.
    coordination.outstandingBefore = 1;
    coordination.outstandingAfter = 0;
    coordination.reconciled = 0;

    const result = await harness.cases.reconcileCoordination(principal, snapshot.case.caseId);

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.reconciliation.reconciled, 0);
    assert.equal(result.value.reconciliation.outstandingBefore, 1);
    assert.equal(result.value.reconciliation.outstandingAfter, 0);
    // The view still reports the case as it now stands, settled and with nothing pending.
    assert.equal(result.value.pendingEffect, false);
    assert.equal(result.value.deliveryState, 'accepted');

    const audit = harness.audit.events.at(-1);
    assert.ok(audit !== undefined);
    assert.equal(audit.details?.reconciled, 0);
    assert.equal(audit.details?.outstandingBefore, 1);
    assert.equal(audit.details?.outstandingAfter, 0);
  });

  it('reaches no inquiry for a case outside the operator company', async () => {
    const { snapshot, harness, coordination } = reconcilableCase();
    const foreign = principalFor(
      operatorAtOtherCompany('11111111-2222-4333-8444-555555555555', snapshot.case.caseId),
    );

    const result = await harness.cases.reconcileCoordination(foreign, snapshot.case.caseId);

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'not_found');
    assert.equal(coordination.reconciles.length, 0);
    assert.equal(harness.audit.events.length, 0);
  });

  it('refuses a case the operator has no write authority over', async () => {
    const { snapshot, harness, coordination } = reconcilableCase();
    const readOnly = principalFor(operatorWithoutCaseAuthority());

    const result = await harness.cases.reconcileCoordination(readOnly, snapshot.case.caseId);

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'forbidden');
    assert.equal(coordination.reconciles.length, 0);
  });

  it('reports a case with no recorded inquiry as not found', async () => {
    const { snapshot, harness, coordination, principal } = reconcilableCase();
    coordination.inquiry = null;

    const result = await harness.cases.reconcileCoordination(principal, snapshot.case.caseId);

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'not_found');
    assert.deepEqual(coordination.reconciles, [
      { caseId: snapshot.case.caseId, actorId: principal.actor.actorId },
    ]);
  });

  it('answers the operator endpoint with the view and the pass that produced it', async () => {
    const { snapshot, harness, principal } = reconcilableCase();
    const controller = new OperatorCasesController(harness.cases, harness.intake);

    const envelope = await controller.reconcileCoordination(principal, snapshot.case.caseId);

    // The console's existing contract: `data` is the merchant inquiry view.
    assert.equal(envelope.data.deliveryState, 'accepted');
    assert.equal(envelope.data.pendingEffect, false);
    // Beside it, what the check itself did.
    assert.equal(envelope.data.reconciliation.reconciled, 1);
    assert.equal(envelope.data.reconciliation.outstandingAfter, 0);
  });

  it('answers another company with the shared not-found failure', async () => {
    const { snapshot, harness } = reconcilableCase();
    const controller = new OperatorCasesController(harness.cases, harness.intake);
    const foreign = principalFor(
      operatorAtOtherCompany('11111111-2222-4333-8444-555555555555', snapshot.case.caseId),
    );

    await assert.rejects(
      () => controller.reconcileCoordination(foreign, snapshot.case.caseId),
      (error: unknown) => statusOf(error) === 404,
    );
  });
});

/**
 * The operator's explicit resume of a held merchant inquiry.
 *
 * A run a person stopped stays stopped until an operator asks for it to continue, so this
 * decision is checked the same way the other case actions are: who may ask, which case it
 * reaches, what the inquiry's own view offers, and what happens when the coordinator refuses.
 */

/** The operator who may change the case in these tests, and usually owns it. */
const RESUMING_OPERATOR_ID = 'aaaaaaaa-0000-4000-8000-000000000004';

/**
 * The case as the console reads it: a run held for review with nothing in flight.
 *
 * `ownership` is who holds the case — the operator asking (the default), nobody yet, or
 * another operator — so each test states the ownership the action reads.
 */
function resumableCase(ownership: 'claimed' | 'automation' | string = 'claimed') {
  const base = automationOwnedBookingCase();
  const ownerId = ownership === 'claimed' ? RESUMING_OPERATOR_ID : ownership;
  const snapshot =
    ownership === 'automation'
      ? base
      : caseSnapshotSchema.parse({
          ...base,
          case: {
            ...base.case,
            owner: {
              kind: 'operator',
              ownerId,
              claimedAt: '2026-03-04T02:21:00.000Z',
              claimVersion: 2,
              automationPaused: true,
            },
          },
        });
  const store = new FakeOperatorCaseStore();
  store.put(snapshot);
  const coordination = new FakeCoordinationOperator();
  coordination.inquiry = { state: 'needs_review', deliveryState: 'accepted', pendingEffect: false };
  const harness = createHarness(store, coordination);
  const principal = principalFor(
    operatorWithoutApproval(snapshot.case.companyId, snapshot.case.caseId),
  );
  return { snapshot, store, coordination, harness, principal };
}

describe('operator resume of a held merchant inquiry', () => {
  it('re-opens the inquiry for the operator who owns and may change the case', async () => {
    const { snapshot, harness, coordination, principal } = resumableCase();

    const result = await harness.cases.resumeCoordination(principal, snapshot.case.caseId);

    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.value.state, 'waiting_on_merchant');
    assert.equal(result.value.canResume, false, 'the reopened inquiry is no longer a resume candidate');
    assert.deepEqual(coordination.resumes, [
      { caseId: snapshot.case.caseId, actorId: principal.actor.actorId },
    ]);
  });

  it('asks the coordinator for the run the case holds, not for ownership', async () => {
    const { snapshot, harness, coordination, principal } = resumableCase();

    await harness.cases.resumeCoordination(principal, snapshot.case.caseId);

    // Resuming work and handing the case back are separate acts: the claim is untouched.
    assert.equal(harness.ownership.releases.length, 0);
    assert.equal(harness.ownership.claims.length, 0);
    assert.equal(coordination.resumes.length, 1);
  });

  it('makes an operator claim a case automation still owns', async () => {
    const { snapshot, harness, coordination, principal } = resumableCase('automation');

    const result = await harness.cases.resumeCoordination(principal, snapshot.case.caseId);

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'blocked');
    assert.equal(result.error.blockedReason, 'not_case_owner');
    assert.match(result.error.message, /Claim this case/);
    assert.deepEqual(coordination.resumes, [], 'taking the case is the ownership control');
  });

  it('never re-opens an inquiry whose send may still be in flight', async () => {
    const { snapshot, harness, coordination, principal } = resumableCase();
    coordination.inquiry = { state: 'needs_review', deliveryState: 'unknown', pendingEffect: true };

    const result = await harness.cases.resumeCoordination(principal, snapshot.case.caseId);

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'conflict');
    assert.match(result.error.detail ?? '', /may still be in flight/);
    assert.deepEqual(coordination.resumes, [], 'an ineligible inquiry never reaches the coordinator');
  });

  it('never re-opens a cancelled inquiry', async () => {
    const { snapshot, harness, coordination, principal } = resumableCase();
    coordination.inquiry = { state: 'cancelled', deliveryState: 'accepted', pendingEffect: false };

    const result = await harness.cases.resumeCoordination(principal, snapshot.case.caseId);

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'conflict');
    assert.match(result.error.detail ?? '', /not waiting on a person|was closed/);
    assert.deepEqual(coordination.resumes, []);
  });

  it("reports the coordinator's refusal instead of claiming the inquiry is open", async () => {
    const { snapshot, harness, coordination, principal } = resumableCase();
    coordination.resumeRefusedDetail =
      'A merchant send on this case may still be in flight. Reconcile the send, then resume the inquiry.';

    const result = await harness.cases.resumeCoordination(principal, snapshot.case.caseId);

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'conflict');
    assert.match(result.error.detail ?? '', /Reconcile the send, then resume/);
    assert.equal(coordination.resumes.length, 1);
  });

  it('refuses a case another operator owns', async () => {
    const { snapshot, harness, coordination } = resumableCase('aaaaaaaa-0000-4000-8000-000000000009');
    const principal = principalFor(
      operatorWithoutApproval(snapshot.case.companyId, snapshot.case.caseId),
    );

    const result = await harness.cases.resumeCoordination(principal, snapshot.case.caseId);

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'blocked');
    assert.equal(result.error.blockedReason, 'already_owned_by_operator');
    assert.deepEqual(coordination.resumes, []);
  });

  it('refuses an operator with no write authority over the case', async () => {
    const { snapshot, harness, coordination } = resumableCase();

    const result = await harness.cases.resumeCoordination(
      principalFor(operatorWithoutCaseAuthority()),
      snapshot.case.caseId,
    );

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'forbidden');
    assert.deepEqual(coordination.resumes, []);
  });

  it('reaches no inquiry for a case outside the operator company', async () => {
    const { snapshot, harness, coordination } = resumableCase();
    const foreign = principalFor(
      operatorAtOtherCompany('11111111-2222-4333-8444-555555555555', snapshot.case.caseId),
    );

    const result = await harness.cases.resumeCoordination(foreign, snapshot.case.caseId);

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'not_found');
    assert.deepEqual(coordination.resumes, []);
  });

  it('reports a case with no recorded inquiry as not found', async () => {
    const { snapshot, harness, coordination, principal } = resumableCase();
    coordination.inquiry = null;

    const result = await harness.cases.resumeCoordination(principal, snapshot.case.caseId);

    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.equal(result.error.code, 'not_found');
    assert.deepEqual(coordination.resumes, []);
  });

  it('answers the operator endpoint with the reopened inquiry view', async () => {
    const { snapshot, harness, principal } = resumableCase();
    const controller = new OperatorCasesController(harness.cases, harness.intake);

    const envelope = await controller.resumeCoordination(principal, snapshot.case.caseId);

    assert.equal(envelope.data.state, 'waiting_on_merchant');
    assert.equal(envelope.data.pendingEffect, false);
    assert.equal(envelope.data.canResume, false);
  });

  it('answers a refused resume with the shared conflict envelope', async () => {
    const { snapshot, harness, coordination, principal } = resumableCase();
    coordination.inquiry = { state: 'needs_review', deliveryState: 'unknown', pendingEffect: true };
    const controller = new OperatorCasesController(harness.cases, harness.intake);

    await assert.rejects(
      () => controller.resumeCoordination(principal, snapshot.case.caseId),
      (error: unknown) => statusOf(error) === 409,
    );
  });
});

/**
 * What the case detail offers, which is the same decision read the other way round.
 *
 * The inquiry view says whether the case holds work worth re-opening; the detail says whether
 * this operator may take that decision. Ownership and write authority are the difference, and
 * neither is guessed from the inquiry's own state.
 */
describe('the resume control on the operator case detail', () => {
  it('offers the resume to the operator who owns and may write the case', async () => {
    const { snapshot, harness, principal } = resumableCase();

    const detail = await harness.cases.getCase(principal, snapshot.case.caseId);

    assert.equal(detail.ok, true);
    if (!detail.ok) return;
    assert.equal(detail.value.coordination?.canResume, true);
    assert.equal(detail.value.coordination?.resumeBlockedReason, null);
  });

  it('withholds the resume from a case automation still owns', async () => {
    const { snapshot, harness, principal } = resumableCase('automation');

    const detail = await harness.cases.getCase(principal, snapshot.case.caseId);

    assert.equal(detail.ok, true);
    if (!detail.ok) return;
    assert.equal(detail.value.coordination?.canResume, false);
    assert.match(String(detail.value.coordination?.resumeBlockedReason), /Claim this case/);
  });

  it('withholds the resume from a case another operator owns', async () => {
    const { snapshot, harness, principal } = resumableCase('aaaaaaaa-0000-4000-8000-000000000009');

    const detail = await harness.cases.getCase(principal, snapshot.case.caseId);

    assert.equal(detail.ok, true);
    if (!detail.ok) return;
    assert.equal(detail.value.coordination?.canResume, false);
    assert.match(String(detail.value.coordination?.resumeBlockedReason), /Another operator/);
  });

  it('withholds the resume from a read-only operator', async () => {
    const { snapshot, harness } = resumableCase();
    const reader = principalFor({
      ...operatorWithoutApproval(snapshot.case.companyId, snapshot.case.caseId),
      authorities: [
        { resourceType: 'case', resourceId: snapshot.case.caseId, permissions: ['read'] },
      ],
    });

    const detail = await harness.cases.getCase(reader, snapshot.case.caseId);

    assert.equal(detail.ok, true);
    if (!detail.ok) return;
    assert.equal(detail.value.coordination?.canResume, false);
    assert.match(String(detail.value.coordination?.resumeBlockedReason), /permission/);
    // The check settles a fact rather than deciding anything, so a reader keeps it.
    assert.equal(detail.value.coordination?.canReconcile, false);
  });

  it('keeps the check available to a writer who does not own the case', async () => {
    const { snapshot, harness, coordination, principal } = resumableCase('aaaaaaaa-0000-4000-8000-000000000009');
    coordination.inquiry = { state: 'needs_review', deliveryState: 'unknown', pendingEffect: true };

    const detail = await harness.cases.getCase(principal, snapshot.case.caseId);

    assert.equal(detail.ok, true);
    if (!detail.ok) return;
    assert.equal(detail.value.coordination?.canReconcile, true);
    assert.equal(detail.value.coordination?.canResume, false);
  });
});
