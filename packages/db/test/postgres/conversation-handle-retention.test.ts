/**
 * PostgreSQL suite: the guarded disposal of one activation's protected provider payload.
 *
 * The protected handle is the one secret-bearing row a Conversations challenge writes. This suite
 * proves, against the real schema and its triggers, that retention can remove exactly that row and
 * nothing else:
 *
 * - a payload may be removed only for an intent that ended terminally *after* it was activated, whose
 *   own original admission receipt is already `spent`, whose terminal instant precedes that spend, and
 *   whose challenge owes no proof work — a counted slot the provider may still answer or an outstanding
 *   completion the app still has to repair both keep it in place;
 * - the spend it removes on has to be past the earlier of the receipt's immutable `replayExpiresAt` and
 *   the conversation's `retireAt`, so a row handed to the guard too early is refused by the relation
 *   itself rather than removed on a claim;
 * - the removal is the payload only: the intent, its identities, its stage and instants, the receipt's
 *   identity, decision and disposition and the immutable audit are read back afterwards and are
 *   unchanged;
 * - a live challenge's payload is never a candidate and is never removed, and neither is one whose
 *   intent is still `active` behind an already-spent admission;
 * - no payload can be recreated: a terminal intent is refused a new one, so a replayed activation, a
 *   restart or a compatible older binary cannot restore a routing payload this release removed;
 * - the relation keeps the write-once rule it had: an update is refused, and a nonempty truncate fails.
 *
 * Every row is seeded through the repository or the real constraints, so the migration is part of the
 * fixture rather than something the test bypasses. No test reads, prints or asserts a handle value.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildGuardDecision, deterministicGuardId } from '@teekirol/guardrails';

import { COMPANY_A, COMPANY_B, freshHarness, type Harness } from '../support/harness.js';

/** The composition this suite's principals were provisioned for. */
const ENDPOINT = 'conversations-fixture';
/** A second composition of the same company: its rows are never this pass's work. */
const OTHER_ENDPOINT = 'conversations-other-fixture';

const CREATED_AT = '2026-03-01T00:00:00.000Z';
const RETIRE_AT = '2026-03-31T00:00:00.000Z';
const ACCEPTED_AT = '2026-03-01T12:00:00.000Z';
const REPLAY_AT = '2026-03-02T12:00:00.000Z';
/** The challenge's own deadline, inside the admission's recovery window. */
const CHALLENGE_AT = '2026-03-02T06:00:00.000Z';
/** The acceptance is bound strictly before that deadline, as the lifecycle requires. */
const ACTIVATED_AT = '2026-03-02T05:00:00.000Z';
/** The instant the challenge is ended and the admission spent, after both deadlines. */
const DISPOSED_AT = '2026-03-31T00:00:00.000Z';

const PRINCIPAL = '11111111-1111-4111-8111-111111111111';
const KID = '22222222-2222-4222-8222-222222222222';
const OWNER = '33333333-3333-4333-8333-333333333333';
const OTHER_PRINCIPAL = '1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a';
const OTHER_KID = '2b2b2b2b-2b2b-4b2b-8b2b-2b2b2b2b2b2b';
const OTHER_OWNER = '3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c';
const SECOND_COMPANY_PRINCIPAL = '4d4d4d4d-4d4d-4d4d-8d4d-4d4d4d4d4d4d';
const SECOND_COMPANY_KID = '5e5e5e5e-5e5e-4e5e-8e5e-5e5e5e5e5e5e';
const SECOND_COMPANY_OWNER = '6f6f6f6f-6f6f-4f6f-8f6f-6f6f6f6f6f6f';
/** The original customer participant each seeded case proves, at its conversation's own address. */
const CUSTOMER = 'a5a5a5a5-5555-4555-8555-a5a5a5a5a5a5';
const OTHER_CUSTOMER = 'b6b6b6b6-6666-4666-8666-b6b6b6b6b6b6';
const SECOND_COMPANY_CUSTOMER = 'c7c7c7c7-7777-4777-8777-c7c7c7c7c7c7';

/** The conversation a test disposes of the payload of. */
const CONVERSATION = 'a1a1a1a1-1111-4111-8111-a1a1a1a1a1a1';
const SESSION = 'conversations-session_b2b2b2b2-2222-4222-8222-b2b2b2b2b2b2';
const ADDRESS = 'conversations-address_c3c3c3c3-3333-4333-8333-c3c3c3c3c3c3';
const START_KEY = 'd4d4d4d4-4444-4444-8444-d4d4d4d4d4d4';
const MESSAGE = 'e5e5e5e5-5555-4555-8555-e5e5e5e5e5e5';
const MESSAGE_ID = 'f6f6f6f6-6666-4666-8666-f6f6f6f6f6f6';
const CASE = 'a7a7a7a7-7777-4777-8777-a7a7a7a7a7a7';
const INTENT = 'b8b8b8b8-8888-4888-8888-b8b8b8b8b8b8';
const VERIFICATION = 'c9c9c9c9-9999-4999-8999-c9c9c9c9c9c9';
const ALIAS = 'dadaaaaa-0000-4000-8000-dadaaaaaaaaa';
const ISSUE_KEY = 'ebebbbbb-0000-4000-8000-ebebbbbbbbbb';

/** A second challenge of the same conversation, whose payload must never be touched. */
const LIVE_MESSAGE = 'acacacac-aaaa-4aaa-8aaa-acacacacacac';
const LIVE_MESSAGE_ID = 'bdbdbdbd-bbbb-4bbb-8bbb-bdbdbdbdbdbd';
const LIVE_INTENT = 'cececece-cccc-4ccc-8ccc-cececececece';
const LIVE_VERIFICATION = 'dfdfdfdf-dddd-4ddd-8ddd-dfdfdfdfdfdf';
const LIVE_ALIAS = 'eaeaaaaa-0000-4000-8000-eaeaaaaaaaaa';
const LIVE_ISSUE_KEY = 'fbfbbbbb-0000-4000-8000-fbfbbbbbbbbb';

