import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  HELD_REPLY_CHANNEL,
  HELD_REPLY_DRAFT_KINDS,
  HELD_REPLY_MAX_UNITS,
  HELD_TURN_MAX_SUMMARY_UNITS,
  heldReplyMessage,
  heldReplyMessageId,
  heldReplyText,
  heldTurnSummaryCandidate,
  type HeldReplyDraft,
  type HeldReplyModelPort,
  type HeldTurnView,
} from '../held-reply.js';

/**
 * The held-turn reply seam: one closed view, one injected typed port, one total message.
 *
 * These are unit tests over the module alone — no database, no store, no guard and no provider — because
 * this module is the whole surface between an already-proved held turn and a drafted reply. Each test names
 * one property the caller depends on: the view is the allowlist and nothing else, the module ships no model
 * so a composition must inject one, a draft that is not publishable is refused rather than padded, and the
 * message built from a draft carries one fixed next-step claim, the held inbound as its reply target and
 * never a claim the model chose.
 *
 * The model used here is a **test-only** stand-in defined in this file. It is not a shipped model, it is
 * never composed by the application and it exists only to drive the pure functions above.
 */

const COMPANY = '11111111-1111-4111-8111-111111111111';
const CASE = '22222222-2222-4222-8222-222222222222';
const CONVERSATION = '33333333-3333-4333-8333-333333333333';
const CLIENT_MESSAGE = '44444444-4444-4444-8444-444444444444';
const CHALLENGE = '55555555-5555-4555-8555-555555555555';
const MESSAGE = '66666666-6666-4666-8666-666666666666';
const ADDRESS = 'conversation-fixture-address';
const AT = '2026-12-16T09:00:00.000Z';
const REPLY = 'Thanks for the details. I have your request here and will reply in this conversation.';

/** A test-only port: fixed copy, no store, no transport. It proves the seam, it is not a product model. */
function testOnlyModel(text: string): HeldReplyModelPort {
  return {
    async draft() {
      return { kind: 'reply', text };
    },
  };
}

function view(overrides: Partial<HeldTurnView> = {}): HeldTurnView {
  return {
    channel: HELD_REPLY_CHANNEL,
    caseId: CASE,
    conversationId: CONVERSATION,
    messageId: MESSAGE,
    requestedAt: AT,
    text: 'I would like to move my appointment to Friday.',
    requestSummary: 'Move an appointment to Friday.',
    ...overrides,
  };
}

function messageFor(draft: HeldReplyDraft) {
  return heldReplyMessage({
    companyId: COMPANY,
    caseId: CASE,
    address: ADDRESS,
    inReplyToMessageId: MESSAGE,
    messageId: heldReplyMessageId({
      companyId: COMPANY,
      conversationId: CONVERSATION,
      clientMessageId: CLIENT_MESSAGE,
      challengeAlias: CHALLENGE,
    }),
    createdAt: AT,
    draft,
  });
}

test('the view is a closed record of primitives and carries no case, proposal or credential', () => {
  assert.deepEqual(Object.keys(view()).sort(), [
    'caseId',
    'channel',
    'conversationId',
    'messageId',
    'requestSummary',
    'requestedAt',
    'text',
  ]);
  // Nothing in the view is an object the caller could mutate into a case document later.
  for (const value of Object.values(view())) {
    assert.ok(
      value === null || typeof value === 'string',
      'every field of a view is a primitive or the explicit null of an omitted summary',
    );
  }
});

test('the module ships no model: a composition must inject its own port', async () => {
  const seam = await import('../held-reply.js');
  assert.equal('createDeterministicHeldReplyModel' in seam, false, 'no default model is shipped');
  // A port is a plain function of the view and holds nothing it could read, write or call with.
  const model = testOnlyModel(REPLY);
  assert.deepEqual(Object.keys(model), ['draft']);
  assert.equal((await model.draft(view())).text, REPLY);
});

test('a draft the model returned is carried as a body, never as a decision', async () => {
  const message = messageFor(await testOnlyModel(REPLY).draft(view()));

  assert.ok(message !== null);
  assert.equal(message.content.kind, 'text');
  assert.equal(message.content.text, REPLY);
  // One fixed claim kind: a model cannot assert that an operation ran or that an adviser was asked for.
  assert.deepEqual(message.resolutionClaim, { kind: 'next_step', summary: REPLY });
  assert.equal(message.caseId, CASE);
  assert.equal(message.companyId, COMPANY);
  assert.equal(message.to.channel, HELD_REPLY_CHANNEL);
  assert.equal(message.to.address, ADDRESS);
  // The reply answers the held inbound and is queued, not sent: this seam publishes a transcript row only.
  assert.equal(message.inReplyToMessageId, MESSAGE);
  assert.equal(message.status, 'queued');
  assert.equal(message.createdAt, AT);
});

test('the reply id is stable per held turn and distinct across turns', () => {
  const base = {
    companyId: COMPANY,
    conversationId: CONVERSATION,
    clientMessageId: CLIENT_MESSAGE,
    challengeAlias: CHALLENGE,
  };
  const first = heldReplyMessageId(base);
  assert.equal(heldReplyMessageId({ ...base }), first, 'a replay of the same turn names the same row');
  assert.notEqual(heldReplyMessageId({ ...base, clientMessageId: MESSAGE }), first);
  assert.notEqual(heldReplyMessageId({ ...base, challengeAlias: CLIENT_MESSAGE }), first);
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
});

test('the kinds a draft may carry are one closed list', () => {
  assert.deepEqual([...HELD_REPLY_DRAFT_KINDS], [
    'reply',
    'clarification',
    'declined_change',
    'booking_status',
    'request_handoff',
  ]);
});

test('a draft that is not publishable is refused rather than padded', () => {
  assert.equal(heldReplyText({ kind: 'reply', text: '' }), null);
  assert.equal(heldReplyText({ kind: 'reply', text: '   ' }), null);
  assert.equal(
    heldReplyText({ kind: 'reply', text: 'x'.repeat(HELD_REPLY_MAX_UNITS + 1) }),
    null,
  );
  assert.equal(heldReplyText({ kind: 'clarification', text: REPLY }), REPLY);
  // A decline of a booking change is an ordinary body: it publishes as the sentence it is.
  assert.equal(heldReplyText({ kind: 'declined_change', text: REPLY }), REPLY);
  // A request for a person is an outcome, not a body: nothing is published under it in this phase.
  assert.equal(heldReplyText({ kind: 'request_handoff', text: REPLY }), null);
  assert.equal(messageFor({ kind: 'request_handoff', text: REPLY }), null);

  // The message builder is total: a refused draft produces no message at all, never a placeholder body.
  assert.equal(messageFor({ kind: 'reply', text: '' }), null);
});

test('a stored request summary is only ever a bounded candidate for the guard to decide', () => {
  assert.equal(heldTurnSummaryCandidate('  Move an appointment.  '), 'Move an appointment.');
  assert.equal(heldTurnSummaryCandidate('   '), null);
  assert.equal(heldTurnSummaryCandidate(undefined), null);
  assert.equal(heldTurnSummaryCandidate(42), null);
  assert.equal(
    heldTurnSummaryCandidate('x'.repeat(HELD_TURN_MAX_SUMMARY_UNITS)),
    'x'.repeat(HELD_TURN_MAX_SUMMARY_UNITS),
  );
  assert.equal(heldTurnSummaryCandidate('x'.repeat(HELD_TURN_MAX_SUMMARY_UNITS + 1)), null);
});
