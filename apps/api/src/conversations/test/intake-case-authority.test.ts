import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  ConciergeStore,
  ConversationChallengeIssuanceState,
  ConversationChallengeState,
  ConversationChallengeVerificationStatus,
  ConversationScope,
  IntakeConversation,
  UnactivatedIssuanceRead,
} from '@teekirol/db';

import type { WebContentGate } from '../../guardrails/content-gate.js';
import type { ResourceDirectoryPort } from '../../cases/ports.js';
import { ConversationAuthenticator } from '../authenticator.js';
import { challengeProofState } from '../case-read-authority.js';
import { ConversationHandoffService } from '../handoff-service.js';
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
/** A trusted verification of this same case that is not the activation's own. */
const OTHER_VERIFICATION = 'aaaaaaaa-0001-4001-8001-aaaaaaaaaaab';
const SUBJECT = 'bbbbbbbb-0001-4001-8001-bbbbbbbbbbbb';
const CHALLENGE_ALIAS = 'dddddddd-0001-4001-8001-dddddddddddd';
const PROOF_MESSAGE = '55555555-5555-4555-8555-5555555555aa';
/** The message another admission already holds the conversation's one turn with. */
const OTHER_MESSAGE = '55555555-5555-4555-8555-5555555555bb';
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
  /**
   * Whether this conversation activated no challenge at all — the shape a never-activated issuance
   * leaves, where the proof read answers nothing and only the issuance lifecycle describes it.
   */
  readonly challengeAbsent?: boolean;
  /**
   * What the bounded issuance read answers when the proof read returned nothing: one of the
   * distinctions only the lifecycle row can make. Default: no issuance row at all.
   */
  readonly issuanceRead?: UnactivatedIssuanceRead;
  /**
   * The read number on which this conversation's activated challenge becomes visible, so one world can
   * model an activation that committed between the challenge read and the issuance read. `1` (the
   * default) is an ordinary read; `2` is an activation that lands in between.
   */
  readonly challengeAppearsOnRead?: number;
  /** The one turn of the conversation another message already holds. */
  readonly occupied?: boolean;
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
  /** How many times this read asked the conversation's own challenge, and the issuance row it asked. */
  challenge: number;
  issuanceInput: unknown;
  /** Every write a handoff would make: the guard fence, the queue read and the queue write. */
  fences: number;
  handoffQueueReads: number;
}

