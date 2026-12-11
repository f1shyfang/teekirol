/**
 * PostgreSQL suite: the physical side of Conversations retention.
 *
 * What is proven here are the two properties the repository owns and a reader outside it can check
 * on committed rows: the two candidate pages are bounded, ordered and seeked by their own cursor and
 * selected by tenant and composition endpoint, and the two transitions act on one exact tuple only.
 *
 * The 24-hour disposal is proven end to end — the slot is released before the receipt is spent, the
 * receipt keeps its identity, its admission order, its decision and its scoped inbound reference and
 * loses its payload, witness, checkpoint pointer and retry binding, and the deleted rows are exactly
 * that admission's own checkpoint and the fingerprints its own decision originated. A second
 * admission, another company, another endpoint, an unrelated fingerprint and a negative tombstone are
 * read back afterwards and have to be untouched.
 *
 * The 30-day retirement is proven to stamp one column of one row once, to leave the owner, the start
 * key, the conversation's private identifiers and its receipts exactly as they stand, and to be
 * reported rather than repeated.
 *
 * Every row is seeded deterministically and against the real schema, so the constraints and triggers
 * of the migration are part of the fixture rather than something the test bypasses.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { buildGuardDecision, deterministicGuardId } from '@teekirol/guardrails';

import { COMPANY_A, COMPANY_B, freshHarness, type Harness } from '../support/harness.js';

/** The composition this suite's principals were provisioned for. */
const ENDPOINT = 'conversations-fixture';
/** A second composition of the same company: its rows are never this pass's work. */
const OTHER_ENDPOINT = 'conversations-other-fixture';

/** The conversation's creation instant, and the 30-day deadline derived from it. */
const CREATED_AT = '2026-03-01T00:00:00.000Z';
const RETIRE_AT = '2026-03-31T00:00:00.000Z';
/** The admission instant, and the 24-hour replay deadline derived from it. */
const ACCEPTED_AT = '2026-03-01T12:00:00.000Z';
const REPLAY_AT = '2026-03-02T12:00:00.000Z';
/**
 * A later admission whose own window is still open at `REPLAY_AT`.
 *
 * The recovery window never exceeds the gate's 24 hours, so an admission that is still replayable
 * past `REPLAY_AT` has to be accepted later rather than given a longer deadline.
 */
const LIVE_ACCEPTED_AT = '2026-03-01T18:00:00.000Z';
const LIVE_REPLAY_AT = '2026-03-02T18:00:00.000Z';
/** A conversation created later, so its retirement deadline is in the future. */
const LATER_CREATED_AT = '2026-03-20T00:00:00.000Z';
const LATER_RETIRE_AT = '2026-04-19T00:00:00.000Z';

const PRINCIPAL = '11111111-1111-4111-8111-111111111111';
const KID = '22222222-2222-4222-8222-222222222222';
const OWNER = '33333333-3333-4333-8333-333333333333';
const OTHER_PRINCIPAL = '1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a';
const OTHER_KID = '2b2b2b2b-2b2b-4b2b-8b2b-2b2b2b2b2b2b';
const OTHER_OWNER = '3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c';
const SECOND_COMPANY_PRINCIPAL = '4d4d4d4d-4d4d-4d4d-8d4d-4d4d4d4d4d4d';
const SECOND_COMPANY_KID = '5e5e5e5e-5e5e-4e5e-8e5e-5e5e5e5e5e5e';
const SECOND_COMPANY_OWNER = '6f6f6f6f-6f6f-4f6f-8f6f-6f6f6f6f6f6f';

/** Two admissions of the same composition: the one a test disposes of, and its neighbour. */
const CONVERSATION_ONE = '44444444-4444-4444-8444-444444444444';
const MESSAGE_ONE = '55555555-5555-4555-8555-555555555555';
const MESSAGE_ID_ONE = '66666666-6666-4666-8666-666666666666';
const SESSION_ONE = 'conversations-session_77777777-7777-4777-8777-777777777777';
const ADDRESS_ONE = 'conversations-address_88888888-8888-4888-8888-888888888888';
const START_KEY_ONE = '99999999-9999-4999-8999-999999999999';
/** A negative tombstone beside the admitted message: it must stay a distinct, untouched row. */
const NEGATIVE_MESSAGE_ONE = '5a5a5a5a-5a5a-4a5a-8a5a-5a5a5a5a5a5a';

const CONVERSATION_TWO = '4b4b4b4b-4b4b-4b4b-8b4b-4b4b4b4b4b4b';
const MESSAGE_TWO = '5c5c5c5c-5c5c-4c5c-8c5c-5c5c5c5c5c5c';
const MESSAGE_ID_TWO = '6d6d6d6d-6d6d-4d6d-8d6d-6d6d6d6d6d6d';
const SESSION_TWO = 'conversations-session_7e7e7e7e-7e7e-4e7e-8e7e-7e7e7e7e7e7e';
const ADDRESS_TWO = 'conversations-address_8f8f8f8f-8f8f-4f8f-8f8f-8f8f8f8f8f8f';
const START_KEY_TWO = '9a9a9a9a-9a9a-4a9a-8a9a-9a9a9a9a9a9a';

/** A third due admission, so one page cannot hold every candidate. */
const CONVERSATION_THREE = '4c4c4c4c-4c4c-4c4c-8c4c-4c4c4c4c4c4c';
const MESSAGE_THREE = '5d5d5d5d-5d5d-4d5d-8d5d-5d5d5d5d5d5d';
const MESSAGE_ID_THREE = '6e6e6e6e-6e6e-4e6e-8e6e-6e6e6e6e6e6e';
const SESSION_THREE = 'conversations-session_7f7f7f7f-7f7f-4f7f-8f7f-7f7f7f7f7f7f';
const ADDRESS_THREE = 'conversations-address_9b9b9b9b-9b9b-4b9b-8b9b-9b9b9b9b9b9b';
const START_KEY_THREE = '9c9c9c9c-9c9c-4c9c-8c9c-9c9c9c9c9c9c';

