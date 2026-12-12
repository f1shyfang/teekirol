import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

import {
  InMemoryChatSessionStore,
  webChatMessageId,
  type ChatSession,
  type InboundMessage,
  type OutboundMessage,
} from '@teekirol/integrations';
import {
  GuardDecisionService,
  createChannelContentGuard,
  createInMemoryGuardStore,
  type InMemoryGuardStore,
} from '@teekirol/guardrails';
import { GUARD_DETECTOR_RELEASE, type GuardSettingsRevision } from '@teekirol/shared-types';

import { createWebContentGate, type WebContentGate } from '../../../guardrails/content-gate.js';
import { createStandaloneReplyPublication } from '../../../guardrails/transcript-writer.js';
import { DevelopmentChatGateway, DEV_BOOKING_ID, WITHHELD_READBACK } from '../dev-gateway.js';

/**
 * The scripted development gateway's own entry points.
 *
 * The route already resolves the session and re-materializes every stored value it shows. These
 * tests cover the gateway called directly, which is how the fixture compositions and the tests
 * drive it: a read resolves the session it was handed against the store, and a confirmation
 * answers with the published projection rather than the sentence beside it.
 */

const COMPANY = '4f3d2c1b-0a99-4b88-8776-655443322110';
const OTHER_COMPANY = '5d4c3b2a-1908-4f7e-8d6c-5b4a39281706';
const NOW = '2026-03-04T02:15:00.000Z';
const KEY = { keyVersion: 'fixture.v1', secret: 'fixture-only-guard-fingerprint-secret-not-for-deployment' };

const revision: GuardSettingsRevision = {
  contractVersion: '1.0',
  companyId: COMPANY,
  revision: 1,
  publishedAt: NOW,
  publishedBy: { kind: 'operator' },
  previousRevision: null,
  limits: {},
  pii: [
    { direction: 'inbound', piiClass: 'email', handling: 'redact' },
    { direction: 'inbound', piiClass: 'phone', handling: 'redact' },
    { direction: 'inbound', piiClass: 'postal_address', handling: 'redact' },
    { direction: 'inbound', piiClass: 'person_name', handling: 'redact' },
    { direction: 'outbound', piiClass: 'email', handling: 'redact' },
    { direction: 'outbound', piiClass: 'phone', handling: 'redact' },
    { direction: 'outbound', piiClass: 'postal_address', handling: 'redact' },
    { direction: 'outbound', piiClass: 'person_name', handling: 'redact' },
  ],
  detectorRelease: GUARD_DETECTOR_RELEASE,
};

interface Harness {
  readonly gateway: DevelopmentChatGateway;
  readonly gate: WebContentGate;
  readonly sessions: InMemoryChatSessionStore;
  readonly store: InMemoryGuardStore;
  /** Every reply the scripted publication actually kept, in order. */
  readonly published: OutboundMessage[];
}

function harness(options: { readonly withhold?: boolean } = {}): Harness {
  const store = createInMemoryGuardStore();
  store.seedRevision(revision);
  const decisions = new GuardDecisionService({
    store: store.unitOfWork,
    clock: { now: () => NOW },
    ids: { next: () => randomUUID() },
  });
  const gate = createWebContentGate({ service: decisions, key: KEY });
  const stand = createStandaloneReplyPublication({ gate });
  const published: OutboundMessage[] = [];
  const publication =
    options.withhold === true
      ? {
          async publish(): Promise<OutboundMessage | null> {
            return null;
          },
        }
      : {
          async publish(message: OutboundMessage): Promise<OutboundMessage | null> {
            const kept = await stand.publish(message);
            if (kept !== null) published.push(kept);
            return kept;
          },
        };
  const sessions = new InMemoryChatSessionStore();
  const gateway = new DevelopmentChatGateway({
    developmentFixture: true,
    clock: { now: () => NOW },
    companyId: COMPANY,
    sessions,
    guard: gate,
    publication,
  });
  return { gateway, gate, sessions, store, published };
}

async function startedSession(
  harnessed: Harness,
  address = 'browser-fixture-01',
): Promise<ChatSession> {
  return harnessed.sessions.create({
    sessionId: randomUUID(),
    companyId: COMPANY,
    address,
    createdAt: NOW,
    authenticatedAt: NOW,
  });
}

/** One submission admitted by the gate, as the route hands it to the gateway. */
async function admittedSubmission(
  harnessed: Harness,
  session: ChatSession,
  text: string,
): Promise<InboundMessage> {
  const clientMessageId = randomUUID();
  const admitted = await harnessed.gate.admitInbound({
    companyId: session.companyId,
    sessionId: session.sessionId,
    address: session.address,
    clientMessageId,
    text,
    receivedAt: NOW,
  });
  assert.notEqual(admitted.kind, 'refused');
  return {
    contractVersion: '1.0',
    messageId: webChatMessageId({
      companyId: session.companyId,
      address: session.address,
      clientMessageId,
    }),
    companyId: session.companyId,
    delivery: {
      channel: 'web_chat',
      deliveryId: clientMessageId,
      receivedAt: NOW,
      provider: 'web-chat',
      authenticated: true,
      attempts: 1,
    },
    from: { channel: 'web_chat', address: session.address },
    ...(session.caseId === undefined ? {} : { caseId: session.caseId }),
    contentType: 'text',
    text,
    consent: { status: 'not_requested' },
  };
}

