import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  ConciergeStore,
  ConciergeTransactionScope,
  IntakeConversation,
  IntakeReceipt,
  IssuanceIntent,
  ReplayRetentionCandidate,
  RetirementCandidate,
} from '@teekirol/db';

import { ConversationRetentionService, retentionWithheldEventId } from '../retention-service.js';
import type { ConversationSessionLock } from '../ports.js';

/**
 * The ordinary maintenance pass over the two Conversations retention deadlines.
 *
 * Everything here is a faithful in-memory model of the rows the pass reads and writes, on a fixed
 * synthetic clock: the two non-locking candidate pages, the store's exact disposal and retirement,
 * the proof store's outstanding-work probe, the shared terminal withholding and the guard audit. The
 * four states the pass has to handle are the four the plan names — a pre-case admission, a held
 * challenge, an already published turn and a conversation at its retirement deadline — and each is
 * checked on what *changed*, not on what was claimed:
 *
 * - the page is read with no row lock and the session lock is taken outside every transaction, so a
 *   pass that waits for a conversation never holds one;
 * - the disposal releases the slot, spends the receipt, clears its witness and checkpoint pointer and
 *   deletes exactly that admission's own checkpoint and covered fingerprint, leaving the identity,
 *   the decision, the disposition and every other row as they stand;
 * - the held challenge is ended through the same terminal withholding a settled submission uses, at
 *   its exact stage and generation, with one opaque audit event and no provider contact;
 * - work the app still owes its history defers the whole disposal, writing nothing;
 * - the retirement stamps one column once and writes nothing on a replay;
 * - and the report is counts only.
 */

const COMPANY = '11111111-1111-4111-8111-111111111111';
const PRINCIPAL = '22222222-2222-4222-8222-222222222222';
const OWNER = '33333333-3333-4333-8333-333333333333';
const CONVERSATION = '44444444-4444-4444-8444-444444444444';
const OTHER_CONVERSATION = '55555555-5555-4555-8555-555555555555';
const CLIENT_MESSAGE = '66666666-6666-4666-8666-666666666666';
const OTHER_CLIENT_MESSAGE = '77777777-7777-4777-8777-777777777777';
const LATER_CLIENT_MESSAGE = 'abababab-1111-4111-8111-111111111111';
const MESSAGE = '88888888-8888-4888-8888-888888888888';
const CHECKPOINT = '99999999-9999-4999-8999-999999999999';
const OTHER_CHECKPOINT = 'aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa';
const LATER_CHECKPOINT = 'abababab-2222-4222-8222-222222222222';
const DECISION = 'bbbbbbbb-0000-4000-8000-bbbbbbbbbbbb';
const OTHER_DECISION = 'cccccccc-0000-4000-8000-cccccccccccc';
const LATER_DECISION = 'cdcdcdcd-3333-4333-8333-333333333333';
const CASE = 'dddddddd-0000-4000-8000-dddddddddddd';
const INTENT = 'eeeeeeee-0000-4000-8000-eeeeeeeeeeee';
const VERIFICATION = 'ffffffff-0000-4000-8000-ffffffffffff';
const CHALLENGE_ALIAS = '12121212-0000-4000-8000-121212121212';
const ADDRESS = 'conversations-address_0000-4000-8000-000000000001';
const OTHER_ADDRESS = 'conversations-address_0000-4000-8000-000000000002';
const ENDPOINT = 'conversations-fixture';
const WITNESS = 'ab'.repeat(32);

const ACCEPTED_AT = new Date('2030-01-01T00:00:00.000Z');
const DAY = 24 * 60 * 60 * 1000;
/** The admission's own 24-hour recovery deadline: the instant this pass becomes due. */
const REPLAY_AT = new Date(ACCEPTED_AT.getTime() + DAY);
const RETIRE_AT = new Date(ACCEPTED_AT.getTime() + 30 * DAY);
/** A challenge window that is still open at the receipt's deadline: its own proof window is later. */
const CHALLENGE_AT = new Date(ACCEPTED_AT.getTime() + 2 * DAY);

// ------------------------------------------------------------------------------- the world

/** One stored receipt, as this model keeps it; every field is the one the store writes. */
interface ReceiptRow {
  conversationId: string;
  clientMessageId: string;
  companyId: string;
  principalId: string;
  messageId: string | null;
  inboundRef: string | null;
  acceptedAt: Date | null;
  admissionOrdinal: bigint | null;
  admittingKidId: string | null;
  eligibleKidId: string | null;
  witnessDigest: string | null;
  witnessKeyVersion: string | null;
  witnessExpiresAt: Date | null;
  checkpointId: string | null;
  decisionId: string | null;
  state: 'accepted' | 'spent' | 'negative';
  replayExpiresAt: Date | null;
  disposedAt: Date | null;
}

/** One stored conversation. */
interface ConversationRow {
  conversationId: string;
  principalId: string;
  ownerId: string;
  address: string;
  caseId: string | null;
  createdAt: Date;
  retireAt: Date;
  retiredAt: Date | null;
}

/** One stored issuance intent, narrowed to the facts the withholding reads and moves. */
interface IntentRow {
  intentId: string;
  companyId: string;
  conversationId: string;
  clientMessageId: string;
  caseId: string;
  verificationId: string;
  state: 'prepared' | 'contacting' | 'active' | 'expired' | 'unavailable';
  generation: number;
  expiresAt: Date;
}

/**
 * One held continuation, as this model keeps it: the exact `(C, M, H)` it belongs to, its state and
 * the two instants of its own transitions.
 */
interface ContinuationRow {
  conversationId: string;
  clientMessageId: string;
  challengeAlias: string;
  state: 'queued' | 'completed' | 'retired';
  queuedAt: Date;
  retiredAt: Date | null;
}

interface World {
  at: Date;
  conversations: ConversationRow[];
  receipts: ReceiptRow[];
  /** The conversation's sole occupied turn, as `(conversation, message)`. */
  turns: { conversationId: string; clientMessageId: string }[];
  intents: IntentRow[];
  /** The `heldVerificationId` of the exact inbound delivery, while a challenge holds the turn. */
  held: Set<string>;
  records: Map<string, 'pending' | 'succeeded' | 'expired' | 'abandoned'>;
  /** A counted slot the provider may still answer, by message id. */
  pendingSlots: Set<string>;
  /** An outstanding matched completion, by message id. */
  completions: Set<string>;
  /** A verified completion the app has already recorded: history, not outstanding work. */
  verifiedCompletions: Set<string>;
  /** The queued continuations of this company, by their exact `(C, M, H)`. */
  continuations: ContinuationRow[];
  checkpoints: string[];
  /** `(decisionId, stage)` pairs the guard's replay fingerprints were written under. */
  fingerprints: string[];
  audits: { eventId: string; kind: string; details: { terminal?: string } }[];
  log: string[];
  openTransactions: number;
  sessionDepth: number;
  scans: {
    replay: Date[];
    retirement: Date[];
    cursors: (string | null)[];
    /** The first row of each replay page this model handed back, for a walk's own order. */
    rows: (string | null)[];
  };
}