/** A fourth admission whose replay window is still open: it is no page's work. */
const CONVERSATION_LIVE = '4d4d4d4d-4d4d-4d4d-8d4d-4d4d4d4d4d4d';
const MESSAGE_LIVE = '5e5e5e5e-5e5e-4e5e-8e5e-5e5e5e5e5e5e';
const MESSAGE_ID_LIVE = '6f6f6f6f-6f6f-4f6f-8f6f-6f6f6f6f6f6f';
const SESSION_LIVE = 'conversations-session_8a8a8a8a-8a8a-4a8a-8a8a-8a8a8a8a8a8a';
const ADDRESS_LIVE = 'conversations-address_9d9d9d9d-9d9d-4d9d-8d9d-9d9d9d9d9d9d';
const START_KEY_LIVE = '9e9e9e9e-9e9e-4e9e-8e9e-9e9e9e9e9e9e';

/** A conversation that bound no case and never admitted a message: retired all the same. */
const CONVERSATION_EMPTY = '4e4e4e4e-4e4e-4e4e-8e4e-4e4e4e4e4e4e';
const SESSION_EMPTY = 'conversations-session_8b8b8b8b-8b8b-4b8b-8b8b-8b8b8b8b8b8b';
const ADDRESS_EMPTY = 'conversations-address_9f9f9f9f-9f9f-4f9f-8f9f-9f9f9f9f9f9f';
const START_KEY_EMPTY = 'a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a1a1';

interface Provisioned {
  readonly companyId: string;
  readonly principalId: string;
  readonly kidId: string;
  readonly ownerId: string;
  readonly endpoint: string;
}

/** One provisioned principal, its kid, its subject owner and the owner's retained alias. */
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
      scopeCeiling: ['conversations_start', 'conversations_send', 'conversations_read', 'conversations_verify'],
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
      scopes: ['conversations_start', 'conversations_send', 'conversations_read', 'conversations_verify'],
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

interface SeedConversation {
  readonly companyId: string;
  readonly principalId: string;
  readonly ownerId: string;
  readonly conversationId: string;
  readonly startKey: string;
  readonly sessionId: string;
  readonly address: string;
  readonly createdAt: string;
  readonly retireAt: string;
  /** The committed admission order, so an admitted receipt may cite its ordinal. */
  readonly admissionCounter?: number;
}

/** One conversation, at its own private identifiers and its own deadlines. */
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
      caseId: null,
      admissionCounter: seed.admissionCounter ?? 0,
      createdAt: new Date(seed.createdAt),
      retireAt: new Date(seed.retireAt),
    },
  });
}

interface SeedAdmission {
  readonly companyId: string;
  readonly principalId: string;
  /** The kid that admitted the text: it has to be a grant of this conversation's own principal. */
  readonly admittingKidId: string;
  readonly conversationId: string;
  readonly clientMessageId: string;
  readonly messageId: string;
  readonly sessionId: string;
  readonly acceptedAt: string;
  readonly replayExpiresAt: string;
  /** How many replay fingerprints the admission covered, one per evaluation sequence. */
  readonly sequences: number;
}

interface SeededAdmission {
  readonly checkpointId: string;
  readonly decisionId: string;
  readonly logicalRequestId: string;
  readonly deliveryRef: string;
  readonly fingerprintScopes: readonly string[];
}

/**
 * One admitted message with the guard rows it cites.
 *
 * The checkpoint, the decision and the fingerprints are written through the guard namespace itself,
 * so the row shapes are the ones the admission writes. The fingerprint scopes are the slot form the
 * guard service uses — one per evaluation sequence — and the logical request is the scoped delivery's
 * own derivation, which is what makes the disposal's fingerprint predicate exact.
 */
async function seedAdmission(
  harness: Harness,
  seed: SeedAdmission,
): Promise<SeededAdmission> {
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
    occurredAt: seed.acceptedAt,
  });
  const checkpointId = deterministicGuardId('checkpoint', [seed.companyId, deliveryRef]);
  const scopePrefix = `webchat-intake-${seed.conversationId.slice(0, 8)}-${seed.clientMessageId.slice(0, 8)}`;
  const fingerprintScopes = Array.from(
    { length: seed.sequences },
    (_, index) => `${scopePrefix}:${index + 1}`,
  );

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
      // The restricted routing payload of this delivery: it lives with the checkpoint and has to go
      // when the checkpoint goes.
      deliveryFacts: { route: [`${ENDPOINT}/inbound`], attachments: ['text/plain'] },
      createdAt: seed.acceptedAt,
    });
    assert.equal(stored.kind, 'stored');
    for (const [index, fingerprintScope] of fingerprintScopes.entries()) {
      await scope.guard.fingerprints.claim({
        companyId: seed.companyId,
        scope: fingerprintScope,
        candidate: `hmac-sha256:${String(index + 1).repeat(64)}`,
        keyVersion: 'v1',
        logicalRequestId,
        stage: 'intake',
        evaluationSequence: index + 1,
        expiresAt: seed.replayExpiresAt,
        now: seed.acceptedAt,
      });
    }
  });

  await harness.prisma.conversationReceipt.create({
    data: {
      conversationId: seed.conversationId,
      clientMessageId: seed.clientMessageId,
      companyId: seed.companyId,
      principalId: seed.principalId,
      messageId: seed.messageId,
      inboundRef: deliveryRef,
      acceptedAt: new Date(seed.acceptedAt),
      admissionOrdinal: 1n,
      admittingKidId: seed.admittingKidId,
      eligibleKidId: null,
      witnessDigest: 'witness.digest.v1',
      witnessKeyVersion: 'v1',
      witnessExpiresAt: new Date(seed.replayExpiresAt),
      checkpointId,
      decisionId: decision.decisionId,
      state: 'accepted',
      replayExpiresAt: new Date(seed.replayExpiresAt),
      disposedAt: null,
    },
  });
  await harness.prisma.conversationTurn.create({
    data: {
      conversationId: seed.conversationId,
      companyId: seed.companyId,
      clientMessageId: seed.clientMessageId,
      state: 'accepted',
      reservedAt: new Date(seed.acceptedAt),
    },
  });

  return { checkpointId, decisionId: decision.decisionId, logicalRequestId, deliveryRef, fingerprintScopes };
}

