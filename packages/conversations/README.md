# @teekirol/conversations

Standalone ESM Fetch client for the Teekirol Conversations HTTP API, version 1.

**Preview artifact.** The checked-in [`openapi/v1.yaml`](openapi/v1.yaml) is the
authoritative wire contract: paths, methods, headers, bodies, statuses, error
codes and payload shapes. This package contains a client, declarations, the
contract file, an example and an executable quickstart; it ships no server,
route, fixture or deployment.
Nothing here asserts that a route is mounted, available or supported by any
running service, and it makes no release-parity claim against any deployed or
external endpoint.

The client is a thin, explicit transport for eight operations. It validates the
caller's arguments locally, sends exactly the documented bytes, parses the
approved response fields and reports typed failures. The caller keeps every
identifier (K, C, M, H, S) and decides when to recover.

- Node.js 22 or newer, native Fetch, ESM only.
- No runtime dependencies, no registry access and no workspace resolution.
- Compiled JavaScript, declarations and the contract travel in the tarball.

## Install from a packed tarball, offline

From the package directory of a repository checkout (the `prepack` script
rebuilds `dist/` before packing):

```sh
npm pack --pack-destination /path/to/pack-dir
```

In a fresh project outside the workspace, with the tarball at an absolute path:

```sh
mkdir -p partner-backend && cd partner-backend
npm init -y
npm install --offline --no-audit --no-fund /path/to/pack-dir/teekirol-conversations-0.1.0.tgz
node --input-type=module -e "import { ConversationsClient } from '@teekirol/conversations'; if (typeof ConversationsClient !== 'function') process.exit(1)"
```

`--offline` is enough because the package has no dependencies. The tarball
contains `dist/` (JavaScript and declarations, including the executable),
`openapi/v1.yaml`, this README and `examples/`.

## Quick start

```js
import { ConversationsClient } from '@teekirol/conversations';

const client = new ConversationsClient({
  baseUrl: 'https://partner.example', // origin only: no path, query or fragment
  token: process.env.TEEKIROL_TOKEN,  // tkc_<kid>.<secret>
  subject: process.env.TEEKIROL_SUBJECT,
});

const K = crypto.randomUUID(); // keep K locally before the first request
const started = await client.startConversation({ idempotencyKey: K });
```

[`examples/support-conversation.mjs`](examples/support-conversation.mjs) is an
ordinary caller-managed flow across all eight operations. It prints public
identifiers and statuses only, never message text, the token or a proof code.

## Executable quickstart

`teekirol-conversations-quickstart` is the packed executable. It advances through
the documented flow one journaled step at a time — a single run can pass through
several steps before it reaches an outcome — and journals its position so an
interrupted run continues where it stopped. Run the installed binary directly; it
needs no runtime dependency beyond Node.js 22 and the package itself.

```sh
export TEEKIROL_URL=https://partner.example
export TEEKIROL_TOKEN='tkc_<kid>.<secret>'
export TEEKIROL_SUBJECT='<stable-pseudonym>'

./node_modules/.bin/teekirol-conversations-quickstart --state ./attempt.json
# After a lost start response, resume replays the K already saved in attempt.json.
./node_modules/.bin/teekirol-conversations-quickstart --resume ./attempt.json
```

`--state PATH` starts new work and creates the journal exclusively. `--resume
PATH` continues an existing journal after an interruption; it reads the same
`TEEKIROL_URL`, `TEEKIROL_TOKEN` and `TEEKIROL_SUBJECT` from the environment and
refuses a journal whose origin no longer matches. `TEEKIROL_URL` is an origin
only, with no path, query or fragment, and it must be HTTPS unless it is an
explicit loopback address.

### The journal

The journal is the only file the quickstart writes, and it is private:

- mode `0600`, created exclusively for new work, replaced atomically at each
  step (temporary file, `fsync`, `rename`, then a parent-directory `fsync`)
  before every outbound state-changing request;
- it holds only the origin, the phase (`start`, `send`, `proof`, `read`) and the
  opaque identifiers the contract publishes — the start key K, the conversation
  C, the client message M, the challenge H and the submission S — each recorded
  only once it is known. Those are the only keys the file ever has; there is no
  version field, because no published journal needs migrating;
- `--resume` checks the mode and reads the content through one opened descriptor
  and one bounded read, so the file that is checked is exactly the file that is
  read;
- it never holds message text, the proof code, the bearer token or the raw
  subject, and an existing journal with a wider mode, an unknown field, a
  mismatched origin or a phase with the wrong identifiers is refused with exit
  1 rather than repaired.