function world(overrides: Partial<World> = {}): World {
  return {
    at: REPLAY_AT,
    conversations: [],
    receipts: [],
    turns: [],
    intents: [],
    held: new Set<string>(),
    records: new Map<string, 'pending' | 'succeeded' | 'expired' | 'abandoned'>(),
    pendingSlots: new Set<string>(),
    completions: new Set<string>(),
    verifiedCompletions: new Set<string>(),
    continuations: [],
    checkpoints: [],
    fingerprints: [],
    audits: [],
    log: [],
    openTransactions: 0,
    sessionDepth: 0,
    scans: { replay: [], retirement: [], cursors: [], rows: [] },
    ...overrides,
  } as World;
}

/** The one conversation of an ordinary admitted turn, created at `createdAt`. */
function conversation(options: {
  readonly conversationId?: string;
  readonly address?: string;
  readonly createdAt?: Date;
  readonly retireAt?: Date;
  readonly caseId?: string | null;
  readonly retiredAt?: Date | null;
} = {}): ConversationRow {
  return {
    conversationId: options.conversationId ?? CONVERSATION,
    principalId: PRINCIPAL,
    ownerId: OWNER,
    address: options.address ?? ADDRESS,
    caseId: options.caseId === undefined ? null : options.caseId,
    createdAt: options.createdAt ?? ACCEPTED_AT,
    retireAt: options.retireAt ?? RETIRE_AT,
    retiredAt: options.retiredAt ?? null,
  };
}

/** The one accepted admission of a message id, with its own recovery deadline. */
function receipt(options: {
  readonly clientMessageId?: string;
  readonly checkpointId?: string;
  readonly decisionId?: string;
  readonly acceptedAt?: Date;
  readonly replayExpiresAt?: Date;
  readonly state?: 'accepted' | 'spent' | 'negative';
  readonly witnesses?: boolean;
} = {}): ReceiptRow {
  const acceptedAt = options.acceptedAt ?? ACCEPTED_AT;
  const witnessed = options.witnesses !== false;
  return {
    conversationId: CONVERSATION,
    clientMessageId: options.clientMessageId ?? CLIENT_MESSAGE,
    companyId: COMPANY,
    principalId: PRINCIPAL,
    messageId: MESSAGE,
    inboundRef: 'delivery:fixture-0001',
    acceptedAt,
    admissionOrdinal: 1n,
    admittingKidId: 'abababab-0000-4000-8000-abababababab',
    eligibleKidId: 'abababab-0000-4000-8000-abababababab',
    witnessDigest: witnessed ? WITNESS : null,
    witnessKeyVersion: witnessed ? 'guard-v1' : null,
    witnessExpiresAt: witnessed ? new Date(acceptedAt.getTime() + DAY) : null,
    checkpointId: options.checkpointId === undefined ? CHECKPOINT : options.checkpointId,
    decisionId: options.decisionId === undefined ? DECISION : options.decisionId,
    state: options.state ?? 'accepted',
    replayExpiresAt: options.replayExpiresAt ?? new Date(acceptedAt.getTime() + DAY),
    disposedAt: null,
  };
}

function intentRow(options: {
  readonly state?: IntentRow['state'];
  readonly expiresAt?: Date;
  readonly generation?: number;
} = {}): IntentRow {
  return {
    intentId: INTENT,
    companyId: COMPANY,
    conversationId: CONVERSATION,
    clientMessageId: CLIENT_MESSAGE,
    caseId: CASE,
    verificationId: VERIFICATION,
    state: options.state ?? 'active',
    generation: options.generation ?? 1,
    expiresAt: options.expiresAt ?? CHALLENGE_AT,
  };
}

// ------------------------------------------------------------------------ the model's rows

function copyReceipt(row: ReceiptRow): IntakeReceipt {
  return { ...row };
}

function copyConversation(row: ConversationRow): IntakeConversation {
  return {
    conversationId: row.conversationId,
    companyId: COMPANY,
    principalId: row.principalId,
    ownerId: row.ownerId,
    sessionId: 'conversations-session_0000-4000-8000-000000000001',
    address: row.address,
    caseId: row.caseId,
    admissionCounter: 1n,
    createdAt: row.createdAt,
    retireAt: row.retireAt,
    retiredAt: row.retiredAt,
  };
}

function copyIntent(row: IntentRow): IssuanceIntent {
  return {
    intentId: row.intentId,
    companyId: row.companyId,
    principalId: PRINCIPAL,
    conversationId: row.conversationId,
    clientMessageId: row.clientMessageId,
    caseId: row.caseId,
    verificationId: row.verificationId,
    challengeAlias: CHALLENGE_ALIAS,
    issueKey: '13131313-0000-4000-8000-131313131313',
    settingsRevision: 1,
    attemptLimit: 3,
    resourceType: 'booking',
    resourceId: '14141414-0000-4000-8000-141414141414',
    action: 'booking.update',
    subjectActorId: '15151515-0000-4000-8000-151515151515',
    contactRef: 'contact-ref-fixture',
    contactKeyVersion: 'guard-v1',
    connectorId: 'fixture-verification',
    state: row.state,
    generation: row.generation,
    contactingAt: null,
    activatedAt: row.state === 'active' ? ACCEPTED_AT : null,
    terminalAt: null,
    promptedAt: row.state === 'active' ? ACCEPTED_AT : null,
    startedAt: ACCEPTED_AT,
    expiresAt: row.expiresAt,
    preparedAt: ACCEPTED_AT,
  } as unknown as IssuanceIntent;
}

// ---------------------------------------------------------------------------- the scope

/**
 * The transaction-scope fakes, in the order the pass calls them.
 *
 * Every write here reproduces the predicate the real repository applies, so a scenario that a real
 * store would refuse is refused here too instead of being papered over by the model.
 */
