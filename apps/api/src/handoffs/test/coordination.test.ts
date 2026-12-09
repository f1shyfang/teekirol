import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { HttpException } from '@nestjs/common';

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
