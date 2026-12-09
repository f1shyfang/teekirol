import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { HttpException, type ExecutionContext } from '@nestjs/common';

import type { OperatorPrincipal } from '../domain/operator.js';
import type { OperatorAuthenticator } from '../domain/ports.js';
import { OperatorCasesController } from '../http/operator.controller.js';
import { OperatorSessionGuard, type OperatorRequest } from '../http/operator-session.js';
import { parseQueueQuery, unwrap } from '../http/wire.js';
import {
  approvingOperator,
  automationOwnedBookingCase,
  principalFor,
  refundAwaitingApprovalSnapshot,
  uncertainHandoffSnapshot,
} from './support.js';
import { createHarness } from './harness.js';

function contextFor(request: OperatorRequest): ExecutionContext {
  return {
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

function authenticatorReturning(principal: OperatorPrincipal | null): OperatorAuthenticator {
  return {
    async authenticate(token: string) {
      return token === 'session-token' ? principal : null;
    },
  };
}

function statusOf(error: unknown): number {
  assert.ok(error instanceof HttpException, 'expected an HttpException');
  return error.getStatus();
}

describe('operator session guard', () => {
  it('rejects a request without a bearer session', async () => {
    const guard = new OperatorSessionGuard(authenticatorReturning(principalFor(approvingOperator())));
    await assert.rejects(
      () => guard.canActivate(contextFor({ headers: {} })),
      (error: unknown) => statusOf(error) === 401,
    );
  });

  it('rejects an unknown session token', async () => {
    const guard = new OperatorSessionGuard(authenticatorReturning(principalFor(approvingOperator())));
    await assert.rejects(
      () => guard.canActivate(contextFor({ headers: { authorization: 'Bearer other' } })),
      (error: unknown) => statusOf(error) === 401,
    );
  });

  it('rejects a customer actor even with a valid token', async () => {
    const snapshot = automationOwnedBookingCase();
    const customer = snapshot.actors.find((actor) => actor.kind === 'customer');
    assert.ok(customer !== undefined);
    const guard = new OperatorSessionGuard(
      authenticatorReturning({ actor: customer, companyId: customer.companyId, sessionId: 'session' }),
    );
    await assert.rejects(
      () => guard.canActivate(contextFor({ headers: { authorization: 'Bearer session-token' } })),
      (error: unknown) => statusOf(error) === 401,
    );
  });

  it('rejects a principal whose actor belongs to another company', async () => {
    const principal = principalFor(approvingOperator(), '11111111-2222-4333-8444-555555555555');
    const guard = new OperatorSessionGuard(authenticatorReturning(principal));
    await assert.rejects(
      () => guard.canActivate(contextFor({ headers: { authorization: 'Bearer session-token' } })),
      (error: unknown) => statusOf(error) === 403,
    );
  });

  it('reports an unavailable authenticator as a service failure', async () => {
    const guard = new OperatorSessionGuard({
      async authenticate() {
        throw new Error('sso timeout');
      },
    });
    await assert.rejects(
      () => guard.canActivate(contextFor({ headers: { authorization: 'Bearer session-token' } })),
      (error: unknown) => statusOf(error) === 503,
    );
  });

  it('attaches the operator principal for a valid session', async () => {
    const principal = principalFor(approvingOperator());
    const guard = new OperatorSessionGuard(authenticatorReturning(principal));
    const request: OperatorRequest = { headers: { authorization: 'Bearer session-token' } };

    assert.equal(await guard.canActivate(contextFor(request)), true);
    assert.equal(request.operator?.actor.actorId, principal.actor.actorId);
  });
});

describe('failure mapping', () => {
  const cases = [
    ['not_found', 404],
    ['forbidden', 403],
    ['invalid_request', 400],
    ['stale_claim', 409],
    ['blocked', 409],
    ['conflict', 409],
    ['upstream_unavailable', 503],
  ] as const;

  for (const [code, expected] of cases) {
    it(`maps ${code} to ${expected}`, () => {
      assert.throws(
        () => unwrap({ ok: false, error: { code, message: 'failed' } }),
        (error: unknown) => {
          assert.equal(statusOf(error), expected);
          const body = (error as HttpException).getResponse() as { error: { code: string } };
          assert.equal(body.error.code, code);
          return true;
        },
      );
    });
  }

  it('returns the data envelope on success', () => {
    assert.deepEqual(unwrap({ ok: true, value: { entries: [] } }), { data: { entries: [] } });
  });
});

describe('queue query parsing', () => {
  it('accepts repeated statuses, one workflow and a limit', () => {
    const query = parseQueueQuery({
      status: ['awaiting_operator', 'awaiting_approval'],
      workflow: 'issue_refund',
      limit: '25',
      assignedTo: 'me',
      waitReason: 'uncertain_operation',
    });
    assert.deepEqual(query.statuses, ['awaiting_operator', 'awaiting_approval']);
    assert.equal(query.workflow, 'issue_refund');
    assert.equal(query.limit, 25);
    assert.equal(query.assignedTo, 'me');
    assert.deepEqual(query.waitReasons, ['uncertain_operation']);
  });

  it('rejects an unknown status instead of dropping it', () => {
    assert.throws(() => parseQueueQuery({ status: 'deleted' }), (error: unknown) => statusOf(error) === 400);
  });

  it('rejects two workflows and a non-positive limit', () => {
    assert.throws(
      () => parseQueueQuery({ workflow: ['update_booking', 'issue_refund'] }),
      (error: unknown) => statusOf(error) === 400,
    );
    assert.throws(() => parseQueueQuery({ limit: '0' }), (error: unknown) => statusOf(error) === 400);
  });
});

describe('operator routes', () => {
  it('lists only the session company’s queue', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put(snapshot);
    const controller = new OperatorCasesController(harness.cases, harness.intake);

    const response = await controller.list(principalFor(approvingOperator()), {});

    assert.equal(response.data.entries.length, 1);
    assert.equal(response.data.entries[0].caseId, snapshot.case.caseId);
  });

  it('ignores a company id supplied in the claim body', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put(snapshot);
    const controller = new OperatorCasesController(harness.cases, harness.intake);
    const principal = principalFor(approvingOperator());

    const response = await controller.claim(principal, snapshot.case.caseId, {
      expectedClaimVersion: 1,
      companyId: '11111111-2222-4333-8444-555555555555',
    });

    assert.equal(response.data.owner.kind, 'operator');
    assert.equal(response.data.companyId, principal.companyId);
    assert.equal(harness.store.all().length, 1);
  });

  it('requires the claim version', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put(snapshot);
    const controller = new OperatorCasesController(harness.cases, harness.intake);

    await assert.rejects(
      async () => controller.claim(principalFor(approvingOperator()), snapshot.case.caseId, {}),
      (error: unknown) => statusOf(error) === 400,
    );
  });

  it('reports a missing case as not found', async () => {
    const harness = createHarness();
    const controller = new OperatorCasesController(harness.cases, harness.intake);

    await assert.rejects(
      async () =>
        controller.detail(
          principalFor(approvingOperator()),
          '00000000-0000-4000-8000-000000000404',
        ),
      (error: unknown) => {
        assert.equal(statusOf(error), 404);
        const body = (error as HttpException).getResponse() as { error: { code: string } };
        assert.equal(body.error.code, 'not_found');
        return true;
      },
    );
  });

  it('reports an uncertain release as a blocked conflict', async () => {
    const harness = createHarness();
    const snapshot = uncertainHandoffSnapshot();
    harness.store.put(snapshot);
    const controller = new OperatorCasesController(harness.cases, harness.intake);
    const operator = snapshot.actors.find((actor) => actor.kind === 'operator');
    assert.ok(operator !== undefined);

    await assert.rejects(
      async () =>
        controller.release(principalFor(operator), snapshot.case.caseId, { expectedClaimVersion: 2 }),
      (error: unknown) => {
        assert.equal(statusOf(error), 409);
        const body = (error as HttpException).getResponse() as {
          error: { code: string; blockedReason?: string };
        };
        assert.equal(body.error.code, 'blocked');
        assert.equal(body.error.blockedReason, 'uncertain_operation');
        return true;
      },
    );
  });

  it('rejects an approval whose reviewed digest is stale', async () => {
    const harness = createHarness();
    const snapshot = refundAwaitingApprovalSnapshot();
    const approval = snapshot.approval;
    assert.ok(approval !== undefined);
    harness.store.put(snapshot, [approval]);
    const controller = new OperatorCasesController(harness.cases, harness.intake);

    await assert.rejects(
      async () =>
        controller.decideApproval(
          principalFor(approvingOperator()),
          snapshot.case.caseId,
          approval.approvalId,
          { decision: 'approved', parametersDigest: `sha256:${'c'.repeat(64)}` },
        ),
      (error: unknown) => statusOf(error) === 409,
    );
  });

  it('records an operator-logged transfer without taking the case', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put(snapshot);
    const controller = new OperatorCasesController(harness.cases, harness.intake);
    const principal = principalFor(approvingOperator());

    const response = await controller.requestTransfer(principal, snapshot.case.caseId, {
      reason: 'customer_request',
      nextStep: 'Call the customer back and confirm the new time.',
    });

    assert.equal(response.data.handoff.status, 'requested');
    assert.equal(response.data.handoff.requestedBy.kind, 'operator');
    assert.equal(response.data.handoff.requestedBy.actorId, principal.actor.actorId);
    assert.equal(harness.ownership.claims.length, 0);
  });

  it('rejects an unknown transfer reason at the route', async () => {
    const harness = createHarness();
    const snapshot = automationOwnedBookingCase();
    harness.store.put(snapshot);
    const controller = new OperatorCasesController(harness.cases, harness.intake);

    await assert.rejects(
      async () =>
        controller.requestTransfer(principalFor(approvingOperator()), snapshot.case.caseId, {
          reason: 'whenever',
        }),
      (error: unknown) => statusOf(error) === 400,
    );
  });
});
