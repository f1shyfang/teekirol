import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { ConciergeTransactionScope, PreparedIssuanceIntent } from '@teekirol/db';
import { CONTRACT_VERSION, GUARD_DETECTOR_RELEASE } from '@teekirol/shared-types';
import type { CaseOriginRecord, GuardSettingsRevision, ServiceCase } from '@teekirol/shared-types';

import type { ResourceDirectoryPort } from '../../cases/ports.js';
import {
  contactReference,
  ConversationIssuanceService,
  type PreparedTurnContext,
} from '../issuance-service.js';
import { COMPANY_A } from './support.js';

/**
 * The prepared issuance stage's own decisions, on a fake transaction.
 *
 * Four properties are asserted here because they are the ones a service change can silently lose:
 * the deadline is the earliest of the effective challenge lifetime and the authority the caller
 * holds, an absent guard revision prepares nothing, the current case and target authority is judged
 * before an earlier preparation is answered, and an earlier preparation is only ever projected while
 * its stored binding is still exactly the target this transaction proved. The insert is only ever
 * reached through those.
 */

const NOW = new Date('2030-01-01T00:00:00.000Z');
const BOOKING_ID = 'booking-fixture-0001';
const OWNER_ACTOR_ID = 'actor-fixture-owner-0001';
const CASE_ID = 'cccccccc-1111-4111-8111-111111111111';
const CONVERSATION_ID = 'cccccccc-2222-4222-8222-222222222222';
const CLIENT_MESSAGE_ID = 'cccccccc-3333-4333-8333-333333333333';
const PRINCIPAL_ID = 'cccccccc-4444-4444-8444-444444444444';
const CONTACT = { channel: 'sms' as const, address: '+61412345678' };
const CONTACT_KEY = { keyVersion: 'fixture.derived.v1', secret: 'synthetic-contact-key-material' };
const CONNECTOR_ID = 'local_fixture_verification_v1';
const CONTACT_REF = contactReference(CONTACT, CONTACT_KEY);

/** A published revision that tightens both challenge bounds under the code ceiling. */
function revision(overrides: { lifetimeSeconds?: number; attempts?: number } = {}): GuardSettingsRevision {
  return {
    contractVersion: CONTRACT_VERSION,
    companyId: COMPANY_A,
    revision: 1,
    publishedAt: NOW.toISOString(),
    publishedBy: { kind: 'system' },
    previousRevision: null,
    limits: {
      challengeAttempts: overrides.attempts ?? 2,
      challengeLifetimeSeconds: overrides.lifetimeSeconds ?? 600,
    },
    pii: [{ direction: 'inbound', piiClass: 'email', handling: 'redact' }],
    detectorRelease: GUARD_DETECTOR_RELEASE,
  };
}

/** The fixture booking's own automation case, as the bind committed it. */
function serviceCase(overrides: Partial<ServiceCase> = {}): ServiceCase {
  return {
    caseId: CASE_ID,
    companyId: COMPANY_A,
    status: 'open',
    workflow: 'update_booking',
    owner: { kind: 'automation' },
    request: { details: { bookingId: BOOKING_ID } },
    participants: [],
    ...overrides,
  } as unknown as ServiceCase;
}

const PROVEN_ORIGIN = {
  origin: 'conversations_v1',
  classification: 'proven',
  capability: 'read_and_handoff',
} as unknown as CaseOriginRecord;

function intent(expiresAt: Date, overrides: Partial<PreparedIssuanceIntent> = {}): PreparedIssuanceIntent {
  return {
    intentId: 'dddddddd-1111-4111-8111-111111111111',
    companyId: COMPANY_A,
    principalId: PRINCIPAL_ID,
    conversationId: CONVERSATION_ID,
    clientMessageId: CLIENT_MESSAGE_ID,
    caseId: CASE_ID,
    verificationId: 'dddddddd-2222-4222-8222-222222222222',
    challengeAlias: 'dddddddd-3333-4333-8333-333333333333',
    issueKey: 'dddddddd-4444-4444-8444-444444444444',
    settingsRevision: 1,
    attemptLimit: 2,
    resourceType: 'booking',
    resourceId: BOOKING_ID,
    action: 'booking.update',
    subjectActorId: OWNER_ACTOR_ID,
    contactRef: CONTACT_REF,
    contactKeyVersion: CONTACT_KEY.keyVersion,
    connectorId: CONNECTOR_ID,
    state: 'prepared',
    generation: 0,
    contactingAt: null,
    activatedAt: null,
    terminalAt: null,
    promptedAt: null,
    startedAt: NOW,
    expiresAt,
    preparedAt: NOW,
    ...overrides,
  };
}

