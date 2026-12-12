/**
 * Focused tests for the shipped `teekirol-conversations-quickstart` executable.
 *
 * The real compiled quickstart is driven with a scripted transport and an
 * ordinary trusted protected input stream, so no server, network, credential or
 * fixture is involved. Every assertion observes one of the behaviours the
 * preview contract requires of the packed CLI:
 *
 * - every state-changing call is preceded by a private, durable journal write;
 * - the conversation is started under K before any text is requested, and an
 *   unacknowledged start exits 75 for a resume to repeat, never a same-run
 *   retransmission;
 * - an interrupted run resumes with identical identifiers and never
 *   retransmits a message body or a proof code;
 * - a bodyless retry is the only recovery for an ambiguous send or proof;
 * - a rate-limited write pauses at exit 75 with its saved phase and identifiers
 *   unchanged, so recovery never resends message text or a proof code;
 * - an unavailable replay verdict never causes a second code-bearing call under
 *   the original submission ID;
 * - a verified page exits 0 without opening an adviser request, and a handoff is
 *   reported only when it already exists;
 * - a prompt is bounded by the invocation budget, with the reader closed and the
 *   terminal restored, and no typed value is echoed;
 * - the journal has a closed schema and never contains message text, the proof
 *   code, the token or the raw subject, and the exit codes match the documented
 *   set.
 *
 * All identifiers, texts and codes below are synthetic. Nothing is logged.
 */
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';

import { runCli } from '../dist/cli/main.js';

/** Loopback HTTP is the one non-HTTPS origin the contract allows. */
const BASE_URL = 'http://127.0.0.1:18471';
const ORIGIN = BASE_URL;
const KID = '8f14e45f-ceea-4e3d-a0f2-6b1f2f0a9c31';
/** Synthetic credential: kid is a canonical lowercase UUID, secret 43 base64url chars. */
const TOKEN = `tkc_${KID}.${'A'.repeat(43)}`;
const SUBJECT = 'synthetic-cli-subject-01';

const CONVERSATION = '2c9b7a10-5d3e-4f8a-9b62-0d4c1e7a35f8';
const CHALLENGE = 'c1a2b3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const MESSAGE = '7a3f2b91-0c6d-4e58-b3a9-1f2d4c6e8a07';
const SAVED_MESSAGE = 'd4c1b9a2-7e35-4c68-9f10-2a4b6c8d0e13';
const SAVED_SUBMISSION = 'e5d2c0b3-8f46-4d79-a021-3b5c7d9e1f24';
const REQUEST_ID = '0f1e2d3c-4b5a-4697-8c8d-9e0f1a2b3c4d';
const CREATED_AT = '2025-01-15T09:30:00.000Z';
const ACCEPTED_AT = '2025-01-15T09:30:02.417Z';
const EXPIRES_AT = '2025-01-15T09:35:00.000Z';

const MESSAGE_TEXT = 'synthetic message text for the quickstart fixture';
const VERIFY_CODE = '481203';
const ENVIRONMENT = {
  TEEKIROL_URL: BASE_URL,
  TEEKIROL_TOKEN: TOKEN,
  TEEKIROL_SUBJECT: SUBJECT,
};

const START_PATH = '/v1/conversations';
const conversationPath = `${START_PATH}/${CONVERSATION}`;
const MESSAGES_PATH = `${conversationPath}/messages`;
const VERIFICATION_PATH = `${conversationPath}/verification`;
const HANDOFF_PATH = `${conversationPath}/handoff`;
const retryMessagePath = (clientMessageId) => `${MESSAGES_PATH}/${clientMessageId}/retry`;
const retryProofPath = (challengeId, submissionId) =>
  `${VERIFICATION_PATH}/${challengeId}/submissions/${submissionId}/retry`;

// ------------------------------------------------------------------- responses

function json(status, body, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-request-id': REQUEST_ID, ...extraHeaders },
  });
}

function failure(status, code, extraHeaders = {}) {
  return json(status, { error: { code, requestId: REQUEST_ID } }, extraHeaders);
}

function receipt(clientMessageId) {
  return {
    conversationId: CONVERSATION,
    clientMessageId,
    messageId: MESSAGE,
    acceptedAt: ACCEPTED_AT,
    status: 'accepted',
  };
}

function conversationState(overrides = {}) {
  return {
    conversationId: CONVERSATION,
    createdAt: CREATED_AT,
    access: 'empty',
    verificationState: 'none',
    challenge: null,
    retrySubmissionId: null,
    handoff: null,
    ...overrides,
  };
}

function answerable(challengeId = CHALLENGE) {
  return conversationState({
    access: 'locked',
    verificationState: 'answerable',
    challenge: { challengeId, expiresAt: EXPIRES_AT },
  });
}

function verified(overrides = {}) {
  return conversationState({ access: 'verified', verificationState: 'verified', ...overrides });
}

function emptyPage() {
  return { messages: [], nextCursor: null };
}

/** The SDK reports a transport failure as an unknown commit for a POST. */
function networkFailure() {
  return new TypeError('fetch failed');
}

// ------------------------------------------------------------------- transport

/**
 * A scripted Fetch. Each route holds a queue of responses; the last entry
 * repeats, so a GET poll keeps returning the same state. A handler receives the
 * recorded calls, including the one being served.
 */
