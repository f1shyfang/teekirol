import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  ApiProofCompletion,
  ConciergeStore,
  ConciergeTransactionScope,
  ConversationChallengeIssuanceState,
  ConversationChallengeVerificationStatus,
  IntakeConversation,
  UnactivatedIssuanceRead,
} from '@teekirol/db';

import type { ConversationAuthenticator } from '../authenticator.js';
import type { ResourceDirectoryPort } from '../../cases/ports.js';
import {
  ConversationReadService,
  WITHHELD_MESSAGE_TEXT,
  type TranscriptProjectionPort,
} from '../read-service.js';

/**
 * The attached-case read contract: guarded State and Page over one composition's own rows.
 *
 * These tests use a small in-memory world in place of the store, because what they assert is the
 * *decision* each read makes on the facts it is handed: whether the case authority is proved, which
 * State a set of committed rows produces, which messages a page may report, and what happens when the
 * revision, the credential or the authority moves while a read is in progress. No database is required
 * and none is pretended: the SQL itself is covered by the store's own tests.
 */

const COMPANY = '11111111-1111-4111-8111-111111111111';
const PRINCIPAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OWNER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const CONVERSATION = '33333333-3333-4333-8333-333333333333';
const CASE = '55555555-5555-4555-8555-555555555555';
const OTHER_CASE = '55555555-5555-4555-8555-555555555556';
const CHALLENGE = '66666666-6666-4666-8666-666666666666';
const CLIENT_MESSAGE = '77777777-7777-4777-8777-777777777777';
const VERIFICATION = '88888888-8888-4888-8888-888888888888';
/** A trusted verification of this same case that is not the intent's own. */
const OTHER_VERIFICATION = '88888888-8888-4888-8888-888888888889';
const INBOUND_MESSAGE = '99999999-9999-4999-8999-999999999999';
const PROMPT_MESSAGE = 'abababab-abab-4bab-8bab-abababababab';
const SUBJECT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OTHER_SUBJECT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const BOOKING = '12121212-1212-4212-8212-121212121212';
const RESERVATION = '13131313-1313-4313-8313-131313131313';
/** One canonical public submission identity `S`, as the contract addresses a submission. */
const SUBMISSION = '14141414-1414-4414-8414-141414141414';
const KID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const ENDPOINT = 'web_chat_fixture';
const ADDRESS = 'conversations-address_00000000-0000-4000-8000-000000000001';
const CURSOR_KEY = new Uint8Array(32).fill(11);
const NOW = new Date('2026-03-01T00:00:00.000Z');
const MINUTE = 60_000;

/** The challenge one conversation's own issuance activated: the intent's committed facts. */
interface ChallengeFacts {
  issuanceState: ConversationChallengeIssuanceState;
  activatedAt: Date | null;
  promptedAt: Date | null;
  expiresAt: Date;
  pendingReservationId: string | null;
  pendingAttemptNumber: number | null;
  /** The exact public `S` that waiting slot stored for itself, when it stored one. */
  pendingSubmissionId?: string | null;
  /** The deadline that waiting slot itself was counted under. */
  pendingSubmissionExpiresAt?: Date | null;
  /** The exact public `S` of the slot whose check matched, when it stored one. */
  verifiedSubmissionId?: string | null;
  /** The verification status the intent's own record carries, or the world's when absent. */
  verificationStatus?: ConversationChallengeVerificationStatus;
}

interface World {
  caseAttached: boolean;
  caseStatus: 'open' | 'resolved';
  origin: { origin: string; classification: string; capability: string } | null;
  linkVerificationId: string | null;
  verificationStatus: 'pending' | 'succeeded' | 'expired' | 'failed';
  completionState: 'outstanding' | 'completed' | null;
  challenge: ChallengeFacts | null;
  /**
   * What the bounded issuance read answers when no challenge was read.
   *
   * It is the distinction only the lifecycle row can make: a never-activated terminal intent, an
   * activation whose required history does or does not resolve, or no fact at all. It is only ever
   * asked when the challenge read answered nothing.
   */
  issuanceRead: UnactivatedIssuanceRead;
  /** What the directory says about the exact presentation address. */
  directory: 'holder' | 'private' | 'shared' | 'other' | 'unavailable';
  /** What the directory says about the resource the verification was scoped to. */
  resource: 'owned' | 'absent' | 'foreign' | 'unavailable';
  committed: bigint;
  retired: boolean;
  members: { sequence: bigint; messageId: string; role: 'customer' | 'assistant' | 'adviser' }[];
  messages: Map<string, Record<string, unknown>>;
  /** The guard revision in force: what the projection is keyed by and what the guard stores. */
  revision: number;
  /** A publication that lands while the page is being projected. */
  driftDuringProjection: boolean;
  drifted: boolean;
  withhold: boolean;
  projectionUnavailable: boolean;
  /** How many times the read has locked the caller's rows, and when the grant is revoked. */
  lockCalls: number;
  /** How many times the final disclosure transaction fenced the guard's settings. */
  fenceCalls: number;
  /** What the State read asked past its decision: the handoff hint, and the challenge row it described. */
  handoffReads: number;
  /** The exact identities the bounded issuance read was asked for. */
  issuanceInput: unknown;
  /** How many times this read asked the conversation's own challenge row. */
  challengeReads: number;
  /**
   * The read number on which this conversation's activated challenge becomes visible: `2` models an
   * activation that committed between the authority's first challenge read and its retry.
   */
  challengeAppearsOnRead: number;
  /**
   * The record the challenge's own verification id resolves to: this company's and this case's, none at
   * all, or one that names another case.
   */
  verificationRecord: 'own' | 'absent' | 'other_case';
  /** How many times the optional completion and directory reads were asked. */
  completionReads: number;
  directoryReads: number;
  revokedAfterLocks: number | null;
}

function activeChallenge(overrides: Partial<ChallengeFacts> = {}): ChallengeFacts {
  return {
    issuanceState: 'active',
    activatedAt: new Date(NOW.getTime() - 2 * MINUTE),
    promptedAt: new Date(NOW.getTime() - MINUTE),
    expiresAt: new Date(NOW.getTime() + 5 * MINUTE),
    pendingReservationId: null,
    pendingAttemptNumber: null,
    ...overrides,
  };
}