interface FakeScopeOptions {
  readonly serviceCase?: ServiceCase | null;
  readonly origin?: CaseOriginRecord | null;
  readonly intent?: PreparedIssuanceIntent | null;
  readonly settings?: GuardSettingsRevision | null;
  readonly ownershipOwners?: readonly string[];
  readonly ownershipContacts?: readonly { readonly channel: 'sms'; readonly address: string }[];
  readonly contactHolders?: readonly string[];
  /** The conversation's own challenge that already ended terminally, if the fake has one. */
  readonly retired?: { readonly intentId: string; readonly state: 'expired' | 'unavailable' } | null;
}

/** The transaction namespaces this stage reaches, with the answers one locked read would give. */
function scope(options: FakeScopeOptions = {}) {
  const inserts: { startedAt: Date; expiresAt: Date; attemptLimit: number }[] = [];
  const calls: string[] = [];
  const stored = options.intent ?? null;
  const tx = {
    issuance: {
      async lockTarget() {
        calls.push('lockTarget');
        const origin = options.origin === undefined ? PROVEN_ORIGIN : options.origin;
        const held = options.serviceCase === undefined ? serviceCase() : options.serviceCase;
        return {
          case: origin === null || held === null ? null : { serviceCase: held, origin },
          intent: stored,
        };
      },
      async findRetiredIntent() {
        calls.push('findRetiredIntent');
        const retired = options.retired ?? null;
        return retired === null
          ? null
          : {
              intentId: retired.intentId,
              conversationId: CONVERSATION_ID,
              clientMessageId: CLIENT_MESSAGE_ID,
              state: retired.state,
            };
      },
      async insertPrepared(input: { startedAt: Date; expiresAt: Date; attemptLimit: number }) {
        calls.push('insertPrepared');
        inserts.push({ startedAt: input.startedAt, expiresAt: input.expiresAt, attemptLimit: input.attemptLimit });
        return { kind: 'inserted' as const, intent: intent(input.expiresAt) };
      },
    },
    guard: {
      settings: {
        async fence() {
          calls.push('fence');
        },
        async readActive() {
          calls.push('readActive');
          return options.settings === undefined ? revision() : options.settings;
        },
      },
    },
  };
  return {
    tx: tx as unknown as ConciergeTransactionScope,
    inserts,
    calls,
  };
}

function resources(options: FakeScopeOptions = {}): ResourceDirectoryPort {
  return {
    async describe() {
      return {
        kind: 'found' as const,
        ownership: {
          companyId: COMPANY_A,
          resourceType: 'booking' as const,
          resourceId: BOOKING_ID,
          ownerActorIds: options.ownershipOwners ?? [OWNER_ACTOR_ID],
          registeredContacts: options.ownershipContacts ?? [CONTACT],
        },
      };
    },
    async subjectsForContact() {
      return options.contactHolders ?? [OWNER_ACTOR_ID];
    },
  };
}

function service(options: FakeScopeOptions = {}, clock: Date = NOW): ConversationIssuanceService {
  return new ConversationIssuanceService({
    resources: resources(options),
    bookingId: BOOKING_ID,
    attemptLimit: 3,
    lifetimeSeconds: 900,
    contactKey: CONTACT_KEY,
    connectorId: CONNECTOR_ID,
    now: () => clock,
  });
}

function turn(expiresBy: Date): PreparedTurnContext {
  return {
    companyId: COMPANY_A,
    principalId: PRINCIPAL_ID,
    conversationId: CONVERSATION_ID,
    clientMessageId: CLIENT_MESSAGE_ID,
    caseId: CASE_ID,
    expiresBy,
  };
}