/** A challenge of another composition of the same company: never this pass's work. */
const OTHER_CONVERSATION = 'a2a2a2a2-2222-4222-8222-a2a2a2a2a2a2';
const OTHER_SESSION = 'conversations-session_b3b3b3b3-3333-4333-8333-b3b3b3b3b3b3';
const OTHER_ADDRESS = 'conversations-address_c4c4c4c4-4444-4444-8444-c4c4c4c4c4c4';
const OTHER_START_KEY = 'd5d5d5d5-5555-4555-8555-d5d5d5d5d5d5';
const OTHER_MESSAGE = 'e6e6e6e6-6666-4666-8666-e6e6e6e6e6e6';
const OTHER_MESSAGE_ID = 'f7f7f7f7-7777-4777-8777-f7f7f7f7f7f7';
const OTHER_CASE = 'a8a8a8a8-8888-4888-8888-a8a8a8a8a8a8';
const OTHER_INTENT = 'b9b9b9b9-9999-4999-8999-b9b9b9b9b9b9';
const OTHER_VERIFICATION = 'cacacaca-aaaa-4aaa-8aaa-cacacacacaca';
const OTHER_ALIAS = 'dbdbbbbb-0000-4000-8000-dbdbbbbbbbbb';
const OTHER_ISSUE_KEY = 'ececcccc-0000-4000-8000-ececcccccccc';

/** A third challenge, in another company entirely. */
const SECOND_COMPANY_CONVERSATION = 'a3a3a3a3-3333-4333-8333-a3a3a3a3a3a3';
const SECOND_COMPANY_SESSION = 'conversations-session_b4b4b4b4-4444-4444-8444-b4b4b4b4b4b4';
const SECOND_COMPANY_ADDRESS = 'conversations-address_c5c5c5c5-5555-4555-8555-c5c5c5c5c5c5';
const SECOND_COMPANY_START_KEY = 'd6d6d6d6-6666-4666-8666-d6d6d6d6d6d6';
const SECOND_COMPANY_MESSAGE = 'e7e7e7e7-7777-4777-8777-e7e7e7e7e7e7';
const SECOND_COMPANY_MESSAGE_ID = 'f8f8f8f8-8888-4888-8888-f8f8f8f8f8f8';
const SECOND_COMPANY_CASE = 'a9a9a9a9-9999-4999-8999-a9a9a9a9a9a9';
const SECOND_COMPANY_INTENT = 'bababaaa-0000-4000-8000-bababaaaaaaa';
const SECOND_COMPANY_VERIFICATION = 'cbccbbbb-0000-4000-8000-cbccbbbbbbbb';
const SECOND_COMPANY_ALIAS = 'dcdccccc-0000-4000-8000-dcdccccccccc';
const SECOND_COMPANY_ISSUE_KEY = 'ededdddd-0000-4000-8000-ededdddddddd';

/**
 * One more challenge of the due conversation, activated, ended `unavailable` and spent *before* the
 * earlier of the two deadlines that close an admission. No pass of this release can write that pair —
 * a spend only happens once one of the deadlines has passed — so this is the name of the boundary the
 * guard has to refuse rather than a state retention produces.
 */
const EARLY_MESSAGE = 'e1e1e1e1-1111-4111-8111-e1e1e1e1e1e1';
const EARLY_MESSAGE_ID = 'f2f2f2f2-2222-4222-8222-f2f2f2f2f2f2';
const EARLY_INTENT = 'a3a3a3a3-3333-4333-8333-a3a3a3a3a3a3';
const EARLY_VERIFICATION = 'b4b4b4b4-4444-4444-8444-b4b4b4b4b4b4';
const EARLY_ALIAS = 'c5c5c5c5-5555-4555-8555-c5c5c5c5c5c5';
const EARLY_ISSUE_KEY = 'd6d6d6d6-6666-4666-8666-d6d6d6d6d6d6';
/** Ended inside the recovery window: `2026-03-02T07:00` against a `12:00` deadline. */
const EARLY_TERMINAL_AT = '2026-03-02T07:00:00.000Z';
const EARLY_SPENT_AT = '2026-03-02T08:00:00.000Z';

/**
 * The bounded handle form the relation accepts: `fxh_` and 43 URL-safe characters.
 *
 * The value is a fixture, generated per challenge so that two payloads are never the same string; no
 * test prints it, and no assertion reads it.
 */
function fixtureHandle(seed: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  let body = '';
  for (let index = 0; index < 43; index += 1) {
    const code = `handle-${seed}-${index}`.split('').reduce((sum, char) => sum + char.charCodeAt(0), 0);
    body += alphabet[(code + index * 7) % alphabet.length];
  }
  return `fxh_${body}`;
}

interface Provisioned {
  readonly companyId: string;
  readonly principalId: string;
  readonly kidId: string;
  readonly ownerId: string;
  readonly endpoint: string;
}

async function seedPrincipal(
  harness: Harness,
  provisioned: Provisioned,
  aliasHmac: string,
): Promise<void> {
  const { companyId, principalId, kidId, ownerId, endpoint } = provisioned;
  await harness.prisma.conversationPrincipal.create({
    data: {
      principalId,
      companyId,
      endpoint,
      scopeCeiling: [
        'conversations_start',
        'conversations_send',
        'conversations_read',
        'conversations_verify',
      ],
      createdAt: new Date(CREATED_AT),
    },
  });
  await harness.prisma.conversationKid.create({
    data: {
      kidId,
      companyId,
      principalId,
      endpoint,
      keyDigest: `digest.${kidId.slice(0, 8)}`,
      digestKeyVersion: 'v1',
      scopes: [
        'conversations_start',
        'conversations_send',
        'conversations_read',
        'conversations_verify',
      ],
      createdAt: new Date(CREATED_AT),
    },
  });
  await harness.prisma.conversationOwner.create({
    data: { ownerId, companyId, principalId, createdAt: new Date(CREATED_AT) },
  });
  await harness.prisma.conversationSubjectAlias.create({
    data: {
      aliasId: deterministicGuardId('alias', [companyId, principalId, endpoint, ownerId]),
      companyId,
      ownerId,
      principalId,
      endpoint,
      hmacKeyVersion: 'v1',
      subjectHmac: aliasHmac,
      createdAt: new Date(CREATED_AT),
    },
  });
}

