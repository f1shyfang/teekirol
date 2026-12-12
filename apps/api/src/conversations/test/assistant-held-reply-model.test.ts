import assert from 'node:assert/strict';
import { test } from 'node:test';

import type {
  AssistantHeldReplyRequest,
  AssistantHeldReplyResult,
} from '../../concierge/assistant.js';
import {
  createAssistantHeldReplyModel,
  type AssistantHeldReplyTransport,
} from '../assistant-held-reply-model.js';
import {
  HELD_REPLY_CHANNEL,
  HELD_REPLY_DRAFT_KINDS,
  HELD_REPLY_MAX_UNITS,
  type HeldTurnView,
} from '../held-reply.js';

/**
 * The real local assistant as the held-turn model: one proved view, one closed signed request.
 *
 * These are unit tests over the adapter alone — no socket, no service, no database and no store. They name
 * the properties a composition depends on: the request carries exactly the seven view fields plus the
 * adapter's own private scope, the scope is validated before anything is sent, every kind the service may
 * answer with becomes a draft and nothing else, and a body that cannot be published is a rejection rather
 * than a silently trimmed answer.
 *
 * The transport here is a **test-only** stand-in defined in this file. It is never composed by the
 * application; it only records what the adapter sent and returns what a service would.
 */

const COMPANY = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const OTHER_COMPANY = '99999999-9999-4999-8999-999999999998';
const CASE = '22222222-2222-4222-8222-222222222222';
const CONVERSATION = '33333333-3333-4333-8333-333333333333';
const MESSAGE = '44444444-4444-4444-8444-444444444444';
const AT = '2026-12-16T09:00:00.000Z';
const DRAFT = 'I have your request here, and nothing has been changed.';
const SUMMARY = 'Move an appointment to Friday.';

function view(overrides: Partial<HeldTurnView> = {}): HeldTurnView {
  return {
    channel: HELD_REPLY_CHANNEL,
    caseId: CASE,
    conversationId: CONVERSATION,
    messageId: MESSAGE,
    requestedAt: AT,
    text: 'I would like to move my appointment to Friday.',
    requestSummary: SUMMARY,
    ...overrides,
  };
}

/** A test-only transport: it records the request it was handed and returns a fixed answer. */
function transport(result: AssistantHeldReplyResult) {
  const sent: AssistantHeldReplyRequest[] = [];
  const assistant: AssistantHeldReplyTransport = {
    async heldReply(request) {
      sent.push(request);
      return result;
    },
  };
  return { assistant, sent };
}

test('the request carries exactly the view fields and the adapter’s own private scope', async () => {
  const { assistant, sent } = transport({ contractVersion: '1.0', kind: 'reply', text: DRAFT });
  const model = createAssistantHeldReplyModel({ assistant, companyId: COMPANY });

  const draft = await model.draft(view());

  assert.deepEqual(draft, { kind: 'reply', text: DRAFT });
  assert.equal(sent.length, 1);
  const request = sent[0];
  assert.ok(request !== undefined);
  // The whole shape, named: a field the adapter does not name cannot reach the service, and there is no
  // place in it for a case, a sender, a proposal, an operation, a handoff, a proof or a credential.
  assert.deepEqual(Object.keys(request).sort(), [
    'caseId',
    'channel',
    'companyId',
    'contractVersion',
    'conversationId',
    'messageId',
    'requestSummary',
    'requestedAt',
    'text',
  ]);
  // The tenant is the adapter's argument, outside the view, and it is exactly the scope it was given.
  assert.equal(request.companyId, COMPANY);
  assert.notEqual(request.companyId, OTHER_COMPANY);
  assert.deepEqual(request, {
    contractVersion: '1.0',
    companyId: COMPANY,
    channel: HELD_REPLY_CHANNEL,
    caseId: CASE,
    conversationId: CONVERSATION,
    messageId: MESSAGE,
    requestedAt: AT,
    text: 'I would like to move my appointment to Friday.',
    requestSummary: SUMMARY,
  });
});

