import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  ConciergeStore,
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
 * contract's `403` and one owned refusal and creates nothing, and a first message — no case yet —
 * admits exactly as it always did and asks no directory at all.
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

interface World {
  /** The case the conversation names; `null` is a conversation whose first message arrives now. */
  readonly caseId?: string | null;
  /** The immutable origin of that case, as the store holds it. */
  readonly origin?: { origin: string; classification: string; capability: string } | null;
  /** The stored verification's expiry, so one case can be proved and another can have lapsed. */
  readonly verificationExpiresAt?: Date;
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
              expiresAt: new Date(NOW.getTime() + 5 * MINUTE),
              issuanceState: 'active' as const,
              activatedAt: new Date(NOW.getTime() - 2 * MINUTE),
              promptedAt: new Date(NOW.getTime() - MINUTE),
              verificationStatus: 'succeeded' as const,
              pendingReservationId: null,
              pendingAttemptNumber: null,
              pendingSubmissionId: null,
              pendingSubmissionExpiresAt: null,
              verifiedSubmissionId: null,
            },
      readCompletion: async () => ({ state: 'completed' as const }),
    },
    verifications: {
      findById: async () => ({
        contractVersion: '1.0',
        verificationId: VERIFICATION,
        companyId: COMPANY,
        caseId,
        subjectActorId: SUBJECT,
        workflow: 'update_booking',
        scope: { resourceType: 'booking', resourceId: BOOKING, actions: ['booking.update'] },
        level: 'challenge',
        status: 'succeeded',
        attempts: { used: 1, limit: 5 },
        startedAt: new Date(NOW.getTime() - 5 * MINUTE).toISOString(),
        expiresAt: verificationExpiresAt.toISOString(),
        secretsRecorded: false,
      }),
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
