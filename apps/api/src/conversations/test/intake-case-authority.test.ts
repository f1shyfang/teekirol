import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  ConciergeStore,
  ConversationChallengeIssuanceState,
  ConversationChallengeVerificationStatus,
  ConversationScope,
  IntakeConversation,
} from '@teekirol/db';

import type { WebContentGate } from '../../guardrails/content-gate.js';
import type { ResourceDirectoryPort } from '../../cases/ports.js';
import { ConversationAuthenticator } from '../authenticator.js';
import { ConversationSendService } from '../intake-service.js';
import type { ConversationSessionLock } from '../ports.js';
import { bearerToken, allScopes, storedKid, testKeyrings } from './support.js';

/**
 * The new-admission rule of an already-attached case, on the send service alone.
 *
 * A genuinely new message of a conversation whose case is already open becomes the conversation's
 * next held turn, and the worker answers that turn only on the case's *current* proof. These cases
 * prove the intake decides the same thing before it writes anything: an attached case is proved
 * through the shared read authority first, a case whose proof no longer stands is answered with the
 * contract's `403` and one owned refusal and creates nothing, a challenge that is already over —
 * expired, locked or withheld — with `409 verification_unavailable` and the same one owned refusal,
 * and a first message — no case yet — admits exactly as it always did and asks no directory at all.
 *
 * Everything here is synthetic: the store, the gate, the directory and the credential reader are the
 * service's own dependencies supplied as fakes, the clock is fixed, and no row, socket or database is
 * touched.
 */

const COMPANY = '11111111-1111-4111-8111-111111111111';
const PRINCIPAL = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const OWNER = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CONVERSATION = '33333333-3333-4333-8333-333333333333';
const CLIENT_MESSAGE = '44444444-4444-4444-8444-444444444444';
const CASE = '77777777-7777-4777-8777-777777777777';
const MESSAGE = '55555555-5555-4555-8555-555555555555';
const CHECKPOINT = '66666666-6666-4666-8666-666666666666';
const DECISION = '99999999-9999-4999-8999-999999999999';
const BOOKING = 'cccccccc-0001-4001-8001-cccccccccccc';
const VERIFICATION = 'aaaaaaaa-0001-4001-8001-aaaaaaaaaaaa';
const SUBJECT = 'bbbbbbbb-0001-4001-8001-bbbbbbbbbbbb';
const CHALLENGE_ALIAS = 'dddddddd-0001-4001-8001-dddddddddddd';
const PROOF_MESSAGE = '55555555-5555-4555-8555-5555555555aa';
const RESERVATION = 'aaaaaaaa-0002-4002-8002-aaaaaaaaaaaa';
const ADDRESS = 'web-chat-fixture-address-0001';
const SESSION = 'session-fixture-0001';
const ENDPOINT = 'web_chat_fixture';
const TEXT = 'Synthetic message: is my appointment still booked?';
const NOW = new Date('2030-01-01T00:00:00.000Z');
const MINUTE = 60_000;

/** The conversation's case-attached row: this message is a later one of an already-proved case. */
function conversation(caseId: string | null): IntakeConversation {
  return {
    conversationId: CONVERSATION,
    companyId: COMPANY,
    principalId: PRINCIPAL,
    ownerId: OWNER,
    sessionId: SESSION,
    address: ADDRESS,
    caseId,
    admissionCounter: 1n,
    createdAt: new Date(NOW.getTime() - 10 * MINUTE),
    retireAt: new Date(NOW.getTime() + 30 * 24 * 60 * MINUTE),
    retiredAt: null,
  };
}

/**
 * The conversation's own challenge, as its issuance intent and its record have committed it.
 *
 * `activeChallenge` is the ordinary case: a live, published challenge whose check succeeded and whose
 * success is owed its link. The other worlds are the stages a challenge reaches when it is over.
 */
interface ChallengeFacts {
  readonly issuanceState: ConversationChallengeIssuanceState;
  readonly verificationStatus: ConversationChallengeVerificationStatus;
  readonly expiresAt: Date;
  readonly pendingReservationId: string | null;
}

function activeChallenge(overrides: Partial<ChallengeFacts> = {}): ChallengeFacts {
  return {
    issuanceState: 'active',
    verificationStatus: 'succeeded',
    expiresAt: new Date(NOW.getTime() + 5 * MINUTE),
    pendingReservationId: null,
    ...overrides,
  };
}