test('a view with no request summary sends the explicit null rather than dropping the field', async () => {
  const { assistant, sent } = transport({ contractVersion: '1.0', kind: 'clarification', text: DRAFT });
  const model = createAssistantHeldReplyModel({ assistant, companyId: COMPANY });

  await model.draft(view({ requestSummary: null }));

  assert.equal(sent.length, 1);
  const request = sent[0];
  assert.ok(request !== undefined);
  assert.equal('requestSummary' in request, true);
  assert.equal(request.requestSummary, null);
});

test('every kind the service may answer with becomes a draft and nothing else', async () => {
  for (const kind of HELD_REPLY_DRAFT_KINDS) {
    const { assistant } = transport({ contractVersion: '1.0', kind, text: DRAFT });
    const model = createAssistantHeldReplyModel({ assistant, companyId: COMPANY });
    assert.deepEqual(await model.draft(view()), { kind, text: DRAFT }, kind);
  }
  // The draft kinds this seam publishes are one closed list, so a new kind cannot appear on one side only.
  assert.deepEqual([...HELD_REPLY_DRAFT_KINDS], [
    'reply',
    'clarification',
    'declined_change',
    'booking_status',
    'request_handoff',
  ]);
});

test('a request for a person is carried as its own outcome, not as a claim', async () => {
  const { assistant } = transport({
    contractVersion: '1.0',
    kind: 'request_handoff',
    text: "I can't transfer this conversation to a person, and nothing has been transferred.",
  });
  const model = createAssistantHeldReplyModel({ assistant, companyId: COMPANY });

  const draft = await model.draft(view({ text: 'Can I speak to a real person?' }));

  assert.equal(draft.kind, 'request_handoff');
  assert.match(draft.text, /nothing has been transferred/u);
});

test('a body that cannot be published is a rejection, not a trimmed answer', async () => {
  for (const [text, expected] of [
    ['', /no draft text/u],
    ['   ', /no draft text/u],
    ['x'.repeat(HELD_REPLY_MAX_UNITS + 1), /past the reply bound/u],
    // A lone surrogate has no single UTF-8 form, so it is not a body any transcript could hold.
    ['\ud800', /not well-formed Unicode/u],
  ] as const) {
    const { assistant } = transport({ contractVersion: '1.0', kind: 'reply', text });
    const model = createAssistantHeldReplyModel({ assistant, companyId: COMPANY });
    await assert.rejects(model.draft(view()), expected);
  }
});

test('an unusable body is measured in UTF-16 units, the bound the seam publishes under', async () => {
  const atBound = 'x'.repeat(HELD_REPLY_MAX_UNITS);
  const { assistant } = transport({ contractVersion: '1.0', kind: 'reply', text: atBound });
  const model = createAssistantHeldReplyModel({ assistant, companyId: COMPANY });

  assert.deepEqual(await model.draft(view()), { kind: 'reply', text: atBound });
});

test('a transport that fails is not turned into a draft', async () => {
  const assistant: AssistantHeldReplyTransport = {
    async heldReply() {
      throw new Error('the conversation service is unavailable: no response');
    },
  };
  const model = createAssistantHeldReplyModel({ assistant, companyId: COMPANY });

  await assert.rejects(model.draft(view()), /the conversation service is unavailable/u);
});

test('the scope it signs is validated before anything is constructed', () => {
  const assistant: AssistantHeldReplyTransport = {
    async heldReply() {
      throw new Error('never called');
    },
  };

  for (const companyId of [null, undefined, '', 'company', COMPANY.toUpperCase(), OTHER_COMPANY.slice(1)]) {
    assert.throws(
      () => createAssistantHeldReplyModel({ assistant, companyId }),
      (error: unknown) =>
        error instanceof TypeError &&
        error.message.includes('the private company scope it signs'),
      String(companyId),
    );
  }
});
