import assert from 'node:assert/strict';
import test from 'node:test';

import {
  authenticatedActorSchema,
  verificationAuthorizes,
  type AuthenticatedActor,
  type Channel,
} from '@teekirol/shared-types';

import type { AuthorizedAccessCommand } from '../identity-service.js';
import {
  BOOKING,
  CASE_ID,
  COMPANY,
  EXPIRES,
  OTHER_BOOKING,
  OTHER_COMPANY,
  OTHER_SUBJECT,
  START,
  SUBJECT,
} from './support/documents.js';
import { createHarness, type Harness } from './support/harness.js';

const ONE_MINUTE_LATER = '2026-03-04T02:16:00.000Z';
const SECOND_CASE = '6b6a5f4e-3d2c-4b1a-9f8e-7d6c5b4a3929';

async function authorizedCommand(
  harness: Harness,
  overrides: Partial<AuthorizedAccessCommand> = {},
  verified?: { readonly verificationId: string; readonly actor: AuthenticatedActor },
): Promise<AuthorizedAccessCommand> {
  const { verificationId, actor } = verified ?? (await harness.verifyBooking());
  return {
    companyId: COMPANY,
    caseId: CASE_ID,
    workflow: 'update_booking',
    resourceType: 'booking',
    resourceId: BOOKING,
    action: 'booking.update',
    permission: 'read',
    actor,
    verificationId,
    at: ONE_MINUTE_LATER,
    ...overrides,
  };
}

function actorWith(overrides: {
  identityAssurance?: AuthenticatedActor['identityAssurance'];
  actorId?: string;
  authorities?: AuthenticatedActor['authorities'];
  verificationId?: string;
}): AuthenticatedActor {
  return authenticatedActorSchema.parse({
    contractVersion: '1.0',
    actorId: overrides.actorId ?? SUBJECT,
    companyId: COMPANY,
    kind: 'customer',
    authenticatedAt: START,
    identityAssurance: overrides.identityAssurance ?? 'challenge_verified',
    ...(overrides.verificationId === undefined ? {} : { verificationId: overrides.verificationId }),
    authorities: overrides.authorities ?? [
      { resourceType: 'booking', resourceId: BOOKING, permissions: ['read', 'write'] },
    ],
  });
}

test('a live verification on the exact booking allows a read and a write', async () => {
  const harness = createHarness();
  const command = await authorizedCommand(harness);

  assert.deepEqual((await harness.service.authorizeResourceAccess(command)).decision, { allowed: true });
  assert.deepEqual(
    (await harness.service.authorizeResourceAccess({ ...command, permission: 'write' })).decision,
    { allowed: true },
  );
});

test('the expiry instant itself is refused, and the shared helper that accepts it is pinned', async () => {
  const harness = createHarness();
  const command = await authorizedCommand(harness);
  const record = await harness.verifications.find(COMPANY, command.verificationId);
  assert.ok(record);

  // The published helper accepts the instant `expiresAt`; this runtime refuses it. The
  // assertion records the deliberate difference so a contract change is visible.
  assert.equal(verificationAuthorizes(record.verification, EXPIRES, 'booking.update'), true);

  const atExpiry = await harness.service.authorizeResourceAccess({ ...command, at: EXPIRES });
  assert.equal(atExpiry.decision.allowed, false);
  if (atExpiry.decision.allowed) return;
  assert.equal(atExpiry.decision.reason, 'verification_expired');
  assert.ok(atExpiry.recovery.length > 0);
});

test('a verification from another company is not found for this company', async () => {
  const harness = createHarness();
  const command = await authorizedCommand(harness, { companyId: OTHER_COMPANY });
  const result = await harness.service.authorizeResourceAccess(command);
  assert.equal(result.decision.allowed, false);
  if (result.decision.allowed) return;
  assert.equal(result.decision.reason, 'verification_missing');
});

test('a verification for another booking discloses nothing about this one', async () => {
  const harness = createHarness();
  const command = await authorizedCommand(harness, { resourceId: OTHER_BOOKING });
  const result = await harness.service.authorizeResourceAccess(command);
  assert.equal(result.decision.allowed, false);
  if (result.decision.allowed) return;
  assert.equal(result.decision.reason, 'resource_mismatch');
});