function transactionScope(state: World): ConciergeTransactionScope {
  const conversationOf = (conversationId: string, ownerId: string, address: string) =>
    state.conversations.find(
      (row) =>
        row.conversationId === conversationId &&
        row.principalId === PRINCIPAL &&
        row.ownerId === ownerId &&
        row.address === address,
    ) ?? null;

  /**
   * The conversation of one receipt, as the page and the spend join it.
   *
   * Its retirement deadline is the second of the two deadlines that close one admission, so it is
   * read with the receipt everywhere the earlier one decides.
   */
  const conversationOfReceipt = (row: ReceiptRow): ConversationRow | null =>
    state.conversations.find((entry) => entry.conversationId === row.conversationId) ?? null;

  const receiptOf = (conversationId: string, clientMessageId: string) =>
    state.receipts.find(
      (row) =>
        row.conversationId === conversationId &&
        row.clientMessageId === clientMessageId &&
        row.principalId === PRINCIPAL,
    ) ?? null;

  const scope = {
    intake: {
      async readReplayRetentionCandidates(input: {
        at: Date;
        after?: { replayExpiresAt: Date; conversationId: string; clientMessageId: string };
        limit?: number;
      }): Promise<ReplayRetentionCandidate[]> {
        state.openTransactions === 0 && state.log.push('scan:replay');
        state.scans.replay.push(input.at);
        state.scans.cursors.push(input.after === undefined ? null : input.after.clientMessageId);
        const matched = state.receipts
          .filter((row) => {
            if (row.state !== 'accepted' || row.replayExpiresAt === null) return false;
            if (row.messageId === null || row.checkpointId === null) return false;
            if (row.decisionId === null || row.acceptedAt === null) return false;
            // The earlier of the receipt's own recovery deadline and its conversation's retirement
            // deadline: a conversation that retires within 24 hours of a recent admission makes that
            // admission due at the retirement, and a conversation an earlier pass retired keeps its
            // unsettled admission readable until it is disposed of.
            const conversation = conversationOfReceipt(row);
            if (conversation === null) return false;
            return (
              row.replayExpiresAt.getTime() <= input.at.getTime() ||
              conversation.retireAt.getTime() <= input.at.getTime()
            );
          })
          .filter((row) => {
            if (input.after === undefined) return true;
            return (
              row.replayExpiresAt !== null &&
              row.replayExpiresAt.getTime() >= input.after.replayExpiresAt.getTime() &&
              row.clientMessageId > input.after.clientMessageId
            );
          })
          .sort((left, right) => left.clientMessageId.localeCompare(right.clientMessageId))
          .map((row) => {
            const owner = state.conversations.find(
              (entry) => entry.conversationId === row.conversationId,
            ) as ConversationRow;
            return {
              companyId: COMPANY,
              principalId: PRINCIPAL,
              ownerId: owner.ownerId,
              conversationId: row.conversationId,
              address: owner.address,
              clientMessageId: row.clientMessageId,
              messageId: row.messageId as string,
              checkpointId: row.checkpointId as string,
              decisionId: row.decisionId as string,
              acceptedAt: row.acceptedAt as Date,
              replayExpiresAt: row.replayExpiresAt as Date,
            };
          });
        // The page is bounded exactly as the repository's own `LIMIT` bounds it, and its first row is
        // recorded so a scenario can name the order a walk visited its rows in.
        const page = input.limit === undefined ? matched : matched.slice(0, input.limit);
        state.scans.rows.push(page[0]?.clientMessageId ?? null);
        return page;
      },
      async readRetirementCandidates(input: {
        at: Date;
        after?: { retireAt: Date; conversationId: string };
      }): Promise<RetirementCandidate[]> {
        state.log.push('scan:retirement');
        state.scans.retirement.push(input.at);
        return state.conversations
          .filter((row) => row.retiredAt === null && row.retireAt.getTime() <= input.at.getTime())
          .filter((row) => {
            if (input.after === undefined) return true;
            return (
              row.retireAt.getTime() >= input.after.retireAt.getTime() &&
              row.conversationId > input.after.conversationId
            );
          })
          .sort((left, right) => left.conversationId.localeCompare(right.conversationId))
          .map((row) => ({
            companyId: COMPANY,
            principalId: row.principalId,
            ownerId: row.ownerId,
            conversationId: row.conversationId,
            address: row.address,
            caseId: row.caseId,
            createdAt: row.createdAt,
            retireAt: row.retireAt,
          }));
      },
      async lockCaseConversation(input: {
        ownerId: string;
        conversationId: string;
        address: string;
      }): Promise<IntakeConversation | null> {
        state.log.push('lock:conversation');
        const found = conversationOf(input.conversationId, input.ownerId, input.address);
        return found === null ? null : copyConversation(found);
      },
      async readReceipt(input: {
        conversationId: string;
        clientMessageId: string;
      }): Promise<IntakeReceipt | null> {
        state.log.push('read:receipt');
        const found = receiptOf(input.conversationId, input.clientMessageId);
        return found === null ? null : copyReceipt(found);
      },
      async spendExpiredAdmission(input: {
        ownerId: string;
        conversationId: string;
        address: string;
        clientMessageId: string;
        expectedReplayExpiresAt: Date;
      }) {
        state.log.push('spend');
        const target = conversationOf(input.conversationId, input.ownerId, input.address);
        if (target === null) return { kind: 'conversation_not_found' as const };
        const row = receiptOf(input.conversationId, input.clientMessageId);
        if (row === null) return { kind: 'receipt_not_found' as const };
        if (row.state === 'negative') {
          return { kind: 'negative_tombstone' as const, receipt: copyReceipt(row) };
        }
        if (row.state === 'spent') return { kind: 'already_spent' as const, receipt: copyReceipt(row) };
        // The earlier of the two deadlines closes the admission, exactly as the repository judges it.
        const closedByRetirement =
          target.retiredAt !== null || target.retireAt.getTime() <= state.at.getTime();
        if (
          row.replayExpiresAt === null ||
          row.replayExpiresAt.getTime() !== input.expectedReplayExpiresAt.getTime() ||
          (row.replayExpiresAt.getTime() > state.at.getTime() && !closedByRetirement)
        ) {
          return { kind: 'not_due' as const, receipt: copyReceipt(row) };
        }
        // The app's own owed proof work keeps every row of this admission exactly as it stands.
        if (state.pendingSlots.has(row.clientMessageId) || state.completions.has(row.clientMessageId)) {
          return { kind: 'work_outstanding' as const, receipt: copyReceipt(row) };
        }
        // The checkpoint this admission cites has to be its own row, still present.
        if (row.checkpointId === null || !state.checkpoints.includes(row.checkpointId)) {
          return { kind: 'evidence_mismatch' as const, receipt: copyReceipt(row) };
        }
        const released = state.turns.filter(
          (turn) =>
            turn.conversationId === input.conversationId &&
            turn.clientMessageId === input.clientMessageId,
        ).length;
        state.turns = state.turns.filter(
          (turn) =>
            !(
              turn.conversationId === input.conversationId &&
              turn.clientMessageId === input.clientMessageId
            ),
        );
        const checkpointId = row.checkpointId;
        row.state = 'spent';
        row.disposedAt = state.at;
        row.checkpointId = null;
        row.eligibleKidId = null;
        row.witnessDigest = null;
        row.witnessKeyVersion = null;
        row.witnessExpiresAt = null;
        state.checkpoints = state.checkpoints.filter((entry) => entry !== checkpointId);
        const covered = `intake:${row.decisionId}`;
        const fingerprints = state.fingerprints.filter((entry) => entry.startsWith(covered));
        state.fingerprints = state.fingerprints.filter((entry) => !entry.startsWith(covered));
        return {
          kind: 'spent' as const,
          receipt: copyReceipt(row),
          releasedTurn: released > 0,
          deletedCheckpointId: checkpointId,
          deletedFingerprints: fingerprints.length,
        };
      },
      async retireConversation(input: {
        ownerId: string;
        conversationId: string;
        address: string;
        expectedRetireAt: Date;
      }) {
        state.log.push('retire');
        const target = conversationOf(input.conversationId, input.ownerId, input.address);
        if (target === null) return { kind: 'conversation_not_found' as const };
        if (target.retiredAt !== null) {
          return { kind: 'already_retired' as const, conversation: copyConversation(target) };
        }
        if (
          target.retireAt.getTime() !== input.expectedRetireAt.getTime() ||
          target.retireAt.getTime() > state.at.getTime()
        ) {
          return { kind: 'not_due' as const, conversation: copyConversation(target) };
        }
        target.retiredAt = state.at;
        const unspentReceipts = state.receipts.filter(
          (row) => row.conversationId === target.conversationId && row.state === 'accepted',
        ).length;
        return {
          kind: 'retired' as const,
          conversation: copyConversation(target),
          unspentReceipts,
        };
      },
    },
    proof: {
      async hasOutstandingWork(input: { conversationId: string; clientMessageId: string }) {
        state.log.push('probe:work');
        return (
          state.pendingSlots.has(input.clientMessageId) ||
          state.completions.has(input.clientMessageId)
        );
      },
      async retireContinuation(input: {
        conversationId: string;
        clientMessageId: string;
        challengeAlias: string;
      }): Promise<ContinuationRow | null> {
        state.log.push('retire:continuation');
        const row = state.continuations.find(
          (entry) =>
            entry.conversationId === input.conversationId &&
            entry.clientMessageId === input.clientMessageId &&
            entry.challengeAlias === input.challengeAlias &&
            entry.state === 'queued',
        );
        if (row === undefined) return null;
        row.state = 'retired';
        row.retiredAt = state.at;
        return { ...row };
      },
    },
    issuance: {
      async lockTarget(input: { conversationId: string; clientMessageId: string; caseId: string }) {
        state.log.push('lock:intent');
        const row = state.intents.find(
          (entry) =>
            entry.conversationId === input.conversationId &&
            entry.clientMessageId === input.clientMessageId &&
            entry.caseId === input.caseId,
        );
        return { case: null, intent: row === undefined ? null : copyIntent(row) };
      },
      async terminate(input: {
        intentId: string;
        expectedGeneration: number;
        expectedState: IntentRow['state'];
        state: 'expired' | 'unavailable';
      }) {
        state.log.push(`terminate:${input.state}`);
        const row = state.intents.find((entry) => entry.intentId === input.intentId);
        if (
          row === undefined ||
          row.state !== input.expectedState ||
          row.generation !== input.expectedGeneration
        ) {
          return { kind: 'unchanged' as const, intent: row === undefined ? null : copyIntent(row) };
        }
        if (input.state === 'expired' && state.at.getTime() < row.expiresAt.getTime()) {
          return { kind: 'unchanged' as const, intent: copyIntent(row) };
        }
        row.state = input.state;
        return { kind: 'advanced' as const, intent: copyIntent(row) };
      },
      async clearHeld(input: { verificationId: string; clientMessageId: string }) {
        state.log.push('clear:held');
        const held = state.held.delete(input.verificationId);
        return held;
      },
      async releaseTurn(input: { conversationId: string; clientMessageId: string }) {
        state.log.push('release:turn');
        const before = state.turns.length;
        state.turns = state.turns.filter(
          (turn) =>
            !(
              turn.conversationId === input.conversationId &&
              turn.clientMessageId === input.clientMessageId
            ),
        );
        return state.turns.length < before;
      },
    },
    verifications: {
      async findById() {
        state.log.push('read:verification');
        const status = state.records.get(VERIFICATION);
        return status === undefined ? null : { verificationId: VERIFICATION, status };
      },
      async settle(input: { verificationId: string; status: string }) {
        state.log.push(`settle:${input.status}`);
        state.records.set(input.verificationId, input.status as 'expired' | 'abandoned');
        return { verificationId: input.verificationId, status: input.status };
      },
    },
    audit: {
      async append(event: { eventId: string; kind: string; details: { terminal?: string } }) {
        state.log.push('audit:append');
        state.audits.push({ eventId: event.eventId, kind: event.kind, details: event.details });
        return event;
      },
    },
  };
  return scope as unknown as ConciergeTransactionScope;
}