interface World {
  /** The case the conversation names; `null` is a conversation whose first message arrives now. */
  readonly caseId?: string | null;
  /** The immutable origin of that case, as the store holds it. */
  readonly origin?: { origin: string; classification: string; capability: string } | null;
  /** The stored verification's expiry, so one case can be proved and another can have lapsed. */
  readonly verificationExpiresAt?: Date;
  /** The stored verification's own status, as the record the challenge activated carries it. */
  readonly verificationStatus?: 'pending' | 'succeeded' | 'expired' | 'failed';
  /** Whether this tenant has no record at all under the challenge's own verification id. */
  readonly verificationAbsent?: boolean;
  /** The conversation's own challenge, or the ordinary active one. */
  readonly challenge?: Partial<ChallengeFacts>;
  /** Whether the trusted directory answers at all. */
  readonly directoryAvailable?: boolean;
  /** The one credential's live scopes: a send-only grant has no read half at all. */
  readonly kidScopes?: readonly ConversationScope[];
}

interface Calls {
  admitted: number;
  reserved: number;
  refusals: string[];
  directory: number;
}

function harness(world: World = {}): {
  readonly send: ConversationSendService;
  readonly calls: Calls;
} {
  const caseId = world.caseId === undefined ? CASE : world.caseId;
  const origin = world.origin === undefined
    ? { origin: 'conversations_v1', classification: 'proven', capability: 'read_and_handoff' }
    : world.origin;
  const verificationExpiresAt = world.verificationExpiresAt ?? new Date(NOW.getTime() + 10 * MINUTE);
  const verificationStatus = world.verificationStatus ?? 'succeeded';
  const challenge = activeChallenge(world.challenge);
  const kidScopes = world.kidScopes ?? allScopes();
  const calls: Calls = { admitted: 0, reserved: 0, refusals: [], directory: 0 };

  const receipt = {
    conversationId: CONVERSATION,
    clientMessageId: CLIENT_MESSAGE,
    companyId: COMPANY,
    principalId: PRINCIPAL,
    messageId: MESSAGE,
    inboundRef: null,
    acceptedAt: NOW,
    admissionOrdinal: 2n,
    admittingKidId: KID,
    eligibleKidId: null,
    witnessDigest: null,
    witnessKeyVersion: null,
    witnessExpiresAt: null,
    checkpointId: CHECKPOINT,
    decisionId: DECISION,
    state: 'accepted' as const,
    replayExpiresAt: new Date(NOW.getTime() + 5 * MINUTE),
    disposedAt: null,
  };

  const tx = {
    intake: {
      lockAccess: async () => ({
        kind: 'locked' as const,
        principal: {
          companyId: COMPANY,
          principalId: PRINCIPAL,
          endpoint: ENDPOINT,
          scopeCeiling: allScopes(),
          retiredAt: null,
        },
        kid: {
          kidId: KID,
          companyId: COMPANY,
          principalId: PRINCIPAL,
          endpoint: ENDPOINT,
          scopes: kidScopes,
          expiresAt: null,
          revokedAt: null,
        },
        ownerId: OWNER,
        conversation: conversation(caseId),
      }),
      // A genuinely new message id and a settled turn: the exact rows the new-admission rule is
      // asked on, after the replay and the occupied-turn branches have both answered nothing.
      readReceipt: async () => null,
      readOccupiedTurn: async () => null,
      reserveAccepted: async () => {
        calls.reserved += 1;
        return {
          kind: 'reserved' as const,
          receipt,
          turn: { conversationId: CONVERSATION, clientMessageId: CLIENT_MESSAGE, reservedAt: NOW },
        };
      },
    },
    // The shared read authority's own reads, on this transaction: the case, its immutable origin,
    // this conversation's challenge and record, and that challenge's completion.
    cases: {
      findById: async () =>
        caseId === null
          ? null
          : {
              companyId: COMPANY,
              caseId,
              workflow: 'update_booking',
              status: 'open',
              request: { summary: 'Synthetic case summary.' },
              owner: { kind: 'automation', claimVersion: 1, automationPaused: false },
              linkedChannels: [
                {
                  channelAddress: { channel: 'web_chat', address: ADDRESS },
                  linkedAt: NOW.toISOString(),
                  verificationId: VERIFICATION,
                },
              ],
            },
    },
    origin: { read: async () => origin },
    proof: {
      readConversationChallenge: async () =>
        caseId === null
          ? null
          : {
              challengeAlias: CHALLENGE_ALIAS,
              caseId,
              clientMessageId: PROOF_MESSAGE,
              verificationId: VERIFICATION,
              expiresAt: challenge.expiresAt,
              issuanceState: challenge.issuanceState,
              activatedAt: new Date(NOW.getTime() - 2 * MINUTE),
              promptedAt: new Date(NOW.getTime() - MINUTE),
              verificationStatus: challenge.verificationStatus,
              pendingReservationId: challenge.pendingReservationId,
              pendingAttemptNumber: null,
              pendingSubmissionId: null,
              pendingSubmissionExpiresAt: null,
              verifiedSubmissionId: null,
            },
      readCompletion: async () => ({ state: 'completed' as const }),
    },
    verifications: {
      findById: async () =>
        caseId === null || world.verificationAbsent === true
          ? null
          : {
              contractVersion: '1.0',
              verificationId: VERIFICATION,
              companyId: COMPANY,
              caseId,
              subjectActorId: SUBJECT,
              workflow: 'update_booking',
              scope: { resourceType: 'booking', resourceId: BOOKING, actions: ['booking.update'] },
              level: 'challenge',
              status: verificationStatus,
              attempts: { used: 1, limit: 5 },
              startedAt: new Date(NOW.getTime() - 5 * MINUTE).toISOString(),
              expiresAt: verificationExpiresAt.toISOString(),
              secretsRecorded: false,
            },
    },
    guard: {},
  };

  const store = {
    transaction: async <T>(_companyId: string, work: (scope: typeof tx) => Promise<T>): Promise<T> =>
      work(tx),
  };

  const contentGate = {
    admitInboundWithin: async () => {
      calls.admitted += 1;
      return { kind: 'admitted' as const, checkpointId: CHECKPOINT, decisionId: DECISION };
    },
    refuseInboundWithin: async (_scope: unknown, input: { readonly reason: string }) => {
      calls.refusals.push(input.reason);
      return 'recorded' as const;
    },
  };

  const directory = {
    describe: async () => {
      calls.directory += 1;
      if (world.directoryAvailable === false) throw new Error('the directory did not answer');
      return {
        kind: 'found' as const,
        ownership: {
          companyId: COMPANY,
          resourceType: 'booking' as const,
          resourceId: BOOKING,
          ownerActorIds: [SUBJECT],
          registeredContacts: [],
        },
      };
    },
    subjectsForContact: async () => [SUBJECT],
  };

  const keyrings = testKeyrings();
  const authenticator = new ConversationAuthenticator({
    store: {
      readCredential: async (kid: string) =>
        kid === KID ? storedKid({ scopes: kidScopes }) : null,
    },
    credentialKeys: keyrings.credentialKeys,
    subjectKeys: keyrings.subjectKeys,
    companyId: COMPANY,
    endpoint: ENDPOINT,
    now: () => NOW,
  });

  return {
    calls,
    send: new ConversationSendService({
      store: store as unknown as ConciergeStore,
      authenticator,
      contentGate: contentGate as unknown as WebContentGate,
      witnessKey: { keyVersion: 'guard-v1', secret: Buffer.alloc(32, 7).toString('base64url') },
      configuredProofs: ['123456'],
      withChatSession: (async (_company, _address, work) => work()) as ConversationSessionLock,
      caseDirectory: directory as unknown as ResourceDirectoryPort,
      now: () => NOW,
    }),
  };
}

