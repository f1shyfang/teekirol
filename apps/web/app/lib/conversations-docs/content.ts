/**
 * Static content for the Conversations SDK preview docs route
 * (`app/routes/docs.conversations.tsx`).
 *
 * Provenance, read from pinned, read-only SDK checkouts while this page was
 * written. Nothing here imports or executes either SDK.
 *
 * - Node.js `@teekirol/conversations@0.1.0` at commit
 *   e897c0d374974f667191755b35c31c14ed57b289 (`packages/conversations`:
 *   README, `src/client.ts`, `src/errors.ts`, `src/types.ts`, `src/cli/main.ts`,
 *   `examples/support-conversation.mjs`). Authoritative wire contract: OpenAPI
 *   blob 7b731571fd1c132d8cfd2bc4639ce26032336828 (`openapi/v1.yaml`).
 * - Python `teekirol-conversations==0.1.0` at commit
 *   c22a8eaedd57251a8eaa6b377d0aaf65e489e8c2 (`packages/conversations-python`:
 *   README, `src/teekirol_conversations/{__init__,client,models,errors,cli}.py`,
 *   `locks/*`, `tools/build_dist.py`). Provisional contract blob:
 *   43c5aa1c45f108a6864777f9358818098933b15c.
 *
 * The two contracts agree on the eight operations below. Detail that only the
 * newer Node/API revision states is qualified in the route prose: send-time
 * `403 verification_required`, send-time `409 intake_not_committed`, and the
 * tightened cursor and query rules.
 *
 * Chunk map. These ids are stable and the route renders them in this order:
 * - `install-node`, `install-python` — README "Install from a packed tarball,
 *   offline" and "Install from a verified offline wheelhouse".
 * - `maintainer-wheel` — Python README "Build an artifact from an exact commit".
 * - `authenticate-send-node`, `authenticate-send-python` — Node README "Quick
 *   start" + "Payload types"; Python README "Use the client directly".
 * - `verify-page-node`, `verify-page-python` — contract `getConversation`,
 *   `submitVerification` and `listMessages`; README "Operations".
 * - `handoff-node`, `handoff-python` — contract `requestHandoff`.
 * - `recover-calls-node`, `recover-calls-python` — README "Caller-managed
 *   recovery"; Python README "Recovery is caller-directed".
 * - `guard-error-node`, `guard-error-python` — README "Errors" + client error
 *   mapping (`ConversationsError`, `commit_unknown`).
 * - `quickstart-node`, `quickstart-python` — README "Executable quickstart" and
 *   "The journal"; Python README "Run the installed quickstart".
 * - `REFERENCE_ROWS` — contract paths, `operationId`, success statuses,
 *   request-body rules and `x-teekirol-scopes`.
 * - `STATUS_CODES`, `ERROR_FIELDS` — contract `x-teekirol-error-code-status`;
 *   Node README "Errors" table; Python `ConversationsError` attributes.
 *
 * Every value is a static string. No loader, action, credential or SDK call
 * exists on this page.
 */

/** A single language sample inside a pair. */
export interface CodeSample {
  /** Stable chunk id from the map above. */
  id: string;
  /** Language and context label, for example `Node.js · ESM script`. */
  label: string;
  /** One line naming what runs and what the example keeps. */
  caption: string;
  /** Exact text rendered in the page and written to the clipboard. */
  text: string;
}

/** A paired Node.js and Python sample, switched by the language control. */
export interface CodePair {
  id: string;
  node: CodeSample;
  python: CodeSample;
}

/** One row of the eight-operation reference. */
export interface ReferenceRow {
  node: string;
  python: string;
  method: 'GET' | 'POST';
  path: string;
  success: string;
  body: string;
  scopes: string;
}

/** One row of the published error-code table. */
export interface StatusCodeRow {
  status: string;
  codes: string;
}

/** One row of the typed-error fields table. */
export interface ErrorFieldRow {
  field: string;
  type: string;
  meaning: string;
}

