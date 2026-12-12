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
  UnactivatedIssuanceRead,
} from '@teekirol/db';
import { webChatMessageId } from '@teekirol/integrations';

import {
  BOOKING_CHANGE_DECLINED_TEXT,
  bookingStatusCopy,
} from '../booking-appointment.js';
import type { ConversationCaseBindService, LockedReceiptContext } from '../case-bind-service.js';
import type { HeldReplyDraft } from '../held-reply.js';
import type { ConversationFollowUpSeam } from '../follow-up-turn.js';
import type { ConversationIssuanceService, IssuancePreparation } from '../issuance-service.js';
import { ConversationWorkProcessor, type ConversationWorkPause } from '../work-processor.js';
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
const MINUTE = 60_000;
/** The message the conversation's proof was started for: never this candidate. */
const PROOF_MESSAGE_ID = '55555555-5555-4555-8555-5555555555aa';
/** The completed proof of the conversation's case: its verification, its subject and its resource. */
const VERIFICATION_ID = 'aaaaaaaa-0001-4001-8001-aaaaaaaaaaaa';
const OTHER_VERIFICATION_ID = 'aaaaaaaa-0002-4002-8002-aaaaaaaaaaaa';
const SUBJECT_ID = 'bbbbbbbb-0001-4001-8001-bbbbbbbbbbbb';
const BOOKING_ID = 'cccccccc-0001-4001-8001-cccccccccccc';
const CHALLENGE_ALIAS = 'dddddddd-0001-4001-8001-dddddddddddd';
const SUMMARY = 'Synthetic case summary: move my appointment.';
const MESSAGE_ID = webChatMessageId({
  companyId: COMPANY_A,
  address: ADDRESS,
  clientMessageId: CLIENT_MESSAGE_ID,
});

/**
 * The activated issuance whose required record joined, as the bounded lifecycle read reports it.
 *
 * It carries the intent's own admitted message and verification id, because the caller's one bounded
 * re-read has to name both beside the case: a test hands it this conversation's own proof message and
 * verification, or a same-case pair that is not.
 */
function historyResolved(
  overrides: Partial<
    Pick<Extract<UnactivatedIssuanceRead, { kind: 'activated_with_history' }>, 'clientMessageId' | 'verificationId'>
  > = {},
): Extract<UnactivatedIssuanceRead, { kind: 'activated_with_history' }> {
  return {
    kind: 'activated_with_history',
    clientMessageId: PROOF_MESSAGE_ID,
    verificationId: VERIFICATION_ID,
    ...overrides,
  };
}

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