/**
 * One proven Conversations case, written with its immutable origin and that origin's evidence.
 *
 * The conversation's own `caseId` foreign key needs a real case, and the case only commits together
 * with a durable origin — both are deferred to commit — so this is the smallest fixture that is a
 * valid case rather than a row that leans on a disabled trigger.
 */
async function seedCase(
  harness: Harness,
  seed: {
    companyId: string;
    caseId: string;
    verificationId: string;
    /** The original customer participant of the case, at the conversation's own private address. */
    participantId: string;
    address: string;
  },
): Promise<void> {
  await harness.prisma.$transaction(async (tx) => {
    await tx.serviceCase.create({
      data: {
        caseId: seed.caseId,
        companyId: seed.companyId,
        workflow: 'update_booking',
        requestSummary: 'Move my booking to Friday',
        primaryChannel: 'web_chat',
        verificationId: seed.verificationId,
        verificationStatus: 'pending',
        verificationExpiresAt: new Date(CHALLENGE_AT),
        lastStepId: 'request_opened',
        lastStep: 'request_opened',
        lastStepRecordedAt: new Date(ACCEPTED_AT),
      },
    });
    await tx.caseParticipant.create({
      data: {
        participantId: seed.participantId,
        companyId: seed.companyId,
        caseId: seed.caseId,
        role: 'customer',
        channel: 'web_chat',
        address: seed.address,
        verifiedAt: new Date(ACCEPTED_AT),
      },
    });
    await tx.caseOriginRecord.create({
      data: {
        companyId: seed.companyId,
        caseId: seed.caseId,
        origin: 'conversations_v1',
        capability: 'read_and_handoff',
        classification: 'proven',
        writerGeneration: 2,
        classifiedAt: new Date(ACCEPTED_AT),
        updatedAt: new Date(ACCEPTED_AT),
        evidence: {
          create: [
            { kind: 'writer_declaration', reference: 'handle-disposal-suite' },
            // The original customer binding: the conversation-bind trigger reads this participant
            // through this evidence row and requires its address to be the conversation's own.
            { kind: 'customer_participant', reference: seed.participantId },
          ],
        },
      },
    });
  });
}

interface SeedConversation {
  readonly companyId: string;
  readonly principalId: string;
  readonly ownerId: string;
  readonly conversationId: string;
  readonly startKey: string;
  readonly sessionId: string;
  readonly address: string;
  /** The conversation's own attached case: the intent's case foreign key reads this tuple. */
  readonly caseId: string;
}

async function seedConversation(harness: Harness, seed: SeedConversation): Promise<void> {
  await harness.prisma.conversation.create({
    data: {
      conversationId: seed.conversationId,
      companyId: seed.companyId,
      ownerId: seed.ownerId,
      principalId: seed.principalId,
      startKey: seed.startKey,
      sessionId: seed.sessionId,
      address: seed.address,
      caseId: seed.caseId,
      // Provisioned ahead of the receipts this fixture writes directly: an admission ordinal is only
      // accepted at or below the conversation's committed counter.
      admissionCounter: 8n,
      createdAt: new Date(CREATED_AT),
      retireAt: new Date(RETIRE_AT),
    },
  });
}

interface SeedAdmission {
  readonly companyId: string;
  readonly principalId: string;
  readonly admittingKidId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly messageId: string;
  readonly sessionId: string;
  /** The committed admission order of this conversation; the first admission is order 1. */
  readonly ordinal?: bigint;
}

/**
 * One admitted message with the guard rows it cites, exactly as the intake namespace writes them.
 *
 * The receipt is written through Prisma so a test can decide afterwards whether the admission is
 * disposed of by the real spend or left accepted — the two states the payload qualification turns on.
 */
async function seedAdmission(harness: Harness, seed: SeedAdmission): Promise<void> {
  const deliveryRef = `${seed.sessionId}:${seed.clientMessageId}`;
  const logicalRequestId = deterministicGuardId('web-chat-intake', [
    seed.companyId,
    seed.sessionId,
    seed.clientMessageId,
  ]);
  const decision = buildGuardDecision({
    companyId: seed.companyId,
    logicalRequestId,
    evaluationSequence: 1,
    stage: 'intake',
    direction: 'inbound',
    channel: 'web_chat',
    actor: { kind: 'customer' },
    settingsRevision: 0,
    outcome: 'allow',
    winningRule: 'allowed',
    reasonCodes: ['allowed'],
    checkedRules: ['allowed'],
    messageId: seed.messageId,
    occurredAt: ACCEPTED_AT,
  });
  const checkpointId = deterministicGuardId('checkpoint', [seed.companyId, deliveryRef]);

  await harness.store.transaction(seed.companyId, async (scope) => {
    await scope.guard.decisions.append(decision);
    const stored = await scope.guard.inbox.put({
      checkpointId,
      companyId: seed.companyId,
      logicalRequestId,
      channel: 'web_chat',
      deliveryRef,
      messageId: seed.messageId,
      settingsRevision: 0,
      decisionId: decision.decisionId,
      fields: { text: 'Move my booking to Friday' },
      bindingDigest: `digest.${checkpointId.slice(0, 8)}`,
      deliveryFacts: { route: [`${ENDPOINT}/inbound`], attachments: ['text/plain'] },
      createdAt: ACCEPTED_AT,
    });
    assert.equal(stored.kind, 'stored');
  });

  await harness.prisma.conversationReceipt.create({
    data: {
      conversationId: seed.conversationId,
      clientMessageId: seed.clientMessageId,
      companyId: seed.companyId,
      principalId: seed.principalId,
      messageId: seed.messageId,
      inboundRef: deliveryRef,
      acceptedAt: new Date(ACCEPTED_AT),
      admissionOrdinal: seed.ordinal ?? 1n,
      admittingKidId: seed.admittingKidId,
      eligibleKidId: null,
      witnessDigest: 'witness.digest.v1',
      witnessKeyVersion: 'v1',
      witnessExpiresAt: new Date(REPLAY_AT),
      checkpointId,
      decisionId: decision.decisionId,
      state: 'accepted',
      replayExpiresAt: new Date(REPLAY_AT),
      disposedAt: null,
    },
  });
}

