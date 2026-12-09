import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  analyticsSubjectSchema,
  parametersDigest,
  type OutboundMessage,
} from '@teekirol/shared-types';

import { isConciergePersistenceError } from '../../src/errors.js';
import {
  replyBasisFromReply,
  toAnalyticsSubject,
  toDispatchAuthorization,
  toSourceChange,
  type DispatchRow,
  type SubjectRow,
} from '../../src/analytics/records.js';

/** Mapping tests: the database row and the published contract agree, or they fail loudly. */

const COMPANY = '11111111-1111-4111-8111-111111111111';
const CASE = '22222222-2222-4222-8222-222222222222';
const MESSAGE = '33333333-3333-4333-8333-333333333333';
const OPERATION = '44444444-4444-4444-8444-444444444444';
const PROPOSAL = '55555555-5555-4555-8555-555555555555';
const CONFIRMATION = '66666666-6666-4666-8666-666666666666';
const REVIEWER = '77777777-7777-4777-8777-777777777777';
const DIGEST = parametersDigest({ caseId: CASE });

function subjectRow(overrides: Partial<SubjectRow> = {}): SubjectRow {
  return {
    subjectId: '88888888-8888-4888-8888-888888888888',
    companyId: COMPANY,
    subjectKind: 'case',
    caseId: CASE,
    messageId: null,
    channel: 'web_chat',
    caseCreatedAt: new Date('2026-01-01T00:00:00.000Z'),
    firstSeenAt: new Date('2026-01-01T00:00:00.000Z'),
    discoveredBy: 'capture',
    sourceGeneration: 3,
    deletionEpoch: 0,
    retiredAt: null,
    retiredIntoSubjectId: null,
    lastChangedAt: new Date('2026-01-06T00:00:00.000Z'),
    ...overrides,
  };
}

function reply(claim: OutboundMessage['resolutionClaim']): OutboundMessage {
  return {
    contractVersion: '1.0',
    messageId: MESSAGE,
    companyId: COMPANY,
    caseId: CASE,
    to: { channel: 'web_chat', address: 'customer@example.test' },
    createdAt: '2026-01-06T00:00:05.000Z',
    status: 'sent',
    content: { kind: 'readback', text: 'The booking has been moved.' },
    resolutionClaim: claim,
  };
}

test('a case subject maps to the contract and a provisional subject keeps its message', () => {
  const subject = toAnalyticsSubject(subjectRow());
  assert.deepEqual(subject, { kind: 'case', companyId: COMPANY, caseId: CASE });
  assert.deepEqual(analyticsSubjectSchema.parse(subject), subject);

  const provisional = toAnalyticsSubject(
    subjectRow({ subjectKind: 'provisional', caseId: null, messageId: MESSAGE }),
  );
  assert.deepEqual(provisional, { kind: 'provisional', companyId: COMPANY, messageId: MESSAGE });
});

test('a case subject row without a case is a contract violation', () => {
  assert.throws(
    () => toAnalyticsSubject(subjectRow({ caseId: null })),
    (error: unknown) => isConciergePersistenceError(error) && error.code === 'contract_violation',
  );
});

test('a reply basis records the operation revision the producer observed', () => {
  const basis = replyBasisFromReply({
    companyId: COMPANY,
    reply: reply({ kind: 'action_confirmed', operationId: OPERATION, externalReference: 'BK-88213' }),
    observation: {
      operationId: OPERATION,
      caseId: CASE,
      operationKey: 'booking-key-0001',
      parametersDigest: DIGEST,
      attemptNumber: 2,
      status: 'confirmed',
      statusDetail: 'reconciled',
      reference: 'BK-88213',
      requiresReconciliation: false,
      observedAt: '2026-01-06T00:00:05.000Z',
    },
    sourceGeneration: 4,
  });
  if (basis === null) throw new Error('the observed revision must produce a basis');
  assert.equal(basis.claimKind, 'action_confirmed');
  assert.equal(basis.observedAttemptNumber, 2);
  assert.equal(basis.observedStatus, 'confirmed');
  assert.equal(basis.observedReference, 'BK-88213');
  assert.equal(basis.observedAt, '2026-01-06T00:00:05.000Z');
});