function world(overrides: Partial<World> = {}): World {
  return {
    caseAttached: true,
    caseStatus: 'open',
    origin: { origin: 'conversations_v1', classification: 'proven', capability: 'read_and_handoff' },
    linkVerificationId: VERIFICATION,
    verificationStatus: 'succeeded',
    completionState: 'completed',
    challenge: activeChallenge(),
    issuanceRead: { kind: 'absent' },
    directory: 'holder',
    resource: 'owned',
    committed: 2n,
    retired: false,
    members: [
      { sequence: 1n, messageId: INBOUND_MESSAGE, role: 'customer' },
      { sequence: 2n, messageId: PROMPT_MESSAGE, role: 'assistant' },
    ],
    messages: new Map<string, Record<string, unknown>>([
      [
        INBOUND_MESSAGE,
        {
          messageId: INBOUND_MESSAGE,
          companyId: COMPANY,
          caseId: CASE,
          delivery: { channel: 'web_chat', receivedAt: NOW.toISOString() },
          from: { channel: 'web_chat', address: ADDRESS },
          contentType: 'text',
          text: 'I need to change my booking.',
        },
      ],
      [
        PROMPT_MESSAGE,
        {
          messageId: PROMPT_MESSAGE,
          companyId: COMPANY,
          caseId: CASE,
          createdAt: NOW.toISOString(),
          to: { channel: 'web_chat', address: ADDRESS },
          status: 'queued',
          content: { kind: 'text', text: 'Please confirm the code I sent you.' },
        },
      ],
    ]),
    revision: 4,
    driftDuringProjection: false,
    drifted: false,
    withhold: false,
    projectionUnavailable: false,
    lockCalls: 0,
    fenceCalls: 0,
    handoffReads: 0,
    issuanceInput: null,
    challengeReads: 0,
    challengeAppearsOnRead: 1,
    verificationRecord: 'own',
    completionReads: 0,
    directoryReads: 0,
    revokedAfterLocks: null,
    ...overrides,
  };
}

/** The exact verification record the challenge activated, at the instant these tests read at. */
function verificationOf(state: World): Record<string, unknown> {
  return {
    contractVersion: '1.0',
    verificationId: VERIFICATION,
    companyId: COMPANY,
    caseId: CASE,
    subjectActorId: SUBJECT,
    workflow: 'update_booking',
    scope: { resourceType: 'booking', resourceId: BOOKING, actions: ['booking.update'] },
    level: 'challenge',
    status: state.verificationStatus,
    attempts: { used: 0, limit: 5 },
    startedAt: new Date(NOW.getTime() - 5 * MINUTE).toISOString(),
    expiresAt: new Date(NOW.getTime() + 10 * MINUTE).toISOString(),
    secretsRecorded: false,
  };
}

function scopeFor(state: World): ConciergeTransactionScope {
  return {
    intake: {
      async lockAccess() {
        state.lockCalls += 1;
        const revoked = state.revokedAfterLocks !== null && state.lockCalls > state.revokedAfterLocks;
        return {
          kind: 'locked' as const,
          principal: {
            companyId: COMPANY,
            principalId: PRINCIPAL,
            endpoint: ENDPOINT,
            scopeCeiling: ['conversations_read' as const],
            retiredAt: null,
          },
          kid: {
            kidId: KID,
            companyId: COMPANY,
            principalId: PRINCIPAL,
            endpoint: ENDPOINT,
            scopes: ['conversations_read' as const],
            expiresAt: null,
            revokedAt: revoked ? NOW : null,
          },
          ownerId: OWNER,
          conversation: conversationOf(state),
        };
      },
    },
    cases: {
      async findById() {
        if (!state.caseAttached) return null;
        return {
          companyId: COMPANY,
          caseId: CASE,
          workflow: 'update_booking',
          status: state.caseStatus,
          linkedChannels:
            state.linkVerificationId === null
              ? []
              : [
                  {
                    channelAddress: { channel: 'web_chat', address: ADDRESS },
                    linkedAt: NOW.toISOString(),
                    verificationId: state.linkVerificationId,
                  },
                ],
        };
      },
    },
    origin: {
      async read() {
        return state.origin;
      },
    },
    // The guard's settings row: the final disclosure transaction fences it and compares the active revision
    // with the one the page was projected under.
    guard: {
      settings: {
        async fence() {
          state.fenceCalls += 1;
        },
        async readActive() {
          return { companyId: COMPANY, revision: state.revision };
        },
      },
    },
    verifications: {
      async findById() {
        if (!state.caseAttached || state.verificationRecord === 'absent') return null;
        const record = verificationOf(state);
        return state.verificationRecord === 'other_case' ? { ...record, caseId: OTHER_CASE } : record;
      },
    },
    issuance: {
      async readUnactivatedIssuance(input: unknown) {
        state.issuanceInput = input;
        return state.issuanceRead;
      },
    },
    proof: {
      async readConversationChallenge(): Promise<Record<string, unknown> | null> {
        state.challengeReads += 1;
        if (
          !state.caseAttached ||
          state.challenge === null ||
          state.challengeReads < state.challengeAppearsOnRead
        ) {
          return null;
        }
        return {
          challengeAlias: CHALLENGE,
          caseId: CASE,
          clientMessageId: CLIENT_MESSAGE,
          verificationId: VERIFICATION,
          expiresAt: state.challenge.expiresAt,
          issuanceState: state.challenge.issuanceState,
          activatedAt: state.challenge.activatedAt,
          promptedAt: state.challenge.promptedAt,
          verificationStatus: state.challenge.verificationStatus ?? state.verificationStatus,
          pendingReservationId: state.challenge.pendingReservationId,
          pendingAttemptNumber: state.challenge.pendingAttemptNumber,
          // The slot's own binding, as the store reports it: the read is told the exact public `S` a
          // slot holds and its deadline, and never re-derives either from the opaque reference.
          pendingSubmissionId: state.challenge.pendingSubmissionId ?? null,
          pendingSubmissionExpiresAt: state.challenge.pendingSubmissionExpiresAt ?? null,
          verifiedSubmissionId: state.challenge.verifiedSubmissionId ?? null,
        };
      },
      async readCompletion(): Promise<Pick<ApiProofCompletion, 'state'> | null> {
        state.completionReads += 1;
        if (state.completionState === null) return null;
        return { state: state.completionState };
      },
    },
    visibility: {
      async readWatermark() {
        return {
          conversationId: CONVERSATION,
          caseId: CASE,
          committed: state.committed,
          retiredAt: state.retired ? NOW : null,
        };
      },
      async readPage(input: { after: bigint | null; watermark: bigint; limit: number }) {
        const rows = state.members.filter(
          (member) =>
            member.sequence <= input.watermark &&
            (input.after === null || member.sequence > input.after),
        );
        return {
          members: rows.slice(0, input.limit).map((member) => ({
            sequence: member.sequence,
            messageId: member.messageId,
            caseId: CASE,
            role: member.role,
            provenance: member.role === 'customer' ? 'receipt_linked_inbound' : 'issued_prompt',
            createdAt: NOW,
          })),
          hasMore: rows.length > input.limit,
        };
      },
      async readLatestHandoff() {
        state.handoffReads += 1;
        return {
          handoffId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
          status: 'requested',
          createdAt: NOW,
        };
      },
    },
    messages: {
      async findById(_companyId: string, messageId: string) {
        return state.messages.get(messageId) ?? null;
      },
    },
  } as unknown as ConciergeTransactionScope;
}