### Recovery

Recovery never invents a new identifier and never retransmits a request body:

| Interruption or verdict | What the run does |
| --- | --- |
| Start not acknowledged | exits 75 with K saved and no conversation bound; the next `--resume` repeats `startConversation` with the identical K |
| Send response lost | calls only `POST /C/messages/M/retry` (zero body bytes) |
| Proof response lost | calls only `POST /C/verification/H/submissions/S/retry` |
| `409 intake_not_committed` | checks State, retires M, then asks for fresh text under a fresh M |
| `409 verification_unavailable` | checks State, retires H/S, then asks for a fresh code under a fresh S |
| `429 rate_limited` on a write | exits 75 with the saved phase and identifiers unchanged, so the next `--resume` uses only the bodyless retry (or repeats the identical K); nothing is resent |
| Adviser request already open | reports the durable `requested` or `accepted` handoff and exits 0 |

The start is attempted under K before any message text is requested, so a lost
start response is recoverable without retyping anything, and C is journaled
before the first message is prepared. An ambiguous or temporarily unavailable
start is never retransmitted in the same invocation: it exits 75 and the next
`--resume` repeats the identical K. An unavailable replay verdict never causes a
second code-bearing call under the retired S, and a fresh message or submission
is minted only after the state check and the recorded transition.

The quickstart never opens an adviser request of its own: a verified page is a
complete success, and a handoff is reported only when it already exists.

### Input, output and exit codes

Message text is read from standard input; the verification code is read from the
same protected stream, or from a raw-mode prompt when standard input is a
terminal. Neither value is ever echoed, logged or persisted: the prompt is
written to standard error and nothing typed is written back, so a redirected
standard error cannot capture customer text. With a piped fixture the
queued lines survive across prompts. Prompts and bounded diagnostics go to
standard error. Standard output carries only counts, public receipt identifiers
and statuses:

```
conversation <C>
receipt <messageId> accepted
verification <outcome>
messages <count>[ more]
handoff <status>
status <slug>
```

| Exit | Meaning |
| --- | --- |
| 0 | a verified page was read, or a durable adviser request was already open (`requested` or `accepted`) |
| 2 | fresh input or assisted recovery is required |
| 75 | the response was ambiguous or work is paused; the saved state is resumable |
| 1 | configuration, authorization or unexpected failure |

Each invocation polls for at most 60 seconds with bounded backoff. The same
budget bounds a prompt: waiting for text or a code cannot outlive it. When the
budget ends, the reader is closed, an interactive terminal is restored to its
previous mode and the run exits 75 with resumable state. `--resume` preserves
the exact phase and never starts a new conversation implicitly.

## Operations

Every request carries `Accept: application/json`, `Authorization: Bearer
tkc_<kid>.<secret>` and `X-Teekirol-Subject`. JSON body operations also send
`Content-Type: application/json` and exactly the named fields. The start
operation adds `Idempotency-Key`. GET and retry operations send **zero body
bytes** and no `Content-Type`.

| Operation | HTTP | Path | Success | Input type | Output type |
| --- | --- | --- | --- | --- | --- |
| `startConversation` | POST | `/v1/conversations` | 201 | `StartConversationInput` | `ConversationStart` |
| `sendMessage` | POST | `/v1/conversations/{conversationId}/messages` | 202 | `SendMessageInput` | `MessageReceipt` |
| `retryMessage` | POST | `/v1/conversations/{conversationId}/messages/{clientMessageId}/retry` | 202 | `RetryMessageInput` | `MessageReceipt` |
| `getConversation` | GET | `/v1/conversations/{conversationId}` | 200 | `GetConversationInput` | `ConversationState` |
| `listMessages` | GET | `/v1/conversations/{conversationId}/messages` | 200 | `ListMessagesInput` | `MessagePage` |
| `submitVerification` | POST | `/v1/conversations/{conversationId}/verification` | 200 | `SubmitVerificationInput` | `VerificationResult` |
| `retryVerification` | POST | `/v1/conversations/{conversationId}/verification/{challengeId}/submissions/{submissionId}/retry` | 200 | `RetryVerificationInput` | `VerificationResult` |
| `requestHandoff` | POST | `/v1/conversations/{conversationId}/handoff` | 200 | `RequestHandoffInput` | `HandoffResult` |