interface SeedIntent {
  readonly companyId: string;
  readonly principalId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly caseId: string;
  readonly intentId: string;
  readonly verificationId: string;
  readonly challengeAlias: string;
  readonly issueKey: string;
}

/**
 * The one prepared intent of this exact `(C, M)`, written by the repository itself.
 *
 * The prepared intent binds the admitted message's occupied turn, and a conversation holds one turn at
 * a time, so this fixture takes the turn for the insert and releases it again: the intent is the row
 * under test, and its admission is spent later by the disposal this suite proves.
 */
async function seedPreparedIntent(harness: Harness, seed: SeedIntent): Promise<void> {
  await harness.prisma.conversationTurn.create({
    data: {
      conversationId: seed.conversationId,
      companyId: seed.companyId,
      clientMessageId: seed.clientMessageId,
      state: 'accepted',
      reservedAt: new Date(ACCEPTED_AT),
    },
  });
  try {
    await insertPreparedIntent(harness, seed);
  } finally {
    await harness.prisma.conversationTurn.deleteMany({
      where: { companyId: seed.companyId, conversationId: seed.conversationId },
    });
  }
}

async function insertPreparedIntent(harness: Harness, seed: SeedIntent): Promise<void> {
  const inserted = await harness.store.transaction(seed.companyId, (tx) =>
    tx.issuance.insertPrepared({
      companyId: seed.companyId,
      principalId: seed.principalId,
      conversationId: seed.conversationId,
      clientMessageId: seed.clientMessageId,
      caseId: seed.caseId,
      intentId: seed.intentId,
      verificationId: seed.verificationId,
      challengeAlias: seed.challengeAlias,
      issueKey: seed.issueKey,
      settingsRevision: 1,
      attemptLimit: 3,
      resourceType: 'booking',
      resourceId: '12121212-1212-4212-8212-121212121212',
      action: 'booking.update',
      subjectActorId: '13131313-1313-4313-8313-131313131313',
      contactRef: 'a'.repeat(64),
      contactKeyVersion: 'guard-v1',
      connectorId: 'fixture-verification',
      startedAt: new Date(ACCEPTED_AT),
      expiresAt: new Date(CHALLENGE_AT),
    }),
  );
  assert.equal(inserted.kind, 'inserted');
}

/**
 * Claim, activate and terminate one challenge, exactly through the lifecycle the repository writes.
 *
 * `handleSeed` names the fixture handle so two challenges never share one; the value is never read
 * back by this suite.
 */
async function activateThenTerminate(
  harness: Harness,
  seed: SeedIntent,
  handleSeed: string,
): Promise<void> {
  const claimed = await harness.store.transaction(seed.companyId, (tx) =>
    tx.issuance.beginContacting({
      companyId: seed.companyId,
      intentId: seed.intentId,
      expectedGeneration: 0,
      at: new Date(ACCEPTED_AT),
    }),
  );
  assert.equal(claimed.kind, 'advanced');

  const activated = await harness.store.transaction(seed.companyId, (tx) =>
    tx.issuance.activate({
      companyId: seed.companyId,
      intentId: seed.intentId,
      expectedGeneration: 1,
      issueKey: seed.issueKey,
      channel: 'web_chat',
      protectedHandle: fixtureHandle(handleSeed),
      at: new Date(ACTIVATED_AT),
    }),
  );
  assert.equal(activated.kind, 'advanced');

  const ended = await harness.store.transaction(seed.companyId, (tx) =>
    tx.issuance.terminate({
      companyId: seed.companyId,
      intentId: seed.intentId,
      expectedGeneration: 1,
      expectedState: 'active',
      state: 'expired',
      at: new Date(DISPOSED_AT),
    }),
  );
  assert.equal(ended.kind, 'advanced');
}

/** Activate one challenge and leave it live: its payload must stay readable. */
async function activateOnly(harness: Harness, seed: SeedIntent, handleSeed: string): Promise<void> {
  const claimed = await harness.store.transaction(seed.companyId, (tx) =>
    tx.issuance.beginContacting({
      companyId: seed.companyId,
      intentId: seed.intentId,
      expectedGeneration: 0,
      at: new Date(ACCEPTED_AT),
    }),
  );
  assert.equal(claimed.kind, 'advanced');
  const activated = await harness.store.transaction(seed.companyId, (tx) =>
    tx.issuance.activate({
      companyId: seed.companyId,
      intentId: seed.intentId,
      expectedGeneration: 1,
      issueKey: seed.issueKey,
      channel: 'web_chat',
      protectedHandle: fixtureHandle(handleSeed),
      at: new Date(ACTIVATED_AT),
    }),
  );
  assert.equal(activated.kind, 'advanced');
}

/**
 * The disposal half exactly as retention writes it: the receipt is spent, once, at the instant the
 * challenge ended.
 *
 * The row is written by the same conditional shape the repository uses — the identity, the decision,
 * the admission order and the deadline stay, the payload, the witness, the checkpoint pointer and the
 * retry binding go — so the fixture is a spent receipt the schema accepts, not a row that bypasses it.
 */
async function spendAdmission(
  harness: Harness,
  seed: { companyId: string; conversationId: string; clientMessageId: string },
  at: Date = new Date(DISPOSED_AT),
): Promise<void> {
  // The occupied turn goes first: the slot's own key references the receipt's `accepted` state, so the
  // receipt cannot move to `spent` while a turn still holds it.
  await harness.prisma.conversationTurn.deleteMany({
    where: {
      companyId: seed.companyId,
      conversationId: seed.conversationId,
      clientMessageId: seed.clientMessageId,
    },
  });
  await harness.prisma.conversationReceipt.update({
    where: {
      conversationId_clientMessageId: {
        conversationId: seed.conversationId,
        clientMessageId: seed.clientMessageId,
      },
    },
    data: {
      state: 'spent',
      disposedAt: at,
      checkpointId: null,
      eligibleKidId: null,
      witnessDigest: null,
      witnessKeyVersion: null,
      witnessExpiresAt: null,
    },
  });
}

