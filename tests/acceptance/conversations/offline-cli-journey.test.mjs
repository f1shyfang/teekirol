/**
 * The installed quickstart, from the offline external install, against a synthetic loopback responder.
 *
 * The offline helper installs the packed SDK outside the repository and, with `--cli`, can drive the
 * packaged binary against a loopback fixture an operator provisioned. This unit asks the same
 * executable the same ordinary questions with no operator fixture at all: a small in-memory
 * `node:http` responder answers on an ephemeral loopback port from fixed synthetic DTOs, and the two
 * journeys below are ordinary ones the plan calls for.
 *
 *   - A normally accepted send whose usual HTTP answer is lost. The invocation pauses with
 *     `status commit-unknown` and exit 75, the journal already names C and M in phase `send`. A fresh
 *     resume repeats only the bodyless retry, and that one legitimate typed 429 with `Retry-After`
 *     pauses again with `status paused` and exit 75, the same C and M untouched. The third, fresh
 *     resume repeats the same bodyless retry once, takes the ordinary receipt, reads the case and
 *     finishes with exit 0. The message is never sent a second time.
 *   - A trusted proof answer whose response is lost. The invocation pauses with `status
 *     commit-unknown` and exit 75, the journal in phase `proof` naming C, M, H and S. The fresh
 *     resume uses only the bodyless proof retry — the code is not presented again — settles the
 *     verdict, reads the verified page and exits 0.
 *
 * What is asserted, and nothing else: the exact pauses and exits; the request counts, their order
 * and which of them carried a body; the same C and M in every journal, output line and request path,
 * and the same H and S across the proof retry; a private 0600 journal that holds only the documented
 * fields and no temporary file beside it; and no output line or journal field carrying the message
 * text, the code, the bearer token or the subject.
 *
 * This is the executable from the external offline install, so the unit needs
 * `CONVERSATIONS_OFFLINE_CONSUMER_DIR` — the directory the checked-in helper prints, or the one an
 * operator names. Without it the unit is skipped with that reason and claims nothing; `run.mjs`
 * refuses the command before it starts instead. It needs no database, no service, no `npm` and no
 * network beyond the loopback port it binds itself.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, sep } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = realpathSync(fileURLToPath(new URL('../../../', import.meta.url)));

/**
 * The one synthetic credential and the fixed DTOs of this file.
 *
 * These are the fixture identities the checked-in offline helper already uses for its own mock run:
 * a canonical lowercase kid inside a `tkc_` bearer, the documented subject alphabet, a canonical v4
 * conversation, challenge and message, and the exact DTO members the package parses. Nothing here is
 * generated per run, so two runs compare the same names.
 */
const TOKEN = `tkc_8f14e45f-ceea-4e3d-a0f2-6b1f2f0a9c31.${'A'.repeat(43)}`;
const SUBJECT = 'external-consumer_0001';
const CREATED_AT = '2025-01-15T09:30:00.000Z';
const ACCEPTED_AT = '2025-01-15T09:30:02.417Z';
const EXPIRES_AT = '2025-01-15T09:40:00.000Z';
const MESSAGE_ID = '7a3f2b91-0c6d-4e58-b3a9-1f2d4c6e8a07';
const CHALLENGE_ID = 'c1a2b3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const SEND_CONVERSATION = 'd4c3b2a1-5e6f-4a7b-8c9d-0f1e2d3c4b5a';
const PROOF_CONVERSATION = 'b7a6c5d4-e3f2-4a1b-9c8d-7e6f5a4b3c2d';
const TEXT = 'Synthetic offline consumer message.';
const CODE = '482913';

const BASE = '/v1/conversations';
const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const UUID_V4 = new RegExp(`^${UUID}$`, 'u');