`listMessages` takes the optional page query: `limit` is a decimal integer from
1 to 100 (server default 50; `DEFAULT_LIST_LIMIT`), and `cursor` is the opaque
string returned as `nextCursor`. The client never parses or builds a cursor.

Every operation accepts an optional `signal: AbortSignal`, and every input
object is closed: an unknown key is a local `ConversationsInputError` and no
request is sent.

## Payload types

Identifiers supplied by the caller as C (conversation), K (start key), M (client
message ID), H (challenge alias) and S (submission) are canonical lowercase
UUIDv4 strings, and the credential kid is a canonical lowercase UUID.
Server-generated message IDs and request IDs are UUIDs without a version or case
constraint: either hex case is accepted and returned exactly as received, so
compare those values verbatim instead of normalizing them. Times are UTC RFC
3339 with milliseconds. Page message text is any string, including an empty one;
outbound `text` and `code` must still be nonblank.

```ts
type HandoffStatus = 'requested' | 'accepted' | 'in_progress' | 'completed' | 'cancelled';

type VerificationState =
  | 'none'
  | 'issuing'
  | 'answerable'
  | 'checking'
  | 'verified'
  | 'locked'
  | 'expired'
  | 'unavailable';

interface ConversationStart {
  conversationId: string;
  createdAt: string;
}

interface MessageReceipt {
  conversationId: string;
  clientMessageId: string;
  messageId: string;
  acceptedAt: string;
  status: 'accepted';
}

interface ConversationState {
  conversationId: string;
  createdAt: string;
  access: 'empty' | 'locked' | 'verified';
  verificationState: VerificationState;
  challenge: { challengeId: string; expiresAt: string } | null;
  retrySubmissionId: string | null;
  handoff: { status: HandoffStatus } | null;
}

interface ConversationMessage {
  messageId: string;
  role: 'customer' | 'assistant' | 'adviser';
  createdAt: string;
  text: string;
}

interface MessagePage {
  messages: ConversationMessage[];
  nextCursor: string | null;
}

interface VerificationResult {
  outcome: 'verified' | 'mismatched' | 'locked' | 'expired';
}

interface HandoffResult {
  status: HandoffStatus;
}
```

Request argument interfaces carry the same metadata: `StartConversationInput`
(`idempotencyKey`), `SendMessageInput` (`conversationId`, `clientMessageId`,
`text`), `RetryMessageInput` (`conversationId`, `clientMessageId`),
`GetConversationInput` (`conversationId`), `ListMessagesInput` (`conversationId`,
`limit?`, `cursor?`), `SubmitVerificationInput` (`conversationId`,
`challengeId`, `submissionId`, `code`), `RetryVerificationInput`
(`conversationId`, `challengeId`, `submissionId`) and `RequestHandoffInput`
(`conversationId`), each with an optional `signal`.

Response objects may gain optional fields in a compatible release. The client
accepts and ignores them and returns only the approved fields above; the
request shapes and the error envelope are closed.

## Errors

Every failure is a `ConversationsError` with:

| Field | Type | Meaning |
| --- | --- | --- |
| `status` | `number` | HTTP status, or `0` when no response was received |
| `code` | `ConversationsErrorCode` | Wire error code, or `invalid_input`, `aborted`, `network_error`, `invalid_response` |
| `requestId` | `string \| null` | The server `X-Request-Id`, when present and well formed |
| `retryAfterSeconds` | `number \| null` | Integer `Retry-After` seconds, only on `rate_limited` and `temporarily_unavailable` |
| `commitUnknown` | `boolean` | True only when a dispatched write may have been committed |
| `operation` | `ConversationOperationId \| undefined` | The operation that failed |

Wire codes and their statuses: 400 `invalid_request`, `invalid_cursor`; 401
`invalid_credential`; 403 `insufficient_scope`, `verification_required`; 404
`not_found`; 409 `message_conflict`, `intake_not_committed`, `replay_unavailable`,
`verification_unavailable`, `handoff_closed`, `turn_pending`; 413
`payload_too_large`; 415 `unsupported_media_type`; 422 `content_refused`; 429
`rate_limited`; 503 `temporarily_unavailable`.

A wire code that arrives with a different status, an envelope that is not exactly
`{ error: { code, requestId } }`, or a request ID that disagrees with the
`X-Request-Id` header is reported as `invalid_response`, never as a trusted
verdict. Subclasses `ConversationsInputError`, `ConversationsAbortError`,
`ConversationsNetworkError` and `ConversationsResponseError` carry the client
codes. Error messages never contain the bearer token, message text or proof.

