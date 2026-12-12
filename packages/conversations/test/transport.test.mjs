/**
 * Ordinary mock-transport tests for the built `@teekirol/conversations` surface.
 *
 * Every request is checked against the preview contract in the checked-in
 * OpenAPI artifact (`openapi/v1.yaml`): URL, method, headers, body bytes,
 * success status, typed failure and caller-managed recovery. The independent
 * artifact audit is separate from these transport checks. The transport is an
 * injected Fetch function that returns `Response` objects, so no server,
 * network, route or fixture flag is involved.
 *
 * All identifiers, subjects, tokens, texts and codes below are synthetic. The
 * suite prints nothing: assertions only, no request or response logging.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import {
  ConversationsAbortError,
  ConversationsClient,
  ConversationsError,
  ConversationsInputError,
  ConversationsNetworkError,
  ConversationsResponseError,
  MAX_LIST_LIMIT,
  MAX_MESSAGE_TEXT_UTF16_UNITS,
  MAX_VERIFICATION_CODE_UTF16_UNITS,
} from '../dist/index.js';

const BASE_URL = 'https://partner.example';
const ORIGIN = 'https://partner.example';
const CONVERSATION_ID = '8f14e45f-ceea-4e3d-a0f2-6b1f2f0a9c31';
const START_KEY = '5b8e1d42-7c3a-4f96-8d21-3e6f9a0b1c47';
const CLIENT_MESSAGE_ID = '2c9b7a10-5d3e-4f8a-9b62-0d4c1e7a35f8';
const CHALLENGE_ID = 'c1a2b3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const SUBMISSION_ID = '9d8c7b6a-5f4e-4d3c-b2a1-0f9e8d7c6b5a';
const MESSAGE_ID = '7a3f2b91-0c6d-4e58-b3a9-1f2d4c6e8a07';
const REQUEST_ID = '0f1e2d3c-4b5a-4697-8c8d-9e0f1a2b3c4d';
const CURSOR = 'v1.k7Qm2c9Rw1sT4bY8nH0pLzXe5VgA3dF6jU';
const CREATED_AT = '2025-01-15T09:30:00.000Z';
const ACCEPTED_AT = '2025-01-15T09:30:02.417Z';
const EXPIRES_AT = '2025-01-15T09:35:00.000Z';
const SUBJECT = 'partner-alias_9f3c2a';
/** Synthetic credential: kid is a canonical lowercase UUID, secret 43 base64url chars. */
const TOKEN = `tkc_${CONVERSATION_ID}.${'A'.repeat(43)}`;

const BASE_HEADERS = {
  accept: 'application/json',
  authorization: `Bearer ${TOKEN}`,
  'x-teekirol-subject': SUBJECT,
};
const JSON_HEADERS = { ...BASE_HEADERS, 'content-type': 'application/json' };

const RECEIPT = {
  conversationId: CONVERSATION_ID,
  clientMessageId: CLIENT_MESSAGE_ID,
  messageId: MESSAGE_ID,
  acceptedAt: ACCEPTED_AT,
  status: 'accepted',
};

/** Named arguments shared by the send and proof cases. */
const RETRY_MESSAGE = { conversationId: CONVERSATION_ID, clientMessageId: CLIENT_MESSAGE_ID };
const RETRY_VERIFICATION = {
  conversationId: CONVERSATION_ID,
  challengeId: CHALLENGE_ID,
  submissionId: SUBMISSION_ID,
};

function send(text) {
  return { conversationId: CONVERSATION_ID, clientMessageId: CLIENT_MESSAGE_ID, text };
}

function submit(code) {
  return { conversationId: CONVERSATION_ID, challengeId: CHALLENGE_ID, submissionId: SUBMISSION_ID, code };
}

/** A Fetch implementation that records each call and scripts each response. */
function createTransport(...steps) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, init });
    const step = steps[Math.min(calls.length - 1, steps.length - 1)];
    return step(url, init, calls.length);
  };
  return { calls, fetch };
}

function createClient(fetch, overrides = {}) {
  return new ConversationsClient({ baseUrl: BASE_URL, token: TOKEN, subject: SUBJECT, fetch, ...overrides });
}

function jsonResponse(status, body, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-request-id': REQUEST_ID, ...headers },
  });
}

function errorResponse(status, code, { requestId = REQUEST_ID, headers = {} } = {}) {
  return jsonResponse(status, { error: { code, requestId } }, headers);
}

function assertTransportDefaults(call) {
  assert.equal(call.init.redirect, 'error');
  assert.equal(call.init.credentials, 'omit');
  assert.equal(call.init.signal, undefined);
}

function assertEmptyBody(call) {
  assert.equal(call.init.body, undefined, 'the request must carry zero body bytes');
  assert.equal(Object.hasOwn(call.init.headers, 'content-type'), false);
  assert.equal(Object.hasOwn(call.init.headers, 'idempotency-key'), false);
}