/** A content-free tombstone: an occupied message id that never committed. */
async function seedNegativeTombstone(
  harness: Harness,
  seed: { companyId: string; principalId: string; conversationId: string; clientMessageId: string },
): Promise<void> {
  await harness.prisma.conversationReceipt.create({
    data: {
      conversationId: seed.conversationId,
      clientMessageId: seed.clientMessageId,
      companyId: seed.companyId,
      principalId: seed.principalId,
      messageId: null,
      inboundRef: null,
      acceptedAt: null,
      admissionOrdinal: null,
      admittingKidId: null,
      eligibleKidId: null,
      witnessDigest: null,
      witnessKeyVersion: null,
      witnessExpiresAt: null,
      checkpointId: null,
      decisionId: null,
      state: 'negative',
      replayExpiresAt: null,
      disposedAt: new Date(ACCEPTED_AT),
    },
  });
}

/** The mutable instant the harness's injected clock reports, so a test can move time. */
interface MovableClock {
  now: string;
}

async function harnessAt(now: string): Promise<{ harness: Harness; clock: MovableClock }> {
  const clock: MovableClock = { now };
  const harness = await freshHarness({ clock: () => new Date(clock.now) });
  return { harness, clock };
}

/** The three principals this suite uses: this composition, a sibling, and another company. */
async function seedPrincipals(harness: Harness): Promise<void> {
  await seedPrincipal(
    harness,
    {
      companyId: COMPANY_A,
      principalId: PRINCIPAL,
      kidId: KID,
      ownerId: OWNER,
      endpoint: ENDPOINT,
    },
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

/** The due and live conversations of this suite's first composition. */
async function seedCompositionConversations(harness: Harness): Promise<void> {
  for (const conversation of [
    { conversationId: CONVERSATION_ONE, startKey: START_KEY_ONE, sessionId: SESSION_ONE, address: ADDRESS_ONE },
    { conversationId: CONVERSATION_TWO, startKey: START_KEY_TWO, sessionId: SESSION_TWO, address: ADDRESS_TWO },
    { conversationId: CONVERSATION_THREE, startKey: START_KEY_THREE, sessionId: SESSION_THREE, address: ADDRESS_THREE },
  ]) {
    await seedConversation(harness, {
      companyId: COMPANY_A,
      principalId: PRINCIPAL,
      ownerId: OWNER,
      ...conversation,
      createdAt: CREATED_AT,
      retireAt: RETIRE_AT,
      admissionCounter: 1,
    });
  }
  // A conversation whose replay window is still open, and one whose retirement is still ahead.
  await seedConversation(harness, {
    companyId: COMPANY_A,
    principalId: PRINCIPAL,
    ownerId: OWNER,
    conversationId: CONVERSATION_LIVE,
    startKey: START_KEY_LIVE,
    sessionId: SESSION_LIVE,
    address: ADDRESS_LIVE,
    createdAt: LATER_CREATED_AT,
    retireAt: LATER_RETIRE_AT,
    admissionCounter: 1,
  });
  // A conversation that bound no case and admitted nothing at all.
  await seedConversation(harness, {
    companyId: COMPANY_A,
    principalId: PRINCIPAL,
    ownerId: OWNER,
    conversationId: CONVERSATION_EMPTY,
    startKey: START_KEY_EMPTY,
    sessionId: SESSION_EMPTY,
    address: ADDRESS_EMPTY,
    createdAt: CREATED_AT,
    retireAt: RETIRE_AT,
  });
}

test('the replay page is the tenant and endpoint’s due admissions, ordered and seeked by its cursor', async () => {
  const { harness } = await harnessAt(REPLAY_AT);
  try {
    await seedPrincipals(harness);
    await seedCompositionConversations(harness);

    // Three due admissions of this composition, one live admission, one sibling endpoint's due
    // admission and one due admission of another company.
    const firstAdmission = await seedAdmission(harness, {
      companyId: COMPANY_A,
      principalId: PRINCIPAL,
      admittingKidId: KID,
      conversationId: CONVERSATION_ONE,
      clientMessageId: MESSAGE_ONE,
      messageId: MESSAGE_ID_ONE,
      sessionId: SESSION_ONE,
      acceptedAt: ACCEPTED_AT,
      replayExpiresAt: REPLAY_AT,
      sequences: 2,
    });
    await seedAdmission(harness, {
      companyId: COMPANY_A,
      principalId: PRINCIPAL,
      admittingKidId: KID,
      conversationId: CONVERSATION_TWO,
      clientMessageId: MESSAGE_TWO,
      messageId: MESSAGE_ID_TWO,
      sessionId: SESSION_TWO,
      acceptedAt: ACCEPTED_AT,
      replayExpiresAt: REPLAY_AT,
      sequences: 1,
    });
    await seedAdmission(harness, {
      companyId: COMPANY_A,
      principalId: PRINCIPAL,
      admittingKidId: KID,
      conversationId: CONVERSATION_THREE,
      clientMessageId: MESSAGE_THREE,
      messageId: MESSAGE_ID_THREE,
      sessionId: SESSION_THREE,
      acceptedAt: ACCEPTED_AT,
      replayExpiresAt: REPLAY_AT,
      sequences: 1,
    });
    await seedAdmission(harness, {
      companyId: COMPANY_A,
      principalId: PRINCIPAL,
      admittingKidId: KID,
      conversationId: CONVERSATION_LIVE,
      clientMessageId: MESSAGE_LIVE,
      messageId: MESSAGE_ID_LIVE,
      sessionId: SESSION_LIVE,
      acceptedAt: LIVE_ACCEPTED_AT,
      // Still open at the judged instant, within the gate's own 24 hours.
      replayExpiresAt: LIVE_REPLAY_AT,
      sequences: 1,
    });
    const siblingConversation = '4f4f4f4f-4f4f-4f4f-8f4f-4f4f4f4f4f4f';
    const siblingMessage = '5f5f5f5f-5f5f-4f5f-8f5f-5f5f5f5f5f5f';
    await seedConversation(harness, {
      companyId: COMPANY_A,
      principalId: OTHER_PRINCIPAL,
      ownerId: OTHER_OWNER,
      conversationId: siblingConversation,
      startKey: 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2',
      sessionId: 'conversations-session_8c8c8c8c-8c8c-4c8c-8c8c-8c8c8c8c8c8c',
      address: 'conversations-address_b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1',
      createdAt: CREATED_AT,
      retireAt: RETIRE_AT,
      admissionCounter: 1,
    });
    await seedAdmission(harness, {
      companyId: COMPANY_A,
      principalId: OTHER_PRINCIPAL,
      admittingKidId: OTHER_KID,
      conversationId: siblingConversation,
      clientMessageId: siblingMessage,
      messageId: '60606060-6060-4060-8060-606060606060',
      sessionId: 'conversations-session_8c8c8c8c-8c8c-4c8c-8c8c-8c8c8c8c8c8c',
      acceptedAt: ACCEPTED_AT,
      replayExpiresAt: REPLAY_AT,
      sequences: 1,
    });
    const secondCompanyConversation = '41414141-4141-4141-8141-414141414141';
    const secondCompanyMessage = '52525252-5252-4252-8252-525252525252';
    await seedConversation(harness, {
      companyId: COMPANY_B,
      principalId: SECOND_COMPANY_PRINCIPAL,
      ownerId: SECOND_COMPANY_OWNER,
      conversationId: secondCompanyConversation,
      startKey: 'a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a3a3',
      sessionId: 'conversations-session_8d8d8d8d-8d8d-4d8d-8d8d-8d8d8d8d8d8d',
      address: 'conversations-address_b2b2b2b2-b2b2-4b2b-8b2b-b2b2b2b2b2b2',
      createdAt: CREATED_AT,
      retireAt: RETIRE_AT,
      admissionCounter: 1,
    });
    await seedAdmission(harness, {
      companyId: COMPANY_B,
      principalId: SECOND_COMPANY_PRINCIPAL,
      admittingKidId: SECOND_COMPANY_KID,
      conversationId: secondCompanyConversation,
      clientMessageId: secondCompanyMessage,
      messageId: '63636363-6363-4363-8363-636363636363',
      sessionId: 'conversations-session_8d8d8d8d-8d8d-4d8d-8d8d-8d8d8d8d8d8d',
      acceptedAt: ACCEPTED_AT,
      replayExpiresAt: REPLAY_AT,
      sequences: 1,
    });

    const firstPage = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.readReplayRetentionCandidates({
        companyId: COMPANY_A,
        endpoint: ENDPOINT,
        at: new Date(REPLAY_AT),
        limit: 2,
      }),
    );
    // The same deadline, so the order is the page's own: conversation first, then message.
    assert.deepEqual(
      firstPage.map((candidate) => [candidate.conversationId, candidate.clientMessageId]),
      [
        [CONVERSATION_ONE, MESSAGE_ONE],
        [CONVERSATION_TWO, MESSAGE_TWO],
      ],
    );
    // Every binding a pass needs to take the session lock and act on the row travels with it.
    assert.equal(firstPage[0]?.address, ADDRESS_ONE);
    assert.equal(firstPage[0]?.ownerId, OWNER);
    assert.equal(firstPage[0]?.principalId, PRINCIPAL);
    assert.equal(firstPage[0]?.messageId, MESSAGE_ID_ONE);
    // The decision and the checkpoint travel as the exact ones this admission was seeded with.
    assert.equal(firstPage[0]?.decisionId, firstAdmission.decisionId);
    assert.equal(firstPage[0]?.checkpointId, firstAdmission.checkpointId);
    assert.equal(firstPage[0]?.acceptedAt.toISOString(), ACCEPTED_AT);
    assert.equal(firstPage[0]?.replayExpiresAt.toISOString(), REPLAY_AT);
    assert.equal(firstPage[0]?.companyId, COMPANY_A);

    const lastOfFirstPage = firstPage[firstPage.length - 1];
    assert.ok(lastOfFirstPage !== undefined);
    const secondPage = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.readReplayRetentionCandidates({
        companyId: COMPANY_A,
        endpoint: ENDPOINT,
        at: new Date(REPLAY_AT),
        after: {
          replayExpiresAt: lastOfFirstPage.replayExpiresAt,
          conversationId: lastOfFirstPage.conversationId,
          clientMessageId: lastOfFirstPage.clientMessageId,
        },
        limit: 2,
      }),
    );
    assert.deepEqual(
      secondPage.map((candidate) => [candidate.conversationId, candidate.clientMessageId]),
      [[CONVERSATION_THREE, MESSAGE_THREE]],
    );

    // The page after the last due row is empty, and it stays empty: a repeated pass terminates.
    const last = secondPage[secondPage.length - 1];
    assert.ok(last !== undefined);
    const exhausted = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.readReplayRetentionCandidates({
        companyId: COMPANY_A,
        endpoint: ENDPOINT,
        at: new Date(REPLAY_AT),
        after: {
          replayExpiresAt: last.replayExpiresAt,
          conversationId: last.conversationId,
          clientMessageId: last.clientMessageId,
        },
      }),
    );
    assert.deepEqual(exhausted, []);

    // Before the deadline nothing is due at all.
    const early = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.readReplayRetentionCandidates({
        companyId: COMPANY_A,
        endpoint: ENDPOINT,
        at: new Date('2026-03-02T11:59:59.999Z'),
      }),
    );
    assert.deepEqual(early, []);
  } finally {
    await harness.close();
  }
});