function request(): {
  authorization: string;
  subject: string;
  conversationId: string;
  clientMessageId: string;
  text: string;
} {
  return {
    authorization: bearerToken(KID, 'fixture-kid-secret'),
    subject: 'fixture-subject-alpha-0001',
    conversationId: CONVERSATION,
    clientMessageId: CLIENT_MESSAGE,
    text: TEXT,
  };
}

test('a new message of a proved case is admitted on its current proof', async () => {
  const { send, calls } = harness();

  const outcome = await send.send(request());

  assert.equal(outcome.ok, true);
  assert.equal(outcome.status, 202);
  // The case was proved — the trusted directory described the exact resource the verification was
  // scoped to — and only then admitted, with no refusal recorded anywhere.
  assert.equal(calls.directory, 1);
  assert.equal(calls.admitted, 1);
  assert.equal(calls.reserved, 1);
  assert.deepEqual(calls.refusals, []);
});

test('a case whose proof lapsed is refused with one owned decision and no admission', async () => {
  const { send, calls } = harness({ verificationExpiresAt: new Date(NOW.getTime() - MINUTE) });

  const outcome = await send.send(request());

  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.code, 'verification_required');
  assert.equal(outcome.status, 403);
  assert.equal(outcome.reason, 'case_unproven');
  // One owned refusal, written through the guard's own writer; no receipt, no reservation and no
  // guard admission, so the message id is not spent and no turn slot exists.
  assert.deepEqual(calls.refusals, ['verification_required']);
  assert.equal(calls.admitted, 0);
  assert.equal(calls.reserved, 0);
});