async function expectInputError(run) {
  await assert.rejects(run, (error) => {
    assert.ok(error instanceof ConversationsInputError, `expected ConversationsInputError, received ${error?.name}`);
    assert.equal(error.code, 'invalid_input');
    assert.equal(error.status, 0);
    return true;
  });
}

describe('operation requests', () => {
  test('startConversation posts the empty start body with the retained key', async () => {
    const transport = createTransport(() => jsonResponse(201, { conversationId: CONVERSATION_ID, createdAt: CREATED_AT }));
    const client = createClient(transport.fetch);

    const started = await client.startConversation({ idempotencyKey: START_KEY });

    assert.deepEqual(started, { conversationId: CONVERSATION_ID, createdAt: CREATED_AT });
    assert.equal(transport.calls.length, 1);
    const [call] = transport.calls;
    assert.equal(call.url, `${ORIGIN}/v1/conversations`);
    assert.equal(call.init.method, 'POST');
    assert.deepEqual(call.init.headers, { ...JSON_HEADERS, 'idempotency-key': START_KEY });
    assert.equal(call.init.body, '{}');
    assertTransportDefaults(call);
  });

  test('sendMessage posts exactly the client message ID and the text', async () => {
    const text = 'My card was declined twice this morning.';
    const transport = createTransport(() => jsonResponse(202, RECEIPT));
    const client = createClient(transport.fetch);

    const receipt = await client.sendMessage(send(text));

    assert.deepEqual(receipt, RECEIPT);
    const [call] = transport.calls;
    assert.equal(call.url, `${ORIGIN}/v1/conversations/${CONVERSATION_ID}/messages`);
    assert.equal(call.init.method, 'POST');
    assert.deepEqual(call.init.headers, JSON_HEADERS);
    assert.deepEqual(JSON.parse(call.init.body), { clientMessageId: CLIENT_MESSAGE_ID, text });
    assert.equal(call.init.body, JSON.stringify({ clientMessageId: CLIENT_MESSAGE_ID, text }));
    assertTransportDefaults(call);
  });

  test('retryMessage posts a bodyless retry for the committed client message ID', async () => {
    const transport = createTransport(() => jsonResponse(202, RECEIPT));
    const client = createClient(transport.fetch);

    const receipt = await client.retryMessage(RETRY_MESSAGE);

    assert.deepEqual(receipt, RECEIPT);
    const [call] = transport.calls;
    assert.equal(call.url, `${ORIGIN}/v1/conversations/${CONVERSATION_ID}/messages/${CLIENT_MESSAGE_ID}/retry`);
    assert.equal(call.init.method, 'POST');
    assert.deepEqual(call.init.headers, BASE_HEADERS);
    assertEmptyBody(call);
    assertTransportDefaults(call);
  });

  test('getConversation reads one state with zero body bytes', async () => {
    const state = {
      conversationId: CONVERSATION_ID,
      createdAt: CREATED_AT,
      access: 'empty',
      verificationState: 'answerable',
      challenge: { challengeId: CHALLENGE_ID, expiresAt: EXPIRES_AT },
      retrySubmissionId: SUBMISSION_ID,
      handoff: { status: 'requested' },
    };
    const transport = createTransport(() => jsonResponse(200, state));
    const client = createClient(transport.fetch);

    const read = await client.getConversation({ conversationId: CONVERSATION_ID });

    assert.deepEqual(read, state);
    const [call] = transport.calls;
    assert.equal(call.url, `${ORIGIN}/v1/conversations/${CONVERSATION_ID}`);
    assert.equal(call.init.method, 'GET');
    assert.deepEqual(call.init.headers, BASE_HEADERS);
    assertEmptyBody(call);
    assertTransportDefaults(call);
  });

  test('getConversation accepts the locked state with explicit nulls', async () => {
    const state = {
      conversationId: CONVERSATION_ID,
      createdAt: CREATED_AT,
      access: 'locked',
      verificationState: 'unavailable',
      challenge: null,
      retrySubmissionId: null,
      handoff: null,
    };
    const transport = createTransport(() => jsonResponse(200, state));

    assert.deepEqual(await createClient(transport.fetch).getConversation({ conversationId: CONVERSATION_ID }), state);
  });

  test('listMessages sends the optional page query in contract order', async () => {
    const page = {
      messages: [
        { messageId: MESSAGE_ID, role: 'customer', createdAt: ACCEPTED_AT, text: 'My card was declined twice this morning.' },
        { messageId: REQUEST_ID, role: 'assistant', createdAt: EXPIRES_AT, text: 'This message is withheld.' },
      ],
      nextCursor: CURSOR,
    };
    const transport = createTransport(() => jsonResponse(200, page));
    const client = createClient(transport.fetch);

    const read = await client.listMessages({ conversationId: CONVERSATION_ID, limit: 25, cursor: CURSOR });

    assert.deepEqual(read, page);
    const [call] = transport.calls;
    assert.equal(call.url, `${ORIGIN}/v1/conversations/${CONVERSATION_ID}/messages?limit=25&cursor=${CURSOR}`);
    assert.equal(call.init.method, 'GET');
    assert.deepEqual(call.init.headers, BASE_HEADERS);
    assertEmptyBody(call);
  });

  test('listMessages omits the query entirely when no page options are given', async () => {
    const transport = createTransport(() => jsonResponse(200, { messages: [], nextCursor: null }));
    const client = createClient(transport.fetch);

    const page = await client.listMessages({ conversationId: CONVERSATION_ID });

    assert.deepEqual(page, { messages: [], nextCursor: null });
    assert.equal(transport.calls[0].url, `${ORIGIN}/v1/conversations/${CONVERSATION_ID}/messages`);
    assertEmptyBody(transport.calls[0]);
  });

  test('a conforming page keeps its server fields exactly, including empty text', async () => {
    const page = {
      messages: [
        { messageId: MESSAGE_ID.toUpperCase(), role: 'customer', createdAt: ACCEPTED_AT, text: '' },
        { messageId: REQUEST_ID, role: 'assistant', createdAt: EXPIRES_AT, text: 'This message is withheld.' },
      ],
      nextCursor: CURSOR,
    };
    const transport = createTransport(() => jsonResponse(200, page));

    const read = await createClient(transport.fetch).listMessages({ conversationId: CONVERSATION_ID });

    assert.deepEqual(read, page);
  });

  test('listMessages prepares the exact strict-encoded page query bytes', async () => {
    const cursor = 'A +%&=#?/é😀~!*';
    const transport = createTransport(() => jsonResponse(200, { messages: [], nextCursor: null }));
    const client = createClient(transport.fetch);

    const page = await client.listMessages({ conversationId: CONVERSATION_ID, limit: 1, cursor });

    assert.deepEqual(page, { messages: [], nextCursor: null });
    const [call] = transport.calls;
    // Fixed bytes: limit first, cursor second, every non-unreserved byte escaped
    // as uppercase %HH, with `!'()*` escaped rather than left literal.
    assert.equal(
      call.url,
      `${ORIGIN}/v1/conversations/${CONVERSATION_ID}/messages?limit=1&cursor=A%20%2B%25%26%3D%23%3F%2F%C3%A9%F0%9F%98%80~%21%2A`,
    );
    assert.equal(call.url.includes('+'), false, 'the literal plus must be %2B');
  });

  test('listMessages sends a scalar cursor pair and a genuine replacement character', async () => {
    const cursor = 'v1.\uFFFD.😀';
    const transport = createTransport(() => jsonResponse(200, { messages: [], nextCursor: null }));

    await createClient(transport.fetch).listMessages({ conversationId: CONVERSATION_ID, cursor });

    assert.equal(
      transport.calls[0].url,
      `${ORIGIN}/v1/conversations/${CONVERSATION_ID}/messages?cursor=v1.%EF%BF%BD.%F0%9F%98%80`,
    );
  });

  test('a supplied cursor that is not one non-empty scalar string is refused before dispatch', async () => {
    const transport = createTransport(() => {
      throw new Error('the transport must not be called');
    });
    const client = createClient(transport.fetch);

    for (const cursor of [null, 42, '', '\uD800', '\uDE00', 'v1.\uD83D', 'v1.\uDE00x']) {
      await expectInputError(() => client.listMessages({ conversationId: CONVERSATION_ID, cursor }));
    }

    assert.equal(transport.calls.length, 0);
  });

  test('a page keeps its exact cursor token and its explicit null end', async () => {
    const cursor = 'v1.\uFFFD.😀+%25';
    const transport = createTransport(
      () => jsonResponse(200, { messages: [], nextCursor: cursor }),
      () => jsonResponse(200, { messages: [], nextCursor: null }),
    );
    const client = createClient(transport.fetch);

    assert.deepEqual(await client.listMessages({ conversationId: CONVERSATION_ID }), {
      messages: [],
      nextCursor: cursor,
    });
    assert.deepEqual(await client.listMessages({ conversationId: CONVERSATION_ID }), {
      messages: [],
      nextCursor: null,
    });
  });

  test('a page cursor that is empty or not one scalar string is an invalid response', async () => {
    for (const nextCursor of ['', '\uD800', 'v1.\uDE00', 42, undefined]) {
      const transport = createTransport(() => jsonResponse(200, { messages: [], nextCursor }));
      await assert.rejects(
        createClient(transport.fetch).listMessages({ conversationId: CONVERSATION_ID }),
        (error) => {
          assert.ok(error instanceof ConversationsResponseError);
          assert.equal(error.code, 'invalid_response');
          assert.equal(error.status, 200);
          assert.equal(error.operation, 'listMessages');
          return true;
        },
      );
    }
  });

  test('submitVerification posts exactly the challenge, submission and code', async () => {
    const code = '482913';
    const transport = createTransport(() => jsonResponse(200, { outcome: 'verified' }));
    const client = createClient(transport.fetch);

    const verdict = await client.submitVerification({
      conversationId: CONVERSATION_ID,
      challengeId: CHALLENGE_ID,
      submissionId: SUBMISSION_ID,
      code,
    });

    assert.deepEqual(verdict, { outcome: 'verified' });
    const [call] = transport.calls;
    assert.equal(call.url, `${ORIGIN}/v1/conversations/${CONVERSATION_ID}/verification`);
    assert.equal(call.init.method, 'POST');
    assert.deepEqual(call.init.headers, JSON_HEADERS);
    assert.deepEqual(JSON.parse(call.init.body), {
      challengeId: CHALLENGE_ID,
      submissionId: SUBMISSION_ID,
      code,
    });
    assert.equal(Object.hasOwn(call.init.headers, 'idempotency-key'), false);
  });

  test('retryVerification posts a bodyless retry for H and S', async () => {
    const transport = createTransport(() => jsonResponse(200, { outcome: 'mismatched' }));
    const client = createClient(transport.fetch);

    const verdict = await client.retryVerification({
      conversationId: CONVERSATION_ID,
      challengeId: CHALLENGE_ID,
      submissionId: SUBMISSION_ID,
    });

    assert.deepEqual(verdict, { outcome: 'mismatched' });
    const [call] = transport.calls;
    assert.equal(
      call.url,
      `${ORIGIN}/v1/conversations/${CONVERSATION_ID}/verification/${CHALLENGE_ID}/submissions/${SUBMISSION_ID}/retry`,
    );
    assert.equal(call.init.method, 'POST');
    assert.deepEqual(call.init.headers, BASE_HEADERS);
    assertEmptyBody(call);
  });

  test('requestHandoff posts the empty handoff body', async () => {
    const transport = createTransport(() => jsonResponse(200, { status: 'requested' }));
    const client = createClient(transport.fetch);

    const handoff = await client.requestHandoff({ conversationId: CONVERSATION_ID });

    assert.deepEqual(handoff, { status: 'requested' });
    const [call] = transport.calls;
    assert.equal(call.url, `${ORIGIN}/v1/conversations/${CONVERSATION_ID}/handoff`);
    assert.equal(call.init.method, 'POST');
    assert.deepEqual(call.init.headers, JSON_HEADERS);
    assert.equal(call.init.body, '{}');
  });
});