export const INSTALL_PAIR: CodePair = {
  id: 'install',
  node: {
    id: 'install-node',
    label: 'Node.js 22 or newer · shell',
    caption:
      'Maintainer packs the tarball; a fresh consumer installs it offline. The package has no runtime dependencies.',
    text: String.raw`# Maintainer machine, inside the SDK checkout: prepack rebuilds dist/ first.
cd packages/conversations
npm pack --pack-destination "$ARTIFACT_DIR"

# Consumer machine, outside the workspace and the SDK checkout.
mkdir -p partner-backend && cd partner-backend
npm init -y
npm install --offline --no-audit --no-fund "$ARTIFACT_DIR/teekirol-conversations-0.1.0.tgz"
node --input-type=module -e "import { ConversationsClient } from '@teekirol/conversations'; if (typeof ConversationsClient !== 'function') process.exit(1)"`,
  },
  python: {
    id: 'install-python',
    label: 'Python 3.12 or newer · shell',
    caption:
      'A fresh external virtual environment, then the locked closure plus the hashed SDK requirement, offline.',
    text: String.raw`# A fresh virtual environment outside the workspace and the SDK checkout.
python3.12 -m venv "$VENV_DIR"
RUNTIME_PY="$VENV_DIR/bin/python"

# 1. The wheelhouse must match the reviewed inventory for the lane you install.
(cd "$WHEELHOUSE" && sha256sum -c "$INVENTORY")

# 2. Install the hashed closure and the external SDK requirement. No index.
"$RUNTIME_PY" -I -m pip --isolated install --no-index --no-cache-dir \
  --only-binary=:all: --find-links "$WHEELHOUSE" --require-hashes \
  -r "$RUNTIME_LOCK" -r "$SDK_INSTALL_LOCK"

# 3. Check the environment, the import and the installed console script.
"$RUNTIME_PY" -I -m pip check
"$RUNTIME_PY" -I -c "from teekirol_conversations import ConversationsClient"
"$VENV_DIR/bin/teekirol-conversations-quickstart" --help`,
  },
};

/** Maintainer-only build tooling: not language-paired, so it is always shown. */
export const MAINTAINER_WHEEL: CodeSample = {
  id: 'maintainer-wheel',
  label: 'Python maintainers · shell',
  caption:
    'Reproduces the reviewed wheel from one commit. Staging is what puts the contract resource inside the package.',
  text: String.raw`HELPER="packages/conversations-python/tools/build_dist.py"
export SOURCE_DATE_EPOCH="$(git show -s --format=%ct "$SDK_SHA")"

# Stage writes the pinned contract into the package; build then packs the stage.
"$BUILD_PY" -I "$HELPER" stage --commit "$SDK_SHA" \
  --contract-blob "$CONTRACT_BLOB" --out "$STAGE"
"$BUILD_PY" -I -m build --no-isolation --wheel --outdir "$OUT" "$STAGE"

# Verify every archive member and emit the external hashed SDK requirement.
"$BUILD_PY" -I "$HELPER" wheel-lock --wheel-dir "$OUT" --stage "$STAGE" \
  --out "$SDK_INSTALL_LOCK"`,
};

export const FIRST_MESSAGE_PAIR: CodePair = {
  id: 'authenticate-send',
  node: {
    id: 'authenticate-send-node',
    label: 'Node.js · ESM script',
    caption:
      'Run with node. Both identifiers live in memory here, so persist them yourself before each write.',
    text: String.raw`import { randomUUID } from 'node:crypto';
import { ConversationsClient } from '@teekirol/conversations';

const client = new ConversationsClient({
  baseUrl: process.env.TEEKIROL_URL, // origin only: no path, query or fragment
  token: process.env.TEEKIROL_TOKEN, // tkc_<kid>.<secret>
  subject: process.env.TEEKIROL_SUBJECT, // stable pseudonym, never an email
});

// Keep both IDs before the call that consumes them.
const idempotencyKey = randomUUID();
const clientMessageId = randomUUID();
const text = 'My card was declined twice this morning.';

const { conversationId } = await client.startConversation({ idempotencyKey });
const receipt = await client.sendMessage({ conversationId, clientMessageId, text });

// 202 is durable intake, not verification, a reply or a delivery.
console.log(conversationId, receipt.messageId, receipt.status);`,
  },
  python: {
    id: 'authenticate-send-python',
    label: 'Python · async script',
    caption:
      'Run with the environment interpreter. Calls are keyword-only and the client is entered once.',
    text: String.raw`import asyncio
import os
import uuid

from teekirol_conversations import ConversationsClient


async def main() -> None:
    async with ConversationsClient(
        base_url=os.environ["TEEKIROL_URL"],  # origin only: no path or query
        token=os.environ["TEEKIROL_TOKEN"],  # tkc_<kid>.<secret>
        subject=os.environ["TEEKIROL_SUBJECT"],  # stable pseudonym, never an email
    ) as client:
        # Keep both IDs before the call that consumes them.
        idempotency_key = str(uuid.uuid4())
        client_message_id = str(uuid.uuid4())
        text = "My card was declined twice this morning."

        started = await client.start_conversation(idempotency_key=idempotency_key)
        receipt = await client.send_message(
            conversation_id=started.conversation_id,
            client_message_id=client_message_id,
            text=text,
        )

        # 202 is durable intake, not verification, a reply or a delivery.
        print(started.conversation_id, receipt.message_id, receipt.status)


asyncio.run(main())`,
  },
};