function conversationOf(state: World): IntakeConversation {
  return {
    conversationId: CONVERSATION,
    companyId: COMPANY,
    principalId: PRINCIPAL,
    ownerId: OWNER,
    sessionId: 'conversations-session_00000000-0000-4000-8000-000000000002',
    address: ADDRESS,
    caseId: state.caseAttached ? CASE : null,
    admissionCounter: 1n,
    createdAt: NOW,
    retireAt: new Date(NOW.getTime() + 30 * 24 * 60 * MINUTE),
    retiredAt: state.retired ? NOW : null,
  };
}

function storeFor(state: World): ConciergeStore {
  return {
    async transaction<T>(_companyId: string, work: (tx: ConciergeTransactionScope) => Promise<T>): Promise<T> {
      return work(scopeFor(state));
    },
  } as unknown as ConciergeStore;
}

function authenticatorFor(): ConversationAuthenticator {
  return {
    async authenticate() {
      return {
        ok: true as const,
        request: {
          access: {
            companyId: COMPANY,
            principalId: PRINCIPAL,
            endpoint: ENDPOINT,
            kidId: KID,
            scopes: ['conversations_read' as const],
            authenticatedAt: NOW,
          },
          subjectBindings: [{ keyVersion: 's1', subjectHmac: 'a'.repeat(64), current: true }],
        },
      };
    },
  } as unknown as ConversationAuthenticator;
}

function directoryFor(state: World): ResourceDirectoryPort {
  return {
    async describe() {
      state.directoryReads += 1;
      if (state.resource === 'unavailable') throw new Error('the directory is down');
      if (state.resource === 'absent') return { kind: 'not_found' as const };
      const owner = state.resource === 'foreign' ? OTHER_SUBJECT : SUBJECT;
      return {
        kind: 'found' as const,
        ownership: {
          companyId: COMPANY,
          resourceType: 'booking' as const,
          resourceId: BOOKING,
          ownerActorIds: [owner],
          registeredContacts: [],
        },
      };
    },
    async subjectsForContact() {
      state.directoryReads += 1;
      if (state.directory === 'unavailable') throw new Error('the directory is down');
      if (state.directory === 'shared') return [SUBJECT, OTHER_SUBJECT];
      if (state.directory === 'other') return [OTHER_SUBJECT];
      if (state.directory === 'private') return [];
      return [SUBJECT];
    },
  } as unknown as ResourceDirectoryPort;
}

function projectionFor(state: World): TranscriptProjectionPort {
  return {
    async readRevision() {
      return state.revision;
    },
    async reviewMessage() {
      if (state.driftDuringProjection && !state.drifted) {
        // A publication that lands between the projection of two messages: the final disclosure
        // transaction has to see a different active revision and withhold the whole page.
        state.drifted = true;
        state.revision += 1;
      }
      if (state.projectionUnavailable) return { kind: 'unavailable' as const };
      if (state.withhold) return { kind: 'withhold' as const };
      return { kind: 'keep' as const, text: 'projected text' };
    },
    async reviewCaseRequestSummary() {
      // The attached-case page projects no case summary: this field belongs to the held turn's model input,
      // and it is a separate call so a page can never inherit a verdict taken for that input.
      return { kind: 'keep' as const, text: 'projected summary' };
    },
  };
}

function serviceFor(state: World, attached: boolean): ConversationReadService {
  return new ConversationReadService({
    store: storeFor(state),
    authenticator: authenticatorFor(),
    now: () => NOW,
    attached: attached
      ? {
          directory: directoryFor(state),
          cursorKey: CURSOR_KEY,
          projection: projectionFor(state),
        }
      : null,
  });
}

const REQUEST = {
  authorization: `Bearer tkc_${KID}.secret`,
  subject: 'fixture-subject-alpha-0001',
  conversationId: CONVERSATION,
};

/** The attached State as the tests inspect it beyond its literal type. */
interface AttachedStateBody {
  readonly conversationId: string;
  readonly createdAt: string;
  readonly access: string;
  readonly verificationState: string;
  readonly challenge: { challengeId: string; expiresAt: string } | null;
  readonly retrySubmissionId: string | null;
  readonly handoff: unknown;
}

async function stateOf(read: ConversationReadService): Promise<AttachedStateBody> {
  const outcome = await read.readState(REQUEST);
  assert.equal(outcome.ok, true);
  if (!outcome.ok || outcome.kind !== 'state') return assert.fail('a state was expected');
  return outcome.state as AttachedStateBody;
}

test('a pre-case conversation reads exactly as it did before, with the option composed or not', async () => {
  for (const attached of [false, true]) {
    const state = world({ caseAttached: false });
    const read = serviceFor(state, attached);
    const readState = await read.readState(REQUEST);
    assert.equal(readState.ok, true);
    if (!readState.ok || readState.kind !== 'state') return assert.fail('a state was expected');
    assert.deepEqual(readState.state, {
      conversationId: CONVERSATION,
      createdAt: NOW.toISOString(),
      access: 'empty',
      verificationState: 'none',
      challenge: null,
      retrySubmissionId: null,
      handoff: null,
    });

    const page = await read.readMessages(REQUEST);
    assert.equal(page.ok, true);
    if (!page.ok || page.kind !== 'page') return assert.fail('a page was expected');
    assert.deepEqual(page.page, { messages: [], nextCursor: null });
  }
});