test('the prepared deadline is the earliest of the policy lifetime and the locked authority', async () => {
  const bounded = scope();
  const tighter = await service().prepareInTransaction(
    bounded.tx,
    turn(new Date('2030-01-01T00:02:00.000Z')),
  );
  assert.equal(tighter.kind, 'prepared');
  assert.equal(bounded.inserts.length, 1);
  assert.equal(bounded.inserts[0]?.expiresAt.toISOString(), '2030-01-01T00:02:00.000Z');
  assert.equal(bounded.inserts[0]?.startedAt.toISOString(), NOW.toISOString());
  // The revision in force tightened the attempt bound; the policy lifetime is measured from the clock.
  assert.equal(bounded.inserts[0]?.attemptLimit, 2);

  const policy = scope();
  const lifetime = await service().prepareInTransaction(
    policy.tx,
    turn(new Date('2030-01-05T00:00:00.000Z')),
  );
  assert.equal(lifetime.kind, 'prepared');
  assert.equal(policy.inserts[0]?.expiresAt.toISOString(), '2030-01-01T00:10:00.000Z');
});

test('no guard revision in force prepares nothing at all', async () => {
  const fake = scope({ settings: null });

  const answer = await service().prepareInTransaction(fake.tx, turn(new Date('2030-01-02T00:00:00.000Z')));

  assert.deepEqual(answer, { kind: 'refused', reason: 'settings_unavailable' });
  assert.deepEqual(fake.inserts, []);
  assert.equal(fake.calls.includes('readActive'), true);
  assert.equal(fake.calls.includes('insertPrepared'), false);
});

test('an already bound case is refused when its origin is no longer the proven conversations origin', async () => {
  const fake = scope({
    origin: {
      origin: 'legacy',
      classification: 'proven',
      capability: 'read_only',
    } as unknown as CaseOriginRecord,
    intent: intent(new Date('2030-01-01T00:10:00.000Z')),
  });

  const answer = await service().prepareInTransaction(fake.tx, turn(new Date('2030-01-02T00:00:00.000Z')));

  assert.deepEqual(answer, { kind: 'refused', reason: 'case_unproven' });
  assert.deepEqual(fake.inserts, []);
});

test('an earlier preparation is answered only after the current case and target authority', async () => {
  // A case an operator paused, and a directory that no longer describes exactly one owner.
  const claimed = scope({
    serviceCase: serviceCase({
      owner: { kind: 'automation', claimVersion: 1, automationPaused: true },
    }),
  });
  assert.deepEqual(
    await service().prepareInTransaction(claimed.tx, turn(new Date('2030-01-02T00:00:00.000Z'))),
    { kind: 'refused', reason: 'case_unproven' },
  );

  const settled = scope({ serviceCase: serviceCase({ status: 'resolved' }) });
  assert.deepEqual(
    await service().prepareInTransaction(settled.tx, turn(new Date('2030-01-02T00:00:00.000Z'))),
    { kind: 'refused', reason: 'case_unproven' },
  );

  const sharedOptions: FakeScopeOptions = {
    ownershipContacts: [CONTACT, { channel: 'sms', address: '+61400000000' }],
  };
  const shared = scope(sharedOptions);
  assert.deepEqual(
    await service(sharedOptions).prepareInTransaction(
      shared.tx,
      turn(new Date('2030-01-02T00:00:00.000Z')),
    ),
    { kind: 'refused', reason: 'target_unproven' },
  );

  // The stored intent's identities are the answer once the authority still holds, and nothing is
  // written: the identities are immutable, not re-generated.
  const preparedExpiry = new Date('2030-01-01T00:10:00.000Z');
  const authority = scope({ intent: intent(preparedExpiry) });
  const answer = await service().prepareInTransaction(
    authority.tx,
    turn(new Date('2030-01-02T00:00:00.000Z')),
  );
  assert.equal(answer.kind, 'already_prepared');
  if (answer.kind !== 'already_prepared') throw new Error('the stored intent was not answered');
  // The row's own identities, not new ones: preparation never rewrites what it prepared.
  assert.equal(answer.prepared.intentId, 'dddddddd-1111-4111-8111-111111111111');
  assert.equal(answer.prepared.verificationId, 'dddddddd-2222-4222-8222-222222222222');
  assert.equal(answer.prepared.caseId, CASE_ID);
  assert.equal(answer.prepared.expiresAt.toISOString(), preparedExpiry.toISOString());
  assert.deepEqual(authority.inserts, []);
});