describe('request closure and local limits', () => {
  test('unknown or missing argument keys are refused before any request', async () => {
    const transport = createTransport(() => {
      throw new Error('the transport must not be called');
    });
    const client = createClient(transport.fetch);

    await expectInputError(() => client.getConversation({ conversationId: CONVERSATION_ID, limit: 5 }));
    await expectInputError(() => client.startConversation({ idempotencyKey: START_KEY, text: 'not allowed' }));
    await expectInputError(() => client.sendMessage({ conversationId: CONVERSATION_ID, clientMessageId: CLIENT_MESSAGE_ID }));
    await expectInputError(() => client.requestHandoff({}));
    await expectInputError(() => client.listMessages(undefined));

    assert.equal(transport.calls.length, 0);
  });

  test('malformed or non-v4 caller identifiers are refused', async () => {
    const transport = createTransport(() => {
      throw new Error('the transport must not be called');
    });
    const client = createClient(transport.fetch);
    const notV4 = '8f14e45f-ceea-1e3d-a0f2-6b1f2f0a9c31';
    const uppercase = '8F14E45F-CEEA-4E3D-A0F2-6B1F2F0A9C31';

    await expectInputError(() => client.getConversation({ conversationId: 'not-a-uuid' }));
    await expectInputError(() => client.getConversation({ conversationId: notV4 }));
    await expectInputError(() => client.getConversation({ conversationId: uppercase }));
    await expectInputError(() => client.startConversation({ idempotencyKey: notV4 }));
    await expectInputError(() =>
      client.submitVerification({ conversationId: CONVERSATION_ID, challengeId: CHALLENGE_ID, submissionId: 'x', code: '482913' }),
    );

    assert.equal(transport.calls.length, 0);
  });

  test('page size, text and code bounds are enforced locally', async () => {
    const transport = createTransport(() => {
      throw new Error('the transport must not be called');
    });
    const client = createClient(transport.fetch);

    assert.equal(MAX_LIST_LIMIT, 100);
    assert.equal(MAX_MESSAGE_TEXT_UTF16_UNITS, 8000);
    assert.equal(MAX_VERIFICATION_CODE_UTF16_UNITS, 200);

    for (const limit of [0, MAX_LIST_LIMIT + 1, 1.5, Number.NaN, '25']) {
      await expectInputError(() => client.listMessages({ conversationId: CONVERSATION_ID, limit }));
    }
    await expectInputError(() => client.listMessages({ conversationId: CONVERSATION_ID, cursor: '' }));
    await expectInputError(() => client.sendMessage(send('a'.repeat(MAX_MESSAGE_TEXT_UTF16_UNITS + 1))));
    await expectInputError(() => client.sendMessage(send('   ')));
    await expectInputError(() => client.sendMessage(send(42)));
    await expectInputError(() =>
      client.submitVerification({
        conversationId: CONVERSATION_ID,
        challengeId: CHALLENGE_ID,
        submissionId: SUBMISSION_ID,
        code: '1'.repeat(MAX_VERIFICATION_CODE_UTF16_UNITS + 1),
      }),
    );

    assert.equal(transport.calls.length, 0);
  });

  test('the client configuration is validated when it is constructed', () => {
    const fetch = async () => jsonResponse(200, {});

    for (const baseUrl of [
      'https://partner.example/v1',
      'http://partner.example',
      'https://user:secret@partner.example',
      'https://partner.example?tenant=1',
      'not-a-url',
    ]) {
      assert.throws(() => createClient(fetch, { baseUrl }), ConversationsInputError);
    }
    for (const token of ['tkc_short.secret', `${TOKEN}=`, ` ${TOKEN}`, `${TOKEN}.extra`]) {
      assert.throws(() => createClient(fetch, { token }), ConversationsInputError);
    }
    for (const subject of ['short', 'partner alias with spaces', 'partner-alias_9f3c2a\n']) {
      assert.throws(() => createClient(fetch, { subject }), ConversationsInputError);
    }
    assert.throws(() => createClient('not-a-function'), ConversationsInputError);
    assert.doesNotThrow(() => createClient(fetch, { subject: 'PARTNER_ALIAS_9F3C2A' }));
  });

  test('a signal must be a real AbortSignal and an aborted call sends nothing', async () => {
    const transport = createTransport(() => {
      throw new Error('the transport must not be called');
    });
    const client = createClient(transport.fetch);

    await expectInputError(() => client.getConversation({ conversationId: CONVERSATION_ID, signal: 'stop' }));

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(client.getConversation({ conversationId: CONVERSATION_ID, signal: controller.signal }), (error) => {
      assert.ok(error instanceof ConversationsAbortError);
      assert.equal(error.code, 'aborted');
      assert.equal(error.status, 0);
      assert.equal(error.commitUnknown, false);
      return true;
    });
    assert.equal(transport.calls.length, 0);
  });
});