// ------------------------------------------------------------------------------ the harness

interface Harness {
  readonly retention: ConversationRetentionService;
  readonly state: World;
}

/**
 * The transaction boundary of one world: it commits, and it really rolls back on a throw.
 *
 * Rows are restored from a snapshot, so a scenario can assert both halves of a transaction — what a
 * committed pass wrote and what a rolled-back one left exactly as it found it.
 */
function retentionStore(state: World): ConciergeStore {
  type Snapshot = Pick<
    World,
    | 'conversations'
    | 'receipts'
    | 'turns'
    | 'intents'
    | 'held'
    | 'records'
    | 'checkpoints'
    | 'fingerprints'
    | 'continuations'
    | 'audits'
  >;
  const snapshot = (): Snapshot => ({
    conversations: structuredClone(state.conversations),
    receipts: structuredClone(state.receipts),
    turns: structuredClone(state.turns),
    intents: structuredClone(state.intents),
    held: new Set(state.held),
    records: new Map(state.records),
    checkpoints: [...state.checkpoints],
    fingerprints: [...state.fingerprints],
    continuations: structuredClone(state.continuations),
    audits: structuredClone(state.audits),
  });
  const store = {
    async transaction<T>(_companyId: string, work: (tx: ConciergeTransactionScope) => Promise<T>) {
      const before = snapshot();
      state.openTransactions += 1;
      state.log.push('tx:begin');
      try {
        return await work(transactionScope(state));
      } catch (error) {
        Object.assign(state, before);
        state.log.push('tx:rollback');
        throw error;
      } finally {
        state.openTransactions -= 1;
        state.log.push('tx:end');
      }
    },
  };
  return store as unknown as ConciergeStore;
}