test('a verification issued for another case cannot be reused', async () => {
  const harness = createHarness();
  const command = await authorizedCommand(harness, { caseId: SECOND_CASE });
  const result = await harness.service.authorizeResourceAccess(command);
  assert.equal(result.decision.allowed, false);
  if (result.decision.allowed) return;
  assert.equal(result.decision.reason, 'case_mismatch');
});

test('contact evidence never substitutes for a challenge', async () => {
  const harness = createHarness();
  const verified = await harness.verifyBooking();
  const command = await authorizedCommand(
    harness,
    {
      actor: authenticatedActorSchema.parse({ ...verified.actor, identityAssurance: 'contact_evidence' }),
    },
    verified,
  );
  const result = await harness.service.authorizeResourceAccess(command);
  assert.equal(result.decision.allowed, false);
  if (result.decision.allowed) return;
  assert.equal(result.decision.reason, 'contact_evidence_only');
});

test('a case-level grant does not stand in for authority over the booking', async () => {
  const harness = createHarness();
  const { actor, verificationId } = await harness.verifyBooking();
  const caseOnlyActor = authenticatedActorSchema.parse({
    ...actor,
    authorities: [{ resourceType: 'case', resourceId: CASE_ID, permissions: ['read', 'write', 'approve'] }],
  });
  const command = await authorizedCommand(harness, { actor: caseOnlyActor, verificationId });
  const result = await harness.service.authorizeResourceAccess(command);
  assert.equal(result.decision.allowed, false);
  if (result.decision.allowed) return;
  assert.equal(result.decision.reason, 'authority_missing');
});

test('a different person named on the same account is not the verified subject', async () => {
  const harness = createHarness();
  const { verificationId } = await harness.verifyBooking();
  const command = await authorizedCommand(harness, {
    actor: actorWith({ actorId: OTHER_SUBJECT, verificationId }),
    verificationId,
  });
  const result = await harness.service.authorizeResourceAccess(command);
  assert.equal(result.decision.allowed, false);
  if (result.decision.allowed) return;
  assert.equal(result.decision.reason, 'subject_mismatch');
});

test('an action outside the verified scope is refused', async () => {
  const harness = createHarness();
  const command = await authorizedCommand(harness, { action: 'refund.issue' });
  const result = await harness.service.authorizeResourceAccess(command);
  assert.equal(result.decision.allowed, false);
  if (result.decision.allowed) return;
  assert.equal(result.decision.reason, 'action_not_in_scope');
});

test('a verification issued for another workflow is refused', async () => {
  const harness = createHarness();
  const command = await authorizedCommand(harness, { workflow: 'replace_card' });
  const result = await harness.service.authorizeResourceAccess(command);
  assert.equal(result.decision.allowed, false);
  if (result.decision.allowed) return;
  assert.equal(result.decision.reason, 'workflow_mismatch');
});

test('losing ownership of the record closes an otherwise valid verification', async () => {
  const harness = createHarness();
  const command = await authorizedCommand(harness);
  harness.resources.setResource({
    companyId: COMPANY,
    resourceType: 'booking',
    resourceId: BOOKING,
    ownerActorIds: [OTHER_SUBJECT],
    registeredContacts: [{ channel: 'voice' as Channel, address: '+61412345678' }],
  });
  const result = await harness.service.authorizeResourceAccess(command);
  assert.equal(result.decision.allowed, false);
  if (result.decision.allowed) return;
  assert.equal(result.decision.reason, 'authority_missing');
});

test('an actor minted for one resource can never reach a sibling resource', async () => {
  const harness = createHarness();
  const { actor } = await harness.verifyBooking();
  const resources = actor.authorities.map((grant) => `${grant.resourceType}:${grant.resourceId}`);
  assert.deepEqual(resources, [`booking:${BOOKING}`]);
  assert.ok(!actor.authorities.some((grant) => grant.resourceType === 'case'));
});