test('a continuation supplied on a pre-case conversation is refused as invalid_cursor', async () => {
  // A well-shaped continuation of an ordinary attached walk: signed by this composition's own cursor
  // key, for this exact C, and still live.
  const walked = world({
    committed: 3n,
    members: [
      { sequence: 1n, messageId: INBOUND_MESSAGE, role: 'customer' },
      { sequence: 2n, messageId: PROMPT_MESSAGE, role: 'assistant' },
      { sequence: 3n, messageId: INBOUND_MESSAGE, role: 'customer' },
    ],
  });
  const walk = serviceFor(walked, true);
  const first = await walk.readMessages({ ...REQUEST, limit: 2 });
  assert.equal(first.ok, true);
  if (!first.ok || first.kind !== 'page') return assert.fail('a page was expected');
  const cursor = (first.page as { nextCursor: string | null }).nextCursor;
  assert.equal(typeof cursor, 'string');
  if (cursor === null) return assert.fail('a cursor was expected');
  // The attached walk continues with it, as it always did.
  const continued = await walk.readMessages({ ...REQUEST, cursor });
  assert.equal(continued.ok, true);
  if (!continued.ok || continued.kind !== 'page') return assert.fail('a page was expected');
  assert.equal((continued.page as { messages: readonly unknown[] }).messages.length, 1);

  // The same C before its first case is bound: the first page is the empty page and hands out no
  // cursor, with the attached option composed or not. No walk of such a C can therefore produce a
  // continuation, so one presented here is refused as the contract's `400 invalid_cursor` instead of
  // being answered as a first page.
  for (const attached of [false, true]) {
    const read = serviceFor(world({ caseAttached: false }), attached);
    for (const limit of [undefined, 2]) {
      const empty = await read.readMessages(limit === undefined ? REQUEST : { ...REQUEST, limit });
      assert.equal(empty.ok, true, `first page, attached=${attached}`);
      if (!empty.ok || empty.kind !== 'page') return assert.fail('a page was expected');
      assert.deepEqual(empty.page, { messages: [], nextCursor: null }, `first page, attached=${attached}`);
    }

    const refused = await read.readMessages({ ...REQUEST, cursor });
    assert.equal(refused.ok, false, `continuation, attached=${attached}`);
    if (refused.ok) continue;
    assert.equal(refused.code, 'invalid_cursor', `continuation, attached=${attached}`);
    assert.equal(refused.reason, 'cursor_mismatch', `continuation, attached=${attached}`);
    assert.equal(refused.status, 400, `continuation, attached=${attached}`);
  }
});

test('an attached case is refused when no attached-read option was composed', async () => {
  const read = serviceFor(world(), false);
  const state = await read.readState(REQUEST);
  assert.deepEqual(state, { ok: true, kind: 'requires_case_authorization' });
  const page = await read.readMessages(REQUEST);
  assert.deepEqual(page, { ok: true, kind: 'requires_case_authorization' });
});

test('authorized attached State reports verified access, no hint and the stored handoff status', async () => {
  const state = await stateOf(serviceFor(world(), true));
  // The State artifact is exactly the seven documented fields, and nothing internal.
  assert.deepEqual(state, {
    conversationId: CONVERSATION,
    createdAt: NOW.toISOString(),
    access: 'verified',
    verificationState: 'verified',
    challenge: null,
    retrySubmissionId: null,
    // The contract's `Handoff` is one field: the persisted status and nothing about the row.
    handoff: { status: 'requested' },
  });
  // The handoff a State reports, and the 200 body `requestHandoff` answers, is exactly `{status}`: the
  // row's identity, the instant it was created and every internal attribute behind it stay in the store.
  assert.deepEqual(Object.keys(state.handoff as object), ['status']);
  assert.equal(JSON.stringify(state).includes('ffffffff-ffff-4fff-8fff-ffffffffffff'), false);
});

test('an incomplete success audit reads locked with checking and the challenge hint', async () => {
  const state = await stateOf(serviceFor(world({ completionState: 'outstanding' }), true));
  assert.equal(state.access, 'locked');
  assert.equal(state.verificationState, 'checking');
  assert.equal(state.challenge?.challengeId, CHALLENGE);
  assert.equal(state.handoff, null);
  assert.equal(state.retrySubmissionId, null);
});

/** The conversation's own never-activated terminal intent, as the bounded issuance read reports it. */
function terminalIssuance(
  state: 'expired' | 'unavailable',
): Extract<UnactivatedIssuanceRead, { kind: 'terminal' }> {
  return {
    kind: 'terminal',
    issuance: {
      intentId: '77777777-7777-4777-8777-7777777777aa',
      clientMessageId: CLIENT_MESSAGE,
      state,
      terminalAt: new Date(NOW.getTime() - MINUTE),
      expiresAt: new Date(NOW.getTime() - MINUTE),
    },
  };
}

/**
 * The activated issuance whose required record joined: the intent's own admitted message and
 * verification id, as the bounded lifecycle read reports them.
 *
 * The caller's one bounded re-read has to name both, so a fixture can hand this answer either the
 * challenge's own identities or a trusted same-case pair that is not that challenge's.
 */
function historyResolved(
  overrides: Partial<
    Pick<Extract<UnactivatedIssuanceRead, { kind: 'activated_with_history' }>, 'clientMessageId' | 'verificationId'>
  > = {},
): Extract<UnactivatedIssuanceRead, { kind: 'activated_with_history' }> {
  return {
    kind: 'activated_with_history',
    clientMessageId: CLIENT_MESSAGE,
    verificationId: VERIFICATION,
    ...overrides,
  };
}

test('an activated issuance whose required history is missing is one bounded 503 and no State', async () => {
  // The conversation's own issuance records an activation whose required record this deployment cannot
  // resolve. No stage may be reported for it, so the read takes its bounded unavailability before it
  // builds a State at all: no 200 body exists, no hint is described and the optional handoff read is
  // never asked. Nothing is written and nothing internal is disclosed.
  const state = world({
    challenge: null,
    issuanceRead: { kind: 'activated_without_history' },
  });

  const refused = await serviceFor(state, true).readState(REQUEST);

  assert.equal(refused.ok, false);
  if (refused.ok) return assert.fail('a refusal was expected');
  assert.equal(refused.code, 'temporarily_unavailable');
  assert.equal(refused.status, 503);
  assert.equal(refused.reason, 'persistence_unavailable');
  assert.equal(typeof refused.retryAfterSeconds, 'number');
  assert.equal((refused as { state?: unknown }).state, undefined);
  assert.equal(state.handoffReads, 0);
  assert.equal(state.completionReads, 0);
  assert.equal(state.directoryReads, 0);
  // The lifecycle read is asked for exactly the conversation, case, principal, owner and private
  // address this read already holds — never for a value a caller could name.
  assert.deepEqual(state.issuanceInput, {
    companyId: COMPANY,
    conversationId: CONVERSATION,
    caseId: CASE,
    principalId: PRINCIPAL,
    ownerId: OWNER,
    address: ADDRESS,
  });
});