/**
 * The conversation's existing session lock, as the composition's own port is used: one lock owner,
 * taken outside every row transaction, so a pass that waits holds nothing.
 */
function sessionLock(state: World): ConversationSessionLock {
  return async (_companyId, _address, work) => {
    assert.equal(state.openTransactions, 0);
    assert.equal(state.sessionDepth, 0);
    state.sessionDepth += 1;
    state.log.push('session:enter');
    try {
      return await work();
    } finally {
      state.sessionDepth -= 1;
      state.log.push('session:exit');
    }
  };
}

/** The ordinary pass over one world, at its default bounds. */
function harness(state: World): Harness {
  return {
    state,
    retention: new ConversationRetentionService({
      store: retentionStore(state),
      withChatSession: sessionLock(state),
      companyId: COMPANY,
      endpoint: ENDPOINT,
      now: () => state.at,
    }),
  };
}

/** The whole report as a bounded, redacted shape: counts and nothing else. */
function bounded(summary: unknown): Record<string, number> {
  assert.equal(typeof summary, 'object');
  assert.notEqual(summary, null);
  const entries = Object.entries(summary as Record<string, unknown>);
  for (const [key, value] of entries) {
    assert.equal(typeof value, 'number', `${key} is a count`);
  }
  return summary as Record<string, number>;
}

// ------------------------------------------------------------------------------- the cases

test('a pre-case admission past its recovery window is spent, released and its own guard rows deleted', async () => {
  const state = world();
  state.conversations.push(conversation());
  state.receipts.push(receipt());
  state.turns.push({ conversationId: CONVERSATION, clientMessageId: CLIENT_MESSAGE });
  state.checkpoints.push(CHECKPOINT);
  state.fingerprints.push(`intake:${DECISION}`, `preflight:${DECISION}`, `intake:${OTHER_DECISION}`);
  const { retention } = harness(state);

  const summary = bounded(await retention.tick());

  assert.deepEqual(summary, {
    scannedReplay: 1,
    spent: 1,
    released: 1,
    withheld: 0,
    deferred: 0,
    replayed: 0,
    paused: 0,
    scannedRetirements: 0,
    retired: 0,
    retirementsReplayed: 0,
    retirementsPaused: 0,
  });

  // The receipt keeps its identity, admission order, decision and disposition and loses only its
  // recoverable half: witness material, retry binding and the checkpoint pointer.
  const stored = state.receipts[0] as ReceiptRow;
  assert.equal(stored.state, 'spent');
  assert.equal(stored.disposedAt?.getTime(), REPLAY_AT.getTime());
  assert.equal(stored.messageId, MESSAGE);
  assert.equal(stored.admissionOrdinal, 1n);
  assert.equal(stored.decisionId, DECISION);
  assert.equal(stored.inboundRef, 'delivery:fixture-0001');
  assert.equal(stored.checkpointId, null);
  assert.equal(stored.eligibleKidId, null);
  assert.equal(stored.witnessDigest, null);
  assert.equal(stored.witnessKeyVersion, null);
  assert.equal(stored.witnessExpiresAt, null);

  // Exactly that admission's own rows are gone: its checkpoint and its own decision's fingerprints.
  assert.deepEqual(state.checkpoints, []);
  assert.deepEqual(state.fingerprints, [`preflight:${DECISION}`, `intake:${OTHER_DECISION}`]);
  assert.deepEqual(state.turns, []);
  // A pre-case admission owns no challenge, so nothing is withheld, recorded or contacted.
  assert.deepEqual(state.audits, []);
  assert.equal(state.records.size, 0);
  // The conversation itself is untouched: identity, owner, address, case link and deadlines stand.
  assert.deepEqual(
    state.conversations.map((row) => [row.conversationId, row.address, row.caseId, row.retiredAt]),
    [[CONVERSATION, ADDRESS, null, null]],
  );
});

test('a held challenge is ended at its exact stage with one opaque audit, then its admission is spent', async () => {
  const state = world();
  state.conversations.push(conversation({ caseId: CASE }));
  state.receipts.push(receipt());
  state.turns.push({ conversationId: CONVERSATION, clientMessageId: CLIENT_MESSAGE });
  state.checkpoints.push(CHECKPOINT);
  state.fingerprints.push(`intake:${DECISION}`);
  state.intents.push(intentRow({ state: 'active', expiresAt: CHALLENGE_AT }));
  state.held.add(VERIFICATION);
  state.records.set(VERIFICATION, 'pending');
  const { retention } = harness(state);

  const summary = bounded(await retention.tick());

  assert.equal(summary.spent, 1);
  assert.equal(summary.withheld, 1);
  assert.equal(summary.released, 1);

  // The challenge ended at the stage it was read in. `expired` is only honest at or after the
  // intent's own deadline, so a challenge whose window is still open is retired as unavailable —
  // never renewed, and never left live past the admission's own recovery deadline.
  const ended = state.intents[0] as IntentRow;
  assert.equal(ended.state, 'unavailable');
  // One deterministic, content-free withdrawal: the same id every process derives, with no
  // submission, address, handle or text in it.
  assert.equal(state.audits.length, 1);
  assert.equal(state.audits[0]?.kind, 'verification_withheld');
  assert.equal(state.audits[0]?.details.terminal, 'unavailable');
  assert.equal(
    state.audits[0]?.eventId,
    retentionWithheldEventId({
      companyId: COMPANY,
      verificationId: VERIFICATION,
      conversationId: CONVERSATION,
      clientMessageId: CLIENT_MESSAGE,
    }),
  );
  // The held link, the still-waiting record and the occupied turn are released; the record is
  // abandoned rather than expired, because the window it waited in was still open.
  assert.deepEqual([...state.held], []);
  assert.equal(state.records.get(VERIFICATION), 'abandoned');
  assert.deepEqual(state.turns, []);
  // The receipt is spent with its history intact, and its own guard rows are the only ones deleted.
  assert.equal(state.receipts[0]?.state, 'spent');
  assert.deepEqual(state.checkpoints, []);
  assert.deepEqual(state.fingerprints, []);
  // The case link, its identity and the conversation's deadlines are exactly as they were.
  assert.equal(state.conversations[0]?.caseId, CASE);
  assert.equal(state.conversations[0]?.retiredAt, null);
});

