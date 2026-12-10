import 'reflect-metadata';

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import {
  BadRequestException,
  ForbiddenException,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import {
  GuardDecisionService,
  GuardUnavailableError,
  completePiiRules,
  createChannelContentGuard,
  createInMemoryGuardStore,
} from '@teekirol/guardrails';
import { GUARD_DETECTOR_RELEASE, type GuardSettingsRevision } from '@teekirol/shared-types';

import type { OperatorSessionResolver } from '../../approvals/ports.js';
import { GuardDispatchReviewService } from '../dispatch-review.service.js';
import { GuardDispatchController } from '../dispatches.controller.js';

/**
 * The parked-dispatch review surface.
 *
 * It is the operator lookup that follows an unknown send: company-scoped from the authenticated
 * session, role-gated, and limited to what the dispatch record actually holds. Nothing here
 * resolves a recipient, a body or a projected field, and an unavailable ledger answers 503 rather
 * than an empty page.
 */

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const OTHER_COMPANY = '5d4c3b2a-1908-4f7e-8d6c-5b4a39281706';
const NOW = '2026-03-04T02:15:00.000Z';

const revision: GuardSettingsRevision = {
  contractVersion: '1.0',
  companyId: COMPANY,
  revision: 1,
  publishedAt: NOW,
  publishedBy: { kind: 'operator' },
  previousRevision: null,
  limits: {},
  pii: completePiiRules(() => 'redact'),
  detectorRelease: GUARD_DETECTOR_RELEASE,
};

function sessionsFor(session: { companyId: string; role: string } | null): OperatorSessionResolver {
  return {
    async resolve() {
      return session === null
        ? null
        : {
            actor: { actorId: 'aaaaaaaa-0000-4000-8000-000000000001', kind: 'operator' as const, companyId: session.companyId },
            role: session.role,
          };
    },
  } as unknown as OperatorSessionResolver;
}

function request() {
  return { headers: {}, method: 'GET', url: '/guard-dispatches' };
}

async function parkedFixture(companyId = COMPANY) {
  const store = createInMemoryGuardStore();
  store.seedRevision({ ...revision, companyId });
  const service = new GuardDecisionService({
    store: store.unitOfWork,
    clock: { now: () => NOW },
    ids: { next: () => randomUUID() },
  });
  const guard = createChannelContentGuard({
    service,
    clock: { now: () => NOW },
    // The binding key a channel composition provides; without it no send intent may be written.
    key: { keyVersion: 'fixture.v1', secret: 'fixture-only-channel-guard-fingerprint-key' },
  });
  const authorized = await guard.authorizeOutbound({
    companyId,
    channel: 'sms',
    endpointRef: 'au-sms-fixture',
    effectId: 'reply-review-1',
    recipient: { channel: 'sms', address: '+61412345678' },
    text: 'We moved your booking.',
    at: NOW,
  });
  assert.equal(authorized.kind, 'authorized');
  return { store, service, guard };
}

test('a reviewer sees their own parked attempt with opaque references only', async () => {
  const { service } = await parkedFixture();
  const controller = new GuardDispatchController(
    new GuardDispatchReviewService(service),
    sessionsFor({ companyId: COMPANY, role: 'policy_admin' }),
  );

  const page = await controller.list(request());

  assert.equal(page.dispatches.length, 1);
  const [parked] = page.dispatches;
  assert.equal(parked?.status, 'claimed');
  assert.equal(parked?.reason, 'unknown_outcome');
  assert.equal(parked?.settlement, 'claim_only');
  assert.equal(parked?.needsReview, true);
  assert.equal(parked?.channel, 'sms');
  const dump = JSON.stringify(page);
  assert.equal(dump.includes('+61412345678'), false);
  assert.equal(dump.includes('We moved your booking.'), false);
  assert.equal(dump.includes('"recipient"'), false);
  assert.equal(dump.includes('"fields"'), false);
  assert.equal(dump.includes('"claimToken"'), false);
});

test('the review is scoped to the session company and requires its role', async () => {
  const { service } = await parkedFixture();

  // Another company's operator sees nothing, even though the read is scoped to their own tenant.
  const outsider = new GuardDispatchController(
    new GuardDispatchReviewService(service),
    sessionsFor({ companyId: OTHER_COMPANY, role: 'policy_admin' }),
  );
  const page = await outsider.list(request());
  assert.equal(page.dispatches.length, 0);

  const anonymous = new GuardDispatchController(
    new GuardDispatchReviewService(service),
    sessionsFor(null),
  );
  await assert.rejects(anonymous.list(request()), UnauthorizedException);

  const wrongRole = new GuardDispatchController(
    new GuardDispatchReviewService(service),
    sessionsFor({ companyId: COMPANY, role: 'support_agent' }),
  );
  await assert.rejects(wrongRole.list(request()), ForbiddenException);
});

test('a malformed channel or limit is refused before the ledger is read', async () => {
  const { service } = await parkedFixture();
  const controller = new GuardDispatchController(
    new GuardDispatchReviewService(service),
    sessionsFor({ companyId: COMPANY, role: 'policy_admin' }),
  );

  await assert.rejects(controller.list(request(), 'carrier_pigeon'), BadRequestException);
  await assert.rejects(controller.list(request(), undefined, '0'), BadRequestException);
  await assert.rejects(controller.list(request(), undefined, '201'), BadRequestException);
});

test('an unavailable ledger answers 503 instead of an empty page', async () => {
  const controller = new GuardDispatchController(
    new GuardDispatchReviewService({
      readParkedDispatches: async () => {
        throw new GuardUnavailableError('decision_unavailable');
      },
    } as unknown as GuardDecisionService),
    sessionsFor({ companyId: COMPANY, role: 'policy_admin' }),
  );

  await assert.rejects(controller.list(request()), ServiceUnavailableException);
});
