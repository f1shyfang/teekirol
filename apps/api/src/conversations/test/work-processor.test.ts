import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  ConciergeStore,
  ConciergeTransactionScope,
  ConversationWorkCandidate,
  IntakeConversation,
  IntakeKid,
  IntakePrincipal,
  IntakeReceipt,
} from '@teekirol/db';
import { webChatMessageId } from '@teekirol/integrations';

import type { ConversationCaseBindService, LockedReceiptContext } from '../case-bind-service.js';
import type { ConversationIssuanceService, IssuancePreparation } from '../issuance-service.js';
import { ConversationWorkProcessor } from '../work-processor.js';
import { COMPANY_A, ENDPOINT, KID_A, PRINCIPAL_A } from './support.js';

/**
 * The durable work processor's two short transactions, on fakes that model only what it reaches.
 *
 * The processor's contract in this phase is an ordering, and an ordering is what these tests assert:
 * one session lock around two committed stages, the checked admission durable before any preparation
 * is attempted, `awaiting_verification` answered only from a durable intent, and the deadline handed
 * to the preparation bounded by the locked admission and conversation. Nothing here touches a
 * database: the fakes hold the same values a locked read would return and record the calls the
 * processor made.
 */

const NOW = new Date('2030-01-01T00:00:00.000Z');
const OWNER_ID = '99999999-9999-4999-8999-999999999999';
const CONVERSATION_ID = '33333333-3333-4333-8333-333333333333';
const CLIENT_MESSAGE_ID = '44444444-4444-4444-8444-444444444444';
const CHECKPOINT_ID = '55555555-5555-4555-8555-555555555555';
const DECISION_ID = '66666666-6666-4666-8666-666666666666';
const CASE_ID = '77777777-7777-4777-8777-777777777777';
const ADDRESS = 'web-chat-fixture-address-0001';
const SESSION_ID = 'session-fixture-0001';
const TEXT = 'Synthetic work message: I would like to move my appointment.';
const RETIRE_AT = new Date('2030-01-31T00:00:00.000Z');
const REPLAY_EXPIRES_AT = new Date('2030-01-01T00:05:00.000Z');
const MESSAGE_ID = webChatMessageId({
  companyId: COMPANY_A,
  address: ADDRESS,
  clientMessageId: CLIENT_MESSAGE_ID,
});

/** One stored conversation this pass can act on; the bind fake sets `caseId` as the seam would. */
interface MutableConversation extends Omit<IntakeConversation, 'caseId'> {
  caseId: string | null;
}

function principal(overrides: Partial<IntakePrincipal> = {}): IntakePrincipal {
  return {
    companyId: COMPANY_A,
    principalId: PRINCIPAL_A,
    endpoint: ENDPOINT,
    scopeCeiling: ['conversations_start', 'conversations_send', 'conversations_read'],
    retiredAt: null,
    ...overrides,
  };
}

function kid(overrides: Partial<IntakeKid> = {}): IntakeKid {
  return {
    kidId: KID_A,
    companyId: COMPANY_A,
    principalId: PRINCIPAL_A,
    endpoint: ENDPOINT,
    scopes: ['conversations_start', 'conversations_send', 'conversations_read'],
    expiresAt: null,
    revokedAt: null,
    ...overrides,
  };
}

function conversation(overrides: Partial<MutableConversation> = {}): MutableConversation {
  return {
    conversationId: CONVERSATION_ID,
    companyId: COMPANY_A,
    principalId: PRINCIPAL_A,
    ownerId: OWNER_ID,
    sessionId: SESSION_ID,
    address: ADDRESS,
    caseId: null,
    admissionCounter: 1n,
    createdAt: NOW,
    retireAt: RETIRE_AT,
    retiredAt: null,
    ...overrides,
  };
}

function receipt(overrides: Partial<IntakeReceipt> = {}): IntakeReceipt {
  return {
    conversationId: CONVERSATION_ID,
    clientMessageId: CLIENT_MESSAGE_ID,
    companyId: COMPANY_A,
    principalId: PRINCIPAL_A,
    messageId: MESSAGE_ID,
    inboundRef: null,
    acceptedAt: NOW,
    admissionOrdinal: 1n,
    admittingKidId: KID_A,
    eligibleKidId: null,
    witnessDigest: null,
    witnessKeyVersion: null,
    witnessExpiresAt: null,
    checkpointId: CHECKPOINT_ID,
    decisionId: DECISION_ID,
    state: 'accepted',
    replayExpiresAt: REPLAY_EXPIRES_AT,
    disposedAt: null,
    ...overrides,
  };
}