test('a page of an activated issuance without its required history is the same bounded 503', async () => {
  // A page is not answered over history the authority could not classify either: no message, no cursor
  // and no partial page, and the optional projections are never reached.
  const state = world({
    challenge: null,
    issuanceRead: { kind: 'activated_without_history' },
  });

  const refused = await serviceFor(state, true).readMessages(REQUEST);

  assert.equal(refused.ok, false);
  if (refused.ok) return assert.fail('a refusal was expected');
  assert.equal(refused.code, 'temporarily_unavailable');
  assert.equal(refused.status, 503);
  assert.equal((refused as { page?: unknown }).page, undefined);
  assert.equal(state.fenceCalls, 0);
});

test('an ambiguity of exact candidates, and a row shape this release cannot classify, are the same 503', async () => {
  // Two exact candidates and one unclassifiable row are neither the stage the issuance stage owns nor
  // the terminal fact: no classification may be invented for them, so both take the bounded
  // unavailability instead of an `issuing` answer nobody committed.
  for (const issuanceRead of [{ kind: 'ambiguous' }, { kind: 'unresolved' }] as const) {
    const state = world({ challenge: null, issuanceRead });

    const refused = await serviceFor(state, true).readState(REQUEST);

    assert.equal(refused.ok, false, issuanceRead.kind);
    if (refused.ok) continue;
    assert.equal(refused.code, 'temporarily_unavailable', issuanceRead.kind);
    assert.equal(refused.status, 503, issuanceRead.kind);
    assert.equal((refused as { state?: unknown }).state, undefined, issuanceRead.kind);
    assert.equal(state.handoffReads, 0, issuanceRead.kind);
    assert.equal(state.completionReads, 0, issuanceRead.kind);
    assert.equal(state.directoryReads, 0, issuanceRead.kind);
  }
});

test('an activation whose challenge is still not readable on the one retry is the same 503', async () => {
  // The fallback proved an activation with its required record, but the one bounded re-read still
  // answers nothing — history this read cannot resolve into a challenge. It is not "issuing", so the
  // read answers its bounded unavailability and describes no State at all.
  const state = world({ challenge: null, issuanceRead: historyResolved() });

  const refused = await serviceFor(state, true).readState(REQUEST);

  assert.equal(refused.ok, false);
  if (refused.ok) return assert.fail('a refusal was expected');
  assert.equal(refused.code, 'temporarily_unavailable');
  assert.equal(refused.status, 503);
  assert.equal((refused as { state?: unknown }).state, undefined);
  // Exactly one retry: the authority's own read and that one re-read, and no State body to build.
  assert.equal(state.challengeReads, 2);
  assert.equal(state.handoffReads, 0);
});

test('a required record that does not resolve for this case short-circuits before the optional reads', async () => {
  // The challenge read proves this intent activated, so the record its activation writes is required. A
  // missing one, or one that names another case, is inconsistent history: it is answered before any
  // optional completion, proof hint or directory call, and no State is disclosed.
  for (const verificationRecord of ['absent', 'other_case'] as const) {
    const state = world({ verificationRecord });

    const refused = await serviceFor(state, true).readState(REQUEST);

    assert.equal(refused.ok, false, verificationRecord);
    if (refused.ok) continue;
    assert.equal(refused.code, 'temporarily_unavailable', verificationRecord);
    assert.equal(refused.status, 503, verificationRecord);
    assert.equal((refused as { state?: unknown }).state, undefined, verificationRecord);
    assert.equal(state.completionReads, 0, verificationRecord);
    assert.equal(state.directoryReads, 0, verificationRecord);
    assert.equal(state.handoffReads, 0, verificationRecord);
  }
});

test('a genuinely prepared issuance is still the ordinary issuing State, never an outage', async () => {
  // The other side of the distinction: a `prepared` (or `contacting`) issuance is the issuance stage's
  // own next step, so the State says so and nothing is called inconsistent.
  const state = world({ challenge: null, issuanceRead: { kind: 'pending' } });

  const body = await stateOf(serviceFor(state, true));

  assert.equal(body.access, 'locked');
  assert.equal(body.verificationState, 'issuing');
  assert.equal(body.challenge, null);
});

test('a never-activated terminal issuance keeps its own classification and is not an outage', async () => {
  // The other half of the distinction: an intent that ended before it ever activated wrote no record,
  // so its terminal stage is an ordinary answer — the State describes it and nothing is called missing.
  const expired = await stateOf(
    serviceFor(world({ challenge: null, issuanceRead: terminalIssuance('expired') }), true),
  );
  assert.equal(expired.access, 'locked');
  assert.equal(expired.verificationState, 'expired');
  assert.equal(expired.challenge, null);

  const withdrawn = await stateOf(
    serviceFor(world({ challenge: null, issuanceRead: terminalIssuance('unavailable') }), true),
  );
  assert.equal(withdrawn.access, 'locked');
  assert.equal(withdrawn.verificationState, 'locked');
});

test('an activation that carries its history now is read again and described ordinarily', async () => {
  // The first challenge read answered nothing because the activation committed after it. The issuance
  // row reports that activation with the record it requires, so the challenge is read once more: the
  // State is the ordinary verified one and no integrity answer is invented for work newer than the read.
  const state = world({ challengeAppearsOnRead: 2, issuanceRead: historyResolved() });

  const body = await stateOf(serviceFor(state, true));

  assert.equal(body.access, 'verified');
  assert.equal(body.verificationState, 'verified');
  // A verified access carries no challenge hint, exactly as it did before the retry existed.
  assert.equal(body.challenge, null);
  // The authority's own read, its retry, and the State body's own read of the challenge it describes.
  assert.equal(state.challengeReads, 3);
});

test('a same-case re-read of another activation is never this issuance and stays unavailable', async () => {
  // The fallback proved an activation whose own admitted message, or whose own verification id, is not
  // the one the bounded re-read answers — a trusted sibling activation of this same case. Correlating
  // by the case alone would describe that sibling as this conversation's own issuance, so both are
  // unresolved history: the bounded unavailability, with no State, no hint and no further read.
  for (const intent of [
    historyResolved({ clientMessageId: PROMPT_MESSAGE }),
    historyResolved({ verificationId: OTHER_VERIFICATION }),
  ]) {
    const state = world({ challengeAppearsOnRead: 2, issuanceRead: intent });

    const refused = await serviceFor(state, true).readState(REQUEST);

    assert.equal(refused.ok, false);
    if (refused.ok) continue;
    assert.equal(refused.code, 'temporarily_unavailable');
    assert.equal(refused.status, 503);
    assert.equal((refused as { state?: unknown }).state, undefined);
    // Exactly one re-read, and nothing decided, described or written past it.
    assert.equal(state.challengeReads, 2);
    assert.equal(state.completionReads, 0);
    assert.equal(state.directoryReads, 0);
    assert.equal(state.handoffReads, 0);
    assert.equal(state.fenceCalls, 0);
  }
});