export const VERIFY_PAGE_PAIR: CodePair = {
  id: 'verify-page',
  node: {
    id: 'verify-page-node',
    label: 'Node.js · async function',
    caption:
      'The code and the stored IDs come from callbacks you supply. The challenge comes from state, never from a guess.',
    text: String.raw`import { randomUUID } from 'node:crypto';

/**
 * Verify one conversation, then read only a verified transcript.
 *
 * readProtectedCode() returns the proof code from a protected, non-echo source:
 * a hidden terminal prompt or the server-side input handler for your channel.
 * retainSubmission(ids) stores the conversation, challenge and
 * submission IDs before this process submits them, so an interrupted attempt
 * retries the same submission instead of asking for the code again.
 */
export async function verifyAndRead(client, conversationId, readProtectedCode, retainSubmission) {
  let state = await client.getConversation({ conversationId });
  let outcome = null;

  if (state.verificationState === 'answerable' && state.challenge !== null) {
    const challengeId = state.challenge.challengeId;
    const submissionId = randomUUID();
    const code = await readProtectedCode();

    // Retain the original identifiers before submitting proof.
    await retainSubmission({ conversationId, challengeId, submissionId });
    const verdict = await client.submitVerification({
      conversationId,
      challengeId,
      submissionId,
      code,
    });
    outcome = verdict.outcome;
    state = await client.getConversation({ conversationId });
  }

  if (state.access !== 'verified') {
    return { outcome, access: state.access, pages: [] };
  }

  // First page: a limit, no cursor. Continue with the same limit and nextCursor.
  const pages = [];
  let page = await client.listMessages({ conversationId, limit: 50 });
  pages.push(page.messages);
  while (page.nextCursor !== null) {
    page = await client.listMessages({ conversationId, limit: 50, cursor: page.nextCursor });
    pages.push(page.messages);
  }
  return { outcome, access: state.access, pages };
}

// Use the conversation ID returned by start:
// await verifyAndRead(client, savedConversationId, readProtectedCode, retainSubmission);`,
  },
  python: {
    id: 'verify-page-python',
    label: 'Python · async function',
    caption:
      'The code and the stored IDs come from callables you supply. Lists use next_cursor and stay keyword-only.',
    text: String.raw`import uuid


async def verify_and_read(client, conversation_id, read_protected_code, retain_submission):
    """Verify one conversation, then read only a verified transcript.

    read_protected_code() returns the proof code from a protected, non-echo
    source: a hidden terminal prompt or the server-side input handler for your
    channel. retain_submission stores the conversation,
    challenge and submission IDs before this process submits them, so an
    interrupted attempt retries the same submission instead of the code.
    """
    state = await client.get_conversation(conversation_id=conversation_id)
    outcome = None

    if state.verification_state == "answerable" and state.challenge is not None:
        challenge_id = state.challenge.challenge_id
        submission_id = str(uuid.uuid4())
        code = await read_protected_code()

        # Retain the original identifiers before submitting proof.
        await retain_submission(conversation_id, challenge_id, submission_id)
        verdict = await client.submit_verification(
            conversation_id=conversation_id,
            challenge_id=challenge_id,
            submission_id=submission_id,
            code=code,
        )
        outcome = verdict.outcome
        state = await client.get_conversation(conversation_id=conversation_id)

    if state.access != "verified":
        return {"outcome": outcome, "access": state.access, "pages": []}

    # First page: a limit, no cursor. Continue with the same limit and cursor.
    pages = []
    page = await client.list_messages(conversation_id=conversation_id, limit=50)
    pages.append(page.messages)
    while page.next_cursor is not None:
        page = await client.list_messages(
            conversation_id=conversation_id,
            limit=50,
            cursor=page.next_cursor,
        )
        pages.append(page.messages)
    return {"outcome": outcome, "access": state.access, "pages": pages}


# Use the conversation ID returned by start:
# pages = (await verify_and_read(client, saved_conversation_id, read_protected_code, retain_submission))["pages"]`,
  },
};