test('disposing of one admission releases its slot and deletes only its own checkpoint and fingerprints', async () => {
  const { harness } = await harnessAt(REPLAY_AT);
  try {
    await seedPrincipals(harness);
    await seedCompositionConversations(harness);

    const disposed = await seedAdmission(harness, {
      companyId: COMPANY_A,
      principalId: PRINCIPAL,
      admittingKidId: KID,
      conversationId: CONVERSATION_ONE,
      clientMessageId: MESSAGE_ONE,
      messageId: MESSAGE_ID_ONE,
      sessionId: SESSION_ONE,
      acceptedAt: ACCEPTED_AT,
      replayExpiresAt: REPLAY_AT,
      sequences: 2,
    });
    // A neighbour admission of the same composition and a tombstone beside the admitted message.
    const neighbour = await seedAdmission(harness, {
      companyId: COMPANY_A,
      principalId: PRINCIPAL,
      admittingKidId: KID,
      conversationId: CONVERSATION_TWO,
      clientMessageId: MESSAGE_TWO,
      messageId: MESSAGE_ID_TWO,
      sessionId: SESSION_TWO,
      acceptedAt: ACCEPTED_AT,
      replayExpiresAt: REPLAY_AT,
      sequences: 1,
    });
    await seedNegativeTombstone(harness, {
      companyId: COMPANY_A,
      principalId: PRINCIPAL,
      conversationId: CONVERSATION_ONE,
      clientMessageId: NEGATIVE_MESSAGE_ONE,
    });

    const spent = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.spendExpiredAdmission({
        companyId: COMPANY_A,
        principalId: PRINCIPAL,
        ownerId: OWNER,
        conversationId: CONVERSATION_ONE,
        address: ADDRESS_ONE,
        clientMessageId: MESSAGE_ONE,
        expectedReplayExpiresAt: new Date(REPLAY_AT),
      }),
    );
    assert.equal(spent.kind, 'spent');
    if (spent.kind !== 'spent') return;
    assert.equal(spent.releasedTurn, true);
    assert.equal(spent.deletedCheckpointId, disposed.checkpointId);
    assert.equal(spent.deletedFingerprints, 2);

    // The receipt keeps the identity it was admitted with and has lost everything it proved with.
    const receipt = await harness.prisma.conversationReceipt.findUniqueOrThrow({
      where: {
        conversationId_clientMessageId: {
          conversationId: CONVERSATION_ONE,
          clientMessageId: MESSAGE_ONE,
        },
      },
    });
    assert.equal(receipt.state, 'spent');
    assert.equal(receipt.disposedAt?.toISOString(), REPLAY_AT);
    assert.equal(receipt.checkpointId, null);
    assert.equal(receipt.eligibleKidId, null);
    assert.equal(receipt.witnessDigest, null);
    assert.equal(receipt.witnessKeyVersion, null);
    assert.equal(receipt.witnessExpiresAt, null);
    assert.equal(receipt.messageId, MESSAGE_ID_ONE);
    assert.equal(receipt.inboundRef, disposed.deliveryRef);
    assert.equal(receipt.acceptedAt?.toISOString(), ACCEPTED_AT);
    assert.equal(receipt.admissionOrdinal, 1n);
    assert.equal(receipt.admittingKidId, KID);
    assert.equal(receipt.decisionId, disposed.decisionId);

    // The slot is free, so a later message of the same conversation can take it.
    assert.equal(
      await harness.prisma.conversationTurn.count({ where: { conversationId: CONVERSATION_ONE } }),
      0,
    );

    // The one checkpoint this admission owned is gone, routing payload included.
    assert.equal(
      await harness.prisma.guardInboxCheckpoint.count({
        where: { companyId: COMPANY_A, checkpointId: disposed.checkpointId },
      }),
      0,
    );
    // Its covered fingerprints are gone; its decision, which is append-only, is not.
    for (const scope of disposed.fingerprintScopes) {
      assert.equal(
        await harness.prisma.guardReplayFingerprint.count({
          where: { companyId: COMPANY_A, scope },
        }),
        0,
      );
    }
    assert.equal(
      await harness.prisma.guardDecisionRecord.count({
        where: { companyId: COMPANY_A, decisionId: disposed.decisionId },
      }),
      1,
    );

    // The neighbouring admission is untouched: its checkpoint, its fingerprints and its receipt.
    assert.equal(
      await harness.prisma.guardInboxCheckpoint.count({
        where: { companyId: COMPANY_A, checkpointId: neighbour.checkpointId },
      }),
      1,
    );
    for (const scope of neighbour.fingerprintScopes) {
      assert.equal(
        await harness.prisma.guardReplayFingerprint.count({
          where: { companyId: COMPANY_A, scope },
        }),
        1,
      );
    }
    const neighbourReceipt = await harness.prisma.conversationReceipt.findUniqueOrThrow({
      where: {
        conversationId_clientMessageId: {
          conversationId: CONVERSATION_TWO,
          clientMessageId: MESSAGE_TWO,
        },
      },
    });
    assert.equal(neighbourReceipt.state, 'accepted');
    assert.equal(neighbourReceipt.checkpointId, neighbour.checkpointId);

    // The tombstone beside the disposed message is still a distinct negative row.
    const tombstone = await harness.prisma.conversationReceipt.findUniqueOrThrow({
      where: {
        conversationId_clientMessageId: {
          conversationId: CONVERSATION_ONE,
          clientMessageId: NEGATIVE_MESSAGE_ONE,
        },
      },
    });
    assert.equal(tombstone.state, 'negative');
    assert.equal(tombstone.messageId, null);

    // A repeated pass reads the disposition it produced and writes nothing more.
    const repeated = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.spendExpiredAdmission({
        companyId: COMPANY_A,
        principalId: PRINCIPAL,
        ownerId: OWNER,
        conversationId: CONVERSATION_ONE,
        address: ADDRESS_ONE,
        clientMessageId: MESSAGE_ONE,
        expectedReplayExpiresAt: new Date(REPLAY_AT),
      }),
    );
    assert.equal(repeated.kind, 'already_spent');

    // The spent row is no longer a replay candidate, so the page has moved forward: the neighbour is
    // the only due admission this test seeded a receipt for.
    const page = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.readReplayRetentionCandidates({
        companyId: COMPANY_A,
        endpoint: ENDPOINT,
        at: new Date(REPLAY_AT),
      }),
    );
    assert.deepEqual(
      page.map((candidate) => candidate.conversationId),
      [CONVERSATION_TWO],
    );
  } finally {
    await harness.close();
  }
});