const START_PATH = new RegExp(`^${BASE}$`, 'u');
const MESSAGES_PATH = new RegExp(`^${BASE}/(${UUID})/messages$`, 'u');
const RETRY_PATH = new RegExp(`^${BASE}/(${UUID})/messages/(${UUID})/retry$`, 'u');
const STATE_PATH = new RegExp(`^${BASE}/(${UUID})$`, 'u');
const VERIFY_PATH = new RegExp(`^${BASE}/(${UUID})/verification$`, 'u');
const VERIFY_RETRY_PATH = new RegExp(`^${BASE}/(${UUID})/verification/(${UUID})/submissions/(${UUID})/retry$`, 'u');

/** The bounded life of one invocation: a journey that hangs is a failure, never an open shell. */
const INVOCATION_BOUND_MS = 30_000;
/** The journal's own bound and the fields the quickstart can ever write. */
const JOURNAL_MAX_BYTES = 1_024;
const JOURNAL_KEYS = ['origin', 'phase', 'k', 'c', 'm', 'h', 's'];
/** Everything a report, an output or a journal must never carry. */
const SECRETS = [
  ['message text', TEXT],
  ['verification code', CODE],
  ['bearer token', TOKEN],
  ['subject', SUBJECT],
];

// ------------------------------------------------------------------------- the external install

/**
 * The installed consumer project this unit drives, or `null` when it is not available.
 *
 * The directory has to be a real directory outside the repository, exactly as the drivers require: a
 * workspace copy is not the package a partner installs.
 */
function installedConsumer() {
  const named = process.env.CONVERSATIONS_OFFLINE_CONSUMER_DIR?.trim() ?? '';
  if (named === '') return null;
  if (!isAbsolute(named) || !existsSync(named) || !statSync(named).isDirectory()) return null;
  const real = realpathSync(named);
  if (`${real}${sep}`.startsWith(`${ROOT}${sep}`)) return null;
  return real;
}

/** The packaged binary inside that install. */
function binaryOf(consumer) {
  return join(consumer, 'node_modules', '.bin', 'teekirol-conversations-quickstart');
}

/** The sentence that says which input is missing, or `null` when both are present. */
function prerequisiteIssues() {
  const consumer = installedConsumer();
  if (consumer === null) {
    return 'CONVERSATIONS_OFFLINE_CONSUMER_DIR is not an existing absolute directory outside this checkout: the external offline installation is not available to this unit';
  }
  if (!existsSync(binaryOf(consumer))) {
    return 'the external offline installation exposes no quickstart binary: run the checked-in offline helper first';
  }
  return null;
}

// ------------------------------------------------------------------------------ the responder

/**
 * The request-id namespace of every synthetic answer: one canonical UUIDv4 per answered request.
 *
 * The ten-character stem plus a two-digit counter is exactly the last group's twelve hex digits, so
 * each answer carries its own id and the envelope can repeat it.
 */
const REQUEST_ID_STEM = '00000000-0000-4000-8000-0000000000';

/** The bounded capture of one request entity: this responder never buffers more than it reads. */
const REQUEST_BODY_LIMIT = 8 * 1_024;

/** Read one request's entity, bounded, and report its wire size whatever that size is. */
function collect(request) {
  return new Promise((resolveEntity, fail) => {
    const chunks = [];
    let bytes = 0;
    request.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes <= REQUEST_BODY_LIMIT) chunks.push(chunk);
    });
    request.on('end', () => resolveEntity({ bytes, text: Buffer.concat(chunks).toString('utf8') }));
    request.on('error', fail);
  });
}

/**
 * One trusted deterministic responder on an ephemeral loopback port.
 *
 * `handle` receives the recorded request and that answer's request id and returns either the answer
 * to write or the literal `'drop'`. A drop is the modelled lost response: the entity has been read
 * completely — the surface committed — and the socket is closed without an answer, which is exactly
 * the ambiguous POST outcome the quickstart pauses on.
 */