/** The handle rows still stored, by intent id: never a handle value. */
async function storedPayloads(harness: Harness, intentIds: readonly string[]): Promise<string[]> {
  const rows = await harness.prisma.conversationIssuanceHandle.findMany({
    where: { intentId: { in: [...intentIds] } },
    select: { intentId: true },
  });
  return rows.map((row) => row.intentId).sort();
}

/** The three principals of this suite: this composition, a sibling, and another company. */
async function seedPrincipals(harness: Harness): Promise<void> {
  await seedPrincipal(
    harness,
    { companyId: COMPANY_A, principalId: PRINCIPAL, kidId: KID, ownerId: OWNER, endpoint: ENDPOINT },
    'hmac.subject.primary',
  );
  await seedPrincipal(
    harness,
    {
      companyId: COMPANY_A,
      principalId: OTHER_PRINCIPAL,
      kidId: OTHER_KID,
      ownerId: OTHER_OWNER,
      endpoint: OTHER_ENDPOINT,
    },
    'hmac.subject.sibling',
  );
  await seedPrincipal(
    harness,
    {
      companyId: COMPANY_B,
      principalId: SECOND_COMPANY_PRINCIPAL,
      kidId: SECOND_COMPANY_KID,
      ownerId: SECOND_COMPANY_OWNER,
      endpoint: ENDPOINT,
    },
    'hmac.subject.second-company',
  );
}

interface World {
  readonly harness: Harness;
  /** The due challenge of this suite: ended, spent, payload still stored. */
  readonly due: SeedIntent;
  /** A live challenge of the same conversation: activated and still answerable. */
  readonly live: SeedIntent;
  /** A due challenge of another composition of the same company. */
  readonly other: SeedIntent;
  /** A due challenge of another company entirely. */
  readonly secondCompany: SeedIntent;
  readonly payloads: readonly string[];
}

/**
 * The populated world: one due payload, one live payload beside it, one of another composition and one
 * of another company. Every intent is written through the repository, so the arguments here are the
 * ones a real pass would have produced.
 */
async function seedWorld(options: { spendDue?: boolean } = {}): Promise<World> {
  const harness = await freshHarness();
  await seedPrincipals(harness);

  const due: SeedIntent = {
    companyId: COMPANY_A,
    principalId: PRINCIPAL,
    conversationId: CONVERSATION,
    clientMessageId: MESSAGE,
    caseId: CASE,
    intentId: INTENT,
    verificationId: VERIFICATION,
    challengeAlias: ALIAS,
    issueKey: ISSUE_KEY,
  };
  const live: SeedIntent = {
    companyId: COMPANY_A,
    principalId: PRINCIPAL,
    conversationId: CONVERSATION,
    clientMessageId: LIVE_MESSAGE,
    caseId: CASE,
    intentId: LIVE_INTENT,
    verificationId: LIVE_VERIFICATION,
    challengeAlias: LIVE_ALIAS,
    issueKey: LIVE_ISSUE_KEY,
  };
  const other: SeedIntent = {
    companyId: COMPANY_A,
    principalId: OTHER_PRINCIPAL,
    conversationId: OTHER_CONVERSATION,
    clientMessageId: OTHER_MESSAGE,
    caseId: OTHER_CASE,
    intentId: OTHER_INTENT,
    verificationId: OTHER_VERIFICATION,
    challengeAlias: OTHER_ALIAS,
    issueKey: OTHER_ISSUE_KEY,
  };
  const secondCompany: SeedIntent = {
    companyId: COMPANY_B,
    principalId: SECOND_COMPANY_PRINCIPAL,
    conversationId: SECOND_COMPANY_CONVERSATION,
    clientMessageId: SECOND_COMPANY_MESSAGE,
    caseId: SECOND_COMPANY_CASE,
    intentId: SECOND_COMPANY_INTENT,
    verificationId: SECOND_COMPANY_VERIFICATION,
    challengeAlias: SECOND_COMPANY_ALIAS,
    issueKey: SECOND_COMPANY_ISSUE_KEY,
  };

  await seedCase(harness, {
    companyId: COMPANY_A,
    caseId: CASE,
    verificationId: VERIFICATION,
    participantId: CUSTOMER,
    address: ADDRESS,
  });
  await seedCase(harness, {
    companyId: COMPANY_A,
    caseId: OTHER_CASE,
    verificationId: OTHER_VERIFICATION,
    participantId: OTHER_CUSTOMER,
    address: OTHER_ADDRESS,
  });
  await seedCase(harness, {
    companyId: COMPANY_B,
    caseId: SECOND_COMPANY_CASE,
    verificationId: SECOND_COMPANY_VERIFICATION,
    participantId: SECOND_COMPANY_CUSTOMER,
    address: SECOND_COMPANY_ADDRESS,
  });

  await seedConversation(harness, {
    companyId: COMPANY_A,
    principalId: PRINCIPAL,
    ownerId: OWNER,
    conversationId: CONVERSATION,
    startKey: START_KEY,
    sessionId: SESSION,
    address: ADDRESS,
    caseId: CASE,
  });
  await seedConversation(harness, {
    companyId: COMPANY_A,
    principalId: OTHER_PRINCIPAL,
    ownerId: OTHER_OWNER,
    conversationId: OTHER_CONVERSATION,
    startKey: OTHER_START_KEY,
    sessionId: OTHER_SESSION,
    address: OTHER_ADDRESS,
    caseId: OTHER_CASE,
  });
  await seedConversation(harness, {
    companyId: COMPANY_B,
    principalId: SECOND_COMPANY_PRINCIPAL,
    ownerId: SECOND_COMPANY_OWNER,
    conversationId: SECOND_COMPANY_CONVERSATION,
    startKey: SECOND_COMPANY_START_KEY,
    sessionId: SECOND_COMPANY_SESSION,
    address: SECOND_COMPANY_ADDRESS,
    caseId: SECOND_COMPANY_CASE,
  });

  await seedAdmission(harness, {
    companyId: COMPANY_A,
    principalId: PRINCIPAL,
    admittingKidId: KID,
    conversationId: CONVERSATION,
    clientMessageId: MESSAGE,
    messageId: MESSAGE_ID,
    sessionId: SESSION,
  });
  await seedAdmission(harness, {
    companyId: COMPANY_A,
    principalId: PRINCIPAL,
    admittingKidId: KID,
    conversationId: CONVERSATION,
    clientMessageId: LIVE_MESSAGE,
    messageId: LIVE_MESSAGE_ID,
    sessionId: SESSION,
    ordinal: 2n,
  });
  await seedAdmission(harness, {
    companyId: COMPANY_A,
    principalId: OTHER_PRINCIPAL,
    admittingKidId: OTHER_KID,
    conversationId: OTHER_CONVERSATION,
    clientMessageId: OTHER_MESSAGE,
    messageId: OTHER_MESSAGE_ID,
    sessionId: OTHER_SESSION,
  });
  await seedAdmission(harness, {
    companyId: COMPANY_B,
    principalId: SECOND_COMPANY_PRINCIPAL,
    admittingKidId: SECOND_COMPANY_KID,
    conversationId: SECOND_COMPANY_CONVERSATION,
    clientMessageId: SECOND_COMPANY_MESSAGE,
    messageId: SECOND_COMPANY_MESSAGE_ID,
    sessionId: SECOND_COMPANY_SESSION,
  });

  await seedPreparedIntent(harness, due);
  await seedPreparedIntent(harness, live);
  await seedPreparedIntent(harness, other);
  await seedPreparedIntent(harness, secondCompany);

  await activateThenTerminate(harness, due, 'due');
  await activateOnly(harness, live, 'live');
  await activateThenTerminate(harness, other, 'other');
  await activateThenTerminate(harness, secondCompany, 'second-company');

  if (options.spendDue !== false) await spendAdmission(harness, due);
  await spendAdmission(harness, other);
  await spendAdmission(harness, secondCompany);

  return {
    harness,
    due,
    live,
    other,
    secondCompany,
    payloads: [INTENT, LIVE_INTENT, OTHER_INTENT, SECOND_COMPANY_INTENT],
  };
}