test('a disposal that is not this pass’s work writes nothing at all', async () => {
  const { harness, clock } = await harnessAt(REPLAY_AT);
  try {
    await seedPrincipals(harness);
    await seedCompositionConversations(harness);

    await seedAdmission(harness, {
      companyId: COMPANY_A,
      principalId: PRINCIPAL,
      admittingKidId: KID,
      conversationId: CONVERSATION_ONE,
      clientMessageId: MESSAGE_ONE,
      messageId: MESSAGE_ID_ONE,
      sessionId: SESSION_ONE,
      acceptedAt: ACCEPTED_AT,
      replayExpiresAt: REPLAY_AT,
      sequences: 1,
    });
    await seedAdmission(harness, {
      companyId: COMPANY_A,
      principalId: PRINCIPAL,
      admittingKidId: KID,
      conversationId: CONVERSATION_LIVE,
      clientMessageId: MESSAGE_LIVE,
      messageId: MESSAGE_ID_LIVE,
      sessionId: SESSION_LIVE,
      acceptedAt: LIVE_ACCEPTED_AT,
      // Still open at the judged instant, within the gate's own 24 hours.
      replayExpiresAt: LIVE_REPLAY_AT,
      sequences: 1,
    });
    await seedNegativeTombstone(harness, {
      companyId: COMPANY_A,
      principalId: PRINCIPAL,
      conversationId: CONVERSATION_ONE,
      clientMessageId: NEGATIVE_MESSAGE_ONE,
    });

    const spend = (input: {
      conversationId: string;
      clientMessageId: string;
      address: string;
      expectedReplayExpiresAt: string;
    }) =>
      harness.store.transaction(COMPANY_A, (scope) =>
        scope.intake.spendExpiredAdmission({
          companyId: COMPANY_A,
          principalId: PRINCIPAL,
          ownerId: OWNER,
          conversationId: input.conversationId,
          address: input.address,
          clientMessageId: input.clientMessageId,
          expectedReplayExpiresAt: new Date(input.expectedReplayExpiresAt),
        }),
      );

    // A window that is still open is not due, whatever the pass read.
    const live = await spend({
      conversationId: CONVERSATION_LIVE,
      clientMessageId: MESSAGE_LIVE,
      address: ADDRESS_LIVE,
      expectedReplayExpiresAt: LIVE_REPLAY_AT,
    });
    assert.equal(live.kind, 'not_due');
    assert.equal(
      await harness.prisma.conversationTurn.count({ where: { conversationId: CONVERSATION_LIVE } }),
      1,
    );

    // A deadline the pass did not read, or one still ahead of the sampled clock, is not this work.
    const stale = await spend({
      conversationId: CONVERSATION_ONE,
      clientMessageId: MESSAGE_ONE,
      address: ADDRESS_ONE,
      expectedReplayExpiresAt: '2026-03-02T12:00:00.001Z',
    });
    assert.equal(stale.kind, 'not_due');
    clock.now = '2026-03-02T11:59:59.999Z';
    const early = await spend({
      conversationId: CONVERSATION_ONE,
      clientMessageId: MESSAGE_ONE,
      address: ADDRESS_ONE,
      expectedReplayExpiresAt: REPLAY_AT,
    });
    assert.equal(early.kind, 'not_due');

    // A tombstone is a different disposition and is never spent.
    const tombstone = await spend({
      conversationId: CONVERSATION_ONE,
      clientMessageId: NEGATIVE_MESSAGE_ONE,
      address: ADDRESS_ONE,
      expectedReplayExpiresAt: REPLAY_AT,
    });
    assert.equal(tombstone.kind, 'negative_tombstone');

    // A foreign address, an absent message and an absent conversation are answered as absence.
    const foreignAddress = await spend({
      conversationId: CONVERSATION_ONE,
      clientMessageId: MESSAGE_ONE,
      address: ADDRESS_TWO,
      expectedReplayExpiresAt: REPLAY_AT,
    });
    assert.equal(foreignAddress.kind, 'conversation_not_found');
    const missingMessage = await spend({
      conversationId: CONVERSATION_ONE,
      clientMessageId: MESSAGE_THREE,
      address: ADDRESS_ONE,
      expectedReplayExpiresAt: REPLAY_AT,
    });
    assert.equal(missingMessage.kind, 'receipt_not_found');

    // Nothing above wrote: the admitted receipt still holds its payload and still owns the slot.
    const untouched = await harness.prisma.conversationReceipt.findUniqueOrThrow({
      where: {
        conversationId_clientMessageId: {
          conversationId: CONVERSATION_ONE,
          clientMessageId: MESSAGE_ONE,
        },
      },
    });
    assert.equal(untouched.state, 'accepted');
    assert.notEqual(untouched.checkpointId, null);
    assert.notEqual(untouched.witnessDigest, null);
    assert.equal(
      await harness.prisma.conversationTurn.count({ where: { conversationId: CONVERSATION_ONE } }),
      1,
    );
    assert.equal(
      await harness.prisma.guardInboxCheckpoint.count({
        where: { companyId: COMPANY_A, checkpointId: untouched.checkpointId ?? '' },
      }),
      1,
    );
    const tombstoneRow = await harness.prisma.conversationReceipt.findUniqueOrThrow({
      where: {
        conversationId_clientMessageId: {
          conversationId: CONVERSATION_ONE,
          clientMessageId: NEGATIVE_MESSAGE_ONE,
        },
      },
    });
    assert.equal(tombstoneRow.state, 'negative');
  } finally {
    await harness.close();
  }
});