function openResponder(handle) {
  const records = [];
  let issued = 0;
  const server = createServer((request, response) => {
    collect(request).then((entity) => {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      const record = {
        method: request.method ?? '',
        path: url.pathname,
        query: url.search,
        bodyBytes: entity.bytes,
        body: entity.text,
        authorization: request.headers.authorization ?? '',
        subject: request.headers['x-teekirol-subject'] ?? '',
        idempotencyKey: request.headers['idempotency-key'] ?? '',
        contentType: request.headers['content-type'] ?? '',
      };
      records.push(record);
      issued += 1;
      const requestId = `${REQUEST_ID_STEM}${String(issued).padStart(2, '0')}`;
      const answer = handle(record, requestId);
      // The status this journey really received, or the modelled lost answer, kept for the counts.
      record.answer = answer === 'drop' ? 'dropped' : answer.status;
      if (answer === 'drop') {
        request.socket.destroy();
        return;
      }
      response.writeHead(answer.status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-request-id': requestId,
        ...answer.headers,
      });
      response.end(JSON.stringify(answer.body));
    }).catch(() => {
      response.destroy();
    });
  });
  return new Promise((resolveResponder, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', fail);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        fail(new Error('the loopback responder reported no port'));
        return;
      }
      resolveResponder({
        origin: `http://127.0.0.1:${address.port}`,
        records,
        close: () =>
          new Promise((closed) => {
            server.closeAllConnections();
            server.close(() => closed());
          }),
      });
    });
  });
}

/** One ordinary last-resort answer: a route this journey never makes is a refusal, not a hang. */
function unexpected(requestId) {
  return { status: 404, body: { error: { code: 'not_found', requestId } } };
}

/** The receipt of the one admitted message of a conversation. */
function receipt(conversationId, clientMessageId) {
  return { conversationId, clientMessageId, messageId: MESSAGE_ID, acceptedAt: ACCEPTED_AT, status: 'accepted' };
}

/** The verified State: no challenge, no retry submission, no adviser request. */
function verifiedState(conversationId) {
  return {
    conversationId,
    createdAt: CREATED_AT,
    access: 'verified',
    verificationState: 'verified',
    challenge: null,
    retrySubmissionId: null,
    handoff: null,
  };
}

/** The first page of the transcript: the one admitted message, and no continuation. */
function page() {
  return {
    messages: [{ messageId: MESSAGE_ID, role: 'customer', createdAt: ACCEPTED_AT, text: TEXT }],
    nextCursor: null,
  };
}

/**
 * The journey of a normally accepted send whose usual answer is lost.
 *
 * The send is read completely and then dropped; the first bodyless retry is one legitimate typed 429
 * with integer `Retry-After`, the second answers the original receipt. The CLI only reads State after
 * that receipt, so the State is the verified one by construction.
 */
function acceptingSendResponder() {
  let retries = 0;
  return (record, requestId) => {
    if (record.method === 'POST' && START_PATH.test(record.path)) {
      return {
        status: 201,
        body: { conversationId: SEND_CONVERSATION, createdAt: CREATED_AT },
        headers: { location: `${BASE}/${SEND_CONVERSATION}` },
      };
    }
    const sent = record.method === 'POST' ? MESSAGES_PATH.exec(record.path) : null;
    if (sent !== null && sent[1] === SEND_CONVERSATION) {
      return 'drop';
    }
    const retried = record.method === 'POST' ? RETRY_PATH.exec(record.path) : null;
    if (retried !== null && retried[1] === SEND_CONVERSATION) {
      retries += 1;
      if (retries === 1) {
        return {
          status: 429,
          body: { error: { code: 'rate_limited', requestId } },
          headers: { 'retry-after': '1' },
        };
      }
      return { status: 202, body: receipt(SEND_CONVERSATION, retried[2]) };
    }
    const state = record.method === 'GET' ? STATE_PATH.exec(record.path) : null;
    if (state !== null && state[1] === SEND_CONVERSATION) {
      return { status: 200, body: verifiedState(SEND_CONVERSATION) };
    }
    const listed = record.method === 'GET' ? MESSAGES_PATH.exec(record.path) : null;
    if (listed !== null && listed[1] === SEND_CONVERSATION) {
      return { status: 200, body: page() };
    }
    return unexpected(requestId);
  };
}