/** The page this composition's pass reads at the disposal instant. */
async function duePage(
  world: World,
  options: { at?: Date; limit?: number; endpoint?: string } = {},
): Promise<{ intentId: string; conversationId: string; clientMessageId: string; spentAt: Date; terminalAt: Date; address: string }[]> {
  return world.harness.store.transaction(COMPANY_A, (tx) =>
    tx.issuance.readHandleRetentionCandidates({
      companyId: COMPANY_A,
      endpoint: options.endpoint ?? ENDPOINT,
      at: options.at ?? new Date(DISPOSED_AT),
      ...(options.limit === undefined ? {} : { limit: options.limit }),
    }),
  );
}

/** One guarded removal of the exact tuple, as retention's cleanup transaction calls it. */
async function dispose(
  world: World,
  seed: SeedIntent,
  options: { at?: Date } = {},
): Promise<string> {
  return disposeUnder(world.harness, seed, options);
}

/** The same guarded removal for a fixture that is not the populated world. */
async function disposeUnder(
  harness: Harness,
  seed: SeedIntent,
  options: { at?: Date } = {},
): Promise<string> {
  const result = await harness.store.transaction(seed.companyId, (tx) =>
    tx.issuance.disposeHandle({
      companyId: seed.companyId,
      intentId: seed.intentId,
      conversationId: seed.conversationId,
      clientMessageId: seed.clientMessageId,
      at: options.at ?? new Date(DISPOSED_AT),
    }),
  );
  return result.kind;
}

/**
 * End and dispose every payload a test leaves behind, then close the harness.
 *
 * The relation's write-once rule allows a `TRUNCATE` only of an already empty relation, which is what
 * an ordinary disposable-database reset (`TRUNCATE "Company" CASCADE`) needs. A test that kept a payload
 * would therefore make the *next* harness reset impossible, so each test hands its rows back through the
 * same guarded statements the product uses: an unfinished challenge is ended, its admission is spent at
 * the due instant, and the payload is removed.
 */
async function finish(world: World, extra: readonly SeedIntent[] = []): Promise<void> {
  for (const seed of [world.due, world.live, world.other, world.secondCompany, ...extra]) {
    const stored = await world.harness.prisma.conversationIssuanceHandle.findUnique({
      where: { intentId: seed.intentId },
      select: { intentId: true },
    });
    if (stored === null) continue;
    const intent = await world.harness.prisma.conversationIssuanceIntent.findUnique({
      where: { intentId: seed.intentId },
      select: { state: true, generation: true },
    });
    if (intent === null) continue;
    const stage = intent.state;
    if (stage === 'active' || stage === 'contacting') {
      const ended = await world.harness.store.transaction(seed.companyId, (tx) =>
        tx.issuance.terminate({
          companyId: seed.companyId,
          intentId: seed.intentId,
          expectedGeneration: intent.generation,
          expectedState: stage,
          state: 'expired',
          at: new Date(DISPOSED_AT),
        }),
      );
      assert.equal(ended.kind, 'advanced');
    }
    await spendAdmission(world.harness, seed);
    assert.equal(await dispose(world, seed), 'disposed');
  }
  await world.harness.close();
}

