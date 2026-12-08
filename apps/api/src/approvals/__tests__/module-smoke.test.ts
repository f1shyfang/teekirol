import 'reflect-metadata';
import assert from 'node:assert/strict';
import test from 'node:test';

import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { InMemoryPolicyRepository } from '@teekirol/workflow-engine/dist/policy/index.js';

import { ApprovalService } from '../approval.service.js';
import { ApprovalsModule } from '../approvals.module.js';
import { InMemoryApprovalAudit, InMemoryApprovalCaseStore, InMemoryApprovalStore } from '../in-memory.js';
import type { OperatorSessionResolver } from '../ports.js';

/**
 * Module and route wiring.
 *
 * The application context check proves the dynamic module resolves its providers, and
 * the HTTP checks prove the routes exist and close by default: with the default session
 * resolver every protected route answers `401`, and a signed-in operator without the
 * `policy_admin` role cannot change company policy.
 */

async function startApp(operatorSessions?: OperatorSessionResolver): Promise<{
  app: INestApplication;
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const app = await NestFactory.create(
    ApprovalsModule.forRoot({
      policies: new InMemoryPolicyRepository(),
      approvals: new InMemoryApprovalStore(),
      cases: new InMemoryApprovalCaseStore(),
      audit: new InMemoryApprovalAudit(),
      ...(operatorSessions === undefined ? {} : { operatorSessions }),
    }),
    { logger: false },
  );
  await app.listen(0, '127.0.0.1');

  const address = app.getHttpServer().address();
  assert.ok(address !== null && typeof address === 'object');
  return {
    app,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: async () => {
      await app.close();
    },
  };
}

test('the approvals module resolves its providers from the supplied adapters', async () => {
  const { app, close } = await startApp();
  assert.ok(app.get(ApprovalService) instanceof ApprovalService);
  await close();
});

test('every approval route is closed until an operator session resolves', async () => {
  const { baseUrl, close } = await startApp();

  const pending = await fetch(`${baseUrl}/approvals/pending`);
  assert.equal(pending.status, 401);

  const approve = await fetch(`${baseUrl}/approvals/eeeeeeee-0000-4000-8000-000000000001/approve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ note: 'looks fine' }),
  });
  assert.equal(approve.status, 401);

  const request = await fetch(`${baseUrl}/approvals/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ caseId: '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928' }),
  });
  assert.equal(request.status, 401);

  await close();
});

test('a signed-in approver sees the queue but cannot change company policy', async () => {
  const operatorSessions: OperatorSessionResolver = {
    async resolve() {
      return {
        role: 'refund_approver',
        actor: {
          contractVersion: '1.0',
          actorId: 'aaaaaaaa-0000-4000-8000-000000000003',
          companyId: '4f3d2c1b-0a99-4b88-8776-655443322110',
          kind: 'operator',
          authenticatedAt: '2026-03-04T02:15:00.000Z',
          identityAssurance: 'operator_sso',
          authorities: [
            {
              resourceType: 'company',
              resourceId: '4f3d2c1b-0a99-4b88-8776-655443322110',
              permissions: ['read', 'write', 'approve'],
            },
          ],
        },
      };
    },
  };
  const { baseUrl, close } = await startApp(operatorSessions);

  const pending = await fetch(`${baseUrl}/approvals/pending`);
  assert.equal(pending.status, 200);
  const body = (await pending.json()) as { pending: unknown[] };
  assert.deepEqual(body.pending, []);

  const publish = await fetch(`${baseUrl}/policies/refunds/versions`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ version: '9.0.0', effectiveFrom: '2026-03-01T00:00:00.000Z', rules: [] }),
  });
  assert.equal(publish.status, 403);

  await close();
});

test('requesting approval for an unknown case answers 404', async () => {
  const operatorSessions: OperatorSessionResolver = {
    async resolve() {
      return {
        role: 'policy_admin',
        actor: {
          contractVersion: '1.0',
          actorId: 'aaaaaaaa-0000-4000-8000-000000000003',
          companyId: '4f3d2c1b-0a99-4b88-8776-655443322110',
          kind: 'operator',
          authenticatedAt: '2026-03-04T02:15:00.000Z',
          identityAssurance: 'operator_sso',
          authorities: [
            {
              resourceType: 'company',
              resourceId: '4f3d2c1b-0a99-4b88-8776-655443322110',
              permissions: ['read', 'write', 'approve'],
            },
          ],
        },
      };
    },
  };
  const { baseUrl, close } = await startApp(operatorSessions);

  const response = await fetch(`${baseUrl}/approvals/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ caseId: '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3928' }),
  });
  assert.equal(response.status, 404);

  const missingCase = await fetch(`${baseUrl}/approvals/requests`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(missingCase.status, 400);

  await close();
});