export const HANDOFF_PAIR: CodePair = {
  id: 'handoff',
  node: {
    id: 'handoff-node',
    label: 'Node.js · async function',
    caption:
      'Run after the customer asks and access is verified. A repeated authorized request returns the same open row.',
    text: String.raw`// Ask for an adviser only when the customer asks and access is verified.
export async function requestAdviser(client, conversationId) {
  const state = await client.getConversation({ conversationId });

  if (state.access !== 'verified') {
    return null;
  }

  const handoff = await client.requestHandoff({ conversationId });
  // requested | accepted | in_progress | completed | cancelled
  return handoff.status;
}

// Continue with the conversation ID you retained and your own client:
// const status = await requestAdviser(client, savedConversationId);`,
  },
  python: {
    id: 'handoff-python',
    label: 'Python · async function',
    caption:
      'Run after the customer asks and access is verified. A repeated authorized request returns the same open row.',
    text: String.raw`async def request_adviser(client, conversation_id):
    """Ask for an adviser once the customer asks and access is verified."""
    state = await client.get_conversation(conversation_id=conversation_id)

    if state.access != "verified":
        return None

    handoff = await client.request_handoff(conversation_id=conversation_id)
    # requested | accepted | in_progress | completed | cancelled
    return handoff.status


# Continue with the conversation ID you retained and your own client:
# status = await request_adviser(client, saved_conversation_id)`,
  },
};

export const RECOVERY_PAIR: CodePair = {
  id: 'recover-calls',
  node: {
    id: 'recover-calls-node',
    label: 'Node.js · pure recovery example',
    caption:
      'Each entry is the whole authorized recovery for one write. Await one; never resend text or a code.',
    text: String.raw`// The SDK never retries or replays a body. These are the only recovery calls.
export function recover(client, ids) {
  const { idempotencyKey, conversationId, clientMessageId, challengeId, submissionId } = ids;

  return {
    // Lost 201: repeat the identical start key.
    start: () => client.startConversation({ idempotencyKey }),
    // Lost 202: bodyless retry, so the text is not sent again.
    message: () => client.retryMessage({ conversationId, clientMessageId }),
    // Lost 200: bodyless retry, so the code is not sent again.
    proof: () => client.retryVerification({ conversationId, challengeId, submissionId }),
  };
}`,
  },
  python: {
    id: 'recover-calls-python',
    label: 'Python · pure recovery example',
    caption:
      'Each entry is the whole authorized recovery for one write. Await one; never resend text or a code.',
    text: String.raw`def recover(
    client,
    *,
    idempotency_key,
    conversation_id,
    client_message_id,
    challenge_id,
    submission_id,
):
    """The SDK never retries or replays a body. These are the only recovery calls."""
    return {
        # Lost 201: repeat the identical start key.
        "start": lambda: client.start_conversation(idempotency_key=idempotency_key),
        # Lost 202: bodyless retry, so the text is not sent again.
        "message": lambda: client.retry_message(
            conversation_id=conversation_id, client_message_id=client_message_id
        ),
        # Lost 200: bodyless retry, so the code is not sent again.
        "proof": lambda: client.retry_verification(
            conversation_id=conversation_id,
            challenge_id=challenge_id,
            submission_id=submission_id,
        ),
    }`,
  },
};