## Caller-managed recovery

The client never retries, replays or re-sends a body on its own, and never saves
text, a code or a token.

- Keep K before starting. After an ambiguous start (`commitUnknown`), repeat
  `startConversation` with the **same** K.
- Keep M before sending. After an ambiguous message, use only
  `retryMessage({ conversationId, clientMessageId })`; it carries no text.
- Keep H and S before submitting proof. After an ambiguous proof, use only
  `retryVerification({ conversationId, challengeId, submissionId })`; it
  carries no code.
- A `409 intake_not_committed` is definitive: request fresh customer input and
  send under a fresh M.
- Honour `retryAfterSeconds` on 429/503; the caller owns waiting and choosing
  whether to try again.

## Tests and external consumer fixtures

Run the ordinary mock-transport suite in a repository checkout (it builds
`dist/` first, then uses `node:test`; no server and no network):

```sh
npm test
```

The suite injects a Fetch function, calls all eight operations, and checks the
exact URL, method, headers and body bytes against the contract, zero body bytes
on GET and retries, local closure and limits, typed non-success responses
(status, code, request ID, retry seconds), optional response additions,
abort/network differences and explicit caller-managed retries.

The same command also runs `test/cli.test.mjs`, which drives the built
executable through a scripted transport and a protected input fixture: the exact
bodyless retries, the start repeated under one K before any text is requested,
the preserved journal across a restart, the closed journal schema, the exit
codes, the absence of any text, code, token or subject on disk, a verified page
that opens no adviser request, a prompt bounded by the budget with the terminal
restored, and the rule that a spent submission ID is never presented again. No
server, network or credential is involved.

Two external consumer fixtures live in `test/` and import only the public
package name. They are repository files, not tarball contents; run them from a
fresh project that installed the tarball as shown above:

```sh
cp test/consumer.mjs test/consumer.mts /path/to/partner-backend/
cd /path/to/partner-backend
node consumer.mjs
tsc --strict --module nodenext --target es2022 --lib es2022,dom --noEmit consumer.mts
```

Both commands need no network: `consumer.mjs` runs offline in Node 22 against a
mock Fetch and prints one summary line, and the type check uses a TypeScript
compiler already available on `PATH`. `consumer.mts` needs no Node type
definitions and consumes the named declaration exports.

## curl examples

These are wire examples only. They succeed only where a deployment actually
serves this contract and is provisioned for the credential and subject you
supply; nothing here assumes a mounted route. Set the environment first; the
identifier values are the artifact's synthetic examples, so replace them with
the ones you recorded. The cursor is required only for the continuation page
shown further down, so the earlier examples run without one.

Add `-i` (or `--write-out '%{http_code}\n'` with `--output`) when you want the
status and headers on screen: each answer is `application/json` with
`Cache-Control: no-store` and a server `X-Request-Id`, and the start receipt
also carries `Location`. Responses are never cached and never fetched twice.
Recovery is caller-managed and exact: repeat the **same** `Idempotency-Key` for a
lost start answer, and repeat the **same bodyless retry** for a lost send or
proof answer — never send the text, the code or a new key again. Against a local
fixture the origin is a literal loopback address such as
`http://127.0.0.1:16472`; HTTPS is required for anything that is not loopback.

```sh
: "${TEEKIROL_URL:?set TEEKIROL_URL to the API origin, e.g. https://partner.example}"
: "${TEEKIROL_TOKEN:?set TEEKIROL_TOKEN to tkc_<kid>.<secret>}"
: "${TEEKIROL_SUBJECT:?set TEEKIROL_SUBJECT to your partner pseudonym}"
: "${TEEKIROL_MESSAGE_TEXT:?set TEEKIROL_MESSAGE_TEXT to the outbound message text}"
K='5b8e1d42-7c3a-4f96-8d21-3e6f9a0b1c47'
C='8f14e45f-ceea-4e3d-a0f2-6b1f2f0a9c31'
M='2c9b7a10-5d3e-4f8a-9b62-0d4c1e7a35f8'
H='c1a2b3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'
S='9d8c7b6a-5f4e-4d3c-b2a1-0f9e8d7c6b5a'
auth=(-H "Authorization: Bearer $TEEKIROL_TOKEN" -H "X-Teekirol-Subject: $TEEKIROL_SUBJECT" -H 'Accept: application/json')
```

Start a conversation (201, `{}` body, retained K):

```sh
curl -sS "${auth[@]}" -H 'Content-Type: application/json' -H "Idempotency-Key: $K" \
  --data '{}' "$TEEKIROL_URL/v1/conversations"
```