function transport(script) {
  const calls = [];
  const routes = new Map();
  for (const [key, value] of Object.entries(script)) {
    routes.set(key, Array.isArray(value) ? [...value] : [value]);
  }
  const fetch = async (url, init) => {
    const path = new URL(url).pathname;
    const key = `${init.method} ${path}`;
    calls.push({
      key,
      path,
      search: new URL(url).search,
      method: init.method,
      headers: { ...init.headers },
      body: init.body,
      redirect: init.redirect,
      credentials: init.credentials,
    });
    const queue = routes.get(key);
    if (queue === undefined || queue.length === 0) {
      throw new Error(`unscripted request: ${key}`);
    }
    const response = queue.length > 1 ? queue.shift() : queue[0];
    if (response instanceof Error) {
      throw response;
    }
    return typeof response === 'function' ? response(calls) : response;
  };
  return { calls, fetch };
}

// ------------------------------------------------------------------------ rig

function journalPath() {
  return join(mkdtempSync(join(tmpdir(), 'teekirol-cli-')), 'attempt.json');
}

function collector() {
  const chunks = [];
  return {
    write(chunk) {
      chunks.push(chunk);
      return true;
    },
    text() {
      return chunks.join('');
    },
  };
}

/**
 * An ordinary protected input stream: queued lines survive across prompts. A
 * held stream stays open, so a prompt that is never answered waits instead of
 * reaching end of input.
 */
function protectedInput(lines, hold) {
  const stdin = new PassThrough();
  stdin.write(lines.map((line) => `${line}\n`).join(''));
  if (hold !== true) {
    stdin.end();
  }
  return stdin;
}

/**
 * An in-memory terminal: the quickstart sees `isTTY`, raw mode and `data` events
 * exactly as it would on a real one. Each queued line is typed into the prompt
 * that is open when it is requested, split into chunks and ended with the
 * terminal's carriage return. Nothing is written back by the terminal itself, so
 * any echo of a typed line can only come from the process under test.
 */
function interactiveTerminal(lines = []) {
  const modes = [];
  const listeners = new Set();
  const queued = [...lines];
  const terminal = {
    isTTY: true,
    isRaw: false,
    setRawMode(mode) {
      modes.push(mode);
      this.isRaw = mode;
      return this;
    },
    setEncoding() {
      return this;
    },
    resume() {
      return this;
    },
    pause() {
      return this;
    },
    on(event, listener) {
      if (event !== 'data') {
        return this;
      }
      listeners.add(listener);
      const line = queued.shift();
      if (line !== undefined) {
        const chunks = [line.slice(0, 3), line.slice(3)].filter((chunk) => chunk.length > 0);
        queueMicrotask(() => {
          if (!listeners.has(listener)) {
            return;
          }
          for (const chunk of chunks) {
            listener(chunk);
          }
          listener('\r');
        });
      }
      return this;
    },
    removeListener(event, listener) {
      if (event === 'data') {
        listeners.delete(listener);
      }
      return this;
    },
  };
  return { terminal, modes, activeListeners: () => listeners.size };
}

async function invoke({
  argv,
  script,
  lines = [],
  path,
  environment = ENVIRONMENT,
  deadlineMs = undefined,
  holdInput = false,
}) {
  const { calls, fetch } = transport(script);
  const stdout = collector();
  const stderr = collector();
  const stdin = protectedInput(lines, holdInput);
  const exitCode = await runCli({
    argv,
    environment,
    stdin,
    stdout,
    stderr,
    fetch,
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
  });
  return { exitCode, calls, stdout: stdout.text(), stderr: stderr.text() };
}