test('a counted slot still being decided exposes its own exact public S with the checking state', async () => {
  const state = await stateOf(
    serviceFor(
      world({
        directory: 'private',
        linkVerificationId: null,
        verificationStatus: 'pending',
        completionState: null,
        challenge: activeChallenge({
          pendingReservationId: RESERVATION,
          pendingAttemptNumber: 1,
          pendingSubmissionId: SUBMISSION,
          pendingSubmissionExpiresAt: new Date(NOW.getTime() + 4 * MINUTE),
        }),
      }),
      true,
    ),
  );
  assert.equal(state.verificationState, 'checking');
  assert.equal(state.retrySubmissionId, SUBMISSION);
  // The hint is the challenge's own alias and deadline, exactly as before: `S` adds no field.
  assert.deepEqual(state.challenge, {
    challengeId: CHALLENGE,
    expiresAt: new Date(NOW.getTime() + 5 * MINUTE).toISOString(),
  });
  assert.equal(state.handoff, null);
});

test('a counted slot past its own deadline, or one that stored no binding, reports no S', async () => {
  for (const overrides of [
    // The slot's own counted window has closed, so no retry could still settle it.
    { pendingSubmissionExpiresAt: new Date(NOW.getTime() - MINUTE) },
    // A slot written before the public column existed: a slot, and nothing to present again.
    { pendingSubmissionId: null },
    // A deadline this release cannot read is a closed window, never an open one.
    { pendingSubmissionExpiresAt: new Date(Number.NaN) },
  ]) {
    const state = await stateOf(
      serviceFor(
        world({
          directory: 'private',
          linkVerificationId: null,
          verificationStatus: 'pending',
          completionState: null,
          challenge: activeChallenge({
            pendingReservationId: RESERVATION,
            pendingAttemptNumber: 1,
            pendingSubmissionId: SUBMISSION,
            pendingSubmissionExpiresAt: new Date(NOW.getTime() + 4 * MINUTE),
            ...overrides,
          }),
        }),
        true,
      ),
    );
    assert.equal(state.verificationState, 'checking');
    assert.equal(state.challenge?.challengeId, CHALLENGE);
    assert.equal(state.retrySubmissionId, null);
  }

  // The same slot once the challenge itself is past its canonical deadline: nothing is disclosed.
  const expired = await stateOf(
    serviceFor(
      world({
        directory: 'private',
        linkVerificationId: null,
        verificationStatus: 'pending',
        completionState: null,
        challenge: activeChallenge({
          expiresAt: new Date(NOW.getTime() - MINUTE),
          pendingReservationId: RESERVATION,
          pendingAttemptNumber: 1,
          pendingSubmissionId: SUBMISSION,
          pendingSubmissionExpiresAt: new Date(NOW.getTime() + 4 * MINUTE),
        }),
      }),
      true,
    ),
  );
  assert.equal(expired.verificationState, 'checking');
  assert.equal(expired.retrySubmissionId, null);
});

test('an owed success exposes the exact public S of the slot that settled it, and no other', async () => {
  // The success is owed its audit or its turn: the submission that earned it is the only one that can
  // complete it, so its own `S` is the hint.
  const outstanding = await stateOf(
    serviceFor(
      world({
        completionState: 'outstanding',
        challenge: activeChallenge({ verifiedSubmissionId: SUBMISSION }),
      }),
      true,
    ),
  );
  assert.equal(outstanding.access, 'locked');
  assert.equal(outstanding.verificationState, 'checking');
  assert.equal(outstanding.retrySubmissionId, SUBMISSION);

  // The same challenge whose success is already finished: `verified`, and no routing hint at all.
  const finished = await stateOf(
    serviceFor(world({ challenge: activeChallenge({ verifiedSubmissionId: SUBMISSION }) }), true),
  );
  assert.equal(finished.verificationState, 'verified');
  assert.equal(finished.retrySubmissionId, null);

  // A success owed nothing beyond its own published state, whose slot stored no public identity.
  const unbound = await stateOf(
    serviceFor(world({ completionState: 'outstanding', challenge: activeChallenge() }), true),
  );
  assert.equal(unbound.verificationState, 'checking');
  assert.equal(unbound.retrySubmissionId, null);
});

test('a lost authority reads locked with no hint at all', async () => {
  for (const overrides of [
    { directory: 'other' as const },
    { directory: 'shared' as const },
    { resource: 'absent' as const },
    { resource: 'foreign' as const },
    { origin: null },
    { caseStatus: 'resolved' as const },
  ]) {
    const state = await stateOf(serviceFor(world(overrides), true));
    assert.equal(state.access, 'locked');
    assert.equal(state.verificationState, 'unavailable');
    assert.equal(state.challenge, null);
    assert.equal(state.handoff, null);
  }
});

test('a fresh active challenge the customer has not answered yet is answerable and exposes H', async () => {
  // The mandatory positive case: an earned, active issuance whose address is the conversation's own
  // private one, with a pending verification, no link written yet, no completion and zero attempts.
  const state = await stateOf(
    serviceFor(
      world({
        directory: 'private',
        linkVerificationId: null,
        verificationStatus: 'pending',
        completionState: null,
      }),
      true,
    ),
  );
  assert.equal(state.access, 'locked');
  assert.equal(state.verificationState, 'answerable');
  assert.deepEqual(state.challenge, {
    challengeId: CHALLENGE,
    expiresAt: new Date(NOW.getTime() + 5 * MINUTE).toISOString(),
  });
  assert.equal(state.handoff, null);

  // The same pending challenge of an address that is somebody else's holder is not the caller's to
  // answer: H and S stay suppressed.
  const foreign = await stateOf(
    serviceFor(
      world({
        directory: 'other',
        linkVerificationId: null,
        verificationStatus: 'pending',
        completionState: null,
      }),
      true,
    ),
  );
  assert.equal(foreign.verificationState, 'unavailable');
  assert.equal(foreign.challenge, null);
});

test('a pending challenge whose resource is no longer owned shows no hint', async () => {
  const state = await stateOf(
    serviceFor(
      world({
        directory: 'private',
        linkVerificationId: null,
        verificationStatus: 'pending',
        completionState: null,
        resource: 'foreign',
      }),
      true,
    ),
  );
  assert.equal(state.access, 'locked');
  assert.equal(state.verificationState, 'unavailable');
  assert.equal(state.challenge, null);
});