test('the due page answers one exact terminal, spent payload of this composition and nothing else', async () => {
  const world = await seedWorld();
  const page = await duePage(world);

  // One row: the ended, spent challenge of this composition. The live challenge, the sibling
  // composition's challenge and the other company's challenge are not this pass's work.
  assert.equal(page.length, 1);
  const row = page[0];
  assert.equal(row?.intentId, INTENT);
  assert.equal(row?.conversationId, CONVERSATION);
  assert.equal(row?.clientMessageId, MESSAGE);
  assert.equal(row?.address, ADDRESS);
  // The two instants are the ones the disposal is judged on, from the rows themselves: the terminal
  // stage, and the immutable instant the own receipt was spent.
  assert.equal(row?.terminalAt.getTime(), new Date(DISPOSED_AT).getTime());
  assert.equal(row?.spentAt.getTime(), new Date(DISPOSED_AT).getTime());
  // The candidate carries no handle value at all: nothing outside the guarded statement can see it.
  assert.deepEqual(Object.keys(row ?? {}).sort(), [
    'address',
    'clientMessageId',
    'companyId',
    'conversationId',
    'intentId',
    'ownerId',
    'principalId',
    'spentAt',
    'terminalAt',
  ]);

  // The page is tenant- and composition-scoped and bounded.
  assert.equal((await duePage(world, { endpoint: OTHER_ENDPOINT })).length, 1);
  assert.equal((await duePage(world, { limit: 1 })).length, 1);
  // Before the spent instant nothing is due, and the page is empty rather than early.
  assert.deepEqual(await duePage(world, { at: new Date(CHALLENGE_AT) }), []);

  // Every payload is still stored: reading a page decides nothing.
  assert.deepEqual(await storedPayloads(world.harness, world.payloads), [
    INTENT,
    LIVE_INTENT,
    OTHER_INTENT,
    SECOND_COMPANY_INTENT,
  ].sort());
  await finish(world);
});

test('the guarded disposal removes exactly the due payload and keeps every immutable fact', async () => {
  const world = await seedWorld();
  const { harness, due } = world;
  const before = await harness.prisma.conversationIssuanceIntent.findUniqueOrThrow({
    where: { intentId: due.intentId },
  });
  const beforeReceipt = await harness.prisma.conversationReceipt.findUniqueOrThrow({
    where: {
      conversationId_clientMessageId: {
        conversationId: due.conversationId,
        clientMessageId: due.clientMessageId,
      },
    },
  });

  assert.equal(await dispose(world, due), 'disposed');

  // Only that payload is gone: the live challenge, the sibling composition's and the other company's
  // payloads are untouched.
  assert.deepEqual(await storedPayloads(harness, world.payloads), [
    LIVE_INTENT,
    OTHER_INTENT,
    SECOND_COMPANY_INTENT,
  ].sort());

  // The intent is exactly the row it was: identity, stage, generation, instants and every target.
  const after = await harness.prisma.conversationIssuanceIntent.findUniqueOrThrow({
    where: { intentId: due.intentId },
  });
  assert.deepEqual(after, before);
  assert.equal(after.state, 'expired');
  assert.equal(after.terminalAt?.getTime(), new Date(DISPOSED_AT).getTime());
  assert.ok(after.activatedAt instanceof Date);

  // The receipt is exactly the row it was: identity, decision, disposition and deadline.
  const afterReceipt = await harness.prisma.conversationReceipt.findUniqueOrThrow({
    where: {
      conversationId_clientMessageId: {
        conversationId: due.conversationId,
        clientMessageId: due.clientMessageId,
      },
    },
  });
  assert.deepEqual(afterReceipt, beforeReceipt);
  assert.equal(afterReceipt.state, 'spent');
  assert.equal(afterReceipt.disposedAt?.getTime(), new Date(DISPOSED_AT).getTime());

  // A repeat and a restart remove nothing and answer the missing payload.
  assert.equal(await dispose(world, due), 'absent');
  assert.deepEqual(await duePage(world), []);
  await finish(world);
});

test('a live challenge of a spent admission is never a candidate and its payload is refused', async () => {
  const world = await seedWorld({ spendDue: false });
  const { harness, due, live } = world;
  // The due admission is spent; the live one still holds an accepted receipt and a live challenge.
  await spendAdmission(harness, due);

  const page = await duePage(world);
  assert.deepEqual(
    page.map((row) => row.intentId),
    [INTENT],
  );
  assert.equal(await dispose(world, live), 'retained');
  assert.deepEqual(await storedPayloads(harness, [LIVE_INTENT]), [LIVE_INTENT]);
  await finish(world);
});

test('the payload of a challenge that still owes a counted slot is retained until that slot is settled', async () => {
  const world = await seedWorld();
  const { harness, due } = world;
  // The challenge's own verification and one counted slot the provider may still answer. The payload
  // guard is the one the application's disposal defers to, and it is the rows themselves that decide.
  await harness.prisma.verificationRecord.create({
    data: {
      verificationId: due.verificationId,
      companyId: due.companyId,
      caseId: null,
      subjectActorId: '13131313-1313-4313-8313-131313131313',
      workflow: 'update_booking',
      scopeResourceType: 'booking',
      scopeResourceId: due.issueKey,
      scopeActions: ['booking_update'],
      level: 'challenge',
      status: 'pending',
      attemptsUsed: 1,
      attemptsLimit: 3,
      startedAt: new Date(ACCEPTED_AT),
      expiresAt: new Date(CHALLENGE_AT),
    },
  });
  await harness.prisma.verificationAttemptReservation.create({
    data: {
      reservationId: 'dededede-0000-4000-8000-dededededede',
      companyId: due.companyId,
      verificationId: due.verificationId,
      attemptNumber: 1,
      reservedAt: new Date(ACCEPTED_AT),
      effectiveLimit: 3,
      effectiveExpiresAt: new Date(CHALLENGE_AT),
      outcome: 'pending',
    },
  });

  // A slot the provider may still answer: the payload stays, and the row that holds it is untouched.
  assert.equal(await dispose(world, due), 'retained');
  assert.deepEqual(await storedPayloads(harness, [INTENT]), [INTENT]);
  const stored = await harness.prisma.conversationIssuanceHandle.findUnique({
    where: { intentId: INTENT },
    select: { intentId: true, boundAt: true },
  });
  assert.equal(stored?.intentId, INTENT);

  // The slot is settled by the pass that owns it.
  await harness.prisma.verificationAttemptReservation.update({
    where: {
      companyId_verificationId_attemptNumber: {
        companyId: due.companyId,
        verificationId: due.verificationId,
        attemptNumber: 1,
      },
    },
    data: { outcome: 'unknown', completedAt: new Date(DISPOSED_AT) },
  });

  // Only then does the guarded statement remove it.
  assert.equal(await dispose(world, due), 'disposed');
  assert.deepEqual(await storedPayloads(harness, [INTENT]), []);
  await finish(world);
});