/**
 * The journey of a trusted proof answer whose response is lost.
 *
 * The first State read is answerable with one challenge; once the bodyful submission has arrived the
 * case has been proved, so the answer after the lost response is the verified State. The bodyless
 * proof retry is the only recovery the quickstart makes, and it presents no code.
 */
function lostProofResponder() {
  let proved = false;
  return (record, requestId) => {
    if (record.method === 'POST' && START_PATH.test(record.path)) {
      return {
        status: 201,
        body: { conversationId: PROOF_CONVERSATION, createdAt: CREATED_AT },
        headers: { location: `${BASE}/${PROOF_CONVERSATION}` },
      };
    }
    const sent = record.method === 'POST' ? MESSAGES_PATH.exec(record.path) : null;
    if (sent !== null && sent[1] === PROOF_CONVERSATION) {
      // The receipt repeats the caller's own M, which travels in the body of this one body-carrying
      // send; a malformed body is a refused request rather than a guessed receipt.
      const sentBody = JSON.parse(record.body);
      if (typeof sentBody?.clientMessageId !== 'string' || !UUID_V4.test(sentBody.clientMessageId)) {
        return unexpected(requestId);
      }
      return { status: 202, body: receipt(PROOF_CONVERSATION, sentBody.clientMessageId) };
    }
    const submitted = record.method === 'POST' ? VERIFY_PATH.exec(record.path) : null;
    if (submitted !== null && submitted[1] === PROOF_CONVERSATION) {
      proved = true;
      return 'drop';
    }
    const retried = record.method === 'POST' ? VERIFY_RETRY_PATH.exec(record.path) : null;
    if (retried !== null && retried[1] === PROOF_CONVERSATION && retried[2] === CHALLENGE_ID) {
      return { status: 200, body: { outcome: 'verified' } };
    }
    const state = record.method === 'GET' ? STATE_PATH.exec(record.path) : null;
    if (state !== null && state[1] === PROOF_CONVERSATION) {
      if (!proved) {
        return {
          status: 200,
          body: {
            conversationId: PROOF_CONVERSATION,
            createdAt: CREATED_AT,
            access: 'empty',
            verificationState: 'answerable',
            challenge: { challengeId: CHALLENGE_ID, expiresAt: EXPIRES_AT },
            retrySubmissionId: null,
            handoff: null,
          },
        };
      }
      return { status: 200, body: verifiedState(PROOF_CONVERSATION) };
    }
    const listed = record.method === 'GET' ? MESSAGES_PATH.exec(record.path) : null;
    if (listed !== null && listed[1] === PROOF_CONVERSATION) {
      return { status: 200, body: page() };
    }
    return unexpected(requestId);
  };
}

// --------------------------------------------------------------------------- the invocation

/** One bounded delay, always cleared so a finished run cannot be kept alive by its own guard. */
function bounded(milliseconds) {
  let timer;
  const promise = new Promise((settle) => {
    timer = setTimeout(() => settle(null), milliseconds);
  });
  return { promise, clear: () => clearTimeout(timer) };
}

/**
 * One real invocation of the installed executable, with only the documented environment.
 *
 * Standard input is the protected file itself, opened read-only at its own mode; the two streams are
 * captured bounded and never echoed. The origin is the responder's own loopback port, and nothing
 * else of this process's environment is inherited.
 */