function readJournal(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function writeJournal(path, journal, mode = 0o600) {
  writeFileSync(path, `${JSON.stringify(journal, null, 2)}\n`, { mode });
  chmodSync(path, mode);
}

function baseJournal(overrides = {}) {
  return {
    origin: ORIGIN,
    phase: 'start',
    k: '5b8e1d42-7c3a-4f96-8d21-3e6f9a0b1c47',
    ...overrides,
  };
}

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function assertContentFree(text, label) {
  for (const secret of [MESSAGE_TEXT, VERIFY_CODE, TOKEN, SUBJECT]) {
    assert.equal(text.includes(secret), false, `${label} must not contain caller input`);
  }
}

// ------------------------------------------------------------------- happy path

test('runs the documented flow and journals no text, code, token or subject', async () => {
  const path = journalPath();
  const ran = await invoke({
    argv: ['--state', path],
    lines: [MESSAGE_TEXT, VERIFY_CODE],
    script: {
      [`POST ${START_PATH}`]: json(201, { conversationId: CONVERSATION, createdAt: CREATED_AT }),
      [`POST ${MESSAGES_PATH}`]: (calls) =>
        json(202, receipt(JSON.parse(calls[calls.length - 1].body).clientMessageId)),
      [`GET ${conversationPath}`]: [json(200, answerable()), json(200, verified())],
      [`POST ${VERIFICATION_PATH}`]: json(200, { outcome: 'verified' }),
      [`GET ${MESSAGES_PATH}`]: json(200, emptyPage()),
    },
  });

  assert.equal(ran.exitCode, 0, ran.stderr);

  // The exact request sequence of the documented flow.
  assert.deepEqual(
    ran.calls.map((call) => call.key),
    [
      `POST ${START_PATH}`,
      `POST ${MESSAGES_PATH}`,
      `GET ${conversationPath}`,
      `POST ${VERIFICATION_PATH}`,
      `GET ${conversationPath}`,
      `GET ${MESSAGES_PATH}`,
    ],
  );

  // Credentials never follow a redirect, and only the configured origin is called.
  for (const call of ran.calls) {
    assert.equal(call.redirect, 'error');
    assert.equal(call.credentials, 'omit');
    assert.equal(call.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(call.headers['x-teekirol-subject'], SUBJECT);
  }

  // The start key is the caller's, kept locally before the first request.
  assert.match(ran.calls[0].headers['idempotency-key'], UUID_V4);
  assert.equal(ran.calls[0].body, '{}');

  // A message body is sent exactly once; a proof body is sent exactly once.
  const messageBodies = ran.calls.filter((call) => call.key === `POST ${MESSAGES_PATH}`);
  assert.equal(messageBodies.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(messageBodies[0].body)).sort(), ['clientMessageId', 'text']);
  const proofBodies = ran.calls.filter((call) => call.key === `POST ${VERIFICATION_PATH}`);
  assert.equal(proofBodies.length, 1);
  assert.equal(JSON.parse(proofBodies[0].body).challengeId, CHALLENGE);
  assert.match(JSON.parse(proofBodies[0].body).submissionId, UUID_V4);

  // GET and retry operations carry zero body bytes.
  for (const call of ran.calls.filter((entry) => entry.method === 'GET')) {
    assert.equal(call.body, undefined);
  }

  // A verified page is the whole success path: no adviser request is created.
  assert.equal(
    ran.calls.some((call) => call.key === `POST ${HANDOFF_PATH}`),
    false,
    'a verified page never opens an adviser request on its own',
  );

  // The journal holds only the origin, the phase and opaque identifiers.
  const journal = readJournal(path);
  assert.deepEqual(Object.keys(journal).sort(), ['c', 'k', 'm', 'origin', 'phase']);
  assert.equal(journal.origin, ORIGIN);
  assert.equal(journal.phase, 'read');
  assert.equal(journal.k, ran.calls[0].headers['idempotency-key']);
  assert.equal(journal.c, CONVERSATION);
  assert.match(journal.m, UUID_V4);
  assert.equal(statSync(path).mode & 0o777, 0o600);

  assertContentFree(readFileSync(path, 'utf8'), 'the journal');
  assertContentFree(ran.stdout, 'standard output');
  assertContentFree(ran.stderr, 'standard error');

  // Standard output is limited to public counts, receipt IDs and statuses.
  for (const line of ran.stdout.split('\n').filter((entry) => entry.length > 0)) {
    assert.match(
      line,
      /^(conversation [0-9a-f-]{36}|receipt [0-9a-f-]{36} accepted|verification (verified|mismatched|locked|expired)|messages \d+( more)?|handoff [a-z_]+|status [a-z-]+)$/,
      `unexpected standard output line: ${line}`,
    );
  }
  assert.match(ran.stdout, /^messages 0$/m);
  assert.equal(ran.stdout.includes('handoff'), false, 'no handoff status is printed unasked');
});

// ------------------------------------------------------ ambiguous start recovery

test('starts under K before asking for text and never retransmits a start', async () => {
  const path = journalPath();
  // No input line is available, so any prompt would end at exit 2. The start is
  // attempted first, which is what makes this invocation resumable at 75.
  const first = await invoke({
    argv: ['--state', path],
    lines: [],
    script: { [`POST ${START_PATH}`]: networkFailure() },
  });

  assert.equal(first.exitCode, 75);
  assert.match(first.stdout, /^status commit-unknown$/m);
  assert.deepEqual(
    first.calls.map((call) => call.key),
    [`POST ${START_PATH}`],
    'no message body is sent before the start is acknowledged',
  );
  const saved = readJournal(path);
  assert.deepEqual(Object.keys(saved).sort(), ['k', 'origin', 'phase']);
  assert.equal(saved.phase, 'start');
  assert.equal(saved.c, undefined, 'C is only journaled once it is known');
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const startKey = saved.k;

  const second = await invoke({
    argv: ['--resume', path],
    lines: [MESSAGE_TEXT],
    script: {
      [`POST ${START_PATH}`]: json(201, { conversationId: CONVERSATION, createdAt: CREATED_AT }),
      [`POST ${MESSAGES_PATH}`]: (calls) =>
        json(202, receipt(JSON.parse(calls[calls.length - 1].body).clientMessageId)),
      [`GET ${conversationPath}`]: json(200, verified()),
      [`GET ${MESSAGES_PATH}`]: json(200, emptyPage()),
    },
  });

  assert.equal(second.exitCode, 0, second.stderr);
  assert.deepEqual(
    second.calls.map((call) => call.key),
    [`POST ${START_PATH}`, `POST ${MESSAGES_PATH}`, `GET ${conversationPath}`, `GET ${MESSAGES_PATH}`],
    'the resume repeats the start, then sends one message and reads the page',
  );
  assert.equal(
    second.calls[0].headers['idempotency-key'],
    startKey,
    'the identical start key is repeated, never replaced',
  );
  assert.equal(
    second.calls.filter((call) => call.key === `POST ${START_PATH}`).length,
    1,
    'a start is not retransmitted inside one invocation',
  );
  const resumed = readJournal(path);
  assert.equal(resumed.c, CONVERSATION);
  assert.equal(resumed.phase, 'read');
});

test('pauses an unavailable start instead of retrying the POST in place', async () => {
  const path = journalPath();
  const ran = await invoke({
    argv: ['--state', path],
    lines: [MESSAGE_TEXT],
    deadlineMs: 5_000,
    script: { [`POST ${START_PATH}`]: failure(503, 'temporarily_unavailable') },
  });

  assert.equal(ran.exitCode, 75);
  assert.match(ran.stderr, /--resume repeats the same start key/);
  assert.deepEqual(
    ran.calls.map((call) => call.key),
    [`POST ${START_PATH}`],
    'a temporarily unavailable start is retried by the next resume only',
  );
  const saved = readJournal(path);
  assert.equal(saved.phase, 'start');
  assert.equal(saved.c, undefined);
});

// ------------------------------------------------------- ambiguous send recovery

test('resumes an ambiguous send with the bodyless retry and the same identifiers', async () => {
  const path = journalPath();
  const first = await invoke({
    argv: ['--state', path],
    lines: [MESSAGE_TEXT],
    script: {
      [`POST ${START_PATH}`]: json(201, { conversationId: CONVERSATION, createdAt: CREATED_AT }),
      [`POST ${MESSAGES_PATH}`]: networkFailure(),
    },
  });

  assert.equal(first.exitCode, 75);
  assert.match(first.stdout, /^status commit-unknown$/m);
  const saved = readJournal(path);
  assert.equal(saved.phase, 'send');
  assert.equal(saved.c, CONVERSATION);
  assert.match(saved.m, UUID_V4);
  assert.equal(saved.h, undefined);
  assert.equal(saved.s, undefined);
  assertContentFree(readFileSync(path, 'utf8'), 'the journal');

  const clientMessageId = saved.m;
  const second = await invoke({
    argv: ['--resume', path],
    lines: [],
    script: {
      [`POST ${retryMessagePath(clientMessageId)}`]: json(202, receipt(clientMessageId)),
      [`GET ${conversationPath}`]: json(200, verified()),
      [`GET ${MESSAGES_PATH}`]: json(200, emptyPage()),
    },
  });

  assert.equal(second.exitCode, 0, second.stderr);
  assert.equal(second.calls[0].key, `POST ${retryMessagePath(clientMessageId)}`);
  assert.equal(second.calls[0].body, undefined, 'a retry carries zero body bytes');
  assert.equal(
    second.calls.some((call) => call.key === `POST ${MESSAGES_PATH}`),
    false,
    'the message body is never retransmitted',
  );

  const resumed = readJournal(path);
  assert.equal(resumed.k, saved.k, 'the start key is preserved');
  assert.equal(resumed.c, saved.c, 'the conversation is preserved');
  assert.equal(resumed.m, saved.m, 'the client message ID is preserved');
  assert.equal(resumed.phase, 'read');
});

// ------------------------------------------------- definitive non-admission

test('retires a definitively unadmitted message only after a state check', async () => {
  const path = journalPath();
  const first = await invoke({
    argv: ['--state', path],
    lines: [MESSAGE_TEXT],
    script: {
      [`POST ${START_PATH}`]: json(201, { conversationId: CONVERSATION, createdAt: CREATED_AT }),
      [`POST ${MESSAGES_PATH}`]: networkFailure(),
    },
  });
  assert.equal(first.exitCode, 75);
  const saved = readJournal(path);
  const spent = saved.m;

  const second = await invoke({
    argv: ['--resume', path],
    lines: [],
    script: {
      [`POST ${retryMessagePath(spent)}`]: failure(409, 'intake_not_committed'),
      [`GET ${conversationPath}`]: json(200, conversationState()),
    },
  });

  assert.equal(second.exitCode, 2);
  assert.match(second.stdout, /^status intake-not-committed$/m);
  assert.deepEqual(
    second.calls.map((call) => call.key),
    [`POST ${retryMessagePath(spent)}`, `GET ${conversationPath}`],
    'the state check follows the definitive non-admission',
  );
  const retired = readJournal(path);
  assert.equal(retired.m, undefined, 'the spent client message ID is retired');
  assert.equal(retired.phase, 'read');
  assert.equal(retired.k, saved.k, 'the start key is preserved across the transition');

  // The old key stays spent: fresh work uses a fresh M, never the retired one.
  const third = await invoke({
    argv: ['--resume', path],
    lines: [MESSAGE_TEXT],
    script: {
      [`POST ${MESSAGES_PATH}`]: (calls) =>
        json(202, receipt(JSON.parse(calls[calls.length - 1].body).clientMessageId)),
      [`GET ${conversationPath}`]: json(200, verified()),
      [`GET ${MESSAGES_PATH}`]: json(200, emptyPage()),
    },
  });

  assert.equal(third.exitCode, 0, third.stderr);
  const sent = JSON.parse(third.calls[0].body);
  assert.notEqual(sent.clientMessageId, spent);
  assert.match(sent.clientMessageId, UUID_V4);
  assert.equal(sent.text, MESSAGE_TEXT);
  assert.equal(
    third.calls.some((call) => call.key === `POST ${retryMessagePath(spent)}`),
    false,
    'the spent client message ID is never reused',
  );
});

// ------------------------------------------------------ ambiguous proof recovery

async function proofAmbiguity() {
  const path = journalPath();
  const first = await invoke({
    argv: ['--state', path],
    lines: [MESSAGE_TEXT, VERIFY_CODE],
    script: {
      [`POST ${START_PATH}`]: json(201, { conversationId: CONVERSATION, createdAt: CREATED_AT }),
      [`POST ${MESSAGES_PATH}`]: (calls) =>
        json(202, receipt(JSON.parse(calls[calls.length - 1].body).clientMessageId)),
      [`GET ${conversationPath}`]: json(200, answerable()),
      [`POST ${VERIFICATION_PATH}`]: networkFailure(),
    },
  });
  assert.equal(first.exitCode, 75);
  const saved = readJournal(path);
  assert.equal(saved.phase, 'proof');
  assert.equal(saved.h, CHALLENGE);
  assert.match(saved.s, UUID_V4);
  assertContentFree(readFileSync(path, 'utf8'), 'the journal');
  return { path, saved };
}

test('never presents the code again under a spent submission ID', async () => {
  const { path, saved } = await proofAmbiguity();

  const second = await invoke({
    argv: ['--resume', path],
    lines: [],
    script: {
      [`POST ${retryProofPath(saved.h, saved.s)}`]: failure(409, 'verification_unavailable'),
      [`GET ${conversationPath}`]: json(200, conversationState({ access: 'locked', verificationState: 'locked' })),
    },
  });

  assert.equal(second.exitCode, 2);
  assert.match(second.stdout, /^status assisted-recovery-required$/m);
  assert.equal(
    second.calls.some((call) => call.key === `POST ${VERIFICATION_PATH}`),
    false,
    'no code-bearing call follows an unavailable replay verdict',
  );
  const retired = readJournal(path);
  assert.equal(retired.h, undefined);
  assert.equal(retired.s, undefined);
  assert.equal(retired.phase, 'read');

  // A further resume cannot resurrect the spent pair either.
  const third = await invoke({
    argv: ['--resume', path],
    lines: [],
    script: {
      [`GET ${conversationPath}`]: json(200, conversationState({ access: 'locked', verificationState: 'locked' })),
    },
  });
  assert.equal(third.exitCode, 2);
  assert.equal(
    third.calls.some((call) => call.key === `POST ${VERIFICATION_PATH}`),
    false,
    'a locked challenge never induces another code-bearing call',
  );
});

test('asks for a fresh submission ID when the replay verdict is unavailable', async () => {
  const { path, saved } = await proofAmbiguity();

  const second = await invoke({
    argv: ['--resume', path],
    lines: [VERIFY_CODE],
    script: {
      [`POST ${retryProofPath(saved.h, saved.s)}`]: failure(409, 'verification_unavailable'),
      [`GET ${conversationPath}`]: [json(200, answerable()), json(200, verified())],
      [`POST ${VERIFICATION_PATH}`]: json(200, { outcome: 'verified' }),
      [`GET ${MESSAGES_PATH}`]: json(200, emptyPage()),
    },
  });

  assert.equal(second.exitCode, 0, second.stderr);
  assert.deepEqual(
    second.calls.map((call) => call.key),
    [
      `POST ${retryProofPath(saved.h, saved.s)}`,
      `GET ${conversationPath}`,
      `POST ${VERIFICATION_PATH}`,
      `GET ${conversationPath}`,
      `GET ${MESSAGES_PATH}`,
    ],
    'one replay, one state check, one fresh submission, then the verified read',
  );
  const submissions = second.calls
    .filter((call) => call.key === `POST ${VERIFICATION_PATH}`)
    .map((call) => JSON.parse(call.body).submissionId);
  assert.equal(submissions.length, 1, 'one code-bearing call in the whole invocation');
  assert.notEqual(submissions[0], saved.s, 'the spent submission ID is never reused');
  assert.match(submissions[0], UUID_V4);
  assert.equal(
    second.calls.some((call) => call.path === retryProofPath(saved.h, saved.s)),
    true,
    'the original pair is recovered only through its bodyless retry',
  );
});

// ------------------------------------------------------------- verified page

test('exits 0 on a verified page without opening an adviser request', async () => {
  const path = journalPath();
  writeJournal(
    path,
    baseJournal({ phase: 'read', c: CONVERSATION, m: MESSAGE }),
  );
  const ran = await invoke({
    argv: ['--resume', path],
    script: {
      [`GET ${conversationPath}`]: json(200, verified()),
      [`GET ${MESSAGES_PATH}`]: json(200, {
        messages: [
          {
            messageId: MESSAGE,
            role: 'assistant',
            text: 'synthetic reply',
            createdAt: CREATED_AT,
          },
        ],
        nextCursor: null,
      }),
    },
  });

  assert.equal(ran.exitCode, 0, ran.stderr);
  assert.deepEqual(
    ran.calls.map((call) => call.key),
    [`GET ${conversationPath}`, `GET ${MESSAGES_PATH}`],
    'the verified page is read once and nothing is written',
  );
  assert.match(ran.stdout, /^messages 1$/m);
  assert.equal(
    ran.calls.some((call) => call.key === `POST ${HANDOFF_PATH}`),
    false,
    'a verified page does not create an unrequested adviser request',
  );
  assertContentFree(ran.stdout, 'standard output');
});

test('exits 0 when a durable adviser request was already observed', async () => {
  const path = journalPath();
  writeJournal(path, baseJournal({ phase: 'read', c: CONVERSATION, m: MESSAGE }));
  const ran = await invoke({
    argv: ['--resume', path],
    script: {
      [`GET ${conversationPath}`]: json(200, verified({ handoff: { status: 'accepted' } })),
    },
  });

  assert.equal(ran.exitCode, 0, ran.stderr);
  assert.match(ran.stdout, /^handoff accepted$/m);
  assert.deepEqual(ran.calls.map((call) => call.key), [`GET ${conversationPath}`]);
});

test('asks for a person when the observed adviser request is closed', async () => {
  const path = journalPath();
  writeJournal(path, baseJournal({ phase: 'read', c: CONVERSATION, m: MESSAGE }));
  const ran = await invoke({
    argv: ['--resume', path],
    script: {
      [`GET ${conversationPath}`]: json(200, verified({ handoff: { status: 'completed' } })),
    },
  });

  assert.equal(ran.exitCode, 2);
  assert.match(ran.stdout, /^status assisted-recovery-required$/m);
  assert.equal(ran.calls.some((call) => call.method === 'POST'), false);
});

// ------------------------------------------------------------- configuration

test('refuses an existing journal path for new work', async () => {
  const path = journalPath();
  writeJournal(path, baseJournal());
  const ran = await invoke({ argv: ['--state', path], script: {} });
  assert.equal(ran.exitCode, 1);
  assert.match(ran.stderr, /--resume/);
  assert.equal(ran.calls.length, 0);
});

test('refuses a journal that is not private', async () => {
  const path = journalPath();
  writeJournal(path, baseJournal(), 0o644);
  const ran = await invoke({ argv: ['--resume', path], script: {} });
  assert.equal(ran.exitCode, 1);
  assert.match(ran.stderr, /0600/);
  assert.equal(ran.calls.length, 0);
  assert.equal(statSync(path).mode & 0o777, 0o644, 'a refused journal keeps its own mode');
});

test('refuses a journal carrying a field it never writes, without echoing it', async () => {
  const path = journalPath();
  const sentinel = 'synthetic-sentinel-that-must-not-be-echoed';
  writeJournal(path, { ...baseJournal(), text: sentinel });
  const ran = await invoke({ argv: ['--resume', path], script: {} });
  assert.equal(ran.exitCode, 1);
  assert.equal(ran.stderr.includes(sentinel), false);
  assert.equal(ran.stdout.includes(sentinel), false);
  assert.equal(ran.calls.length, 0);

  // The schema is closed at exactly origin, phase and the known identifiers: a
  // version field the quickstart no longer writes is refused too.
  const versioned = journalPath();
  writeJournal(versioned, { ...baseJournal(), version: 1 });
  const refused = await invoke({ argv: ['--resume', versioned], script: {} });
  assert.equal(refused.exitCode, 1);
  assert.match(refused.stderr, /field the quickstart never writes/);
  assert.equal(refused.calls.length, 0);
});

test('reads the journal through one descriptor and refuses an oversized file', async () => {
  const path = journalPath();
  writeJournal(path, baseJournal());
  writeFileSync(path, `${readFileSync(path, 'utf8')}${' '.repeat(2_048)}`, { mode: 0o600 });
  chmodSync(path, 0o600);
  const ran = await invoke({ argv: ['--resume', path], script: {} });
  assert.equal(ran.exitCode, 1);
  assert.match(ran.stderr, /larger than the quickstart ever writes/);
  assert.equal(ran.calls.length, 0);
});

test('refuses a changed origin and a phase with the wrong identifiers', async () => {
  const changed = journalPath();
  writeJournal(changed, baseJournal({ origin: 'http://127.0.0.1:19999' }));
  const first = await invoke({ argv: ['--resume', changed], script: {} });
  assert.equal(first.exitCode, 1);
  assert.match(first.stderr, /origin/);

  const malformed = journalPath();
  writeJournal(malformed, baseJournal({ phase: 'send' }));
  const second = await invoke({ argv: ['--resume', malformed], script: {} });
  assert.equal(second.exitCode, 1);
  assert.equal(second.calls.length, 0);
});

test('reports configuration failures on standard error with exit 1', async () => {
  const missing = await invoke({
    argv: ['--state', journalPath()],
    environment: { TEEKIROL_URL: BASE_URL, TEEKIROL_SUBJECT: SUBJECT },
    script: {},
  });
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stderr, /TEEKIROL_TOKEN/);
  assert.equal(missing.stderr.includes(TOKEN), false);
  assert.equal(missing.stdout, '');

  const insecure = await invoke({
    argv: ['--state', journalPath()],
    environment: { ...ENVIRONMENT, TEEKIROL_URL: 'http://partner.example' },
    script: {},
  });
  assert.equal(insecure.exitCode, 1);
  assert.equal(insecure.calls.length, 0);

  const usage = await invoke({ argv: [], script: {} });
  assert.equal(usage.exitCode, 1);
  assert.match(usage.stderr, /--state PATH or --resume PATH/);

  const unknown = await invoke({ argv: ['--state', journalPath(), '--verbose'], script: {} });
  assert.equal(unknown.exitCode, 1);

  const help = await invoke({ argv: ['--help'], script: {} });
  assert.equal(help.exitCode, 0);
  assert.match(help.stderr, /^usage:/);
  assert.equal(help.stdout, '');
});