test('a payload is refused until its own admission is spent, and never before its own instant', async () => {
  const world = await seedWorld({ spendDue: false });
  const { harness, due } = world;

  // Terminal, activated, but the admission is still accepted: nothing qualifies yet.
  assert.deepEqual(await duePage(world), []);
  assert.equal(await dispose(world, due), 'retained');
  assert.deepEqual(await storedPayloads(harness, [INTENT]), [INTENT]);

  // Spent later than the judged instant: still nothing qualifies, and the last pass that ran before
  // the spend cannot remove a payload early.
  await spendAdmission(harness, due, new Date('2026-04-01T00:00:00.000Z'));
  assert.equal(await dispose(world, due, { at: new Date(DISPOSED_AT) }), 'retained');
  assert.deepEqual(await storedPayloads(harness, [INTENT]), [INTENT]);
  assert.equal(await dispose(world, due, { at: new Date('2026-04-01T00:00:00.000Z') }), 'disposed');
  assert.deepEqual(await storedPayloads(harness, [INTENT]), []);
  await finish(world);
});

test('a terminal intent can never be given a payload again, and the relation stays write-once', async () => {
  const world = await seedWorld();
  const { harness, due } = world;

  // The payload went with the disposal, so the row is not there to overwrite.
  assert.equal(await dispose(world, due), 'disposed');
  await assert.rejects(
    async () =>
      harness.prisma.conversationIssuanceHandle.create({
        data: {
          intentId: due.intentId,
          channel: 'web_chat',
          connectorId: 'fixture-verification',
          protectedHandle: fixtureHandle('recreated'),
          boundAt: new Date(DISPOSED_AT),
        },
      }),
    /claimed challenge, never to a prepared or ended one/,
  );
  assert.deepEqual(await storedPayloads(harness, [INTENT]), []);

  // The live challenge's payload is still there and still cannot be rewritten.
  await assert.rejects(
    async () =>
      harness.prisma.conversationIssuanceHandle.update({
        where: { intentId: LIVE_INTENT },
        data: { protectedHandle: fixtureHandle('rewritten') },
      }),
    /written once and never rewritten/,
  );
  assert.deepEqual(await storedPayloads(harness, [LIVE_INTENT]), [LIVE_INTENT]);

  // A nonempty truncate is refused as well, so no reset can drop a readable payload silently.
  await assert.rejects(
    async () => harness.prisma.$executeRawUnsafe('TRUNCATE TABLE "ConversationIssuanceHandle"'),
    /never removed by a nonempty truncate/,
  );
  assert.deepEqual(await storedPayloads(harness, world.payloads), [
    LIVE_INTENT,
    OTHER_INTENT,
    SECOND_COMPANY_INTENT,
  ].sort());
  await finish(world);
});

/**
 * One more challenge of the due conversation, ended and spent inside the recovery window.
 *
 * The challenge is claimed and activated exactly as the repository writes it, then ended `unavailable`
 * before its deadline and its admission spent at `EARLY_SPENT_AT` — a pair only a direct row write can
 * produce. Everything else about it is the world's.
 */
async function seedEarlySpentChallenge(harness: Harness, due: SeedIntent): Promise<SeedIntent> {
  const early: SeedIntent = {
    companyId: due.companyId,
    principalId: due.principalId,
    conversationId: due.conversationId,
    clientMessageId: EARLY_MESSAGE,
    caseId: due.caseId,
    intentId: EARLY_INTENT,
    verificationId: EARLY_VERIFICATION,
    challengeAlias: EARLY_ALIAS,
    issueKey: EARLY_ISSUE_KEY,
  };
  await seedAdmission(harness, {
    companyId: early.companyId,
    principalId: early.principalId,
    admittingKidId: KID,
    conversationId: early.conversationId,
    clientMessageId: early.clientMessageId,
    messageId: EARLY_MESSAGE_ID,
    sessionId: SESSION,
    ordinal: 3n,
  });
  await seedPreparedIntent(harness, early);
  await activateOnly(harness, early, 'early');
  const ended = await harness.store.transaction(early.companyId, (tx) =>
    tx.issuance.terminate({
      companyId: early.companyId,
      intentId: early.intentId,
      expectedGeneration: 1,
      expectedState: 'active',
      state: 'unavailable',
      at: new Date(EARLY_TERMINAL_AT),
    }),
  );
  assert.equal(ended.kind, 'advanced');
  await spendAdmission(harness, early, new Date(EARLY_SPENT_AT));
  return early;
}

test('the relation itself refuses a payload spent before the earlier of its two deadlines', async () => {
  const world = await seedWorld();
  const { harness, due } = world;
  const early = await seedEarlySpentChallenge(harness, due);
  const at = new Date(EARLY_SPENT_AT);

  // The page offers the row as a candidate — a page decides nothing — and the guarded statement then
  // matches nothing, because the spend is not yet past the earlier of the receipt's own deadline and
  // the conversation's retirement deadline.
  assert.deepEqual(
    (await duePage(world, { at })).map((row) => row.intentId),
    [EARLY_INTENT],
  );
  assert.equal(await dispose(world, early, { at }), 'retained');
  assert.deepEqual(await storedPayloads(harness, [EARLY_INTENT]), [EARLY_INTENT]);

  // A writer that reaches the relation directly is refused by its own guard, on the same rows.
  await assert.rejects(
    async () =>
      harness.prisma.$executeRawUnsafe(
        'DELETE FROM "ConversationIssuanceHandle" WHERE "intentId" = $1::uuid',
        early.intentId,
      ),
    /earlier of its recovery and retirement deadlines/,
  );
  assert.deepEqual(await storedPayloads(harness, [EARLY_INTENT]), [EARLY_INTENT]);

  // Hand it back: spent at the due instant it is exactly the row the guard removes, and the relation
  // has to be empty again for the next test's disposable-database reset.
  await finish(world, [early]);
});