describe('typed non-success responses', () => {
  test('an ordinary failure exposes status, code, request ID and no retry hint', async () => {
    const transport = createTransport(() => errorResponse(401, 'invalid_credential'));
    const client = createClient(transport.fetch);

    await assert.rejects(client.getConversation({ conversationId: CONVERSATION_ID }), (error) => {
      assert.ok(error instanceof ConversationsError);
      assert.equal(error.name, 'ConversationsError');
      assert.equal(error.status, 401);
      assert.equal(error.code, 'invalid_credential');
      assert.equal(error.requestId, REQUEST_ID);
      assert.equal(error.retryAfterSeconds, null);
      assert.equal(error.commitUnknown, false);
      assert.equal(error.operation, 'getConversation');
      assert.match(error.message, /401/);
      return true;
    });
  });

  test('sendMessage keeps verification_required as a typed current-case refusal', async () => {
    const transport = createTransport(() => errorResponse(403, 'verification_required'));

    await assert.rejects(createClient(transport.fetch).sendMessage(send('Hello')), (error) => {
      assert.ok(error instanceof ConversationsError);
      assert.equal(error.status, 403);
      assert.equal(error.code, 'verification_required');
      assert.equal(error.requestId, REQUEST_ID);
      assert.equal(error.commitUnknown, false);
      assert.equal(error.operation, 'sendMessage');
      return true;
    });
  });

  test('429 carries the integer retry seconds without implying a committed write', async () => {
    const transport = createTransport(() => errorResponse(429, 'rate_limited', { headers: { 'retry-after': '30' } }));

    await assert.rejects(
      createClient(transport.fetch).sendMessage(send('Hello')),
      (error) => {
        assert.equal(error.status, 429);
        assert.equal(error.code, 'rate_limited');
        assert.equal(error.retryAfterSeconds, 30);
        assert.equal(error.commitUnknown, false);
        assert.equal(error.operation, 'sendMessage');
        return true;
      },
    );
  });

  test('503 on a POST is the ambiguous case, on a GET it is not', async () => {
    const post = createTransport(() => errorResponse(503, 'temporarily_unavailable', { headers: { 'retry-after': '12' } }));
    await assert.rejects(
      createClient(post.fetch).requestHandoff({ conversationId: CONVERSATION_ID }),
      (error) => {
        assert.equal(error.status, 503);
        assert.equal(error.code, 'temporarily_unavailable');
        assert.equal(error.retryAfterSeconds, 12);
        assert.equal(error.commitUnknown, true);
        return true;
      },
    );

    const get = createTransport(() => errorResponse(503, 'temporarily_unavailable'));
    await assert.rejects(createClient(get.fetch).getConversation({ conversationId: CONVERSATION_ID }), (error) => {
      assert.equal(error.retryAfterSeconds, null);
      assert.equal(error.commitUnknown, false);
      return true;
    });
  });

  test('retry seconds are read only on the two retry-bearing codes and only as integers', async () => {
    const conflict = createTransport(() => errorResponse(409, 'message_conflict', { headers: { 'retry-after': '30' } }));
    await assert.rejects(
      createClient(conflict.fetch).sendMessage({ conversationId: CONVERSATION_ID, clientMessageId: CLIENT_MESSAGE_ID, text: 'Hello' }),
      (error) => {
        assert.equal(error.code, 'message_conflict');
        assert.equal(error.retryAfterSeconds, null);
        return true;
      },
    );

    const fractional = createTransport(() => errorResponse(503, 'temporarily_unavailable', { headers: { 'retry-after': '1.5' } }));
    await assert.rejects(createClient(fractional.fetch).getConversation({ conversationId: CONVERSATION_ID }), (error) => {
      assert.equal(error.retryAfterSeconds, null);
      return true;
    });

    const missing = createTransport(() => errorResponse(429, 'rate_limited'));
    await assert.rejects(createClient(missing.fetch).getConversation({ conversationId: CONVERSATION_ID }), (error) => {
      assert.equal(error.retryAfterSeconds, null);
      return true;
    });
  });

  test('a status, header or envelope outside the contract is an invalid response', async () => {
    const wrongStatus = createTransport(() => errorResponse(409, 'not_found'));
    await assert.rejects(
      createClient(wrongStatus.fetch).getConversation({ conversationId: CONVERSATION_ID }),
      (error) => {
        assert.ok(error instanceof ConversationsResponseError);
        assert.equal(error.status, 409);
        assert.equal(error.code, 'invalid_response');
        assert.equal(error.requestId, null);
        assert.equal(error.operation, 'getConversation');
        return true;
      },
    );

    const mismatchedId = createTransport(() => errorResponse(401, 'invalid_credential', { requestId: START_KEY }));
    await assert.rejects(createClient(mismatchedId.fetch).getConversation({ conversationId: CONVERSATION_ID }), (error) => {
      assert.equal(error.code, 'invalid_response');
      return true;
    });

    const extraKey = createTransport(() =>
      jsonResponse(401, { error: { code: 'invalid_credential', requestId: REQUEST_ID }, detail: 'not in the contract' }),
    );
    await assert.rejects(createClient(extraKey.fetch).getConversation({ conversationId: CONVERSATION_ID }), (error) => {
      assert.equal(error.code, 'invalid_response');
      return true;
    });

    const unknownCode = createTransport(() => errorResponse(401, 'some_future_code'));
    await assert.rejects(createClient(unknownCode.fetch).getConversation({ conversationId: CONVERSATION_ID }), (error) => {
      assert.equal(error.code, 'invalid_response');
      return true;
    });

    const notJson = createTransport(() => new Response('<html>', { status: 502 }));
    await assert.rejects(createClient(notJson.fetch).getConversation({ conversationId: CONVERSATION_ID }), (error) => {
      assert.equal(error.code, 'invalid_response');
      return true;
    });
  });

  test('an unexpected success status or body never yields a typed result', async () => {
    const wrongSuccess = createTransport(() => jsonResponse(200, RECEIPT));
    await assert.rejects(
      createClient(wrongSuccess.fetch).sendMessage(send('Hello')),
      (error) => {
        assert.ok(error instanceof ConversationsResponseError);
        assert.equal(error.status, 200);
        assert.equal(error.requestId, REQUEST_ID);
        assert.equal(error.commitUnknown, true);
        return true;
      },
    );

    const notJson = createTransport(() => new Response('not json', { status: 200, headers: { 'x-request-id': REQUEST_ID } }));
    await assert.rejects(createClient(notJson.fetch).getConversation({ conversationId: CONVERSATION_ID }), (error) => {
      assert.equal(error.code, 'invalid_response');
      return true;
    });

    const missingField = createTransport(() => jsonResponse(200, { conversationId: CONVERSATION_ID }));
    await assert.rejects(createClient(missingField.fetch).getConversation({ conversationId: CONVERSATION_ID }), (error) => {
      assert.equal(error.code, 'invalid_response');
      return true;
    });

    const badIdentifier = createTransport(() => jsonResponse(200, { outcome: 'maybe' }));
    await assert.rejects(createClient(badIdentifier.fetch).retryVerification({
      conversationId: CONVERSATION_ID,
      challengeId: CHALLENGE_ID,
      submissionId: SUBMISSION_ID,
    }), (error) => {
      assert.equal(error.code, 'invalid_response');
      return true;
    });
  });

  test('failure diagnostics never contain the submitted text or the credential', async () => {
    const text = 'synthetic customer text that must not be logged';
    const transport = createTransport(() => errorResponse(422, 'content_refused'));

    await assert.rejects(
      createClient(transport.fetch).sendMessage({ conversationId: CONVERSATION_ID, clientMessageId: CLIENT_MESSAGE_ID, text }),
      (error) => {
        assert.equal(error.code, 'content_refused');
        assert.equal(error.message.includes(text), false);
        assert.equal(error.message.includes(TOKEN), false);
        return true;
      },
    );
  });
});