// -------------------------------------------------------------------- deadline

test('retries a rate-limited read inside the budget and still finishes', async () => {
  const path = journalPath();
  const ran = await invoke({
    argv: ['--state', path],
    lines: [MESSAGE_TEXT],
    script: {
      [`POST ${START_PATH}`]: json(201, { conversationId: CONVERSATION, createdAt: CREATED_AT }),
      [`POST ${MESSAGES_PATH}`]: (calls) =>
        json(202, receipt(JSON.parse(calls[calls.length - 1].body).clientMessageId)),
      [`GET ${conversationPath}`]: [
        failure(429, 'rate_limited', { 'retry-after': '0' }),
        json(200, verified()),
      ],
      [`GET ${MESSAGES_PATH}`]: json(200, emptyPage()),
    },
  });

  assert.equal(ran.exitCode, 0, ran.stderr);
  assert.equal(
    ran.calls.filter((call) => call.key === `GET ${conversationPath}`).length,
    2,
    'a read-only call repeats inside the budget, honoring Retry-After',
  );
});

test('bounds a paused prompt by the invocation budget and keeps resumable state', async () => {
  const path = journalPath();
  const ran = await invoke({
    argv: ['--state', path],
    lines: [],
    holdInput: true,
    deadlineMs: 1_000,
    script: {
      [`POST ${START_PATH}`]: json(201, { conversationId: CONVERSATION, createdAt: CREATED_AT }),
    },
  });

  assert.equal(ran.exitCode, 75);
  assert.match(ran.stdout, /^status paused$/m);
  assert.match(ran.stderr, /^message text \(not echoed\): /m, 'the prompt is written before the wait');
  assert.match(ran.stderr, /--resume continues/);
  assert.equal(ran.calls.some((call) => call.key === `POST ${MESSAGES_PATH}`), false);
  const saved = readJournal(path);
  assert.equal(saved.phase, 'read');
  assert.equal(saved.c, CONVERSATION, 'the start was committed before the prompt');
  assert.equal(saved.m, undefined, 'no client message ID exists before any text does');
  assertContentFree(ran.stderr, 'standard error');
});