const CANDIDATE: ConversationWorkCandidate = {
  conversationId: CONVERSATION_ID,
  companyId: COMPANY_A,
  principalId: PRINCIPAL_A,
  ownerId: OWNER_ID,
  address: ADDRESS,
  clientMessageId: CLIENT_MESSAGE_ID,
  admittingKidId: KID_A,
  eligibleKidId: null,
};

/** What one preparation was asked for, so the bounded deadline can be asserted. */
interface PreparationCall {
  readonly caseId: string;
  readonly expiresBy: Date;
}

/**
 * The store, the advisory lock and the two seams, as one fake.
 *
 * `calls` is the whole ordering evidence: `lock` opens once, `scan` is the bounded page, and `stage`
 * records each short transaction the processor opened under the lock. The guard checkpoint status and
 * the issuance answer are settable, so one test can pause a preparation and a later tick can resume it.
 */
class FakeWorkStore {
  readonly calls: string[] = [];
  readonly locks: { readonly companyId: string; readonly address: string }[] = [];
  readonly issuances: PreparationCall[] = [];
  readonly binds: LockedReceiptContext[] = [];
  readonly materialized: string[] = [];
  /** Every conversation row this fake holds, by conversation id. */
  readonly conversations = new Map<string, MutableConversation>();
  /** The stored message rows, keyed by message id. */
  readonly messages = new Map<string, Record<string, unknown>>();
  /** Completed checkpoints pause the turn before anything is written. */
  checkpointStatus: 'pending' | 'completed' = 'pending';
  /** The durable intent of this (C, M), if an earlier pass committed one. */
  prepared: { caseId: string; expiresAt: Date } | null = null;
  /** What the next preparation answers, or null for a plain prepared intent. */
  issuanceRefusal: IssuancePreparation | null = null;
  /** The bounded deadline the last preparation was handed. */
  lastExpiresBy: Date | null = null;
  /** Run after the checked bind answers, so a test can let the clock move inside one transaction. */
  afterBind: (() => void) | null = null;

  seedAdmitted(): void {
    this.conversations.set(CONVERSATION_ID, conversation());
  }

  /** The same admission after an earlier pass committed its case and link. */
  seedBound(): void {
    this.conversations.set(CONVERSATION_ID, conversation({ caseId: CASE_ID }));
  }

  /** The page the scan names: one candidate while its receipt is still work. */
  private page(): ConversationWorkCandidate[] {
    return this.conversations.get(CONVERSATION_ID) === undefined ? [] : [CANDIDATE];
  }

  async transaction<T>(
    _companyId: string,
    work: (scope: ConciergeTransactionScope) => Promise<T>,
  ): Promise<T> {
    return work(this.scope());
  }

  private scope(): ConciergeTransactionScope {
    const store = this;
    const tx = {
      intake: {
        async readWorkCandidates() {
          store.calls.push('scan');
          return store.page();
        },
        async lockWorkBinding() {
          store.calls.push('lock');
          const stored = store.conversations.get(CONVERSATION_ID);
          if (stored === undefined) return { kind: 'conversation_not_found' } as const;
          return {
            kind: 'locked',
            principal: principal(),
            kid: kid(),
            conversation: stored,
            receipt: receipt(),
            turn: { conversationId: CONVERSATION_ID, clientMessageId: CLIENT_MESSAGE_ID, reservedAt: NOW },
          } as const;
        },
      },
      guard: {
        inbox: {
          async find() {
            store.calls.push('checkpoint');
            return {
              checkpointId: CHECKPOINT_ID,
              companyId: COMPANY_A,
              logicalRequestId: 'logical-request-fixture-0001',
              channel: 'web_chat' as const,
              deliveryRef: `web_chat:${store.calls.length}`,
              messageId: MESSAGE_ID,
              settingsRevision: 1,
              decisionId: DECISION_ID,
              fields: { text: TEXT },
              bindingDigest: 'digest-fixture-0001',
              createdAt: NOW.toISOString(),
              status: store.checkpointStatus,
            };
          },
        },
      },
      messages: {
        async findById(_companyId: string, messageId: string) {
          return store.messages.get(messageId) ?? null;
        },
        async recordInbound(input: { readonly messageId: string }) {
          store.calls.push('inbound');
          store.materialized.push(input.messageId);
          store.messages.set(input.messageId, {
            messageId: input.messageId,
            delivery: {
              channel: 'web_chat',
              deliveryId: CLIENT_MESSAGE_ID,
              receivedAt: NOW.toISOString(),
              provider: 'web-chat',
              authenticated: true,
              attempts: 1,
            },
            from: { channel: 'web_chat', address: ADDRESS },
            contentType: 'text',
            text: TEXT,
            consent: { status: 'not_requested' },
          });
          return { messageId: input.messageId };
        },
      },
    };
    return tx as unknown as ConciergeTransactionScope;
  }