describe('optional response additions', () => {
  test('compatible optional fields are accepted and never exposed', async () => {
    const transport = createTransport(
      () => jsonResponse(201, { conversationId: CONVERSATION_ID, createdAt: CREATED_AT, partnerTrace: 'synthetic-optional' }),
      () => jsonResponse(202, { ...RECEIPT, deliveryHint: 'synthetic-optional' }),
      () =>
        jsonResponse(200, {
          conversationId: CONVERSATION_ID,
          createdAt: CREATED_AT,
          access: 'verified',
          verificationState: 'verified',
          challenge: { challengeId: CHALLENGE_ID, expiresAt: EXPIRES_AT, providerHandle: 'synthetic-optional' },
          retrySubmissionId: null,
          handoff: { status: 'accepted', operatorName: 'synthetic-optional' },
          approvedAddition: true,
        }),
      () =>
        jsonResponse(200, {
          messages: [
            {
              messageId: MESSAGE_ID,
              role: 'assistant',
              createdAt: ACCEPTED_AT,
              text: 'This message is withheld.',
              additions: 1,
            },
          ],
          nextCursor: null,
          pageHint: 2,
        }),
      () => jsonResponse(200, { outcome: 'verified', confidence: 1 }),
    );
    const client = createClient(transport.fetch);

    assert.deepEqual(await client.startConversation({ idempotencyKey: START_KEY }), {
      conversationId: CONVERSATION_ID,
      createdAt: CREATED_AT,
    });
    assert.deepEqual(await client.retryMessage(RETRY_MESSAGE), RECEIPT);
    assert.deepEqual(await client.getConversation({ conversationId: CONVERSATION_ID }), {
      conversationId: CONVERSATION_ID,
      createdAt: CREATED_AT,
      access: 'verified',
      verificationState: 'verified',
      challenge: { challengeId: CHALLENGE_ID, expiresAt: EXPIRES_AT },
      retrySubmissionId: null,
      handoff: { status: 'accepted' },
    });
    assert.deepEqual(await client.listMessages({ conversationId: CONVERSATION_ID }), {
      messages: [
        {
          messageId: MESSAGE_ID,
          role: 'assistant',
          createdAt: ACCEPTED_AT,
          text: 'This message is withheld.',
        },
      ],
      nextCursor: null,
    });
    assert.deepEqual(
      await client.submitVerification(submit('482913')),
      { outcome: 'verified' },
    );
  });
});