Submit one message (202; the text comes from the partner UI, not from this file).
Node builds the body with `JSON.stringify`, so quotes, backslashes and newlines
in the value reach the wire intact, and the text is never written to a log:

```sh
TEEKIROL_CLIENT_MESSAGE_ID="$M" TEEKIROL_MESSAGE_TEXT="$TEEKIROL_MESSAGE_TEXT" \
  node --input-type=module -e '
    process.stdout.write(JSON.stringify({
      clientMessageId: process.env.TEEKIROL_CLIENT_MESSAGE_ID,
      text: process.env.TEEKIROL_MESSAGE_TEXT,
    }));
  ' |
  curl -sS "${auth[@]}" -H 'Content-Type: application/json' --data-binary @- \
    "$TEEKIROL_URL/v1/conversations/$C/messages"
```

Retry that message bodylessly (202, zero body bytes, no `Content-Type`):

```sh
curl -sS "${auth[@]}" -X POST "$TEEKIROL_URL/v1/conversations/$C/messages/$M/retry"
```

Read the conversation state (200, zero body bytes):

```sh
curl -sS "${auth[@]}" "$TEEKIROL_URL/v1/conversations/$C"
```

List currently authorized messages: the first page needs no cursor, only an
explicit page size. `-G`/`--get` puts the parameters in the query string and
`--data-urlencode` encodes each value, so any cursor round-trips exactly (200,
zero body bytes):

```sh
curl -sS -G "${auth[@]}" --data-urlencode 'limit=50' \
  "$TEEKIROL_URL/v1/conversations/$C/messages"
```

Only if that page returns a `nextCursor` and you want the following page,
require the opaque cursor now and repeat the request with it:

```sh
: "${TEEKIROL_CURSOR:?set TEEKIROL_CURSOR to the opaque nextCursor from the previous page}"
curl -sS -G "${auth[@]}" --data-urlencode 'limit=50' \
  --data-urlencode "cursor=$TEEKIROL_CURSOR" \
  "$TEEKIROL_URL/v1/conversations/$C/messages"
```

Submit proof for the current challenge (200; read the code from protected input
and never echo, log or store it). As with the message text, the identifier
values and the code travel through the environment into `JSON.stringify`, so
they are escaped by Node and never interpolated into a JSON string:

```sh
read -rsp 'verification code: ' TEEKIROL_VERIFY_CODE; echo
TEEKIROL_CHALLENGE_ID="$H" TEEKIROL_SUBMISSION_ID="$S" TEEKIROL_VERIFY_CODE="$TEEKIROL_VERIFY_CODE" \
  node --input-type=module -e '
    process.stdout.write(JSON.stringify({
      challengeId: process.env.TEEKIROL_CHALLENGE_ID,
      submissionId: process.env.TEEKIROL_SUBMISSION_ID,
      code: process.env.TEEKIROL_VERIFY_CODE,
    }));
  ' |
  curl -sS "${auth[@]}" -H 'Content-Type: application/json' --data-binary @- \
    "$TEEKIROL_URL/v1/conversations/$C/verification"
```

Retry the same submission bodylessly (200, zero body bytes, no second provider
attempt):

```sh
curl -sS "${auth[@]}" -X POST "$TEEKIROL_URL/v1/conversations/$C/verification/$H/submissions/$S/retry"
```

Request an adviser (200, `{}` body):

```sh
curl -sS "${auth[@]}" -H 'Content-Type: application/json' \
  --data '{}' "$TEEKIROL_URL/v1/conversations/$C/handoff"
```

Keep `-sS` and avoid `-v`: verbose output would print the bearer token. Responses
are JSON with `Cache-Control: no-store` and a server `X-Request-Id`; failures use
the closed `{ error: { code, requestId } }` envelope.

## Operational notes

- Construct one client per credential and subject: both are immutable.
- `baseUrl` is an origin. HTTPS is required, except HTTP on an explicit
  `localhost`, `127.0.0.1` or `[::1]` loopback address.
- Redirects are refused (`redirect: 'error'`) and credentials are omitted from
  any cross-origin behaviour; the client only ever calls the configured origin.
- Do not log request headers, message text or proof codes; log only public IDs,
  statuses and the request ID. The client's own messages already follow that rule.
- Compatible additions are optional response fields only. Changing required
  inputs, meaning, statuses or the closed enums requires a new major path or a
  negotiated contract.