/** What one acquisition of the policy fence does to the rows the next judgement of the turn reads. */
interface FenceEffect {
  /** The acquisition this happens at, counted in the order the pass waits for the fence. */
  readonly at: number;
  /** The trusted clock the transaction ends at, when it moves. */
  readonly to?: Date;
  /** The scopes the locked credential is left with, when they are taken away or granted. */
  readonly kidScopes?: IntakeKid['scopes'];
  /** The effective deadline the challenge read that follows this fence answers, when it changes. */
  readonly proofExpiresAt?: Date;
}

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
  /** The activation challenge this conversation reads, as its own message id and nothing else. */
  challenge: { readonly clientMessageId: string } | null = null;
  /** The challenge read on which that challenge becomes visible: `2` is an activation landing in between. */
  challengeVisibleOnRead = 1;
  /** How many times this pass asked the conversation's own challenge. */
  challengeReads = 0;
  /**
   * What the conversation's own issuance answers when the challenge read answered nothing: no row, the
   * stage the issuance stage still owns, a never-activated terminal fact, or a row nobody can classify.
   */
  issuanceRead: UnactivatedIssuanceRead = { kind: 'absent' };
  /** The scopes the locked kid grants: a test can take read or send away from the one credential. */
  kidScopes: IntakeKid['scopes'] = ['conversations_start', 'conversations_send', 'conversations_read'];
  /** The owner of the conversation's case, as the current row reports it. */
  caseOwner: {
    kind: 'automation' | 'operator';
    ownerId?: string;
    claimVersion: number;
    automationPaused: boolean;
  } = { kind: 'automation', claimVersion: 1, automationPaused: false };
  /** The verification the case's proof completed, and the subject it established. */
  verificationId = VERIFICATION_ID;
  subjectActorId = SUBJECT_ID;
  /** The immutable origin of the conversation's case. */
  origin: { origin: string; classification: string; capability: string } | null = {
    origin: 'conversations_v1',
    classification: 'proven',
    capability: 'read_and_handoff',
  };
  /** The guard revision in force: what the projection is keyed by and what publication re-reads. */
  revision = 1;
  /**
   * The effective deadline the conversation's own activated challenge committed.
   *
   * The store's challenge is the one row that carries it, exactly as `readConversationChallenge`
   * answers the canonical `LEAST` of the issuer's, the record's and the proof scope's windows.
   */
  proofExpiresAt: Date = new Date(NOW.getTime() + 5 * MINUTE);
  /** The locked receipt's own replay window, so one test can let the conversation expire first. */
  receiptReplayExpiresAt: Date = REPLAY_EXPIRES_AT;
  /** The trusted clock in force: advanced only by the policy fence below. */
  clock: Date = NOW;
  /** How many settings fences were waited for, so a test can name the one it advances at. */
  private fences = 0;
  /**
   * What waiting for the policy fence does to the trusted clock and, optionally, to the rows it is
   * waited on, keyed by the acquisition it happens at.
   *
   * A valid dispatch path only ever waits for the settings fence between its two checks, so that is
   * exactly where a window can close: the n-th fence acquisition moves the trusted clock to `to`,
   * leaves the locked credential with `kidScopes` when it is named, and answers the challenge read that
   * follows with `proofExpiresAt` when it is named. Nothing else in this fake moves the clock of a
   * dispatch path.
   */
  fenceEffects: readonly FenceEffect[] = [];
  /** Whether a follow-up seam is composed at all. */
  followUpComposed = false;
  /**
   * Where the proof moves after the view was projected, if it does: while the case summary is
   * reviewed, while the model drafts, or while the guard decides the reply.
   */
  drift: 'none' | 'projection' | 'model' | 'publication' = 'none';
  /** What the injected model answers: a publishable draft, or nothing at all. */
  draftAnswer: 'reply' | null = 'reply';
  /** The kind of draft the injected model answers with: what the publisher's own copy depends on. */
  draftKind: HeldReplyDraft['kind'] = 'reply';
  /** Every appointment read a turn made, by the exact scope it was handed. Never a booking selector. */
  readonly appointmentReads: {
    readonly companyId: string;
    readonly caseId: string;
    readonly resourceId: string;
  }[] = [];
  /** The body of every reply the guard's publication was handed, in the order it saw them. */
  readonly publishedTexts: string[] = [];
  /** The guard's review of the stored inbound: kept, or withheld as its own durable decision. */
  reviewWithholds = false;
  /** Whether the revision moves while the withholding is being decided, before it is committed. */
  revisionDriftsAtReview = false;
  /** How many case attachments the guard's ledger recorded. */
  gateLinks = 0;
  /** How many replies the guard's publication was handed. */
  published = 0;
  /** The replies this store recorded, and how many turns were released. */
  readonly recorded: string[] = [];
  released = 0;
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
            // The one credential this binding grants. Its scopes are the live set the fake holds, so a
            // test can take a half away while a fence is waited for and the judgement taken after that
            // fence is the one that sees it; every other field is the row the lock read.
            kid: {
              ...kid(),
              get scopes(): IntakeKid['scopes'] {
                return store.kidScopes;
              },
            },
            conversation: stored,
            receipt: receipt({ replayExpiresAt: store.receiptReplayExpiresAt }),
            turn: { conversationId: CONVERSATION_ID, clientMessageId: CLIENT_MESSAGE_ID, reservedAt: NOW },
          } as const;
        },
      },
      // The conversation's newest activated challenge: absent for a first turn, and the proof-origin
      // message — with the record it names — once one was started.
      proof: {
        async readConversationChallenge() {
          store.calls.push('challenge');
          store.challengeReads += 1;
          if (store.challenge === null || store.challengeReads < store.challengeVisibleOnRead) return null;
          return {
            challengeAlias: CHALLENGE_ALIAS,
            caseId: CASE_ID,
            clientMessageId: store.challenge.clientMessageId,
            verificationId: store.verificationId,
            expiresAt: store.proofExpiresAt,
            issuanceState: 'active' as const,
            activatedAt: new Date(NOW.getTime() - 2 * MINUTE),
            promptedAt: new Date(NOW.getTime() - MINUTE),
            verificationStatus: 'succeeded' as const,
            pendingReservationId: null,
            pendingAttemptNumber: null,
            pendingSubmissionId: null,
            pendingSubmissionExpiresAt: null,
            verifiedSubmissionId: null,
          };
        },
        async readCompletion() {
          store.calls.push('completion');
          return { state: 'completed' as const };
        },
      },
      // The conversation's case, as the current row reports it: the shared read authority and the
      // automation ownership of an ordinary turn are both decided on this one read.
      cases: {
        async findById() {
          store.calls.push('case');
          if (!store.conversations.has(CONVERSATION_ID)) return null;
          return {
            companyId: COMPANY_A,
            caseId: CASE_ID,
            workflow: 'update_booking',
            status: 'open',
            request: { summary: SUMMARY },
            owner: store.caseOwner,
            linkedChannels: [
              {
                channelAddress: { channel: 'web_chat', address: ADDRESS },
                linkedAt: NOW.toISOString(),
                verificationId: store.verificationId,
              },
            ],
          };
        },
      },
      // The store's lock order for a case: the tenant anchor first, then the origin it carries.
      origin: {
        async lock(_companyId: string, caseId: string) {
          store.calls.push(`origin-lock:${caseId === CASE_ID ? 'case' : 'other'}`);
          return store.origin;
        },
        async read() {
          return store.origin;
        },
      },
      verifications: {
        async findById() {
          store.calls.push('verification');
          return {
            contractVersion: '1.0',
            verificationId: store.verificationId,
            companyId: COMPANY_A,
            caseId: CASE_ID,
            subjectActorId: store.subjectActorId,
            workflow: 'update_booking',
            scope: { resourceType: 'booking', resourceId: BOOKING_ID, actions: ['booking.update'] },
            level: 'challenge',
            status: 'succeeded',
            attempts: { used: 0, limit: 5 },
            startedAt: new Date(NOW.getTime() - 5 * MINUTE).toISOString(),
            expiresAt: new Date(NOW.getTime() + 10 * MINUTE).toISOString(),
            secretsRecorded: false,
          };
        },
      },
      guard: {
        settings: {
          async fence() {
            store.calls.push('fence');
            store.fences += 1;
            // The one place a valid dispatch path waits: the rows it locked are exactly as they were
            // read, and only the clock, the credential's scopes and the challenge's effective deadline
            // move while the fence is being acquired — and only when a test says so, at the acquisition
            // it names.
            const effect = store.fenceEffects.find((row) => row.at === store.fences);
            if (effect !== undefined) {
              if (effect.to !== undefined) store.clock = effect.to;
              if (effect.kidScopes !== undefined) store.kidScopes = effect.kidScopes;
              if (effect.proofExpiresAt !== undefined) store.proofExpiresAt = effect.proofExpiresAt;
            }
          },
          async readActive() {
            return { companyId: COMPANY_A, revision: store.revision };
          },
        },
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
        async attachToCase(_companyId: string, caseId: string, messageId: string) {
          store.calls.push('attach');
          const stored = store.messages.get(messageId);
          if (stored === undefined) return false;
          store.messages.set(messageId, { ...stored, caseId });
          return true;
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
        async recordOutbound(message: { readonly messageId: string }) {
          store.calls.push('reply');
          store.recorded.push(message.messageId);
          return message;
        },
      },
      visibility: {
        async stamp() {
          store.calls.push('stamp');
          return { kind: 'stamped' as const, sequence: 3n };
        },
      },
      issuance: {
        // The conversation's own issuance, asked only when the challenge read answered nothing and only
        // for the identities this lock already holds.
        async readUnactivatedIssuance() {
          store.calls.push('issuance');
          return store.issuanceRead;
        },
        async releaseTurn() {
          store.calls.push('release');
          store.released += 1;
          return true;
        },
      },
    };
    return tx as unknown as ConciergeTransactionScope;
  }

  /**
   * The follow-up seam, as a composition injects it.
   *
   * Every port answers from this fake's own world, and the two slow steps — the model and the guard's
   * publication — are where a test can let the proof move after the view was projected.
   */
  seam(): ConversationFollowUpSeam {
    const store = this;
    const seam = {
      model: {
        async draft() {
          store.calls.push('model');
          if (store.drift === 'model') store.verificationId = OTHER_VERIFICATION_ID;
          if (store.draftAnswer === null) return null;
          return { kind: store.draftKind, text: 'Synthetic reply from the local fixture.' };
        },
      },
      publication: {
        async publish(_scope: unknown, message: unknown) {
          return message;
        },
        async publishWithOrigin(_scope: unknown, message: unknown) {
          store.calls.push('publish');
          store.published += 1;
          store.publishedTexts.push(
            (message as { readonly content: { readonly text: string } }).content.text,
          );
          if (store.drift === 'publication') store.verificationId = OTHER_VERIFICATION_ID;
          return { kind: 'admitted' as const, origin: 'original' as const, message };
        },
      },
      // The read-only appointment port: it records the scope it was handed and answers the one configured
      // appointment. It has no write and no second method, so a turn can only read under a proved scope.
      bookingFacts: {
        async read(input: {
          readonly companyId: string;
          readonly caseId: string;
          readonly resourceId: string;
        }) {
          store.calls.push('appointment');
          store.appointmentReads.push(input);
          return {
            kind: 'available' as const,
            appointment: { date: '2026-03-06', startTime: '10:00', timeZone: 'Europe/London' },
          };
        },
      },
      projection: {
        async readRevision() {
          store.calls.push('revision');
          return store.revision;
        },
        async reviewMessage(input: { readonly text: string }) {
          store.calls.push('review-message');
          if (!store.reviewWithholds) return { kind: 'keep' as const, text: input.text };
          if (store.revisionDriftsAtReview) store.revision += 1;
          return { kind: 'withhold' as const };
        },
        async reviewCaseRequestSummary(input: { readonly text: string }) {
          store.calls.push('review-summary');
          if (store.drift === 'projection') store.verificationId = OTHER_VERIFICATION_ID;
          return { kind: 'keep' as const, text: input.text };
        },
      },
      directory: {
        async describe() {
          return {
            kind: 'found' as const,
            ownership: {
              companyId: COMPANY_A,
              resourceType: 'booking' as const,
              resourceId: BOOKING_ID,
              ownerActorIds: [store.subjectActorId],
              registeredContacts: [],
            },
          };
        },
        async subjectsForContact() {
          return [store.subjectActorId];
        },
      },
      gate: {
        async linkCaseWithin() {
          store.gateLinks += 1;
          return { kind: 'linked' as const };
        },
      },
    };
    return seam as unknown as ConversationFollowUpSeam;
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
      followUp: this.followUpComposed ? this.seam() : null,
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
  // The first stage reads the conversation's newest activated challenge before it decides which turn
  // this is; a conversation with none continues through the first-case preparation.
  assert.deepEqual(store.calls, [
    'scan',
    'lock-enter',
    'lock',
    'checkpoint',
    'challenge',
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

/**
 * A subsequent message of an already-proved case is a different turn from the one that opened it.
 *
 * The conversation's newest activated challenge names the message the proof path was started for.
 * The challenge's own message continues through the first-case preparation exactly as before, while a
 * later message of the same conversation is an ordinary follow-up turn: it is attached to the case the
 * conversation already names and never prepares a second issuance intent.
 */
test('a challenge for another message makes the turn a follow-up, not a second preparation', async () => {
  const store = new FakeWorkStore();
  store.seedBound();
  // The conversation's proof was started for an earlier message; this candidate is a later one.
  store.challenge = { clientMessageId: '55555555-5555-4555-8555-5555555555aa' };

  const summary = await store.processor().tick();

  // With no follow-up seam composed there is no guard ledger to record the inbound's link, so the
  // second transaction pauses before it writes anything of the admission: the turn is left exactly
  // as it stands, nothing is drafted, withheld or sent, and no post-proof materialization is made.
  assert.deepEqual(summary?.outcomes, [
    { kind: 'paused', conversationId: CONVERSATION_ID, reason: 'guard_unavailable' },
  ]);
  assert.equal(summary?.replied, 0);
  assert.equal(summary?.prepared, 0);
  assert.equal(store.materialized.length, 0, 'the admission writes no inbound without its seam');
  assert.equal(store.calls.includes('prepare'), false, 'no second issuance intent is prepared');
  assert.equal(store.issuances.length, 0);
  // The case it belongs to is the one the conversation already named: no second case is opened.
  assert.equal(store.conversations.get(CONVERSATION_ID)?.caseId, CASE_ID);
  // One stage only: the admission pauses before it materializes or binds.
  assert.equal(store.binds.length, 0);
});

test('the challenge that names this message keeps the first-case preparation', async () => {
  const store = new FakeWorkStore();
  store.seedBound();
  store.challenge = { clientMessageId: CLIENT_MESSAGE_ID };

  const summary = await store.processor().tick();

  assert.deepEqual(summary?.outcomes, [
    { kind: 'awaiting_verification', conversationId: CONVERSATION_ID, caseId: CASE_ID, replayed: false },
  ]);
  assert.equal(summary?.prepared, 1);
  assert.equal(summary?.replied, 0);
  assert.equal(store.calls.includes('prepare'), true);
});

/**
 * An attached conversation whose challenge read answers nothing is not first-case work by default.
 *
 * Its own issuance is asked first, for the exact identities the lock returned, and only a fact it can
 * classify continues: an issuance nobody could classify — an activation without its record, an
 * ambiguity, a row shape this release does not describe, or an activation whose own challenge is still
 * unreadable on the one bounded retry — pauses the turn having written nothing at all.
 */
test('an unclassifiable issuance pauses the first-case branch before anything is written', async () => {
  for (const issuanceRead of [
    { kind: 'activated_without_history' },
    { kind: 'ambiguous' },
    { kind: 'unresolved' },
    // Activation with its record, but the one bounded re-read still answers nothing: not a stage either.
    historyResolved(),
  ] as const) {
    const store = new FakeWorkStore();
    store.seedBound();
    store.issuanceRead = issuanceRead;

    const summary = await store.processor().tick();

    assert.deepEqual(
      summary?.outcomes,
      [{ kind: 'paused', conversationId: CONVERSATION_ID, reason: 'issuance_unresolved' }],
      issuanceRead.kind,
    );
    assert.equal(summary?.prepared, 0, issuanceRead.kind);
    assert.equal(summary?.replied, 0, issuanceRead.kind);
    // No inbound, no case, no attachment, no issuance intent, no model, no fact read, no handoff.
    assert.equal(store.materialized.length, 0, issuanceRead.kind);
    assert.equal(store.binds.length, 0, issuanceRead.kind);
    assert.equal(store.issuances.length, 0, issuanceRead.kind);
    for (const call of ['prepare', 'stamp', 'reply', 'publish', 'model', 'appointment', 'revision']) {
      assert.equal(store.calls.includes(call), false, `${issuanceRead.kind}: no ${call}`);
    }
    assert.equal(store.gateLinks, 0, issuanceRead.kind);
    assert.equal(store.released, 0, issuanceRead.kind);
    // The issuance row was asked exactly once, and the challenge at most twice (the fallback's retry).
    assert.equal(store.calls.filter((call) => call === 'issuance').length, 1, issuanceRead.kind);
    assert.equal(
      store.challengeReads,
      issuanceRead.kind === 'activated_with_history' ? 2 : 1,
      issuanceRead.kind,
    );
  }
});

test('an activation that carries its history now is read again and answered as the follow-up it is', async () => {
  // The activation committed between the admission's own challenge read and the issuance read, so the
  // turn is a later message of a case that already exists: it is answered as an ordinary follow-up and no
  // second issuance intent is prepared for it.
  const store = new FakeWorkStore();
  store.seedBound();
  store.challenge = { clientMessageId: PROOF_MESSAGE_ID };
  store.challengeVisibleOnRead = 2;
  store.issuanceRead = historyResolved();
  store.followUpComposed = true;

  const summary = await store.processor().tick();

  assert.equal(summary?.outcomes[0]?.kind, 'replied');
  assert.equal(summary?.replied, 1);
  assert.equal(summary?.prepared, 0, 'a follow-up prepares no second issuance intent');
  assert.equal(store.issuances.length, 0);
  assert.equal(store.materialized.length, 1);
  assert.equal(store.published, 1);
  assert.equal(store.challengeReads >= 2, true, 'the one bounded re-read found the activation');
});

test('no issuance row, a prepared issuance and a terminal fact all keep the first-case preparation', async () => {
  // The three answers that are facts a pass may act on: nothing issued yet, the stage the issuance stage
  // still owns, and an issuance that ended before it activated. None of them is an outage, so the turn
  // continues through the first-case preparation exactly as before and the issuance stage answers for it.
  for (const issuanceRead of [
    { kind: 'absent' },
    { kind: 'pending' },
    {
      kind: 'terminal',
      issuance: {
        intentId: '77777777-7777-4777-8777-7777777777aa',
        clientMessageId: CLIENT_MESSAGE_ID,
        state: 'expired',
        terminalAt: new Date(NOW.getTime() - MINUTE),
        expiresAt: new Date(NOW.getTime() - MINUTE),
      },
    },
  ] as const) {
    const store = new FakeWorkStore();
    store.seedBound();
    store.issuanceRead = issuanceRead;

    const summary = await store.processor().tick();

    assert.deepEqual(
      summary?.outcomes,
      [{ kind: 'awaiting_verification', conversationId: CONVERSATION_ID, caseId: CASE_ID, replayed: false }],
      issuanceRead.kind,
    );
    assert.equal(summary?.prepared, 1, issuanceRead.kind);
    assert.equal(store.calls.includes('prepare'), true, issuanceRead.kind);
  }
});

/**
 * A composed follow-up turn is proved before anything of it is written.
 *
 * The seam is the composition's real one, and with it an ordinary turn demands both halves of its
 * credential, the case under the store's lock order, automation's current ownership of that case and
 * the shared attached read authority — before the admitted inbound is materialized or attached, and
 * again at the projection and at publication.
 */

/** The one world a composed follow-up is proved against: a bound case with a completed proof. */
function seededFollowUp(overrides: Partial<FakeWorkStore> = {}): FakeWorkStore {
  const store = new FakeWorkStore();
  store.seedBound();
  // The proof was started for an earlier message, so this candidate is an ordinary follow-up.
  store.challenge = { clientMessageId: PROOF_MESSAGE_ID };
  store.followUpComposed = true;
  Object.assign(store, overrides);
  return store;
}

test('a case automation no longer owns pauses the turn before the inbound is attached', async () => {
  const owners: readonly { readonly kind: 'operator' | 'automation'; readonly ownerId?: string; readonly automationPaused: boolean }[] = [
    { kind: 'operator', automationPaused: false },
    { kind: 'automation', ownerId: OWNER_ID, automationPaused: false },
    { kind: 'automation', automationPaused: true },
  ];

  for (const owner of owners) {
    const store = seededFollowUp();
    store.caseOwner = { ...owner, claimVersion: 1 };

    const summary = await store.processor().tick();

    assert.deepEqual(
      summary?.outcomes,
      [{ kind: 'paused', conversationId: CONVERSATION_ID, reason: 'case_unproven' }],
      `a case that is not automation's own pauses the turn (${JSON.stringify(owner)})`,
    );
    // Nothing of the turn was written: no inbound, no attachment, no guard ledger entry, no answer.
    assert.equal(store.materialized.length, 0);
    assert.equal(store.gateLinks, 0);
    assert.equal(store.published, 0);
    assert.equal(store.recorded.length, 0);
    assert.equal(store.released, 0);
    // The case was reached through the store's lock order, anchor first, and only then read.
    const originLock = store.calls.indexOf(`origin-lock:case`);
    assert.notEqual(originLock, -1);
    assert.ok(originLock < store.calls.indexOf('case'), 'the case anchor is locked before it is read');
  }
});

test('a credential that lost read pauses the follow-up before the inbound is attached', async () => {
  const store = seededFollowUp({ kidScopes: ['conversations_send'] });

  const summary = await store.processor().tick();

  // Both halves are demanded together on the one credential the receipt bound: the send it still has
  // does not carry a turn whose reply the customer may no longer read.
  assert.deepEqual(summary?.outcomes, [
    { kind: 'paused', conversationId: CONVERSATION_ID, reason: 'grant_not_live' },
  ]);
  assert.equal(store.materialized.length, 0);
  assert.equal(store.gateLinks, 0);
  assert.equal(store.binds.length, 0);
});

test('a composed follow-up drafts, publishes and releases its exact slot', async () => {
  const store = seededFollowUp();

  const summary = await store.processor().tick();

  assert.equal(summary?.outcomes[0]?.kind, 'replied');
  assert.equal(summary?.replied, 1);
  assert.equal(summary?.withheld, 0);
  // The admitted inbound is materialized once, attached once and answered once.
  assert.equal(store.materialized.length, 1);
  assert.equal(store.gateLinks, 1);
  assert.equal(store.published, 1);
  assert.equal(store.recorded.length, 1);
  assert.equal(store.released, 1);
  // The case, its link and its origin are the proof path's: no second case is opened and no second
  // issuance intent is prepared for an ordinary turn.
  assert.equal(store.conversations.get(CONVERSATION_ID)?.caseId, CASE_ID);
  assert.equal(store.calls.includes('prepare'), false);
  assert.equal(store.issuances.length, 0);
});

test('a status answer reads the appointment once, after the draft, under the proved scope', async () => {
  const store = seededFollowUp({ draftKind: 'booking_status' });

  const summary = await store.processor().tick();

  assert.equal(summary?.outcomes[0]?.kind, 'replied');
  // Exactly one read, of exactly the scope this turn's proof names: this company, this case and the
  // internal resource reference the view was projected with — never a selector a model or a customer named.
  assert.deepEqual(store.appointmentReads, [
    { companyId: COMPANY_A, caseId: CASE_ID, resourceId: BOOKING_ID },
  ]);
  assert.equal(store.calls.filter((call) => call === 'appointment').length, 1);
  // The draft comes first, and the model's own words are never the schedule: the body the guard decided is
  // this app's copy of the fact it read.
  assert.ok(
    store.calls.indexOf('model') < store.calls.indexOf('appointment'),
    'the read follows the draft',
  );
  assert.deepEqual(store.publishedTexts, [
    bookingStatusCopy({
      kind: 'available',
      appointment: { date: '2026-03-06', startTime: '10:00', timeZone: 'Europe/London' },
    }),
  ]);
});

test('a declined change and an ordinary reply read no appointment at all', async () => {
  for (const kind of ['declined_change', 'reply'] as const) {
    const store = seededFollowUp({ draftKind: kind });

    const summary = await store.processor().tick();

    assert.equal(summary?.outcomes[0]?.kind, 'replied', `${kind}: the turn is answered`);
    // Neither kind is a question about the appointment, so the port is never called and nothing is read.
    assert.deepEqual(store.appointmentReads, [], `${kind}: no appointment was read`);
    assert.equal(store.calls.includes('appointment'), false, `${kind}: the port was never called`);
    // The decline is this app's fixed guarded copy, which offers an adviser and requests nothing; a reply is
    // published as the model wrote it.
    assert.deepEqual(
      store.publishedTexts,
      [kind === 'declined_change' ? BOOKING_CHANGE_DECLINED_TEXT : 'Synthetic reply from the local fixture.'],
      `${kind}: the copy that is published`,
    );
  }
});

test('a proof that moves while the reply is drafted or decided publishes nothing', async () => {
  for (const drift of ['model', 'publication'] as const) {
    const store = seededFollowUp({ drift });

    const summary = await store.processor().tick();

    // The verification this turn was projected under is not the one publication re-proves, so the
    // turn pauses with no new effect: no reply row, no stamped member and no released slot.
    assert.deepEqual(
      summary?.outcomes,
      [{ kind: 'paused', conversationId: CONVERSATION_ID, reason: 'case_unproven' }],
      `a moved proof pauses the turn (${drift})`,
    );
    assert.equal(store.recorded.length, 0, 'no reply is recorded');
    assert.equal(store.released, 0, 'the occupied slot is not released');
    if (drift === 'model') assert.equal(store.published, 0, 'nothing reaches the guard');
    if (drift === 'publication') {
      assert.equal(store.published, 1, 'the guard decided the reply, which is then discarded');
    }
  }
});

test('a withheld inbound closes the turn and releases its exact slot', async () => {
  const store = seededFollowUp({ reviewWithholds: true });

  const summary = await store.processor().tick();

  // The guard's own durable decision closes the turn: no draft, no reply and no copy of the text, and
  // the exact occupied slot is released in the same transaction.
  assert.deepEqual(summary?.outcomes, [
    { kind: 'withheld', conversationId: CONVERSATION_ID, reason: 'transcript_withheld' },
  ]);
  assert.equal(summary?.withheld, 1);
  assert.equal(summary?.replied, 0);
  assert.equal(store.calls.includes('model'), false);
  assert.equal(store.published, 0);
  assert.equal(store.recorded.length, 0);
  assert.equal(store.released, 1);
});

test('a withholding decided under a revision that moved releases nothing', async () => {
  const store = seededFollowUp({ reviewWithholds: true, revisionDriftsAtReview: true });

  const summary = await store.processor().tick();

  // The omission was decided under one revision and would be committed under another, so the turn is
  // left exactly as it stands: nothing is released and no later pass can read a closed turn.
  assert.deepEqual(summary?.outcomes, [
    { kind: 'paused', conversationId: CONVERSATION_ID, reason: 'revision_drift' },
  ]);
  assert.equal(store.released, 0);
  assert.equal(summary?.withheld, 0);
});

test('a proof that moves while the projection fields are decided never reaches the model', async () => {
  // The proof moves after both stored fields were reviewed but before the draft: the exact projected
  // authority is re-proved immediately before the model, so the turn pauses there and the model is
  // never handed a view that no longer stands.
  const store = seededFollowUp({ drift: 'projection' });

  const summary = await store.processor().tick();

  assert.deepEqual(summary?.outcomes, [
    { kind: 'paused', conversationId: CONVERSATION_ID, reason: 'case_unproven' },
  ]);
  assert.equal(store.calls.includes('model'), false, 'the model is not called');
  assert.equal(store.published, 0);
  assert.equal(store.recorded.length, 0);
  assert.equal(store.released, 0, 'the occupied slot stays with the turn');
});

test('a model that drafts nothing pauses the turn instead of closing it as an omission', async () => {
  // The port answered null: no draft, so no guard decision exists to be durable. The turn keeps its
  // slot and pauses, rather than being withheld for a refusal nobody made.
  const store = seededFollowUp({ draftAnswer: null });

  const summary = await store.processor().tick();

  assert.deepEqual(summary?.outcomes, [
    { kind: 'paused', conversationId: CONVERSATION_ID, reason: 'reply_not_published' },
  ]);
  assert.equal(summary?.withheld, 0);
  assert.equal(summary?.replied, 0);
  assert.equal(store.published, 0);
  assert.equal(store.recorded.length, 0);
  assert.equal(store.released, 0);
});

/** The effective proof deadline the activated rows committed, earlier than every other window. */
const PROOF_DEADLINE = new Date(NOW.getTime() + 2 * MINUTE);

/**
 * Both external calls of an ordinary follow-up are gated by the same reproof, taken immediately
 * before each of them on freshly locked rows.
 *
 * The projection is written in one transaction and answered outside it, so the rows the view was
 * written for are demanded again before the model and — for a status answer — once more before the
 * appointment fact. The guard's settings fence is the one slow step of each of those checks, which
 * makes it exactly where a window closes between the projection and the step it gates: the trusted
 * clock is sampled once more after the fence, and the receipt's replay, the conversation's
 * retirement, both halves of the locked credential and the effective deadline of the exact proof the
 * view carries are all judged at that final instant, with an inclusive cutoff.
 */
test('a window that closes while the policy fence is waited for never reaches the model', async () => {
  const rows: readonly {
    readonly label: string;
    readonly effect: FenceEffect;
    /** The pause this row stands for, or null when the turn is still answered. */
    readonly reason: ConversationWorkPause | null;
    readonly proofExpiresAt?: Date;
    readonly receiptReplayExpiresAt?: Date;
  }[] = [
    {
      // The ordinary control: a window one millisecond short of its deadline still drafts, because the
      // check is an inclusive cutoff rather than a refusal of everything near it.
      label: 'one millisecond before the proof deadline',
      effect: { at: 2, to: new Date(PROOF_DEADLINE.getTime() - 1) },
      reason: null,
    },
    {
      // The cutoff itself: a proof exactly at its deadline is over.
      label: 'at the proof deadline',
      effect: { at: 2, to: PROOF_DEADLINE },
      reason: 'case_unproven',
    },
    {
      label: 'at the receipt replay deadline',
      effect: { at: 2, to: REPLAY_EXPIRES_AT },
      reason: 'receipt_not_live',
      proofExpiresAt: new Date(REPLAY_EXPIRES_AT.getTime() + MINUTE),
    },
    {
      label: 'at the conversation retirement',
      effect: { at: 2, to: RETIRE_AT },
      reason: 'conversation_not_live',
      proofExpiresAt: new Date(RETIRE_AT.getTime() + MINUTE),
      receiptReplayExpiresAt: new Date(RETIRE_AT.getTime() + MINUTE),
    },
    {
      // The send half is still granted, so only the explicit read a dispatch needs can refuse here.
      label: 'having lost read while the fence was waited for',
      effect: { at: 2, kidScopes: ['conversations_send'] },
      reason: 'grant_not_live',
    },
  ];

  for (const row of rows) {
    const store = seededFollowUp({ draftKind: 'booking_status' });
    store.proofExpiresAt = row.proofExpiresAt ?? PROOF_DEADLINE;
    if (row.receiptReplayExpiresAt !== undefined) {
      store.receiptReplayExpiresAt = row.receiptReplayExpiresAt;
    }
    store.fenceEffects = [row.effect];

    const summary = await store.processor(() => store.clock).tick();
    const outcome = summary?.outcomes[0];
    const answered = row.reason === null;

    if (row.reason === null) {
      assert.equal(outcome?.kind, 'replied', `${row.label}: the turn is still answered`);
    } else {
      assert.deepEqual(
        outcome,
        { kind: 'paused', conversationId: CONVERSATION_ID, reason: row.reason },
        row.label,
      );
    }
    // Nothing the closed window gates runs: no draft, no appointment fact and no publication, and
    // nothing of the turn is written or released.
    assert.equal(store.calls.includes('model'), answered, `${row.label}: the model`);
    assert.equal(store.calls.includes('appointment'), answered, `${row.label}: the appointment read`);
    assert.equal(
      store.appointmentReads.length,
      answered ? 1 : 0,
      `${row.label}: the appointment facts read`,
    );
    assert.equal(store.published, answered ? 1 : 0, `${row.label}: the guard's publication`);
    assert.equal(store.recorded.length, answered ? 1 : 0, `${row.label}: the reply row`);
    assert.equal(store.released, answered ? 1 : 0, `${row.label}: the occupied slot`);
    // The projection's fence and the dispatch's own are all a paused row ever waited for: the fact and
    // the publication are never reached. An answered turn waits for the fact's in addition, and for the
    // publication's own two — before and after the guard's decision.
    assert.equal(
      store.calls.filter((call) => call === 'fence').length,
      answered ? 5 : 2,
      `${row.label}: the fences waited for`,
    );
    // The admission's own link is the only handoff-shaped write either way: no request, no booking and
    // no transfer is written for a turn that was never answered.
    assert.equal(store.gateLinks, 1, `${row.label}: the guard ledger`);
  }
});

test('a window that closes while the fact fence is waited for reads and publishes nothing', async () => {
  const store = seededFollowUp({ draftKind: 'booking_status' });
  store.proofExpiresAt = PROOF_DEADLINE;
  // The third fence is the appointment fact's own reproof: the draft already ran under the second one,
  // on a window that was still open when the dispatch was allowed.
  store.fenceEffects = [{ at: 3, to: PROOF_DEADLINE }];

  const summary = await store.processor(() => store.clock).tick();

  assert.deepEqual(summary?.outcomes, [
    { kind: 'paused', conversationId: CONVERSATION_ID, reason: 'case_unproven' },
  ]);
  assert.equal(summary?.paused, 1);
  assert.equal(summary?.replied, 0);
  // The draft was allowed once, before the window closed, and is discarded unread: the fact the answer
  // would have been rendered from is never read and no copy of it is published.
  assert.equal(store.calls.filter((call) => call === 'model').length, 1);
  assert.equal(store.calls.includes('appointment'), false);
  assert.deepEqual(store.appointmentReads, []);
  assert.deepEqual(store.publishedTexts, []);
  assert.equal(store.published, 0);
  // Nothing of the answer is written, published or released, and the publication's own fence is never
  // waited for: the dispatch check ended the turn before it.
  assert.equal(store.recorded.length, 0);
  assert.equal(store.released, 0);
  assert.equal(store.calls.filter((call) => call === 'fence').length, 3);
  // The admission's own link is the only guard ledger entry: no handoff, no booking and no transfer.
  assert.equal(store.gateLinks, 1);
});

/**
 * The deadline a dispatch judges is the earlier of the two it holds, not only the one the view was
 * prepared under.
 *
 * A view is written under the window the activated rows committed at the projection, and the challenge
 * the dispatch re-proves can answer an earlier effective deadline — a scope or record window that
 * shortened since. Waiting for the dispatch's own fence is exactly where such a window closes, so a
 * check that only re-read the prepared deadline would draft on a proof that has since expired. The
 * earlier of the two ends the turn instead, and the longer prepared window it discards is never
 * expanded by the re-proof either.
 */
test('a deadline that shortens after the view was prepared ends the turn at the dispatch fence', async () => {
  /** The window the projection's own authority read answers: still open when the turn is ended. */
  const preparedDeadline = new Date(NOW.getTime() + 5 * MINUTE);
  const store = seededFollowUp({ draftKind: 'booking_status' });
  store.proofExpiresAt = preparedDeadline;
  store.fenceEffects = [
    // The challenge is re-read with the earlier deadline before the dispatch judges anything, while the
    // view keeps the longer window it was written under.
    { at: 1, proofExpiresAt: PROOF_DEADLINE },
    // The fence the dispatch waits for is where that shorter window closes: the clock reaches exactly
    // the re-proved deadline, still short of the prepared view's own.
    { at: 2, to: PROOF_DEADLINE },
  ];

  const summary = await store.processor(() => store.clock).tick();

  assert.deepEqual(summary?.outcomes, [
    { kind: 'paused', conversationId: CONVERSATION_ID, reason: 'case_unproven' },
  ]);
  // The deadline the view was prepared under was still open at the instant the turn ended: only the
  // earlier, re-proved window refused it.
  assert.ok(store.clock.getTime() < preparedDeadline.getTime(), 'the prepared window was still open');
  // Nothing the closed window gates runs: no draft, no appointment fact and no publication, and nothing
  // of the turn is written or released.
  assert.equal(store.calls.includes('model'), false);
  assert.equal(store.calls.includes('appointment'), false);
  assert.equal(store.published, 0);
  assert.equal(store.recorded.length, 0);
  assert.equal(store.released, 0);
  // The projection's fence and the dispatch's own are the two that were waited for.
  assert.equal(store.calls.filter((call) => call === 'fence').length, 2);
});
