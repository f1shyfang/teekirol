import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  ApiProofCompletion,
  ConciergeStore,
  ConciergeTransactionScope,
  ConversationChallengeIssuanceState,
  ConversationChallengeVerificationStatus,
  IntakeConversation,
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
const CHALLENGE = '66666666-6666-4666-8666-666666666666';
const CLIENT_MESSAGE = '77777777-7777-4777-8777-777777777777';
const VERIFICATION = '88888888-8888-4888-8888-888888888888';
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
   * The conversation's own terminal, never-activated issuance, as the narrow issuance read reports it.
   *
   * It is what a challenge that never activated has instead of a record, and it is only ever returned
   * when no challenge was activated at all — the store's own exclusive shape.
   */
  terminalIssuance: {
    intentId: string;
    clientMessageId: string;
    state: 'expired' | 'unavailable';
    terminalAt: Date;
    expiresAt: Date;
  } | null;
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
    terminalIssuance: null,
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
        if (!state.caseAttached) return null;
        return verificationOf(state);
      },
    },
    proof: {
      async readConversationChallenge(): Promise<Record<string, unknown> | null> {
        if (!state.caseAttached || state.challenge === null) return null;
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