function harness(world: World = {}): {
  readonly send: ConversationSendService;
  readonly handoff: ConversationHandoffService;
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
  const calls: Calls = {
    admitted: 0,
    reserved: 0,
    refusals: [],
    directory: 0,
    challenge: 0,
    issuanceInput: null,
    fences: 0,
    handoffQueueReads: 0,
  };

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
      readOccupiedTurn: async () =>
        world.occupied === true
          ? { conversationId: CONVERSATION, clientMessageId: OTHER_MESSAGE, reservedAt: NOW }
          : null,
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
    // The store's lock order for a case: the tenant anchor first, then the origin it carries. The handoff
    // path takes both before it decides anything about the case.
    origin: {
      read: async () => origin,
      lock: async () => origin,
    },
    // The conversation's own committed issuance: what a challenge the proof read could not describe is
    // answered by, read only when the proof read answered nothing and only for the identities this
    // caller already holds.
    issuance: {
      readUnactivatedIssuance: async (input: {
        readonly companyId: string;
        readonly conversationId: string;
        readonly caseId: string;
        readonly principalId: string;
        readonly ownerId: string;
        readonly address: string;
      }) => {
        calls.issuanceInput = input;
        return world.issuanceRead ?? ({ kind: 'absent' } as const);
      },
    },
    proof: {
      readConversationChallenge: async () => {
        calls.challenge += 1;
        return caseId === null ||
          world.challengeAbsent === true ||
          calls.challenge < (world.challengeAppearsOnRead ?? 1)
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
            };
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
    guard: {
      settings: {
        fence: async () => {
          calls.fences += 1;
        },
        readActive: async () => ({ companyId: COMPANY, revision: 1 }),
      },
    },
    handoffs: {
      listForCase: async () => {
        calls.handoffQueueReads += 1;
        return [];
      },
    },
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
    handoff: new ConversationHandoffService({
      store: store as unknown as ConciergeStore,
      authenticator,
      directory: directory as unknown as ResourceDirectoryPort,
      now: () => NOW,
    }),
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

test('an activated challenge whose own record cannot be resolved is an outage, not a proof stage', async () => {
  // The challenge read proves an activation, and the activation writes its record in the same
  // transaction. A challenge whose record this read cannot resolve therefore describes history that is
  // required and missing, whatever stage the intent now carries: it is neither a pending proof, nor a
  // historical success, nor the never-activated terminal classification — nothing is decided about the
  // case at all, so nothing is recorded, admitted or reserved, and no fresh 409 is invented for it.
  for (const issuanceState of ['active', 'expired', 'unavailable'] as const) {
    const { send, calls } = harness({
      verificationAbsent: true,
      challenge: { issuanceState, verificationStatus: 'pending' as const },
    });

    const outcome = await send.send(request());

    assert.equal(outcome.ok, false, issuanceState);
    if (outcome.ok) continue;
    assert.equal(outcome.code, 'temporarily_unavailable', issuanceState);
    assert.equal(outcome.status, 503, issuanceState);
    assert.deepEqual(calls.refusals, [], issuanceState);
    assert.equal(calls.admitted, 0, issuanceState);
    assert.equal(calls.reserved, 0, issuanceState);
    // No record to describe and no record to bind: the directory is not asked at all.
    assert.equal(calls.directory, 0, issuanceState);
  }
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

/** The exact terminal, never-activated issuance of this conversation, as its lifecycle committed it. */
function terminalIssuance(state: 'expired' | 'unavailable'): UnactivatedIssuanceRead {
  return {
    kind: 'terminal',
    issuance: {
      intentId: '77777777-7777-4777-8777-7777777777aa',
      clientMessageId: PROOF_MESSAGE,
      state,
      terminalAt: new Date(NOW.getTime() - MINUTE),
      expiresAt: new Date(NOW.getTime() - MINUTE),
    },
  };
}

/** The one never-activated terminal fact, as the shared classifier reads it. */
function terminalFact(state: 'expired' | 'unavailable') {
  const read = terminalIssuance(state);
  if (read.kind !== 'terminal') throw new TypeError('a terminal fact was expected');
  return read.issuance;
}

/**
 * An activated issuance whose required history the bounded read could not resolve, and one whose
 * history it resolved on the read after the challenge read had already answered nothing.
 */
const HISTORY_UNRESOLVED: UnactivatedIssuanceRead = { kind: 'activated_without_history' };

/**
 * The activation whose required record resolved, carrying the intent's own admitted message and
 * verification id.
 *
 * Those two are what the bounded re-read has to name beside the case, so a fixture can hand this
 * answer either this conversation's own challenge identities or a trusted same-case pair that is not.
 */
function historyResolved(
  overrides: Partial<
    Pick<Extract<UnactivatedIssuanceRead, { kind: 'activated_with_history' }>, 'clientMessageId' | 'verificationId'>
  > = {},
): Extract<UnactivatedIssuanceRead, { kind: 'activated_with_history' }> {
  return {
    kind: 'activated_with_history',
    clientMessageId: PROOF_MESSAGE,
    verificationId: VERIFICATION,
    ...overrides,
  };
}

const HISTORY_RESOLVED: UnactivatedIssuanceRead = historyResolved();

test('a persisted terminal issuance that never activated is refused verification_unavailable', async () => {
  // The finding: a challenge that expired before its first activation wrote no verification record, so
  // the proof read answers nothing and the mounted query used to report the conversation as still
  // issuing. Its own committed issuance is the fact that describes it — and no fresh proof can be
  // requested on an issuance that already ended — so the contract's `409 verification_unavailable` is
  // the answer, with one owned refusal and nothing consumed beside it.
  for (const variant of [
    {
      state: 'expired' as const,
      guard: 'challenge_expired',
      reason: 'challenge_expired',
    },
    {
      state: 'unavailable' as const,
      guard: 'challenge_not_pending',
      reason: 'challenge_settled',
    },
  ]) {
    const { send, calls } = harness({
      challengeAbsent: true,
      issuanceRead: terminalIssuance(variant.state),
    });

    const outcome = await send.send(request());

    assert.equal(outcome.ok, false, variant.state);
    if (outcome.ok) continue;
    assert.equal(outcome.code, 'verification_unavailable', variant.state);
    assert.equal(outcome.status, 409, variant.state);
    assert.equal(outcome.reason, variant.reason, variant.state);
    // One owned refusal under the terminal stage the fact carries, no admission, no spent message id and
    // no turn: the caller may not retry this delivery against a challenge that is over.
    assert.deepEqual(calls.refusals, [variant.guard], variant.state);
    assert.equal(calls.admitted, 0, variant.state);
    assert.equal(calls.reserved, 0, variant.state);
    // The fact carries no record and no proof, so the directory is never asked about it.
    assert.equal(calls.directory, 0, variant.state);
  }
});

test('no activated challenge and no terminal fact keeps the ordinary 403', async () => {
  // The other half: an issuance that has not ended is the issuance stage's next step. Nothing has
  // terminated, so the customer is asked to prove the case exactly as before.
  const { send, calls } = harness({ challengeAbsent: true, issuanceRead: { kind: 'absent' } });

  const outcome = await send.send(request());

  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.code, 'verification_required');
  assert.equal(outcome.status, 403);
  assert.deepEqual(calls.refusals, ['verification_required']);
  assert.equal(calls.admitted, 0);
  assert.equal(calls.reserved, 0);
});

test('a terminal fact never turns lost case authority into a 409', async () => {
  // Precedence is unchanged: the case is judged before its challenge. An origin that no longer stands
  // is the 403 it always was, however terminal the issuance beside it reads, and the fact is not
  // disclosed as a reason to try again either way.
  const { send, calls } = harness({
    origin: null,
    challengeAbsent: true,
    issuanceRead: terminalIssuance('expired'),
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

test('an activated issuance missing its required history is answered retryably and records nothing', async () => {
  // The exact owned row records an activation whose required relation does not resolve. It is not
  // pending, not a historical success and not a terminal never-activated stage, so no proof refusal may
  // be decided from it and no fresh 409 may be invented: the send rolls the whole intake back and
  // answers the deployment's bounded `503`, so no refusal is recorded, no message id is spent and no
  // turn is taken.
  const { send, calls } = harness({ challengeAbsent: true, issuanceRead: HISTORY_UNRESOLVED });

  const outcome = await send.send(request());

  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.code, 'temporarily_unavailable');
  assert.equal(outcome.status, 503);
  assert.equal(outcome.reason, 'persistence_unavailable');
  assert.equal(typeof outcome.retryAfterSeconds, 'number');
  assert.deepEqual(calls.refusals, []);
  assert.equal(calls.admitted, 0);
  assert.equal(calls.reserved, 0);
  assert.equal(calls.directory, 0);
  // The lifecycle read is asked for exactly the identities this caller already holds, and for nothing a
  // caller could name: one bounded, unscoped lookup never runs.
  assert.deepEqual(calls.issuanceInput, {
    companyId: COMPANY,
    conversationId: CONVERSATION,
    caseId: CASE,
    principalId: PRINCIPAL,
    ownerId: OWNER,
    address: ADDRESS,
  });
});

test('an activation that carries its history now is read again instead of being called missing', async () => {
  // The challenge read answered nothing because the activation committed after it. The issuance row
  // reports that activation *with* the record it requires, so the challenge is read once more and the
  // ordinary decision is taken — never an integrity answer for work that is simply newer than the read.
  const { send, calls } = harness({ challengeAppearsOnRead: 2, issuanceRead: HISTORY_RESOLVED });

  const outcome = await send.send(request());

  assert.equal(outcome.ok, true);
  assert.equal(calls.challenge, 2);
  assert.deepEqual(calls.refusals, []);
  assert.equal(calls.admitted, 1);
  assert.equal(calls.reserved, 1);
});

test('no issuance row and a genuinely prepared issuance keep the ordinary 403', async () => {
  // No row at all, and the one stage the issuance stage still owns: both describe an issuance that has
  // not ended, so the customer is asked to prove the case exactly as before — never a 503, which is
  // reserved for rows nobody could classify.
  for (const issuanceRead of [{ kind: 'absent' }, { kind: 'pending' }] as const) {
    const { send, calls } = harness({ challengeAbsent: true, issuanceRead });

    const outcome = await send.send(request());

    assert.equal(outcome.ok, false, issuanceRead.kind);
    if (outcome.ok) continue;
    assert.equal(outcome.code, 'verification_required', issuanceRead.kind);
    assert.equal(outcome.status, 403, issuanceRead.kind);
    assert.deepEqual(calls.refusals, ['verification_required'], issuanceRead.kind);
    assert.equal(calls.admitted, 0, issuanceRead.kind);
    assert.equal(calls.reserved, 0, issuanceRead.kind);
  }
});

test('an ambiguous or unclassifiable issuance is the same bounded 503 as a missing record', async () => {
  // Two exact candidates and one row whose shape this release cannot classify are as undecidable as an
  // activation without its record: no stage may be read out of them, so the send answers the
  // deployment's bounded unavailability and records nothing at all.
  for (const issuanceRead of [{ kind: 'ambiguous' }, { kind: 'unresolved' }] as const) {
    const { send, calls } = harness({ challengeAbsent: true, issuanceRead });

    const outcome = await send.send(request());

    assert.equal(outcome.ok, false, issuanceRead.kind);
    if (outcome.ok) continue;
    assert.equal(outcome.code, 'temporarily_unavailable', issuanceRead.kind);
    assert.equal(outcome.status, 503, issuanceRead.kind);
    assert.equal(outcome.reason, 'persistence_unavailable', issuanceRead.kind);
    assert.equal(typeof outcome.retryAfterSeconds, 'number', issuanceRead.kind);
    assert.deepEqual(calls.refusals, [], issuanceRead.kind);
    assert.equal(calls.admitted, 0, issuanceRead.kind);
    assert.equal(calls.reserved, 0, issuanceRead.kind);
    assert.equal(calls.directory, 0, issuanceRead.kind);
  }
});

test('an activation whose challenge is still not readable on the one retry is the same bounded 503', async () => {
  // The fallback proved an activation whose record is there, and the one bounded re-read of the
  // conversation's own challenge still answers nothing. That is history this read cannot resolve into a
  // challenge, not an issuance that has not started: the intake rolls back rather than admitting a
  // message to a case nobody could describe, and nothing is written or recorded.
  const { send, calls } = harness({ challengeAbsent: true, issuanceRead: HISTORY_RESOLVED });

  const outcome = await send.send(request());

  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.code, 'temporarily_unavailable');
  assert.equal(outcome.status, 503);
  assert.equal(typeof outcome.retryAfterSeconds, 'number');
  assert.deepEqual(calls.refusals, []);
  assert.equal(calls.admitted, 0);
  assert.equal(calls.reserved, 0);
  assert.equal(calls.directory, 0);
  // Exactly one retry, and no dependence on any identity beyond the ones this caller already holds.
  assert.equal(calls.challenge, 2);
});

test('an activation of another same-case challenge is the same bounded 503 and records nothing', async () => {
  // The fallback proved an activation whose own admitted message, or whose own verification id, is not
  // the one the bounded re-read answers — a trusted sibling activation of this same case. Correlating
  // by the case alone would admit this message under that sibling's issuance, so both are unresolved
  // history: the intake rolls back and answers the deployment's bounded unavailability, with no
  // refusal recorded, no message id spent and no turn taken.
  for (const issuanceRead of [
    historyResolved({ clientMessageId: OTHER_MESSAGE }),
    historyResolved({ verificationId: OTHER_VERIFICATION }),
  ]) {
    const { send, calls } = harness({ challengeAppearsOnRead: 2, issuanceRead });

    const outcome = await send.send(request());

    assert.equal(outcome.ok, false);
    if (outcome.ok) continue;
    assert.equal(outcome.code, 'temporarily_unavailable');
    assert.equal(outcome.status, 503);
    assert.equal(outcome.reason, 'persistence_unavailable');
    assert.equal(typeof outcome.retryAfterSeconds, 'number');
    assert.deepEqual(calls.refusals, []);
    assert.equal(calls.admitted, 0);
    assert.equal(calls.reserved, 0);
    assert.equal(calls.directory, 0);
    // One re-read, and nothing else asked: no optional read follows an unresolved activation.
    assert.equal(calls.challenge, 2);
    assert.equal(calls.fences, 0);
  }
});

test('a handoff on an unclassifiable issuance is one bounded 503 that writes nothing', async () => {
  // The same integrity answer on the mounted handoff path: it is decided before the guard fence and
  // before any queue read, so no queue item, no audit event and no case status is written — and nothing
  // about the row is disclosed.
  const { handoff, calls } = harness({ challengeAbsent: true, issuanceRead: HISTORY_UNRESOLVED });

  const outcome = await handoff.requestHandoff({
    authorization: bearerToken(KID, 'fixture-kid-secret'),
    subject: 'fixture-subject-alpha-0001',
    conversationId: CONVERSATION,
  });

  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.code, 'temporarily_unavailable');
  assert.equal(outcome.status, 503);
  assert.equal(outcome.reason, 'persistence_unavailable');
  assert.equal(typeof outcome.retryAfterSeconds, 'number');
  assert.equal((outcome as { handoff?: unknown }).handoff, undefined);
  assert.equal(calls.fences, 0, 'the guard fence is never reached');
  assert.equal(calls.handoffQueueReads, 0, 'the queue is never read and never written');
  assert.equal(calls.directory, 0);
});

test('an occupied turn answers before any terminal issuance is read', async () => {
  // The occupied-turn refusal keeps its precedence: another message's live turn is answered as
  // `turn_pending`, and neither the proof read nor the issuance fact is consulted for this one.
  const { send, calls } = harness({
    occupied: true,
    challengeAbsent: true,
    issuanceRead: terminalIssuance('expired'),
  });

  const outcome = await send.send(request());

  assert.equal(outcome.ok, false);
  if (outcome.ok) return;
  assert.equal(outcome.code, 'turn_pending');
  assert.equal(outcome.status, 409);
  assert.deepEqual(calls.refusals, ['turn_pending']);
  assert.equal(calls.admitted, 0);
  assert.equal(calls.reserved, 0);
  assert.equal(calls.directory, 0);
});

test('an activated challenge is never described by the pre-activation fact', async () => {
  // The two facts are structurally exclusive in the store, and the classifier keeps that order: an
  // activated challenge is described by itself — answerable, checking or terminal — and the
  // issuance-only fact cannot turn live or already-activated work into a closed challenge.
  const activated: ConversationChallengeState = {
    challengeAlias: CHALLENGE_ALIAS,
    caseId: CASE,
    clientMessageId: PROOF_MESSAGE,
    verificationId: VERIFICATION,
    expiresAt: new Date(NOW.getTime() + 5 * MINUTE),
    issuanceState: 'active',
    activatedAt: new Date(NOW.getTime() - 2 * MINUTE),
    promptedAt: new Date(NOW.getTime() - MINUTE),
    verificationStatus: 'pending',
    pendingReservationId: null,
    pendingAttemptNumber: null,
    pendingSubmissionId: null,
    pendingSubmissionExpiresAt: null,
    verifiedSubmissionId: null,
  };
  const fact = terminalFact('expired');

  assert.equal(
    challengeProofState({ challenge: activated, terminalIssuance: fact, completionState: null, at: NOW }),
    'answerable',
  );
  assert.equal(
    challengeProofState({
      challenge: { ...activated, pendingReservationId: RESERVATION },
      terminalIssuance: fact,
      completionState: null,
      at: NOW,
    }),
    'checking',
  );
  assert.equal(
    challengeProofState({ challenge: null, terminalIssuance: fact, completionState: null, at: NOW }),
    'expired',
  );
  assert.equal(
    challengeProofState({
      challenge: null,
      terminalIssuance: terminalFact('unavailable'),
      completionState: null,
      at: NOW,
    }),
    'locked',
  );
  assert.equal(
    challengeProofState({ challenge: null, terminalIssuance: null, completionState: null, at: NOW }),
    'issuing',
  );
});