  caseBind(): ConversationCaseBindService {
    const store = this;
    return {
      async bindInTransaction(_tx: unknown, context: LockedReceiptContext) {
        store.calls.push(`bind:${context.conversationId}`);
        store.binds.push(context);
        const stored = store.conversations.get(context.conversationId);
        if (stored === undefined) return { kind: 'refused', reason: 'conversation_not_found' } as const;
        const caseId = stored.caseId ?? CASE_ID;
        stored.caseId = caseId;
        store.afterBind?.();
        return { kind: 'bound', caseId, replayed: caseId !== CASE_ID };
      },
    } as unknown as ConversationCaseBindService;
  }

  issuance(): ConversationIssuanceService {
    const store = this;
    return {
      async prepareInTransaction(_tx: unknown, turn: { caseId: string; expiresBy: Date }) {
        store.calls.push('prepare');
        store.lastExpiresBy = turn.expiresBy;
        store.issuances.push({ caseId: turn.caseId, expiresBy: turn.expiresBy });
        if (store.issuanceRefusal !== null) return store.issuanceRefusal;
        if (store.prepared !== null) {
          return {
            kind: 'already_prepared',
            prepared: preparedView(store.prepared.caseId, store.prepared.expiresAt),
          } as const;
        }
        store.prepared = { caseId: turn.caseId, expiresAt: turn.expiresBy };
        return { kind: 'prepared', prepared: preparedView(turn.caseId, turn.expiresBy) } as const;
      },
    } as unknown as ConversationIssuanceService;
  }

  processor(clock: Date | (() => Date) = NOW): ConversationWorkProcessor {
    const store = this;
    return new ConversationWorkProcessor({
      store: this as unknown as ConciergeStore,
      caseBind: this.caseBind(),
      issuance: this.issuance(),
      withChatSession: async (companyId, address, work) => {
        store.locks.push({ companyId, address });
        store.calls.push('lock-enter');
        try {
          return await work();
        } finally {
          store.calls.push('lock-exit');
        }
      },
      companyId: COMPANY_A,
      endpoint: ENDPOINT,
      drainPasses: 1,
      now: typeof clock === 'function' ? clock : () => clock,
    });
  }
}

function preparedView(caseId: string, expiresAt: Date) {
  return {
    intentId: '88888888-8888-4888-8888-888888888888',
    conversationId: CONVERSATION_ID,
    caseId,
    verificationId: '99999999-9999-4999-8999-999999999998',
    state: 'prepared' as const,
    attemptLimit: 2,
    startedAt: NOW,
    expiresAt,
  };
}

test('one lock wraps two committed stages, and the preparation is handed a bounded deadline', async () => {
  const store = new FakeWorkStore();
  store.seedAdmitted();

  const summary = await store.processor().tick();

  assert.equal(summary?.prepared, 1);
  assert.equal(summary?.outcomes.length, 1);
  assert.equal(store.locks.length, 1);
  assert.deepEqual(store.locks[0], { companyId: COMPANY_A, address: ADDRESS });
  // The page is read before the lock, the two stages inside it, each opened as its own transaction.
  assert.deepEqual(store.calls, [
    'scan',
    'lock-enter',
    'lock',
    'checkpoint',
    'inbound',
    `bind:${CONVERSATION_ID}`,
    'lock',
    `bind:${CONVERSATION_ID}`,
    'prepare',
    'lock-exit',
  ]);
  // The deadline is the earlier of the locked receipt's replay window and the conversation's
  // retirement, so the intent cannot outlive the authority it was prepared under.
  assert.equal(store.lastExpiresBy?.toISOString(), REPLAY_EXPIRES_AT.toISOString());
  assert.equal(store.issuances[0]?.caseId, CASE_ID);
  assert.equal(store.prepared?.caseId, CASE_ID);
});