test('a read resolves the session it was handed against the stored one', async () => {
  const harnessed = harness();
  const session = await startedSession(harnessed);
  await harnessed.gateway.accept({
    sessionId: session.sessionId,
    message: await admittedSubmission(harnessed, session, 'Move my booking to Friday please'),
  });

  // The stored session reaches its own conversation: still unverified, so it is named and held.
  const reached = await harnessed.gateway.load({ session, now: NOW });
  assert.equal(reached.kind, 'locked');
  if (reached.kind !== 'locked') return;
  assert.equal(reached.caseId.length > 0, true);

  // A caller-asserted address does not: it names a conversation this session never had.
  assert.deepEqual(
    await harnessed.gateway.load({ session: { ...session, address: 'someone-else' }, now: NOW }),
    { kind: 'no_case' },
  );
  // Nor does another tenant, or an identifier the store does not hold.
  assert.deepEqual(
    await harnessed.gateway.load({ session: { ...session, companyId: OTHER_COMPANY }, now: NOW }),
    { kind: 'no_case' },
  );
  assert.deepEqual(
    await harnessed.gateway.load({ session: { ...session, sessionId: randomUUID() }, now: NOW }),
    { kind: 'no_case' },
  );
});

/** The case one accepted conversation was opened for. */
async function verifiedConversation(harnessed: Harness, session: ChatSession): Promise<{
  readonly caseId: string;
  readonly proposalId: string;
  readonly parametersDigest: string;
}> {
  await harnessed.gateway.accept({
    sessionId: session.sessionId,
    message: await admittedSubmission(harnessed, session, 'Move my booking to Friday please'),
  });
  const held = await harnessed.gateway.load({ session, now: NOW });
  assert.equal(held.kind, 'locked');
  if (held.kind !== 'locked') throw new Error('the conversation was not held for verification');
  const verified = await harnessed.gateway.verify({
    session,
    caseId: held.caseId,
    action: 'booking.update',
    resourceId: DEV_BOOKING_ID,
    code: '123456',
    now: NOW,
  });
  assert.equal(verified.outcome, 'verified');
  const visible = await harnessed.gateway.load({ session, now: NOW });
  assert.equal(visible.kind, 'visible');
  if (visible.kind !== 'visible') throw new Error('the conversation was not visible');
  const proposal = visible.snapshot.proposal;
  if (proposal === undefined) throw new Error('the conversation has no proposal');
  return {
    caseId: held.caseId,
    proposalId: proposal.proposalId,
    parametersDigest: proposal.parametersDigest,
  };
}

test('a confirmation answers with the published projection, never the planned sentence', async () => {
  const harnessed = harness();
  const session = await startedSession(harnessed);
  const conversation = await verifiedConversation(harnessed, session);

  const confirmed = await harnessed.gateway.confirm({ session, ...conversation, now: NOW });

  // The published readback is what the customer is told, byte for byte.
  const readback = harnessed.published.at(-1);
  assert.notEqual(readback, undefined);
  assert.equal(confirmed.outcome, 'confirmed');
  assert.equal(confirmed.detail, readback?.content.text);
  assert.equal(confirmed.operation?.status, 'confirmed');
  assert.equal(confirmed.operation?.requiresReconciliation, false);
});

test('a synthetic operation id is laid out so the guard admits its exact claim', async () => {
  // `scanContent` reads a run of eight or more digits between hyphens as a phone number, and a
  // hex id derived from this address's suffix contains one. The reply is then withheld and the
  // conversation can never show a confirmed outcome, so the synthetic id is laid out with hex
  // letters between its digits. This suffix is the one that reproduced the withheld readback.
  const harnessed = harness();
  const session = await startedSession(harnessed, 'browser-fixture-000000a5');
  const conversation = await verifiedConversation(harnessed, session);

  const confirmed = await harnessed.gateway.confirm({ session, ...conversation, now: NOW });

  assert.equal(confirmed.outcome, 'confirmed');
  assert.equal(confirmed.operation?.status, 'confirmed');
  const readback = harnessed.published.at(-1);
  assert.notEqual(readback, undefined);
  assert.equal(readback?.resolutionClaim.kind, 'action_confirmed');
  assert.equal(confirmed.detail, readback?.content.text);
});

test('a withheld readback leaves the operation status and a fixed status', async () => {
  const harnessed = harness({ withhold: true });
  const session = await startedSession(harnessed);
  const conversation = await verifiedConversation(harnessed, session);

  const confirmed = await harnessed.gateway.confirm({ session, ...conversation, now: NOW });

  // Nothing was published, so the planned sentence is not shown in its place.
  assert.equal(confirmed.detail, WITHHELD_READBACK);
  assert.equal(confirmed.detail.includes('Reference'), false);
  // The change itself is still reported: the operation and its status are not a reply.
  assert.equal(confirmed.outcome, 'confirmed');
  assert.equal(confirmed.operation?.status, 'confirmed');
  assert.equal(harnessed.published.length, 0);
});