export const GUARD_PAIR: CodePair = {
  id: 'guard-error',
  node: {
    id: 'guard-error-node',
    label: 'Node.js · typed failure',
    caption:
      'Reports bounded metadata and the next step; it never sleeps, resends text or retries a body itself.',
    text: String.raw`import { ConversationsError } from '@teekirol/conversations';

// Status, code, operation and request ID are safe; text, code and token are not.
function describe(error) {
  const report = {
    status: error.status, // 0 when no response arrived
    code: error.code,
    operation: error.operation, // wire operationId, when known
    requestId: error.requestId,
    commitUnknown: error.commitUnknown,
    retryAfterSeconds: error.retryAfterSeconds, // integer seconds, or null
  };

  if (error.status === 429 || error.status === 503) {
    // Honor Retry-After first: the caller schedules the retry after that delay,
    // and only an ambiguous write may then be retried, bodylessly.
    return { ...report, next: error.commitUnknown ? 'wait-then-retry-bodyless' : 'wait-then-reconsider' };
  }
  if (error.commitUnknown) {
    return { ...report, next: 'retry-bodyless' };
  }
  if (error.code === 'intake_not_committed' || error.code === 'content_refused') {
    // Definitive refusal: re-read state, then ask for fresh text under a fresh ID.
    return { ...report, next: 'fresh-text' };
  }
  return { ...report, next: 'stop' };
}

export async function guardedSend(client, ids) {
  try {
    return { receipt: await client.sendMessage(ids) };
  } catch (error) {
    if (!(error instanceof ConversationsError)) throw error;
    return { failure: describe(error) };
  }
}`,
  },
  python: {
    id: 'guard-error-python',
    label: 'Python · typed failure',
    caption:
      'Reports bounded metadata and the next step; it never sleeps, resends text or retries a body itself.',
    text: String.raw`from teekirol_conversations import ConversationsError


# Status, code, operation and request ID are safe; text, code and token are not.
def describe(error):
    """Report bounded metadata and a next step; never sleep, resend or retry."""
    report = {
        "status": error.status,  # 0 when no usable response arrived
        "code": error.code,
        "operation": error.operation,  # wire operationId, or None
        "request_id": error.request_id,
        "commit_unknown": error.commit_unknown,
        "retry_after_seconds": error.retry_after_seconds,  # int seconds, or None
    }

    if error.status in (429, 503):
        # Honor Retry-After first: the caller schedules the retry after that
        # delay, and only an ambiguous write may then be retried, bodylessly.
        report["next"] = (
            "wait-then-retry-bodyless" if error.commit_unknown else "wait-then-reconsider"
        )
    elif error.commit_unknown:
        report["next"] = "retry-bodyless"
    elif error.code in ("intake_not_committed", "content_refused"):
        # Definitive refusal: re-read state, then ask for fresh text under a new ID.
        report["next"] = "fresh-text"
    else:
        report["next"] = "stop"
    return report


async def guarded_send(client, *, conversation_id, client_message_id, text):
    try:
        receipt = await client.send_message(
            conversation_id=conversation_id,
            client_message_id=client_message_id,
            text=text,
        )
        return {"receipt": receipt}
    except ConversationsError as error:
        return {"failure": describe(error)}`,
  },
};

export const QUICKSTART_PAIR: CodePair = {
  id: 'quickstart',
  node: {
    id: 'quickstart-node',
    label: 'Node.js · installed binary',
    caption:
      'One journal per attempt. Resume reads the same identity and refuses a different origin.',
    text: String.raw`export TEEKIROL_URL=http://127.0.0.1:16472   # origin only; loopback may be plain HTTP
export TEEKIROL_TOKEN='tkc_<kid>.<secret>'
export TEEKIROL_SUBJECT='<stable-pseudonym>'

# One directory per attempt, owned by you with mode 0700.
install -d -m 700 "$ATTEMPT_DIR"
./node_modules/.bin/teekirol-conversations-quickstart --state "$ATTEMPT_DIR/attempt.json"

# After an interruption, continue the same journal with the same identity.
./node_modules/.bin/teekirol-conversations-quickstart --resume "$ATTEMPT_DIR/attempt.json"`,
  },
  python: {
    id: 'quickstart-python',
    label: 'Python · console script',
    caption:
      'The console script is written beside the interpreter. It locks the attempt directory for the run.',
    text: String.raw`export TEEKIROL_URL=http://127.0.0.1:16472   # origin only; loopback may be plain HTTP
export TEEKIROL_TOKEN='tkc_<kid>.<secret>'
export TEEKIROL_SUBJECT='<stable-pseudonym>'

# One directory per attempt, owned by you with mode 0700.
install -d -m 700 "$ATTEMPT_DIR"
"$VENV_DIR/bin/teekirol-conversations-quickstart" --state "$ATTEMPT_DIR/attempt.json"

# After an interruption, continue the same journal with the same identity.
"$VENV_DIR/bin/teekirol-conversations-quickstart" --resume "$ATTEMPT_DIR/attempt.json"`,
  },
};