test('the retirement page is the tenant and endpoint’s due, unretired conversations', async () => {
  const { harness } = await harnessAt(RETIRE_AT);
  try {
    await seedPrincipals(harness);
    await seedCompositionConversations(harness);

    // A conversation of the sibling endpoint that is due, and one already retired.
    const siblingConversation = '4f4f4f4f-4f4f-4f4f-8f4f-4f4f4f4f4f4f';
    await seedConversation(harness, {
      companyId: COMPANY_A,
      principalId: OTHER_PRINCIPAL,
      ownerId: OTHER_OWNER,
      conversationId: siblingConversation,
      startKey: 'a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a2a2',
      sessionId: 'conversations-session_8c8c8c8c-8c8c-4c8c-8c8c-8c8c8c8c8c8c',
      address: 'conversations-address_b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1',
      createdAt: CREATED_AT,
      retireAt: RETIRE_AT,
    });
    const retiredConversation = '4a4a4a4a-4a4a-4a4a-8a4a-4a4a4a4a4a4a';
    await seedConversation(harness, {
      companyId: COMPANY_A,
      principalId: PRINCIPAL,
      ownerId: OWNER,
      conversationId: retiredConversation,
      startKey: 'a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a4a4',
      sessionId: 'conversations-session_8e8e8e8e-8e8e-4e8e-8e8e-8e8e8e8e8e8e',
      address: 'conversations-address_b3b3b3b3-b3b3-4b3b-8b3b-b3b3b3b3b3b3',
      createdAt: CREATED_AT,
      retireAt: RETIRE_AT,
    });
    await harness.prisma.conversation.update({
      where: { conversationId: retiredConversation },
      data: { retiredAt: new Date('2026-03-30T00:00:00.000Z') },
    });

    const page = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.readRetirementCandidates({
        companyId: COMPANY_A,
        endpoint: ENDPOINT,
        at: new Date(RETIRE_AT),
        limit: 2,
      }),
    );
    assert.deepEqual(
      page.map((candidate) => candidate.conversationId),
      [CONVERSATION_ONE, CONVERSATION_TWO],
    );
    // The bindings and the dates a pass needs travel with the candidate; a pre-case conversation
    // carries no case and is still a candidate.
    const first = page[0];
    assert.ok(first !== undefined);
    assert.equal(first.address, ADDRESS_ONE);
    assert.equal(first.ownerId, OWNER);
    assert.equal(first.principalId, PRINCIPAL);
    assert.equal(first.companyId, COMPANY_A);
    assert.equal(first.caseId, null);
    assert.equal(first.createdAt.toISOString(), CREATED_AT);
    assert.equal(first.retireAt.toISOString(), RETIRE_AT);

    // The same deadline, so the continuation is the page's own order: conversation id.
    const rest = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.readRetirementCandidates({
        companyId: COMPANY_A,
        endpoint: ENDPOINT,
        at: new Date(RETIRE_AT),
        after: { retireAt: first.retireAt, conversationId: first.conversationId },
        limit: 2,
      }),
    );
    assert.deepEqual(
      rest.map((candidate) => candidate.conversationId),
      [CONVERSATION_TWO, CONVERSATION_THREE],
    );
    // The last due conversation and the end of the page: the cursor reaches the row that admits
    // nothing, and the page after it is empty, so a repeated pass terminates.
    const lastOfRest = rest[rest.length - 1];
    assert.ok(lastOfRest !== undefined);
    const tail = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.readRetirementCandidates({
        companyId: COMPANY_A,
        endpoint: ENDPOINT,
        at: new Date(RETIRE_AT),
        after: { retireAt: lastOfRest.retireAt, conversationId: lastOfRest.conversationId },
        limit: 2,
      }),
    );
    assert.deepEqual(
      tail.map((candidate) => candidate.conversationId),
      [CONVERSATION_EMPTY],
    );
    const lastOfTail = tail[tail.length - 1];
    assert.ok(lastOfTail !== undefined);
    const exhausted = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.readRetirementCandidates({
        companyId: COMPANY_A,
        endpoint: ENDPOINT,
        at: new Date(RETIRE_AT),
        after: { retireAt: lastOfTail.retireAt, conversationId: lastOfTail.conversationId },
      }),
    );
    assert.deepEqual(exhausted, []);

    // Before this fixture's earliest deadline nothing is due at all.
    const notDue = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.readRetirementCandidates({
        companyId: COMPANY_A,
        endpoint: ENDPOINT,
        at: new Date('2026-03-29T23:59:59.999Z'),
        limit: 8,
      }),
    );
    assert.deepEqual(notDue, []);

    // At the deadline every unretired conversation of this composition is a candidate, the one that
    // admitted nothing included, and the already retired one is never returned: the page only names
    // work it can progress. The conversation whose own deadline is still ahead is not due.
    const atDeadline = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.readRetirementCandidates({
        companyId: COMPANY_A,
        endpoint: ENDPOINT,
        at: new Date(RETIRE_AT),
        limit: 8,
      }),
    );
    assert.deepEqual(
      atDeadline.map((candidate) => candidate.conversationId).sort(),
      [CONVERSATION_EMPTY, CONVERSATION_ONE, CONVERSATION_THREE, CONVERSATION_TWO].sort(),
    );
  } finally {
    await harness.close();
  }
});