async function runQuickstart({ binary, origin, journal, mode, input }) {
  const descriptor = openSync(input, 'r');
  let child;
  try {
    child = spawn(binary, [`--${mode}`, journal], {
      cwd: dirname(journal),
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        HOME: dirname(journal),
        TMPDIR: dirname(journal),
        TEEKIROL_URL: origin,
        TEEKIROL_TOKEN: TOKEN,
        TEEKIROL_SUBJECT: SUBJECT,
      },
      stdio: [descriptor, 'pipe', 'pipe'],
    });
  } finally {
    closeSync(descriptor);
  }
  const captured = { stdout: '', stderr: '' };
  const append = (text, into) => (into + text).slice(-8 * 1_024);
  child.stdout.on('data', (chunk) => {
    captured.stdout = append(chunk.toString('utf8'), captured.stdout);
  });
  child.stderr.on('data', (chunk) => {
    captured.stderr = append(chunk.toString('utf8'), captured.stderr);
  });
  const exited = new Promise((settle) => {
    child.once('close', (code, signal) => settle({ code, signal }));
  });
  const bound = bounded(INVOCATION_BOUND_MS);
  const settled = await Promise.race([exited, bound.promise]);
  bound.clear();
  if (settled === null) {
    child.kill('SIGKILL');
    await exited;
    assert.fail(`the ${mode} invocation did not finish inside ${INVOCATION_BOUND_MS} ms`);
  }
  return { mode, code: settled.code, signal: settled.signal, stdout: captured.stdout, stderr: captured.stderr };
}

// ------------------------------------------------------------------------------ assertions

/** One stream's non-empty lines. */
function lines(text) {
  return text.split('\n').filter((line) => line !== '');
}

/** No stream, and no journal, ever carries a value it must not. */
function assertNoSecret(label, text) {
  for (const [name, value] of SECRETS) {
    assert.ok(!String(text).includes(value), `${label} carries the ${name}`);
  }
}

/** The journal exactly as the quickstart may have written it: private, bounded and closed. */
function readJournal(path, origin) {
  const stats = statSync(path);
  assert.equal(stats.mode & 0o777, 0o600, 'the attempt journal is not mode 0600');
  assert.ok(stats.isFile(), 'the attempt journal is not a regular file');
  const text = readFileSync(path, 'utf8');
  assert.ok(Buffer.byteLength(text, 'utf8') <= JOURNAL_MAX_BYTES, 'the attempt journal is larger than the quickstart ever writes');
  const journal = JSON.parse(text);
  assert.ok(typeof journal === 'object' && journal !== null && !Array.isArray(journal), 'the attempt journal is not an object');
  for (const key of Object.keys(journal)) {
    assert.ok(JOURNAL_KEYS.includes(key), 'the attempt journal holds a field the quickstart never writes');
  }
  assert.equal(journal.origin, origin, 'the attempt journal names another origin');
  assert.ok(['start', 'send', 'proof', 'read'].includes(journal.phase), 'the attempt journal phase is not recognised');
  assert.match(String(journal.k), UUID_V4, 'the attempt journal has no canonical start key');
  return journal;
}

/** Nothing was left beside the journal: a temporary file would be a replace that never settled. */
function assertClosedJournal(directory) {
  assert.deepEqual(readdirSync(directory).sort(), ['attempt.json'], 'the invocation left something beside the journal');
}

/** One fresh private scratch tree, removed when this file ends. */
const scratchRoots = [];
function scratchDirectory(prefix) {
  const root = mkdtempSync(join(tmpdir(), `teekirol-offline-cli-${prefix}-`));
  chmodSync(root, 0o700);
  scratchRoots.push(root);
  return root;
}

after(() => {
  for (const root of scratchRoots) rmSync(root, { recursive: true, force: true });
});

// --------------------------------------------------------------------------------- the lanes

const PREREQUISITE = prerequisiteIssues();
const OPTIONS = PREREQUISITE === null ? {} : { skip: PREREQUISITE };