test('the counted reservation commits into checking, and the deadline into expiry', async () => {
  const checking = await stateOf(
    serviceFor(
      world({
        directory: 'private',
        linkVerificationId: null,
        verificationStatus: 'pending',
        completionState: null,
        challenge: activeChallenge({
          pendingReservationId: RESERVATION,
          pendingAttemptNumber: 1,
        }),
      }),
      true,
    ),
  );
  assert.equal(checking.verificationState, 'checking');
  assert.equal(checking.challenge?.challengeId, CHALLENGE);

  const expired = await stateOf(
    serviceFor(
      world({
        directory: 'private',
        linkVerificationId: null,
        verificationStatus: 'pending',
        completionState: null,
        challenge: activeChallenge({ expiresAt: new Date(NOW.getTime() - MINUTE) }),
      }),
      true,
    ),
  );
  assert.equal(expired.verificationState, 'expired');
  assert.equal(expired.challenge, null);

  const revoked = await stateOf(
    serviceFor(
      world({
        directory: 'private',
        linkVerificationId: null,
        verificationStatus: 'pending',
        completionState: null,
        challenge: activeChallenge({ issuanceState: 'unavailable' }),
      }),
      true,
    ),
  );
  assert.equal(revoked.verificationState, 'locked');
  assert.equal(revoked.challenge, null);
});

test('an unregistered private address is carried by the durable link, a shared or foreign one is not', async () => {
  const privateAddress = await stateOf(serviceFor(world({ directory: 'private' }), true));
  assert.equal(privateAddress.access, 'verified');
  assert.equal(privateAddress.verificationState, 'verified');

  const soleForeignHolder = await stateOf(serviceFor(world({ directory: 'other' }), true));
  assert.equal(soleForeignHolder.verificationState, 'unavailable');

  const shared = await stateOf(serviceFor(world({ directory: 'shared' }), true));
  assert.equal(shared.verificationState, 'unavailable');
});

test('a lapsed record is expired and an unusable one is locked, both without a hint', async () => {
  const lapsed = await stateOf(serviceFor(world({ verificationStatus: 'expired' }), true));
  assert.equal(lapsed.access, 'locked');
  assert.equal(lapsed.verificationState, 'expired');
  assert.equal(lapsed.challenge, null);

  const failed = await stateOf(serviceFor(world({ verificationStatus: 'failed' }), true));
  assert.equal(failed.verificationState, 'locked');
  assert.equal(failed.challenge, null);
});

test('a State read that loses the presentation grant before it answers refuses the credential', async () => {
  // The first lock is the read's own decision; the State transaction's lock is the one that finds the
  // kid revoked, so no snapshot taken earlier can be disclosed.
  const state = world({ revokedAfterLocks: 1 });
  const refused = await serviceFor(state, true).readState(REQUEST);
  assert.equal(refused.ok, false);
  if (refused.ok) return assert.fail('a refusal was expected');
  assert.equal(refused.code, 'invalid_credential');
  assert.equal((refused as { state?: unknown }).state, undefined);
});

test('one authorized page reports roles, the fixed withheld sentence and a next cursor', async () => {
  const state = world({
    committed: 3n,
    members: [
      { sequence: 1n, messageId: INBOUND_MESSAGE, role: 'customer' },
      { sequence: 2n, messageId: PROMPT_MESSAGE, role: 'assistant' },
      { sequence: 3n, messageId: INBOUND_MESSAGE, role: 'customer' },
    ],
  });
  const read = serviceFor(state, true);
  const page = await read.readMessages({ ...REQUEST, limit: 2 });
  assert.equal(page.ok, true);
  if (!page.ok || page.kind !== 'page') return assert.fail('a page was expected');
  const attached = page.page as {
    messages: { messageId: string; role: string; text: string; createdAt: string }[];
    nextCursor: string | null;
  };
  assert.equal(attached.messages.length, 2);
  assert.deepEqual(
    attached.messages.map((message) => [message.messageId, message.role]),
    [
      [INBOUND_MESSAGE, 'customer'],
      [PROMPT_MESSAGE, 'assistant'],
    ],
  );
  assert.equal(attached.messages[0]?.text, 'projected text');
  // Nothing but the four reported fields leaves the projection.
  assert.deepEqual(Object.keys(attached.messages[0] ?? {}).sort(), [
    'createdAt',
    'messageId',
    'role',
    'text',
  ]);
  assert.equal(typeof attached.nextCursor, 'string');

  const withheld = serviceFor(world({ withhold: true }), true);
  const second = await withheld.readMessages(REQUEST);
  assert.equal(second.ok, true);
  if (!second.ok || second.kind !== 'page') return assert.fail('a page was expected');
  const secondPage = second.page as { messages: readonly { text: string }[] };
  assert.equal(secondPage.messages[0]?.text, WITHHELD_MESSAGE_TEXT);
});

test('a continuation inherits the walk page size and a crossed one is refused', async () => {
  const state = world({
    committed: 5n,
    members: [
      { sequence: 1n, messageId: INBOUND_MESSAGE, role: 'customer' },
      { sequence: 2n, messageId: PROMPT_MESSAGE, role: 'assistant' },
      { sequence: 3n, messageId: INBOUND_MESSAGE, role: 'customer' },
      { sequence: 4n, messageId: PROMPT_MESSAGE, role: 'assistant' },
      { sequence: 5n, messageId: INBOUND_MESSAGE, role: 'customer' },
    ],
  });
  const read = serviceFor(state, true);
  const first = await read.readMessages({ ...REQUEST, limit: 2 });
  assert.equal(first.ok, true);
  if (!first.ok || first.kind !== 'page') return assert.fail('a page was expected');
  const cursor = (first.page as { nextCursor: string | null }).nextCursor;
  assert.equal(typeof cursor, 'string');
  if (cursor === null) return assert.fail('a cursor was expected');

  // Omitted size: the walk continues at its own two.
  const second = await read.readMessages({ ...REQUEST, cursor });
  assert.equal(second.ok, true);
  if (!second.ok || second.kind !== 'page') return assert.fail('a page was expected');
  const secondPage = second.page as { messages: unknown[]; nextCursor: string | null };
  assert.equal(secondPage.messages.length, 2);
  assert.equal(typeof secondPage.nextCursor, 'string');

  // A different explicit size is a crossed cursor, not a new walk.
  const crossed = await read.readMessages({ ...REQUEST, cursor, limit: 3 });
  assert.equal(crossed.ok, false);
  if (crossed.ok) return assert.fail('a refusal was expected');
  assert.equal(crossed.code, 'invalid_cursor');

  // A tampered cursor is refused before anything is read.
  const tampered = await read.readMessages({ ...REQUEST, cursor: `${cursor.slice(0, 20)}A` });
  assert.equal(tampered.ok, false);
  if (tampered.ok) return assert.fail('a refusal was expected');
  assert.equal(tampered.code, 'invalid_cursor');

  // A cursor of another principal, owner or endpoint is not this read's walk.
  const foreign = new ConversationReadService({
    store: storeFor(state),
    authenticator: {
      async authenticate() {
        return {
          ok: true as const,
          request: {
            access: {
              companyId: COMPANY,
              principalId: PRINCIPAL,
              endpoint: 'sms_otp_fixture',
              kidId: KID,
              scopes: ['conversations_read' as const],
              authenticatedAt: NOW,
            },
            subjectBindings: [{ keyVersion: 's1', subjectHmac: 'a'.repeat(64), current: true }],
          },
        };
      },
    } as unknown as ConversationAuthenticator,
    now: () => NOW,
    attached: {
      directory: directoryFor(state),
      cursorKey: CURSOR_KEY,
      projection: projectionFor(state),
    },
  });
  const crossedOwner = await foreign.readMessages({ ...REQUEST, cursor });
  assert.equal(crossedOwner.ok, false);
  if (crossedOwner.ok) return assert.fail('a refusal was expected');
  assert.equal(crossedOwner.code, 'invalid_cursor');
});