test('the first transaction re-judges the locked authority at a fresh instant before it commits', async () => {
  // The bind is work of its own: by the time it answers, the authority read when the binding was
  // locked may have ended. The second transaction cannot undo an admission that already committed
  // past its own grant, retention or replay window, so the first one asks again and rolls back whole.
  const ended: readonly (readonly [Date, 'receipt_not_live' | 'conversation_not_live'])[] = [
    [REPLAY_EXPIRES_AT, 'receipt_not_live'],
    [RETIRE_AT, 'conversation_not_live'],
  ];

  for (const [at, reason] of ended) {
    const store = new FakeWorkStore();
    store.seedAdmitted();
    let clock = NOW;
    store.afterBind = () => {
      clock = at;
    };

    const summary = await store.processor(() => clock).tick();

    assert.deepEqual(
      summary?.outcomes,
      [{ kind: 'paused', conversationId: CONVERSATION_ID, reason }],
      `the authority that ended at the bind pauses the turn (${reason})`,
    );
    assert.equal(summary?.prepared, 0);
    // Nothing of the first transaction stands and the preparation is never attempted.
    assert.equal(store.calls.includes('prepare'), false);
    assert.equal(store.issuances.length, 0);
    assert.equal(store.prepared, null);
  }
});

test('the checked admission commits even when no trusted issuance configuration is available', async () => {
  const store = new FakeWorkStore();
  store.seedAdmitted();
  store.issuanceRefusal = { kind: 'refused', reason: 'settings_unavailable' };

  const first = await store.processor().tick();

  // Nothing is projected as awaiting verification: the only durable fact is the committed admission.
  assert.deepEqual(first?.outcomes, [
    { kind: 'paused', conversationId: CONVERSATION_ID, reason: 'settings_unavailable' },
  ]);
  assert.equal(first?.prepared, 0);
  assert.equal(store.materialized.length, 1);
  assert.equal(store.conversations.get(CONVERSATION_ID)?.caseId, CASE_ID);
  assert.equal(store.prepared === null, true, 'no intent was committed');

  // The next pass resumes the committed case instead of re-creating it, and prepares from there.
  store.issuanceRefusal = null;
  const second = await store.processor().tick();

  assert.deepEqual(second?.outcomes, [
    { kind: 'awaiting_verification', conversationId: CONVERSATION_ID, caseId: CASE_ID, replayed: false },
  ]);
  assert.equal(second?.prepared, 1);
  assert.equal(store.materialized.length, 1, 'the inbound is not written twice');
  // Two stages per tick, both proving the case through the checked seam: nothing is created twice.
  assert.equal(store.binds.length, 4);
  assert.equal(store.prepared?.caseId, CASE_ID);
});

test('a completed checkpoint pauses the turn before the case is written', async () => {
  const store = new FakeWorkStore();
  store.seedAdmitted();
  store.checkpointStatus = 'completed';

  const summary = await store.processor().tick();

  assert.deepEqual(summary?.outcomes, [
    { kind: 'paused', conversationId: CONVERSATION_ID, reason: 'checkpoint_not_pending' },
  ]);
  assert.equal(store.materialized.length, 0);
  assert.equal(store.binds.length, 0);
  assert.equal(store.conversations.get(CONVERSATION_ID)?.caseId, null);
  assert.equal(store.calls.includes('prepare'), false);
});

test('an earlier prepared intent is projected only while its own deadline is still open', async () => {
  const store = new FakeWorkStore();
  store.seedAdmitted();
  store.seedBound();
  store.prepared = { caseId: CASE_ID, expiresAt: new Date('2030-01-01T00:05:00.000Z') };

  const replayed = await store.processor().tick();
  assert.deepEqual(replayed?.outcomes, [
    { kind: 'awaiting_verification', conversationId: CONVERSATION_ID, caseId: CASE_ID, replayed: true },
  ]);
  assert.equal(replayed?.replayed, 1);
  assert.equal(replayed?.prepared, 0);

  // The stored identities stand, and once their deadline has passed the turn is not projected.
  store.prepared = { caseId: CASE_ID, expiresAt: NOW };
  const expired = await store.processor(NOW).tick();
  assert.deepEqual(expired?.outcomes, [
    { kind: 'paused', conversationId: CONVERSATION_ID, reason: 'preparation_expired' },
  ]);
  assert.equal(expired?.prepared, 0);
});

test('a receipt whose replay window has closed pauses the turn before the case is written', async () => {
  const store = new FakeWorkStore();
  store.seedAdmitted();
  const later = new Date(REPLAY_EXPIRES_AT.getTime() + 1000);

  const summary = await store.processor(later).tick();

  assert.deepEqual(summary?.outcomes, [
    { kind: 'paused', conversationId: CONVERSATION_ID, reason: 'receipt_not_live' },
  ]);
  assert.equal(store.materialized.length, 0);
  assert.equal(store.binds.length, 0);
});