test('a stored intent whose trusted target moved is refused, never projected or rewritten', async () => {
  const preparedExpiry = new Date('2030-01-01T00:10:00.000Z');
  // Every one of these is a field the row was prepared with. A fresh read of the case, the directory
  // and the key material now describes a different target, and an earlier preparation must not be
  // answered as awaiting verification under a contact or an actor it was not prepared for.
  const moved: Partial<PreparedIssuanceIntent>[] = [
    { contactRef: 'b'.repeat(64) },
    { contactKeyVersion: 'fixture.derived.v0' },
    { subjectActorId: 'actor-fixture-owner-0002' },
    { resourceId: 'booking-fixture-0002' },
    { action: 'refund.issue' },
    { connectorId: 'local_fixture_verification_v2' },
    { caseId: 'cccccccc-5555-4555-8555-555555555555' },
  ];

  for (const override of moved) {
    const fake = scope({ intent: intent(preparedExpiry, override) });
    const answer = await service().prepareInTransaction(
      fake.tx,
      turn(new Date('2030-01-02T00:00:00.000Z')),
    );
    assert.deepEqual(answer, { kind: 'refused', reason: 'target_changed' }, JSON.stringify(override));
    assert.deepEqual(fake.inserts, [], 'nothing is written for a moved target');
    assert.equal(fake.calls.includes('insertPrepared'), false);
  }

  // The one contact the directory describes is compared by a reference derived here, so a directory
  // that now names another registered contact is the same refusal.
  const rotated = service({ ownershipContacts: [{ channel: 'sms', address: '+61400000000' }] });
  const directory = scope({ intent: intent(preparedExpiry) });
  assert.deepEqual(
    await rotated.prepareInTransaction(directory.tx, turn(new Date('2030-01-02T00:00:00.000Z'))),
    { kind: 'refused', reason: 'target_changed' },
  );
});

test('a deadline that has already closed prepares nothing', async () => {
  const fake = scope();
  const answer = await service().prepareInTransaction(
    fake.tx,
    turn(new Date('2029-12-31T23:59:00.000Z')),
  );

  assert.deepEqual(answer, { kind: 'refused', reason: 'deadline_closed' });
  assert.deepEqual(fake.inserts, []);
});

test('a conversation whose challenge already ended terminally prepares no replacement', async () => {
  // The earlier challenge of this conversation expired (or was withheld): its turn was released, so a
  // later pass would otherwise read the next message as fresh work and prepare a second challenge.
  for (const state of ['expired', 'unavailable'] as const) {
    const fake = scope({ retired: { intentId: 'dddddddd-9999-4999-8999-999999999999', state } });
    const answer = await service().prepareInTransaction(
      fake.tx,
      turn(new Date('2030-01-02T00:00:00.000Z')),
    );

    assert.deepEqual(answer, { kind: 'refused', reason: 'prior_challenge_retired' }, state);
    assert.deepEqual(fake.inserts, [], 'no replacement challenge is written');
    assert.equal(fake.calls.includes('insertPrepared'), false);
    // The refusal is decided before the guard revision is read and before any stored row is answered.
    assert.equal(fake.calls.includes('readActive'), false);
  }

  // The same conversation's own still-prepared intent is answered as before while nothing retired.
  const open = scope({ intent: intent(new Date('2030-01-01T00:10:00.000Z')) });
  assert.equal(
    (await service().prepareInTransaction(open.tx, turn(new Date('2030-01-02T00:00:00.000Z')))).kind,
    'already_prepared',
  );
});