test('restores the terminal when the budget ends an unanswered prompt', async () => {
  const path = journalPath();
  const { terminal, modes, activeListeners } = interactiveTerminal();
  const stdout = collector();
  const stderr = collector();
  const { fetch } = transport({
    [`POST ${START_PATH}`]: json(201, { conversationId: CONVERSATION, createdAt: CREATED_AT }),
  });

  const exitCode = await runCli({
    argv: ['--state', path],
    environment: ENVIRONMENT,
    stdin: terminal,
    stdout,
    stderr,
    fetch,
    deadlineMs: 1_000,
  });

  assert.equal(exitCode, 75);
  assert.deepEqual(modes, [true, false], 'raw mode is entered once and always restored');
  assert.equal(terminal.isRaw, false);
  assert.match(stderr.text(), /^message text \(not echoed\): \n/, 'the prompt is written, and nothing typed is echoed');
  assert.equal(stdout.text().includes('status paused'), true);
  assert.equal(activeListeners(), 0, 'the raw-mode listener is removed when the wait ends');
});

test('stops at the invocation budget and keeps resumable state', async () => {
  const path = journalPath();
  const ran = await invoke({
    argv: ['--state', path],
    lines: [MESSAGE_TEXT],
    deadlineMs: 1_200,
    script: {
      [`POST ${START_PATH}`]: json(201, { conversationId: CONVERSATION, createdAt: CREATED_AT }),
      [`POST ${MESSAGES_PATH}`]: (calls) =>
        json(202, receipt(JSON.parse(calls[calls.length - 1].body).clientMessageId)),
      [`GET ${conversationPath}`]: json(200, conversationState({ verificationState: 'issuing' })),
    },
  });

  assert.equal(ran.exitCode, 75);
  assert.match(ran.stdout, /^status paused$/m);
  assert.ok(
    ran.calls.some((call) => call.key === `GET ${conversationPath}`),
    'the undecided state is read at least once before the budget ends',
  );
  const saved = readJournal(path);
  assert.equal(saved.phase, 'read');
  assert.equal(saved.c, CONVERSATION);
  assert.match(saved.m, UUID_V4);
  assertContentFree(readFileSync(path, 'utf8'), 'the journal');
});