test('the retirement stamps one column once and leaves everything the conversation carries', async () => {
  const { harness, clock } = await harnessAt(RETIRE_AT);
  try {
    await seedPrincipals(harness);
    await seedCompositionConversations(harness);

    const admission = await seedAdmission(harness, {
      companyId: COMPANY_A,
      principalId: PRINCIPAL,
      admittingKidId: KID,
      conversationId: CONVERSATION_ONE,
      clientMessageId: MESSAGE_ONE,
      messageId: MESSAGE_ID_ONE,
      sessionId: SESSION_ONE,
      acceptedAt: ACCEPTED_AT,
      replayExpiresAt: REPLAY_AT,
      sequences: 1,
    });

    // A conversation with no case and no admitted message is retired like any other.
    const empty = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.retireConversation({
        companyId: COMPANY_A,
        principalId: PRINCIPAL,
        ownerId: OWNER,
        conversationId: CONVERSATION_EMPTY,
        address: ADDRESS_EMPTY,
        expectedRetireAt: new Date(RETIRE_AT),
      }),
    );
    assert.equal(empty.kind, 'retired');
    if (empty.kind !== 'retired') return;
    assert.equal(empty.unspentReceipts, 0);
    assert.equal(empty.conversation.retiredAt?.toISOString(), RETIRE_AT);

    const stamped = await harness.prisma.conversation.findUniqueOrThrow({
      where: { conversationId: CONVERSATION_EMPTY },
    });
    assert.equal(stamped.retiredAt?.toISOString(), RETIRE_AT);
    // Owner, principal, start key and the private identifiers are what the row keeps.
    assert.equal(stamped.ownerId, OWNER);
    assert.equal(stamped.principalId, PRINCIPAL);
    assert.equal(stamped.startKey, START_KEY_EMPTY);
    assert.equal(stamped.sessionId, SESSION_EMPTY);
    assert.equal(stamped.address, ADDRESS_EMPTY);
    assert.equal(stamped.retireAt.toISOString(), RETIRE_AT);
    // The shared subject alias is not conversation payload and stays.
    assert.equal(
      await harness.prisma.conversationSubjectAlias.count({
        where: { companyId: COMPANY_A, ownerId: OWNER },
      }),
      1,
    );

    // A repeated or restarted pass reads the retirement it produced and re-dates nothing.
    clock.now = '2026-04-02T00:00:00.000Z';
    const repeated = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.retireConversation({
        companyId: COMPANY_A,
        principalId: PRINCIPAL,
        ownerId: OWNER,
        conversationId: CONVERSATION_EMPTY,
        address: ADDRESS_EMPTY,
        expectedRetireAt: new Date(RETIRE_AT),
      }),
    );
    assert.equal(repeated.kind, 'already_retired');
    if (repeated.kind !== 'already_retired') return;
    assert.equal(repeated.conversation.retiredAt?.toISOString(), RETIRE_AT);

    // A deadline still ahead of the sampled instant, and a deadline the pass did not read, are
    // both not this pass's work.
    const notDue = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.retireConversation({
        companyId: COMPANY_A,
        principalId: PRINCIPAL,
        ownerId: OWNER,
        conversationId: CONVERSATION_LIVE,
        address: ADDRESS_LIVE,
        expectedRetireAt: new Date(LATER_RETIRE_AT),
      }),
    );
    assert.equal(notDue.kind, 'not_due');
    const stale = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.retireConversation({
        companyId: COMPANY_A,
        principalId: PRINCIPAL,
        ownerId: OWNER,
        conversationId: CONVERSATION_TWO,
        address: ADDRESS_TWO,
        expectedRetireAt: new Date('2026-04-01T00:00:00.000Z'),
      }),
    );
    assert.equal(stale.kind, 'not_due');
    assert.equal(
      await harness.prisma.conversation.count({
        where: { conversationId: CONVERSATION_LIVE, retiredAt: null },
      }),
      1,
    );

    // A conversation that still holds an admitted receipt is retired, and the count says so; the
    // receipt, its decision and its checkpoint are not this transition's to remove.
    const withWork = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.retireConversation({
        companyId: COMPANY_A,
        principalId: PRINCIPAL,
        ownerId: OWNER,
        conversationId: CONVERSATION_ONE,
        address: ADDRESS_ONE,
        expectedRetireAt: new Date(RETIRE_AT),
      }),
    );
    assert.equal(withWork.kind, 'retired');
    if (withWork.kind !== 'retired') return;
    assert.equal(withWork.unspentReceipts, 1);

    const receipt = await harness.prisma.conversationReceipt.findUniqueOrThrow({
      where: {
        conversationId_clientMessageId: {
          conversationId: CONVERSATION_ONE,
          clientMessageId: MESSAGE_ONE,
        },
      },
    });
    assert.equal(receipt.state, 'accepted');
    assert.equal(receipt.checkpointId, admission.checkpointId);
    assert.equal(
      await harness.prisma.guardInboxCheckpoint.count({
        where: { companyId: COMPANY_A, checkpointId: admission.checkpointId },
      }),
      1,
    );
    assert.equal(
      await harness.prisma.guardDecisionRecord.count({
        where: { companyId: COMPANY_A, decisionId: admission.decisionId },
      }),
      1,
    );

    // Retired conversations are no longer candidates, and the live one still is when its deadline
    // arrives: the page has made forward progress over the two conversations this test left due.
    clock.now = LATER_RETIRE_AT;
    const page = await harness.store.transaction(COMPANY_A, (scope) =>
      scope.intake.readRetirementCandidates({
        companyId: COMPANY_A,
        endpoint: ENDPOINT,
        at: new Date(LATER_RETIRE_AT),
      }),
    );
    assert.deepEqual(
      page.map((candidate) => candidate.conversationId),
      [CONVERSATION_TWO, CONVERSATION_THREE, CONVERSATION_LIVE],
    );
  } finally {
    await harness.close();
  }
});