test('an already published turn is spent at the deadline and releases nothing twice', async () => {
  const state = world();
  state.conversations.push(conversation({ caseId: CASE }));
  // The reply committed under its own proof: the turn was already released, and the challenge was
  // ended by the settlement that granted it.
  state.receipts.push(receipt());
  state.checkpoints.push(CHECKPOINT);
  state.fingerprints.push(`intake:${DECISION}`);
  state.intents.push(intentRow({ state: 'expired', expiresAt: ACCEPTED_AT }));
  state.records.set(VERIFICATION, 'expired');
  const { retention } = harness(state);

  const summary = bounded(await retention.tick());

  assert.equal(summary.scannedReplay, 1);
  assert.equal(summary.spent, 1);
  assert.equal(summary.released, 0);
  // A terminal challenge is the withholding another pass already committed: no second event.
  assert.equal(summary.withheld, 0);
  assert.deepEqual(state.audits, []);
  assert.equal(state.intents[0]?.state, 'expired');
  assert.equal(state.receipts[0]?.state, 'spent');
  assert.equal(state.receipts[0]?.disposedAt?.getTime(), REPLAY_AT.getTime());
  assert.deepEqual(state.checkpoints, []);
  assert.deepEqual(state.fingerprints, []);
});

test('proof work the app still owes defers the whole disposal and writes nothing at all', async () => {
  const state = world();
  state.conversations.push(conversation({ caseId: CASE }));
  state.receipts.push(receipt());
  state.turns.push({ conversationId: CONVERSATION, clientMessageId: CLIENT_MESSAGE });
  state.checkpoints.push(CHECKPOINT);
  state.fingerprints.push(`intake:${DECISION}`);
  state.intents.push(intentRow({ state: 'active' }));
  state.held.add(VERIFICATION);
  state.records.set(VERIFICATION, 'pending');
  // A counted slot the provider may still answer: the deadline pass owns it, not retention.
  state.pendingSlots.add(CLIENT_MESSAGE);
  const { retention } = harness(state);

  const summary = bounded(await retention.tick());

  assert.equal(summary.scannedReplay, 1);
  assert.equal(summary.spent, 0);
  assert.equal(summary.deferred, 1);
  assert.equal(summary.withheld, 0);
  // The challenge, its link, its record, the slot, the receipt and its guard rows are untouched.
  assert.equal(state.intents[0]?.state, 'active');
  assert.deepEqual([...state.held], [VERIFICATION]);
  assert.equal(state.records.get(VERIFICATION), 'pending');
  assert.equal(state.turns.length, 1);
  assert.equal(state.receipts[0]?.state, 'accepted');
  assert.equal(state.receipts[0]?.checkpointId, CHECKPOINT);
  assert.equal(state.receipts[0]?.witnessDigest, WITNESS);
  assert.deepEqual(state.checkpoints, [CHECKPOINT]);
  assert.deepEqual(state.fingerprints, [`intake:${DECISION}`]);
  assert.deepEqual(state.audits, []);
  // Nothing wrote, so nothing was sent to the provider either: the pass never reaches one.
  assert.ok(!state.log.some((line) => line.startsWith('terminate:')));
  assert.ok(!state.log.some((line) => line.startsWith('spend')));
});

test('a receipt another pass already spent is not a candidate again', async () => {
  const now = new Date(REPLAY_AT.getTime() + 60 * 60 * 1000);
  const state = world({ at: now });
  state.conversations.push(conversation());
  const spent = receipt({ state: 'spent' });
  spent.checkpointId = null;
  spent.replayExpiresAt = REPLAY_AT;
  state.receipts.push(spent);
  const { retention } = harness(state);

  const summary = bounded(await retention.tick());

  // The page selects admitted receipts only, so a spent one is behind the pass for good: both halves
  // were read, and neither a disposal nor a retirement was attempted for it.
  assert.equal(summary.scannedReplay, 0);
  assert.equal(summary.spent, 0);
  assert.equal(summary.replayed, 0);
  assert.equal(state.receipts[0]?.state, 'spent');
  assert.equal(state.scans.replay.length, 1);
  assert.deepEqual(
    state.log.filter((line) => line === 'spend' || line === 'retire' || line === 'retire:continuation'),
    [],
  );
});

test('the retirement deadline stamps one column once and a repeated pass writes nothing', async () => {
  const at = new Date(RETIRE_AT.getTime() + 60 * 1000);
  const state = world({ at });
  state.conversations.push(conversation({ caseId: CASE, createdAt: ACCEPTED_AT }));
  // A conversation that never admitted a message is retired exactly like a busy one.
  state.conversations.push(
    conversation({
      conversationId: OTHER_CONVERSATION,
      address: OTHER_ADDRESS,
      createdAt: ACCEPTED_AT,
    }),
  );
  const { retention } = harness(state);

  const first = bounded(await retention.tick());

  assert.deepEqual(first, {
    scannedReplay: 0,
    spent: 0,
    released: 0,
    withheld: 0,
    deferred: 0,
    replayed: 0,
    paused: 0,
    scannedRetirements: 2,
    retired: 2,
    retirementsReplayed: 0,
    retirementsPaused: 0,
  });
  for (const row of state.conversations) {
    assert.equal(row.retiredAt?.getTime(), at.getTime());
    // Nothing else about the conversation moves: the case link and the deadlines are its history.
    assert.equal(row.createdAt.getTime(), ACCEPTED_AT.getTime());
    assert.equal(row.retireAt.getTime(), RETIRE_AT.getTime());
  }
  // The case link of the conversation that had one is exactly as it was, and so is the absent one.
  assert.equal(state.conversations[0]?.caseId, CASE);
  assert.equal(state.conversations[1]?.caseId, null);

  const second = bounded(await retention.tick());
  // A retired conversation is not a candidate again, so the second pass reads nothing.
  assert.equal(second.scannedRetirements, 0);
  assert.equal(second.retired, 0);
  assert.equal(second.retirementsReplayed, 0);
  for (const row of state.conversations) {
    assert.equal(row.retiredAt?.getTime(), at.getTime());
  }
});