test('a case whose Conversations origin no longer stands is refused the same way', async () => {
  for (const origin of [
    null,
    { origin: 'operator_created', classification: 'proven', capability: 'read_and_handoff' },
    { origin: 'conversations_v1', classification: 'unproven', capability: 'read_and_handoff' },
    { origin: 'conversations_v1', classification: 'proven', capability: 'write' },
  ]) {
    const { send, calls } = harness({ origin });

    const outcome = await send.send(request());

    assert.equal(outcome.ok, false, JSON.stringify(origin));
    if (outcome.ok) continue;
    assert.equal(outcome.code, 'verification_required', JSON.stringify(origin));
    assert.deepEqual(calls.refusals, ['verification_required'], JSON.stringify(origin));
    assert.equal(calls.admitted, 0);
    assert.equal(calls.reserved, 0);
  }
});

test('a directory that did not answer is an outage, not a decision about the case', async () => {
  const { send, calls } = harness({ directoryAvailable: false });

  const outcome = await send.send(request());

  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.code, 'temporarily_unavailable');
  // Nothing was decided about the conversation, so nothing was recorded and nothing was admitted.
  assert.deepEqual(calls.refusals, []);
  assert.equal(calls.admitted, 0);
  assert.equal(calls.reserved, 0);
});

test('a send-only grant still admits the message it is allowed to send', async () => {
  // The case's proof is proved *through the case*, not through the caller's scopes: a credential that
  // may only send admits an allowed message of a proved case, and the protected read and reply stay
  // the worker's own receipt-bound read-and-send decision.
  const { send, calls } = harness({ kidScopes: ['conversations_send'] });

  const outcome = await send.send(request());

  assert.equal(outcome.ok, true);
  assert.equal(calls.admitted, 1);
  assert.equal(calls.reserved, 1);
  assert.deepEqual(calls.refusals, []);
});

test('a first message has no case to prove and requests the directory at all', async () => {
  const { send, calls } = harness({ caseId: null });

  const outcome = await send.send(request());

  assert.equal(outcome.ok, true);
  assert.equal(calls.directory, 0);
  assert.equal(calls.admitted, 1);
  assert.equal(calls.reserved, 1);
});

test('a fresh message on a challenge that is over is refused verification_unavailable', async () => {
  // The ways a challenge is over, each with its own persisted rows: one whose window closed, one whose
  // last check failed, one its issuance stage withheld, a success whose own deadline has passed and a
  // success whose issuance ended. Each is a proof refusal on a terminal challenge, so the operation's
  // contract answers `409 verification_unavailable` — and it does so after one owned refusal, with no
  // receipt, no spent message id and no occupied slot.
  const variants = [
    {
      label: 'expired challenge',
      world: {
        verificationStatus: 'expired' as const,
        verificationExpiresAt: new Date(NOW.getTime() - MINUTE),
        challenge: { expiresAt: new Date(NOW.getTime() - MINUTE), verificationStatus: 'expired' as const },
      },
      guard: 'challenge_expired',
      reason: 'challenge_expired',
    },
    {
      label: 'locked challenge',
      world: {
        verificationStatus: 'failed' as const,
        challenge: { verificationStatus: 'failed' as const },
      },
      guard: 'challenge_not_pending',
      reason: 'challenge_settled',
    },
    {
      label: 'withheld issuance',
      world: {
        verificationStatus: 'pending' as const,
        challenge: { issuanceState: 'unavailable' as const, verificationStatus: 'pending' as const },
      },
      guard: 'challenge_not_pending',
      reason: 'challenge_settled',
    },
    {
      // A success whose canonical deadline — here the record's own window inside it — has passed can no
      // longer authorize this turn: it is over, however its record's status still reads.
      label: 'a success past its deadline',
      world: {
        verificationStatus: 'succeeded' as const,
        verificationExpiresAt: new Date(NOW.getTime() - MINUTE),
        challenge: {
          verificationStatus: 'succeeded' as const,
          expiresAt: new Date(NOW.getTime() - MINUTE),
        },
      },
      guard: 'challenge_expired',
      reason: 'challenge_expired',
    },
    {
      // A success whose exact issuance is terminal is withheld rather than expired, whatever its record
      // says: no fresh proof can be requested on it either.
      label: 'a success whose issuance ended',
      world: {
        verificationStatus: 'succeeded' as const,
        verificationExpiresAt: new Date(NOW.getTime() - MINUTE),
        challenge: {
          issuanceState: 'unavailable' as const,
          verificationStatus: 'succeeded' as const,
          expiresAt: new Date(NOW.getTime() - MINUTE),
        },
      },
      guard: 'challenge_not_pending',
      reason: 'challenge_settled',
    },
  ];

  for (const variant of variants) {
    const { send, calls } = harness(variant.world);

    const outcome = await send.send(request());

    assert.equal(outcome.ok, false, variant.label);
    if (outcome.ok) continue;
    assert.equal(outcome.code, 'verification_unavailable', variant.label);
    assert.equal(outcome.status, 409, variant.label);
    assert.equal(outcome.reason, variant.reason, variant.label);
    // The one owned refusal names the terminal stage the challenge reached, and nothing was admitted,
    // reserved or spent beside it.
    assert.deepEqual(calls.refusals, [variant.guard], variant.label);
    assert.equal(calls.admitted, 0, variant.label);
    assert.equal(calls.reserved, 0, variant.label);
  }
});