test('a revision change during projection withholds the whole page', async () => {
  const state = world({ driftDuringProjection: true });
  const read = serviceFor(state, true);
  const page = await read.readMessages(REQUEST);
  assert.equal(page.ok, false);
  if (page.ok) return assert.fail('a refusal was expected');
  assert.equal(page.code, 'temporarily_unavailable');
  assert.equal(page.reason, 'revision_drift');
  assert.equal((page as { messages?: unknown }).messages, undefined);
});

test('a projection outage returns no partial page', async () => {
  const read = serviceFor(world({ projectionUnavailable: true }), true);
  const page = await read.readMessages(REQUEST);
  assert.equal(page.ok, false);
  if (page.ok) return assert.fail('a refusal was expected');
  assert.equal(page.code, 'temporarily_unavailable');
  assert.equal(page.reason, 'transcript_unavailable');
});

test('an issued page cursor resumes after the projection dependency is restored', async () => {
  // The ordinary walk of a two-member case, one member per page: the first page hands out a genuine
  // cursor, and the second answers the walk's own terminal member and no further position.
  const state = world();
  const read = serviceFor(state, true);
  const first = await read.readMessages({ ...REQUEST, limit: 1 });
  assert.equal(first.ok, true);
  if (!first.ok || first.kind !== 'page') return assert.fail('a page was expected');
  const cursor = (first.page as { nextCursor: string | null }).nextCursor;
  assert.equal(typeof cursor, 'string');
  if (cursor === null) return assert.fail('a cursor was expected');

  const before = await read.readMessages({ ...REQUEST, cursor });
  assert.equal(before.ok, true);
  if (!before.ok || before.kind !== 'page') return assert.fail('a page was expected');
  const terminal = before.page as {
    messages: readonly { messageId: string; role: string }[];
    nextCursor: string | null;
  };
  assert.deepEqual(
    terminal.messages.map((message) => [message.messageId, message.role]),
    [[PROMPT_MESSAGE, 'assistant']],
  );
  assert.equal(terminal.nextCursor, null);

  // The dependency this page is projected through is the composition's own injected port, and it is
  // down for two bounded retries: the same legitimate cursor answers the typed outage each time.
  state.projectionUnavailable = true;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const refused = await read.readMessages({ ...REQUEST, cursor });
    assert.equal(refused.ok, false, `attempt ${attempt}`);
    if (refused.ok) continue;
    assert.equal(refused.code, 'temporarily_unavailable', `attempt ${attempt}`);
    assert.equal(refused.status, 503, `attempt ${attempt}`);
    assert.equal(refused.reason, 'transcript_unavailable', `attempt ${attempt}`);
    assert.equal(refused.retryAfterSeconds, 1, `attempt ${attempt}`);
    // The whole shape: the typed refusal and nothing of the page, its members or the cursor asked with.
    assert.deepEqual(
      Object.keys(refused).sort(),
      ['code', 'ok', 'reason', 'retryAfterSeconds', 'status'],
      `attempt ${attempt}`,
    );
    assert.equal((refused as { page?: unknown }).page, undefined, `attempt ${attempt}`);
    assert.equal(JSON.stringify(refused).includes(cursor), false, `attempt ${attempt}`);
  }

  // Restored: the identical genuine cursor answers the identical terminal page it answered before.
  state.projectionUnavailable = false;
  const restored = await read.readMessages({ ...REQUEST, cursor });
  assert.equal(restored.ok, true);
  if (!restored.ok || restored.kind !== 'page') return assert.fail('a page was expected');
  assert.deepEqual(restored.page, before.page);
});

test('a page whose authority was revoked after projection is refused whole', async () => {
  const state = world();
  // The first read authorizes; the final re-check then reads a case that lost its link.
  const original = state.linkVerificationId;
  const projection: TranscriptProjectionPort = {
    async readRevision() {
      return 4;
    },
    async reviewMessage() {
      state.linkVerificationId = null;
      return { kind: 'keep' as const, text: 'projected text' };
    },
    async reviewCaseRequestSummary() {
      return { kind: 'keep' as const, text: 'projected summary' };
    },
  };
  const service = new ConversationReadService({
    store: storeFor(state),
    authenticator: authenticatorFor(),
    now: () => NOW,
    attached: { directory: directoryFor(state), cursorKey: CURSOR_KEY, projection },
  });
  assert.equal(original, VERIFICATION);
  const page = await service.readMessages(REQUEST);
  assert.equal(page.ok, false);
  if (page.ok) return assert.fail('a refusal was expected');
  assert.equal(page.code, 'verification_required');
});

test('a page whose presentation grant is revoked before the final check discloses nothing', async () => {
  // The read decision locks once, the page transaction locks again and the final check locks a third
  // time: the kid is revoked for that last one, so the page must not leave the service at all.
  const state = world({ revokedAfterLocks: 2 });
  const page = await serviceFor(state, true).readMessages(REQUEST);
  assert.equal(page.ok, false);
  if (page.ok) return assert.fail('a refusal was expected');
  assert.equal(page.code, 'invalid_credential');
  assert.equal((page as { messages?: unknown }).messages, undefined);
});