test('a bounded page is seeked by its own cursor, so a deferred row cannot starve the rows behind it', async () => {
  const state = world();
  state.conversations.push(conversation());
  state.receipts.push(
    receipt({ clientMessageId: CLIENT_MESSAGE }),
    receipt({
      clientMessageId: OTHER_CLIENT_MESSAGE,
      checkpointId: OTHER_CHECKPOINT,
      decisionId: OTHER_DECISION,
    }),
    receipt({
      clientMessageId: LATER_CLIENT_MESSAGE,
      checkpointId: LATER_CHECKPOINT,
      decisionId: LATER_DECISION,
    }),
  );
  state.turns.push({ conversationId: CONVERSATION, clientMessageId: CLIENT_MESSAGE });
  state.checkpoints.push(CHECKPOINT, OTHER_CHECKPOINT, LATER_CHECKPOINT);
  state.fingerprints.push(`intake:${DECISION}`, `intake:${OTHER_DECISION}`, `intake:${LATER_DECISION}`);
  // The oldest admission still owes a counted slot, so it is left exactly as it stands.
  state.pendingSlots.add(CLIENT_MESSAGE);
  const store = retentionStore(state);
  const retention = new ConversationRetentionService({
    store,
    withChatSession: sessionLock(state),
    companyId: COMPANY,
    endpoint: ENDPOINT,
    scanLimit: 1,
    passes: 8,
    now: () => state.at,
  });

  const summary = bounded(await retention.tick());

  // Three one-row pages, the third followed by an empty one: every row of the bounded walk is read
  // exactly once, the deferred admission is untouched, and the two behind it are disposed of.
  assert.equal(summary.scannedReplay, 3);
  assert.equal(summary.deferred, 1);
  assert.equal(summary.spent, 2);
  assert.equal(summary.paused, 0);
  assert.deepEqual(state.scans.cursors, [null, CLIENT_MESSAGE, OTHER_CLIENT_MESSAGE, LATER_CLIENT_MESSAGE]);
  assert.deepEqual(
    state.receipts.map((row) => [row.clientMessageId, row.state]),
    [
      [CLIENT_MESSAGE, 'accepted'],
      [OTHER_CLIENT_MESSAGE, 'spent'],
      [LATER_CLIENT_MESSAGE, 'spent'],
    ],
  );
  // The deferred admission keeps its slot, its checkpoint and its covered fingerprint.
  assert.equal(state.turns.length, 1);
  assert.deepEqual(state.checkpoints, [CHECKPOINT]);
  assert.deepEqual(state.fingerprints, [`intake:${DECISION}`]);
});

test('the pass is fenced after stop and shares one in-flight pass between ticks', async () => {
  const state = world();
  state.conversations.push(conversation());
  state.receipts.push(receipt());
  state.checkpoints.push(CHECKPOINT);
  const { retention } = harness(state);

  const [first, second] = await Promise.all([retention.tick(), retention.tick()]);
  assert.equal(first, second);
  await retention.stop();
  assert.equal(await retention.tick(), null);
});

test('a recent admission is closed at its conversation’s 30-day deadline, not a day later', async () => {
  // The conversation reaches its retirement deadline two hours after its last message was accepted,
  // so that receipt's own 24-hour window is still 22 hours ahead at the instant retention runs.
  const state = world({ at: RETIRE_AT });
  state.conversations.push(conversation({ caseId: CASE }));
  const recent = receipt({ acceptedAt: new Date(RETIRE_AT.getTime() - 2 * 60 * 60 * 1000) });
  state.receipts.push(recent);
  state.turns.push({ conversationId: CONVERSATION, clientMessageId: CLIENT_MESSAGE });
  state.checkpoints.push(CHECKPOINT);
  state.fingerprints.push(`intake:${DECISION}`, `preflight:${DECISION}`);
  const { retention } = harness(state);

  const summary = bounded(await retention.tick());

  // The same pass does both halves, and the disposal is not left to the receipt's separate clock.
  assert.deepEqual(summary, {
    scannedReplay: 1,
    spent: 1,
    released: 1,
    withheld: 0,
    deferred: 0,
    replayed: 0,
    paused: 0,
    scannedRetirements: 1,
    retired: 1,
    retirementsPaused: 0,
    retirementsReplayed: 0,
  });

  // The exact turn and the recoverable payload of that admission are closed: the slot, the witness,
  // the retry binding and its own checkpoint and covered fingerprint go.
  const stored = state.receipts[0] as ReceiptRow;
  assert.equal(stored.state, 'spent');
  assert.equal(stored.disposedAt?.getTime(), RETIRE_AT.getTime());
  assert.equal(stored.checkpointId, null);
  assert.equal(stored.eligibleKidId, null);
  assert.equal(stored.witnessDigest, null);
  assert.deepEqual(state.turns, []);
  assert.deepEqual(state.checkpoints, []);
  assert.deepEqual(state.fingerprints, [`preflight:${DECISION}`]);

  // Its immutable history stands: the identity, the decision, the admission order and — the point of
  // this case — the deadline it was admitted under, which retention never rewrites to make it due.
  assert.equal(stored.messageId, MESSAGE);
  assert.equal(stored.decisionId, DECISION);
  assert.equal(stored.admissionOrdinal, 1n);
  assert.equal(stored.acceptedAt?.getTime(), recent.acceptedAt?.getTime());
  assert.equal(stored.replayExpiresAt?.getTime(), recent.replayExpiresAt?.getTime());
  assert.ok((stored.replayExpiresAt?.getTime() ?? 0) > RETIRE_AT.getTime());

  // The conversation is retired at the same deadline, and nothing else about it moved.
  assert.deepEqual(
    state.conversations.map((row) => [row.retiredAt?.getTime(), row.retireAt.getTime(), row.caseId]),
    [[RETIRE_AT.getTime(), RETIRE_AT.getTime(), CASE]],
  );

  // A second pass finds neither half: the receipt is spent and the conversation retired.
  const second = bounded(await retention.tick());
  assert.equal(second.scannedReplay, 0);
  assert.equal(second.spent, 0);
  assert.equal(second.scannedRetirements, 0);
  assert.equal(second.retired, 0);
  assert.equal(state.conversations[0]?.retiredAt?.getTime(), RETIRE_AT.getTime());
});