// ------------------------------------------------------- typed terminal input

test('never writes typed terminal input to standard output or standard error', async () => {
  const path = journalPath();
  const { terminal, modes, activeListeners } = interactiveTerminal([MESSAGE_TEXT, VERIFY_CODE]);
  const stdout = collector();
  const stderr = collector();
  const { calls, fetch } = transport({
    [`POST ${START_PATH}`]: json(201, { conversationId: CONVERSATION, createdAt: CREATED_AT }),
    [`POST ${MESSAGES_PATH}`]: (sent) =>
      json(202, receipt(JSON.parse(sent[sent.length - 1].body).clientMessageId)),
    [`GET ${conversationPath}`]: [json(200, answerable()), json(200, verified())],
    [`POST ${VERIFICATION_PATH}`]: json(200, { outcome: 'verified' }),
    [`GET ${MESSAGES_PATH}`]: json(200, emptyPage()),
  });

  const exitCode = await runCli({
    argv: ['--state', path],
    environment: ENVIRONMENT,
    stdin: terminal,
    stdout,
    stderr,
    fetch,
  });

  assert.equal(exitCode, 0, stderr.text());

  // Both lines reach their request body exactly once...
  const sentMessages = calls.filter((call) => call.key === `POST ${MESSAGES_PATH}`);
  assert.equal(sentMessages.length, 1);
  assert.equal(JSON.parse(sentMessages[0].body).text, MESSAGE_TEXT);
  const sentProofs = calls.filter((call) => call.key === `POST ${VERIFICATION_PATH}`);
  assert.equal(sentProofs.length, 1);
  assert.equal(JSON.parse(sentProofs[0].body).code, VERIFY_CODE);

  // ...and appear on no stream: each prompt is followed by a line break only, so
  // a redirected standard error captures nothing the customer typed.
  assert.match(stderr.text(), /^message text \(not echoed\): \n/m);
  assert.match(stderr.text(), /^verification code \(not echoed\): \n/m);
  assertContentFree(stdout.text(), 'standard output');
  assertContentFree(stderr.text(), 'standard error');

  // The terminal is restored after each line and no listener outlives the run.
  assert.deepEqual(modes, [true, false, true, false], 'each raw-mode entry is restored');
  assert.equal(terminal.isRaw, false);
  assert.equal(activeListeners(), 0);
});