describe('the installed quickstart from the offline external install', OPTIONS, () => {
  /** The packaged binary and a journey's own private journal and protected input. */
  function journey(prefix, inputText) {
    const root = scratchDirectory(prefix);
    const journalDirectory = join(root, 'journal');
    const inputDirectory = join(root, 'input');
    mkdirSync(journalDirectory, { mode: 0o700 });
    mkdirSync(inputDirectory, { mode: 0o700 });
    const input = join(inputDirectory, 'protected.txt');
    writeFileSync(input, inputText, { mode: 0o600 });
    chmodSync(input, 0o600);
    return {
      binary: binaryOf(installedConsumer()),
      journal: join(journalDirectory, 'attempt.json'),
      journalDirectory,
      input,
    };
  }

  test('an accepted send whose answer is lost pauses, its 429 retry pauses again, and the next resume reads the case', async () => {
    const lane = journey('send', `${TEXT}\n`);
    const responder = await openResponder(acceptingSendResponder());
    try {
      // ---- invocation 1: start, one protected read of the text, one send whose answer is lost.
      const first = await runQuickstart({ ...lane, origin: responder.origin, mode: 'state' });
      assert.equal(first.signal, null, 'the state invocation did not exit by itself');
      assert.equal(first.code, 75, 'a lost send answer was not the documented pause');
      assert.deepEqual(lines(first.stdout), [`conversation ${SEND_CONVERSATION}`, 'status commit-unknown']);
      assert.ok(first.stderr.includes('paused: sendMessage commit unknown; --resume retries without a body'));

      const firstJournal = readJournal(lane.journal, responder.origin);
      assert.equal(firstJournal.phase, 'send', 'the journal does not name the bodyless retry as the next step');
      assert.equal(firstJournal.c, SEND_CONVERSATION);
      assert.match(String(firstJournal.m), UUID_V4);
      assert.equal(firstJournal.h, undefined);
      assert.equal(firstJournal.s, undefined);
      assertClosedJournal(lane.journalDirectory);
      assertNoSecret('the state invocation', `${first.stdout}${first.stderr}`);
      assertNoSecret('the attempt journal', readFileSync(lane.journal, 'utf8'));

      // ---- invocation 2: the same bodyless retry, answered once with a typed 429 and Retry-After.
      const second = await runQuickstart({ ...lane, origin: responder.origin, mode: 'resume' });
      assert.equal(second.signal, null, 'the first resume did not exit by itself');
      assert.equal(second.code, 75, 'a rate-limited retry was not the documented pause');
      assert.deepEqual(lines(second.stdout), [`conversation ${SEND_CONVERSATION}`, 'status paused']);
      assert.ok(second.stderr.includes('paused: the service is rate limiting this client; --resume continues'));

      const secondJournal = readJournal(lane.journal, responder.origin);
      assert.deepEqual(secondJournal, firstJournal, 'the rate-limited resume changed the journal');
      assertClosedJournal(lane.journalDirectory);
      assertNoSecret('the first resumed invocation', `${second.stdout}${second.stderr}`);

      // ---- invocation 3: the same bodyless retry, the ordinary receipt, then the ordinary read.
      const third = await runQuickstart({ ...lane, origin: responder.origin, mode: 'resume' });
      assert.equal(third.signal, null, 'the second resume did not exit by itself');
      assert.equal(third.code, 0, 'the resumed journey did not finish');
      assert.deepEqual(lines(third.stdout), [
        `conversation ${SEND_CONVERSATION}`,
        `receipt ${MESSAGE_ID} accepted`,
        'messages 1',
      ]);

      const thirdJournal = readJournal(lane.journal, responder.origin);
      assert.equal(thirdJournal.phase, 'read');
      assert.equal(thirdJournal.c, firstJournal.c, 'the resumed conversation is not the established one');
      assert.equal(thirdJournal.m, firstJournal.m, 'the resumed client message is not the established one');
      assert.equal(thirdJournal.k, firstJournal.k, 'the resumed journal names another start key');
      assertClosedJournal(lane.journalDirectory);
      assertNoSecret('the completed invocation', `${third.stdout}${third.stderr}`);
      assertNoSecret('the final attempt journal', readFileSync(lane.journal, 'utf8'));

      // ---- counts and the one body: the message travels once, and every later attempt is bodyless.
      const message = responder.records.find((record) => record.method === 'POST' && record.path === `${BASE}/${SEND_CONVERSATION}/messages`);
      assert.ok(message !== undefined, 'the accepted send is missing from the responder');
      assert.deepEqual(JSON.parse(message.body), { clientMessageId: firstJournal.m, text: TEXT });
      assert.equal(message.answer, 'dropped', 'the accepted send did not lose its usual answer');
      const retries = responder.records.filter((record) => record.path === `${BASE}/${SEND_CONVERSATION}/messages/${firstJournal.m}/retry`);
      assert.equal(retries.length, 2, 'the bodyless retry was not made exactly twice');
      assert.deepEqual(retries.map((record) => record.answer), [429, 202], 'the retry answers are not one 429 and one receipt');
      assert.deepEqual(retries.map((record) => record.bodyBytes), [0, 0], 'a bodyless retry carried bytes');
      assert.deepEqual(retries.map((record) => record.idempotencyKey), ['', ''], 'a bodyless retry carried a start key');

      const summary = responder.records.map((record) => `${record.method} ${record.path}`);
      assert.equal(summary.filter((entry) => entry === `POST ${BASE}`).length, 1, 'the start was repeated');
      assert.equal(summary.filter((entry) => entry === `POST ${BASE}/${SEND_CONVERSATION}/messages`).length, 1, 'the message was resent');
      assert.equal(summary.filter((entry) => entry === `GET ${BASE}/${SEND_CONVERSATION}`).length, 1, 'the state was read more than once');
      assert.equal(summary.filter((entry) => entry === `GET ${BASE}/${SEND_CONVERSATION}/messages`).length, 1, 'the page was read more than once');
      assert.equal(summary.length, 6, 'the lane made an unexpected request');
      const start = responder.records[0];
      assert.equal(start.path, BASE, 'the first request was not the start');
      assert.equal(start.idempotencyKey, firstJournal.k, 'the start carried another idempotency key');
      assert.match(
        responder.records.find((record) => record.method === 'GET' && record.path.endsWith('/messages')).query,
        /^\?limit=\d+$/u,
        'the page was not read with one bounded limit',
      );
      assert.ok(
        responder.records.every((record) => record.authorization === `Bearer ${TOKEN}` && record.subject === SUBJECT),
        'a request did not travel with the fixture credential and subject',
      );

      console.log(
        `offline cli journey (send): invocations 3 (exit 75, 75, 0), requests ${responder.records.length} `
          + `(start 1, send 1, retry 2, state 1, page 1), journal 0600 phase ${thirdJournal.phase}`,
      );
    } finally {
      await responder.close();
    }
  });

  test('a proof answer whose response is lost resumes with the bodyless proof retry and never re-presents the code', async () => {
    const lane = journey('proof', `${TEXT}\n${CODE}\n`);
    const responder = await openResponder(lostProofResponder());
    try {
      // ---- invocation 1: start, text, send receipt, the answerable State, one protected code, submit.
      const first = await runQuickstart({ ...lane, origin: responder.origin, mode: 'state' });
      assert.equal(first.signal, null, 'the state invocation did not exit by itself');
      assert.equal(first.code, 75, 'a lost proof answer was not the documented pause');
      assert.deepEqual(lines(first.stdout), [
        `conversation ${PROOF_CONVERSATION}`,
        `receipt ${MESSAGE_ID} accepted`,
        'status commit-unknown',
      ]);
      assert.ok(first.stderr.includes('paused: submitVerification commit unknown; --resume retries without a body'));

      const firstJournal = readJournal(lane.journal, responder.origin);
      assert.equal(firstJournal.phase, 'proof', 'the journal does not name the bodyless proof retry as the next step');
      assert.equal(firstJournal.c, PROOF_CONVERSATION);
      assert.equal(firstJournal.h, CHALLENGE_ID, 'the journal does not name the answerable challenge');
      assert.match(String(firstJournal.m), UUID_V4);
      assert.match(String(firstJournal.s), UUID_V4);
      assertClosedJournal(lane.journalDirectory);
      assertNoSecret('the state invocation', `${first.stdout}${first.stderr}`);
      assertNoSecret('the attempt journal', readFileSync(lane.journal, 'utf8'));

      // ---- invocation 2: the bodyless proof retry only, the verdict, and the verified page.
      const second = await runQuickstart({ ...lane, origin: responder.origin, mode: 'resume' });
      assert.equal(second.signal, null, 'the resume did not exit by itself');
      assert.equal(second.code, 0, 'the resumed proof journey did not finish');
      assert.deepEqual(lines(second.stdout), [
        `conversation ${PROOF_CONVERSATION}`,
        'verification verified',
        'messages 1',
      ]);

      const secondJournal = readJournal(lane.journal, responder.origin);
      assert.equal(secondJournal.phase, 'read');
      assert.equal(secondJournal.c, firstJournal.c, 'the resumed conversation is not the established one');
      assert.equal(secondJournal.m, firstJournal.m, 'the resumed client message is not the established one');
      assert.equal(secondJournal.k, firstJournal.k, 'the resumed journal names another start key');
      assert.equal(secondJournal.h, undefined, 'the settled journal still holds a challenge');
      assert.equal(secondJournal.s, undefined, 'the settled journal still holds a submission');
      assertClosedJournal(lane.journalDirectory);
      assertNoSecret('the resumed invocation', `${second.stdout}${second.stderr}`);
      assertNoSecret('the final attempt journal', readFileSync(lane.journal, 'utf8'));

      // ---- the code was presented exactly once, under the journal's own S, and never again.
      const submission = responder.records.find((record) => record.method === 'POST' && record.path === `${BASE}/${PROOF_CONVERSATION}/verification`);
      assert.ok(submission !== undefined, 'the submitted proof is missing from the responder');
      assert.deepEqual(JSON.parse(submission.body), {
        challengeId: CHALLENGE_ID,
        submissionId: firstJournal.s,
        code: CODE,
      });
      assert.equal(submission.answer, 'dropped', 'the trusted proof answer was not lost');
      const retried = responder.records.filter((record) => record.path === `${BASE}/${PROOF_CONVERSATION}/verification/${CHALLENGE_ID}/submissions/${firstJournal.s}/retry`);
      assert.equal(retried.length, 1, 'the bodyless proof retry was not made exactly once');
      assert.deepEqual(retried.map((record) => record.answer), [200], 'the bodyless proof retry did not settle the verdict');
      assert.deepEqual(retried.map((record) => record.bodyBytes), [0], 'a bodyless proof retry carried bytes');
      const submissions = responder.records.filter((record) => record.path === `${BASE}/${PROOF_CONVERSATION}/verification`);
      assert.equal(submissions.length, 1, 'the proof code was presented more than once');

      const summary = responder.records.map((record) => `${record.method} ${record.path}`);
      assert.equal(summary.filter((entry) => entry === `POST ${BASE}`).length, 1, 'the start was repeated');
      assert.equal(summary.filter((entry) => entry === `GET ${BASE}/${PROOF_CONVERSATION}`).length, 2, 'the state was not read once per decision');
      assert.equal(summary.filter((entry) => entry === `GET ${BASE}/${PROOF_CONVERSATION}/messages`).length, 1, 'the page was read more than once');
      assert.equal(summary.length, 7, 'the lane made an unexpected request');

      console.log(
        `offline cli journey (proof): invocations 2 (exit 75, 0), requests ${responder.records.length} `
          + `(start 1, send 1, state 2, submit 1, retry 1, page 1), journal 0600 phase ${secondJournal.phase}`,
      );
    } finally {
      await responder.close();
    }
  });
});