test('the queued continuation of the exact turn is retired with it, keeping its verified completion', async () => {
  const state = world({ at: RETIRE_AT });
  state.conversations.push(conversation({ caseId: CASE }));
  const recent = receipt({ acceptedAt: new Date(RETIRE_AT.getTime() - 60 * 60 * 1000) });
  state.receipts.push(recent);
  state.turns.push({ conversationId: CONVERSATION, clientMessageId: CLIENT_MESSAGE });
  state.checkpoints.push(CHECKPOINT);
  state.fingerprints.push(`intake:${DECISION}`);
  // The challenge succeeded and its completion is recorded history, not outstanding work: the reply
  // is what still waits, which is exactly the continuation queued under this `(C, M, H)`.
  state.intents.push(intentRow({ state: 'active', expiresAt: CHALLENGE_AT }));
  state.held.add(VERIFICATION);
  state.records.set(VERIFICATION, 'pending');
  state.verifiedCompletions.add(CLIENT_MESSAGE);
  state.continuations.push({
    conversationId: CONVERSATION,
    clientMessageId: CLIENT_MESSAGE,
    challengeAlias: CHALLENGE_ALIAS,
    state: 'queued',
    queuedAt: recent.acceptedAt as Date,
    retiredAt: null,
  });
  // Another turn's continuation, which no part of this disposal may touch.
  state.continuations.push({
    conversationId: OTHER_CONVERSATION,
    clientMessageId: OTHER_CLIENT_MESSAGE,
    challengeAlias: CHALLENGE_ALIAS,
    state: 'queued',
    queuedAt: recent.acceptedAt as Date,
    retiredAt: null,
  });
  const { retention } = harness(state);

  const summary = bounded(await retention.tick());

  assert.equal(summary.spent, 1);
  assert.equal(summary.withheld, 1);
  assert.equal(summary.retired, 1);

  // The continuation of exactly this `(C, M, H)` is retired before the receipt it belongs to is
  // spent, so no queued effect is left behind that no admission scan could ever read again.
  const own = state.continuations[0] as ContinuationRow;
  assert.equal(own.state, 'retired');
  assert.equal(own.retiredAt?.getTime(), RETIRE_AT.getTime());
  const other = state.continuations[1] as ContinuationRow;
  assert.equal(other.state, 'queued');
  assert.equal(other.retiredAt, null);

  // The completion the continuation belonged to is history and is left exactly as it stands: the
  // verified success, its verdict and its grant instant are not withdrawn by a retirement.
  assert.deepEqual([...state.verifiedCompletions], [CLIENT_MESSAGE]);
  assert.deepEqual([...state.completions], []);

  // The challenge ended at its exact stage, once, with one opaque withdrawal and no provider contact.
  // Its own window is long past at the conversation's 30-day deadline, so the honest stage is
  // `expired` — and its still-waiting record is retired as expired with it.
  assert.equal(state.intents[0]?.state, 'expired');
  assert.equal(state.audits.length, 1);
  assert.equal(state.audits[0]?.kind, 'verification_withheld');
  assert.equal(state.audits[0]?.details.terminal, 'expired');
  assert.deepEqual([...state.held], []);
  assert.equal(state.records.get(VERIFICATION), 'expired');
  assert.ok(state.log.includes('terminate:expired'));
  // The receipt and the conversation are closed by the same earlier deadline as the test above.
  assert.equal(state.receipts[0]?.state, 'spent');
  assert.equal(state.conversations[0]?.retiredAt?.getTime(), RETIRE_AT.getTime());
  assert.deepEqual(state.turns, []);
});

test('a bounded walk keeps its keyset position across ticks and wraps at the end of the backlog', async () => {
  const state = world();
  state.conversations.push(conversation());
  state.receipts.push(
    receipt({ clientMessageId: CLIENT_MESSAGE }),
    receipt({
      clientMessageId: OTHER_CLIENT_MESSAGE,
      checkpointId: OTHER_CHECKPOINT,
      decisionId: OTHER_DECISION,
    }),
    receipt({
      clientMessageId: LATER_CLIENT_MESSAGE,
      checkpointId: LATER_CHECKPOINT,
      decisionId: LATER_DECISION,
    }),
  );
  state.checkpoints.push(CHECKPOINT, OTHER_CHECKPOINT, LATER_CHECKPOINT);
  state.fingerprints.push(`intake:${DECISION}`, `intake:${OTHER_DECISION}`, `intake:${LATER_DECISION}`);
  state.turns.push({ conversationId: CONVERSATION, clientMessageId: CLIENT_MESSAGE });
  // Every admission of this backlog still owes a counted slot, so not one of them can be progressed
  // by any tick: only the position the pass carries between ticks can reach the rows behind.
  state.pendingSlots.add(CLIENT_MESSAGE);
  state.pendingSlots.add(OTHER_CLIENT_MESSAGE);
  state.pendingSlots.add(LATER_CLIENT_MESSAGE);
  const store = retentionStore(state);
  const retention = new ConversationRetentionService({
    store,
    withChatSession: sessionLock(state),
    companyId: COMPANY,
    endpoint: ENDPOINT,
    scanLimit: 1,
    passes: 1,
    now: () => state.at,
  });

  // Four ticks of one page each: the head, the two rows behind it, and the empty page that ends the
  // walk and drops the position.
  const summaries = [] as Record<string, number>[];
  for (let tick = 0; tick < 4; tick += 1) summaries.push(bounded(await retention.tick()));

  assert.deepEqual(
    summaries.map((summary) => [summary.scannedReplay, summary.deferred]),
    [
      [1, 1],
      [1, 1],
      [1, 1],
      [0, 0],
    ],
  );
  // Each tick resumed after the row the one before it read, so all three rows were reached although
  // the backlog never changed and every tick stopped at its own cap of one.
  assert.deepEqual(state.scans.rows, [CLIENT_MESSAGE, OTHER_CLIENT_MESSAGE, LATER_CLIENT_MESSAGE, null]);
  assert.deepEqual(state.scans.cursors, [null, CLIENT_MESSAGE, OTHER_CLIENT_MESSAGE, LATER_CLIENT_MESSAGE]);
  // Nothing was spent, because nothing could be: the owed proof work of each admission stands.
  assert.deepEqual(
    state.receipts.map((row) => row.state),
    ['accepted', 'accepted', 'accepted'],
  );
  assert.deepEqual(state.checkpoints, [CHECKPOINT, OTHER_CHECKPOINT, LATER_CHECKPOINT]);

  // The walk ended, so the next tick wraps to the head of the backlog instead of staying at its end.
  const wrapped = bounded(await retention.tick());
  assert.equal(wrapped.scannedReplay, 1);
  assert.equal(wrapped.deferred, 1);
  assert.equal(state.scans.cursors.at(-1), null);
  assert.equal(state.scans.rows.at(-1), CLIENT_MESSAGE);
});