// --------------------------------------------------------- rate-limited writes

test('pauses a rate-limited bodyless message retry with the phase and IDs unchanged', async () => {
  const path = journalPath();
  const saved = baseJournal({ phase: 'send', c: CONVERSATION, m: SAVED_MESSAGE });
  writeJournal(path, saved);

  const ran = await invoke({
    argv: ['--resume', path],
    lines: [],
    script: {
      [`POST ${retryMessagePath(SAVED_MESSAGE)}`]: failure(429, 'rate_limited', {
        'retry-after': '7',
      }),
    },
  });

  assert.equal(ran.exitCode, 75, 'a typed 429 pauses instead of failing');
  assert.match(ran.stdout, /^status paused$/m);
  assert.match(ran.stderr, /--resume continues/);
  assert.equal(ran.stderr.includes('status=429'), false, 'the typed rate limit is not a hard failure');
  assert.deepEqual(
    ran.calls.map((call) => call.key),
    [`POST ${retryMessagePath(SAVED_MESSAGE)}`],
    'the rate-limited retry is not repeated in place',
  );
  assert.equal(ran.calls[0].body, undefined, 'the retry carries zero body bytes');
  assert.deepEqual(readJournal(path), saved, 'the phase and the exact identifiers are unchanged');
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('pauses a rate-limited bodyless proof retry without retiring the pair', async () => {
  const path = journalPath();
  const saved = baseJournal({
    phase: 'proof',
    c: CONVERSATION,
    m: SAVED_MESSAGE,
    h: CHALLENGE,
    s: SAVED_SUBMISSION,
  });
  writeJournal(path, saved);

  const ran = await invoke({
    argv: ['--resume', path],
    lines: [],
    script: {
      [`POST ${retryProofPath(CHALLENGE, SAVED_SUBMISSION)}`]: failure(429, 'rate_limited', {
        'retry-after': '11',
      }),
    },
  });

  assert.equal(ran.exitCode, 75);
  assert.match(ran.stdout, /^status paused$/m);
  assert.deepEqual(ran.calls.map((call) => call.key), [
    `POST ${retryProofPath(CHALLENGE, SAVED_SUBMISSION)}`,
  ]);
  assert.equal(ran.calls[0].body, undefined, 'the retry carries zero body bytes');
  assert.deepEqual(readJournal(path), saved, 'the exact H and S stay journaled for the next resume');
});

test('pauses a rate-limited submission and resumes with only the bodyless retry', async () => {
  const path = journalPath();
  const first = await invoke({
    argv: ['--state', path],
    lines: [MESSAGE_TEXT, VERIFY_CODE],
    script: {
      [`POST ${START_PATH}`]: json(201, { conversationId: CONVERSATION, createdAt: CREATED_AT }),
      [`POST ${MESSAGES_PATH}`]: (calls) =>
        json(202, receipt(JSON.parse(calls[calls.length - 1].body).clientMessageId)),
      [`GET ${conversationPath}`]: json(200, answerable()),
      [`POST ${VERIFICATION_PATH}`]: failure(429, 'rate_limited', { 'retry-after': '3' }),
    },
  });

  assert.equal(first.exitCode, 75);
  assert.match(first.stdout, /^status paused$/m);
  assert.equal(
    first.calls.filter((call) => call.key === `POST ${VERIFICATION_PATH}`).length,
    1,
    'the code is submitted once and never repeated in place',
  );
  const pausedJournal = readJournal(path);
  assert.equal(pausedJournal.phase, 'proof');
  assert.equal(pausedJournal.c, CONVERSATION);
  assert.equal(pausedJournal.h, CHALLENGE);
  assert.match(pausedJournal.s, UUID_V4);
  assertContentFree(readFileSync(path, 'utf8'), 'the journal');

  const second = await invoke({
    argv: ['--resume', path],
    lines: [],
    script: {
      [`POST ${retryProofPath(pausedJournal.h, pausedJournal.s)}`]: json(200, {
        outcome: 'verified',
      }),
      [`GET ${conversationPath}`]: json(200, verified()),
      [`GET ${MESSAGES_PATH}`]: json(200, emptyPage()),
    },
  });

  assert.equal(second.exitCode, 0, second.stderr);
  assert.equal(second.calls[0].key, `POST ${retryProofPath(pausedJournal.h, pausedJournal.s)}`);
  assert.equal(second.calls[0].body, undefined, 'the retry carries zero body bytes');
  assert.equal(
    second.calls.some((call) => call.key === `POST ${VERIFICATION_PATH}`),
    false,
    'the proof is never retransmitted by recovery',
  );
  assert.deepEqual(readJournal(path), {
    origin: ORIGIN,
    phase: 'read',
    k: pausedJournal.k,
    c: CONVERSATION,
    m: pausedJournal.m,
  });
});