export const REFERENCE_ROWS: readonly ReferenceRow[] = [
  {
    node: 'startConversation',
    python: 'start_conversation',
    method: 'POST',
    path: '/v1/conversations',
    success: '201',
    body: '{} + Idempotency-Key',
    scopes: 'conversations:start',
  },
  {
    node: 'sendMessage',
    python: 'send_message',
    method: 'POST',
    path: '/v1/conversations/{conversationId}/messages',
    success: '202',
    body: '{clientMessageId, text}',
    scopes: 'conversations:send',
  },
  {
    node: 'retryMessage',
    python: 'retry_message',
    method: 'POST',
    path: '/v1/conversations/{conversationId}/messages/{clientMessageId}/retry',
    success: '202',
    body: 'zero bytes',
    scopes: 'conversations:send',
  },
  {
    node: 'getConversation',
    python: 'get_conversation',
    method: 'GET',
    path: '/v1/conversations/{conversationId}',
    success: '200',
    body: 'zero bytes',
    scopes: 'conversations:read',
  },
  {
    node: 'listMessages',
    python: 'list_messages',
    method: 'GET',
    path: '/v1/conversations/{conversationId}/messages',
    success: '200',
    body: 'zero bytes + limit, cursor',
    scopes: 'conversations:read',
  },
  {
    node: 'submitVerification',
    python: 'submit_verification',
    method: 'POST',
    path: '/v1/conversations/{conversationId}/verification',
    success: '200',
    body: '{challengeId, submissionId, code}',
    scopes: 'conversations:verify',
  },
  {
    node: 'retryVerification',
    python: 'retry_verification',
    method: 'POST',
    path: '/v1/conversations/{conversationId}/verification/{challengeId}/submissions/{submissionId}/retry',
    success: '200',
    body: 'zero bytes',
    scopes: 'conversations:verify',
  },
  {
    node: 'requestHandoff',
    python: 'request_handoff',
    method: 'POST',
    path: '/v1/conversations/{conversationId}/handoff',
    success: '200',
    body: '{}',
    scopes: 'conversations:read, conversations:send',
  },
];

export const STATUS_CODES: readonly StatusCodeRow[] = [
  { status: '400', codes: 'invalid_request, invalid_cursor' },
  { status: '401', codes: 'invalid_credential' },
  { status: '403', codes: 'insufficient_scope, verification_required' },
  { status: '404', codes: 'not_found' },
  {
    status: '409',
    codes: 'message_conflict, intake_not_committed, replay_unavailable, verification_unavailable, handoff_closed, turn_pending',
  },
  { status: '413', codes: 'payload_too_large' },
  { status: '415', codes: 'unsupported_media_type' },
  { status: '422', codes: 'content_refused' },
  { status: '429', codes: 'rate_limited' },
  { status: '503', codes: 'temporarily_unavailable' },
];

export const ERROR_FIELDS: readonly ErrorFieldRow[] = [
  { field: 'status', type: 'number', meaning: 'HTTP status, or 0 when no usable response arrived.' },
  {
    field: 'code',
    type: 'ConversationsErrorCode',
    meaning:
      'A published wire code, or invalid_input, aborted, network_error or invalid_response.',
  },
  {
    field: 'operation',
    type: 'ConversationOperationId | undefined',
    meaning:
      'The wire operationId, for example sendMessage, or None when the SDK could not name one.',
  },
  {
    field: 'requestId',
    type: 'string | null',
    meaning: 'The server X-Request-Id, only when present and well formed.',
  },
  {
    field: 'retryAfterSeconds',
    type: 'number | null',
    meaning:
      'Integer Retry-After seconds, supplied only with rate_limited and temporarily_unavailable.',
  },
  {
    field: 'commitUnknown',
    type: 'boolean',
    meaning: 'True only when a dispatched write may have been committed.',
  },
];