test('a reply that claims an operation its producer never observed has no basis', () => {
  const basis = replyBasisFromReply({
    companyId: COMPANY,
    reply: reply({ kind: 'pending_update', operationId: OPERATION, reason: 'backend_pending' }),
    observation: null,
    sourceGeneration: 1,
  });
  assert.equal(basis, null);
});

test('an observation of an operation in another case is a contract violation', () => {
  assert.throws(
    () =>
      replyBasisFromReply({
        companyId: COMPANY,
        reply: reply({ kind: 'pending_update', operationId: OPERATION, reason: 'backend_pending' }),
        observation: {
          operationId: OPERATION,
          caseId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaab',
          operationKey: 'booking-key-0001',
          parametersDigest: DIGEST,
          attemptNumber: 1,
          status: 'in_flight',
          statusDetail: 'dispatched',
          requiresReconciliation: false,
          observedAt: '2026-01-06T00:00:05.000Z',
        },
        sourceGeneration: 1,
      }),
    (error: unknown) => isConciergePersistenceError(error) && error.code === 'contract_violation',
  );
});

test('a change row may not carry transcript text', () => {
  const row = {
    eventId: 12n,
    companyId: COMPANY,
    eventKey: 'message_changed:update:33333333:20260106000000000000',
    kind: 'message_changed',
    operation: 'update',
    sourceId: MESSAGE,
    sourceVersion: null,
    caseId: CASE,
    messageId: MESSAGE,
    caseIdOld: null,
    caseIdNew: null,
    statusOld: null,
    statusNew: null,
    payload: { direction: 'inbound', contentKind: 'text' },
    occurredAt: new Date('2026-01-06T00:00:00.000Z'),
    recordedAt: new Date('2026-01-06T00:00:00.000Z'),
  };
  const change = toSourceChange(row);
  assert.equal(change.eventId, '12');
  assert.equal(change.kind, 'message_changed');

  assert.throws(
    () => toSourceChange({ ...row, payload: { text: 'You moved the wrong booking' } }),
    /^\[\s*\{\s*"code": "custom",\s*"message": "a change payload may not carry message content \(text\)",\s*"path": \[\]\s*\}\s*\]$/,
  );
});

test('a stored dispatch binding round-trips both verification instants', () => {
  const instant = (status: string) => ({
    verificationId: REVIEWER,
    revision: DIGEST,
    status,
    expiresAt: '2026-01-06T01:00:00.000Z',
    authorized: true,
  });
  const row: DispatchRow = {
    companyId: COMPANY,
    authorizationId: '99999999-9999-4999-8999-999999999999',
    caseId: CASE,
    operationId: OPERATION,
    operationKey: 'booking-key-0001',
    proposalId: PROPOSAL,
    workflow: 'update_booking',
    action: 'booking.update',
    resourceType: 'booking',
    resourceId: OPERATION,
    permittedActions: ['booking.update'],
    actorId: REVIEWER,
    subjectActorId: REVIEWER,
    actorKind: 'customer',
    confirmationId: CONFIRMATION,
    confirmationActorId: REVIEWER,
    confirmedAt: new Date('2026-01-06T00:00:00.000Z'),
    confirmationParametersDigest: DIGEST,
    confirmationDigest: DIGEST,
    verification: { confirmation: instant('succeeded'), dispatch: instant('succeeded') },
    policyDecisionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    policyId: 'booking-changes',
    policyVersion: '1.0.0',
    approvalId: null,
    claimToken: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    dispatchAt: new Date('2026-01-06T00:00:05.000Z'),
    recordedAt: new Date('2026-01-06T00:00:05.000Z'),
  };
  const authorization = toDispatchAuthorization(row);
  assert.equal(authorization.verification.confirmation.authorized, true);
  assert.equal(authorization.verification.dispatch.authorized, true);
  assert.equal(authorization.confirmation.parametersDigest, DIGEST);
  assert.equal(authorization.authorizationId, row.authorizationId);
});