test('a challenge still being decided keeps the ordinary 403 and creates nothing', async () => {
  // A counted slot the provider may still answer is work in flight, not a challenge that is over: the
  // customer is told to prove the case again, exactly as before.
  const { send, calls } = harness({
    verificationStatus: 'pending',
    challenge: { pendingReservationId: RESERVATION, verificationStatus: 'pending' },
  });

  const outcome = await send.send(request());

  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.code, 'verification_required');
  assert.equal(outcome.status, 403);
  assert.deepEqual(calls.refusals, ['verification_required']);
  assert.equal(calls.admitted, 0);
  assert.equal(calls.reserved, 0);
});

test('an exact own issuance that ended unactivated is terminal, and no record stays ordinary', async () => {
  // An intent that expired or was withheld before activation never wrote a verification record, so the
  // challenge's own terminal stage is all there is to judge — and it is a terminal proof refusal, not
  // lost authority. A challenge whose own intent may still carry it keeps the ordinary 403.
  const ended = harness({
    verificationAbsent: true,
    challenge: { issuanceState: 'unavailable' as const, verificationStatus: 'pending' as const },
  });

  const terminal = await ended.send.send(request());

  assert.equal(terminal.ok, false);
  if (!terminal.ok) {
    assert.equal(terminal.code, 'verification_unavailable');
    assert.equal(terminal.status, 409);
    assert.equal(terminal.reason, 'challenge_settled');
  }
  assert.deepEqual(ended.calls.refusals, ['challenge_not_pending']);
  assert.equal(ended.calls.admitted, 0);
  assert.equal(ended.calls.reserved, 0);
  // No record to describe and no record to bind: the directory is not asked at all.
  assert.equal(ended.calls.directory, 0);

  // An intent that expired before activation is over too.
  const expiredIssuance = harness({
    verificationAbsent: true,
    challenge: { issuanceState: 'expired' as const, verificationStatus: 'pending' as const },
  });

  const expired = await expiredIssuance.send.send(request());

  assert.equal(expired.ok, false);
  if (!expired.ok) {
    assert.equal(expired.code, 'verification_unavailable');
    assert.equal(expired.reason, 'challenge_expired');
  }
  assert.deepEqual(expiredIssuance.calls.refusals, ['challenge_expired']);

  const carried = harness({
    verificationAbsent: true,
    challenge: { issuanceState: 'active' as const, verificationStatus: 'pending' as const },
  });

  const ordinary = await carried.send.send(request());

  assert.equal(ordinary.ok, false);
  if (ordinary.ok) return;
  assert.equal(ordinary.code, 'verification_required');
  assert.equal(ordinary.status, 403);
  assert.deepEqual(carried.calls.refusals, ['verification_required']);
  assert.equal(carried.calls.admitted, 0);
  assert.equal(carried.calls.reserved, 0);
});

test('terminal challenge rows never turn lost case authority into a 409', async () => {
  // The terminal state is the challenge's own, never inferred from a case that is unproven: a case
  // whose Conversations origin no longer stands answers the 403 it always did, however expired the
  // challenge rows beside it are.
  const { send, calls } = harness({
    origin: null,
    verificationStatus: 'expired',
    verificationExpiresAt: new Date(NOW.getTime() - MINUTE),
    challenge: { expiresAt: new Date(NOW.getTime() - MINUTE), verificationStatus: 'expired' },
  });

  const outcome = await send.send(request());

  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.code, 'verification_required');
  assert.deepEqual(calls.refusals, ['verification_required']);
  assert.equal(calls.admitted, 0);
  assert.equal(calls.reserved, 0);
});