describe('abort and network distinctions', () => {
  test('a rejected connection on a GET is a network failure with no committed write', async () => {
    const transport = createTransport(() => {
      throw new TypeError('fetch failed');
    });
    await assert.rejects(createClient(transport.fetch).listMessages({ conversationId: CONVERSATION_ID }), (error) => {
      assert.ok(error instanceof ConversationsNetworkError);
      assert.equal(error.name, 'ConversationsNetworkError');
      assert.equal(error.code, 'network_error');
      assert.equal(error.status, 0);
      assert.equal(error.commitUnknown, false);
      assert.equal(error.operation, 'listMessages');
      return true;
    });
    assert.equal(transport.calls.length, 1);
  });

  test('a rejected connection on a POST reports an unknown commit and is not retried', async () => {
    const transport = createTransport(() => {
      throw new TypeError('fetch failed');
    });
    await assert.rejects(createClient(transport.fetch).startConversation({ idempotencyKey: START_KEY }), (error) => {
      assert.ok(error instanceof ConversationsNetworkError);
      assert.equal(error.commitUnknown, true);
      return true;
    });
    assert.equal(transport.calls.length, 1);
  });

  test('a caller abort is distinguishable from a network failure', async () => {
    const controller = new AbortController();
    const transport = createTransport(() => {
      controller.abort();
      const abort = new Error('The operation was aborted.');
      abort.name = 'AbortError';
      throw abort;
    });

    await assert.rejects(
      createClient(transport.fetch).sendMessage({
        conversationId: CONVERSATION_ID,
        clientMessageId: CLIENT_MESSAGE_ID,
        text: 'Hello',
        signal: controller.signal,
      }),
      (error) => {
        assert.ok(error instanceof ConversationsAbortError);
        assert.equal(error.code, 'aborted');
        assert.equal(error.commitUnknown, true);
        assert.equal(error.operation, 'sendMessage');
        return true;
      },
    );
    assert.equal(transport.calls.length, 1);
  });

  test('a failed body read is a transport failure, not a contract verdict', async () => {
    const transport = createTransport(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('stream reset'));
            },
          }),
          { status: 200, headers: { 'x-request-id': REQUEST_ID } },
        ),
    );
    await assert.rejects(createClient(transport.fetch).getConversation({ conversationId: CONVERSATION_ID }), (error) => {
      assert.ok(error instanceof ConversationsNetworkError);
      assert.equal(error.code, 'network_error');
      assert.equal(error.commitUnknown, false);
      return true;
    });
  });
});

describe('caller-managed recovery with retained identifiers', () => {
  test('an ambiguous start repeats the retained K and nothing else', async () => {
    const transport = createTransport(
      () => {
        throw new TypeError('connection reset after dispatch');
      },
      () => jsonResponse(201, { conversationId: CONVERSATION_ID, createdAt: CREATED_AT }),
    );
    const client = createClient(transport.fetch);

    await assert.rejects(client.startConversation({ idempotencyKey: START_KEY }), ConversationsNetworkError);
    assert.equal(transport.calls.length, 1);

    const started = await client.startConversation({ idempotencyKey: START_KEY });

    assert.equal(started.conversationId, CONVERSATION_ID);
    assert.equal(transport.calls.length, 2);
    for (const call of transport.calls) {
      assert.equal(call.url, `${ORIGIN}/v1/conversations`);
      assert.equal(call.init.headers['idempotency-key'], START_KEY);
      assert.equal(call.init.body, '{}');
    }
  });

  test('an ambiguous send is recovered only through the bodyless M retry', async () => {
    const text = 'Synthetic text sent to a mocked transport.';
    const transport = createTransport(
      () => errorResponse(503, 'temporarily_unavailable', { headers: { 'retry-after': '5' } }),
      () => jsonResponse(202, RECEIPT),
    );
    const client = createClient(transport.fetch);

    await assert.rejects(
      client.sendMessage(send(text)),
      (error) => {
        assert.equal(error.status, 503);
        assert.equal(error.commitUnknown, true);
        return true;
      },
    );
    assert.equal(transport.calls.length, 1);
    assert.equal(JSON.parse(transport.calls[0].init.body).text, text);

    const receipt = await client.retryMessage(RETRY_MESSAGE);

    assert.deepEqual(receipt, RECEIPT);
    assert.equal(transport.calls.length, 2);
    const retry = transport.calls[1];
    assert.equal(retry.url, `${ORIGIN}/v1/conversations/${CONVERSATION_ID}/messages/${CLIENT_MESSAGE_ID}/retry`);
    assertEmptyBody(retry);
    assert.equal(JSON.stringify(retry.init).includes(text), false);
  });

  test('an ambiguous proof submission is recovered only through the bodyless H and S retry', async () => {
    const code = '482913';
    const transport = createTransport(
      () => {
        throw new TypeError('connection reset after dispatch');
      },
      () => jsonResponse(200, { outcome: 'verified' }),
    );
    const client = createClient(transport.fetch);

    await assert.rejects(
      client.submitVerification(submit(code)),
      (error) => {
        assert.equal(error.commitUnknown, true);
        return true;
      },
    );
    assert.equal(transport.calls.length, 1);

    const verdict = await client.retryVerification({
      conversationId: CONVERSATION_ID,
      challengeId: CHALLENGE_ID,
      submissionId: SUBMISSION_ID,
    });

    assert.deepEqual(verdict, { outcome: 'verified' });
    assert.equal(transport.calls.length, 2);
    const retry = transport.calls[1];
    assert.equal(
      retry.url,
      `${ORIGIN}/v1/conversations/${CONVERSATION_ID}/verification/${CHALLENGE_ID}/submissions/${SUBMISSION_ID}/retry`,
    );
    assertEmptyBody(retry);
    assert.equal(JSON.stringify(retry.init).includes(code), false);
  });

  test('a rejected ambiguous POST is reported once and never retried implicitly', async () => {
    const transport = createTransport(() => {
      throw new TypeError('fetch failed');
    });
    const client = createClient(transport.fetch);

    for (const run of [
      () => client.startConversation({ idempotencyKey: START_KEY }),
      () => client.sendMessage(send('Hello')),
      () =>
        client.submitVerification({
          conversationId: CONVERSATION_ID,
          challengeId: CHALLENGE_ID,
          submissionId: SUBMISSION_ID,
          code: '482913',
        }),
      () => client.requestHandoff({ conversationId: CONVERSATION_ID }),
    ]) {
      const before = transport.calls.length;
      await assert.rejects(run(), (error) => {
        assert.equal(error.commitUnknown, true);
        return true;
      });
      assert.equal(transport.calls.length, before + 1);
    }
  });
});

describe('read-only transport details', () => {
  test('the client sends only to the configured origin and never follows a redirect', async () => {
    const transport = createTransport(() => jsonResponse(200, { outcome: 'verified' }));
    const client = createClient(transport.fetch);

    await client.retryVerification(RETRY_VERIFICATION);

    const [call] = transport.calls;
    assert.equal(new URL(call.url).origin, ORIGIN);
    assert.equal(call.init.redirect, 'error');
    assert.equal(call.init.credentials, 'omit');
  });

  test('the subject is immutable for the life of one client', () => {
    const client = createClient(() => Promise.reject(new Error('unused transport')));
    assert.equal(client.subject, SUBJECT);
  });
});
