/**
 * External TypeScript consumer sample for `@teekirol/conversations`.
 *
 * This file stands in for a partner backend's typed code. It imports only the
 * public package name and consumes the named declaration exports; it needs no
 * Node type definitions, because only the DOM Fetch surface is used.
 *
 * Check it from a fresh project that installed the packed tarball:
 *
 *   npm install --offline --no-audit --no-fund /path/to/teekirol-conversations-0.1.0.tgz
 *   npx tsc --strict --module nodenext --target es2022 --lib es2022,dom --noEmit consumer.mts
 *
 * All identifiers, text and codes are synthetic. The file only has to compile:
 * it never runs a server and never prints anything.
 */
import {
  ConversationsClient,
  ConversationsError,
  ConversationsInputError,
  MAX_LIST_LIMIT,
} from '@teekirol/conversations';
import type {
  ConversationAccess,
  ConversationMessage,
  ConversationStart,
  ConversationState,
  ConversationsClientOptions,
  ConversationsErrorCode,
  FetchLike,
  GetConversationInput,
  HandoffResult,
  ListMessagesInput,
  MessagePage,
  MessageReceipt,
  RequestHandoffInput,
  RetryMessageInput,
  RetryVerificationInput,
  SendMessageInput,
  StartConversationInput,
  SubmitVerificationInput,
  VerificationResult,
} from '@teekirol/conversations';

const BASE_URL = 'https://partner.example';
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
const TOKEN = `tkc_${CONVERSATION_ID}.${'A'.repeat(43)}`;

const receipt: MessageReceipt = {
  conversationId: CONVERSATION_ID,
  clientMessageId: CLIENT_MESSAGE_ID,
  messageId: MESSAGE_ID,
  acceptedAt: ACCEPTED_AT,
  status: 'accepted',
};

const message: ConversationMessage = {
  messageId: MESSAGE_ID,
  role: 'customer',
  createdAt: ACCEPTED_AT,
  text: 'Synthetic sample text.',
};

const state: ConversationState = {
  conversationId: CONVERSATION_ID,
  createdAt: CREATED_AT,
  access: 'empty',
  verificationState: 'answerable',
  challenge: { challengeId: CHALLENGE_ID, expiresAt: EXPIRES_AT },
  retrySubmissionId: null,
  handoff: null,
};

interface MockRoute {
  readonly status: number;
  readonly body: unknown;
}

/** Ordinary mock Fetch: a small route table keyed by method and path. */
const routes = new Map<string, MockRoute>([
  ['POST /v1/conversations', { status: 201, body: { conversationId: CONVERSATION_ID, createdAt: CREATED_AT } }],
  [`POST /v1/conversations/${CONVERSATION_ID}/messages`, { status: 202, body: receipt }],
  [`POST /v1/conversations/${CONVERSATION_ID}/messages/${CLIENT_MESSAGE_ID}/retry`, { status: 202, body: receipt }],
  [`GET /v1/conversations/${CONVERSATION_ID}`, { status: 200, body: state }],
  [`GET /v1/conversations/${CONVERSATION_ID}/messages`, { status: 200, body: { messages: [message], nextCursor: CURSOR } }],
  [`POST /v1/conversations/${CONVERSATION_ID}/verification`, { status: 200, body: { outcome: 'verified' } }],
  [
    `POST /v1/conversations/${CONVERSATION_ID}/verification/${CHALLENGE_ID}/submissions/${SUBMISSION_ID}/retry`,
    { status: 200, body: { outcome: 'verified' } },
  ],
  [`POST /v1/conversations/${CONVERSATION_ID}/handoff`, { status: 200, body: { status: 'requested' } }],
]);

const mockFetch: FetchLike = async (url, init) => {
  const key = `${init.method} ${new URL(url).pathname}`;
  const route = routes.get(key);
  if (route === undefined) {
    throw new Error(`unexpected request: ${key}`);
  }
  return new Response(JSON.stringify(route.body), {
    status: route.status,
    headers: { 'content-type': 'application/json', 'x-request-id': REQUEST_ID },
  });
};

const options: ConversationsClientOptions = {
  baseUrl: BASE_URL,
  token: TOKEN,
  subject: SUBJECT,
  fetch: mockFetch,
};
const client = new ConversationsClient(options);

// Every operation takes one named-arguments object and returns the approved type.
const startInput: StartConversationInput = { idempotencyKey: START_KEY };
const started: ConversationStart = await client.startConversation(startInput);

const sendInput: SendMessageInput = {
  conversationId: CONVERSATION_ID,
  clientMessageId: CLIENT_MESSAGE_ID,
  text: 'Synthetic sample text.',
};
const sent: MessageReceipt = await client.sendMessage(sendInput);

const retryMessageInput: RetryMessageInput = {
  conversationId: CONVERSATION_ID,
  clientMessageId: CLIENT_MESSAGE_ID,
};
const retriedReceipt: MessageReceipt = await client.retryMessage(retryMessageInput);

const readInput: GetConversationInput = { conversationId: CONVERSATION_ID };
const read: ConversationState = await client.getConversation(readInput);
const access: ConversationAccess = read.access;
const challengeId: string | null = read.challenge?.challengeId ?? null;

const listInput: ListMessagesInput = { conversationId: CONVERSATION_ID, limit: MAX_LIST_LIMIT, cursor: CURSOR };
const page: MessagePage = await client.listMessages(listInput);

const submitInput: SubmitVerificationInput = {
  conversationId: CONVERSATION_ID,
  challengeId: CHALLENGE_ID,
  submissionId: SUBMISSION_ID,
  code: '482913',
};
const verdict: VerificationResult = await client.submitVerification(submitInput);

const retryVerificationInput: RetryVerificationInput = {
  conversationId: CONVERSATION_ID,
  challengeId: CHALLENGE_ID,
  submissionId: SUBMISSION_ID,
};
const retriedVerdict: VerificationResult = await client.retryVerification(retryVerificationInput);

const handoffInput: RequestHandoffInput = { conversationId: CONVERSATION_ID };
const handoff: HandoffResult = await client.requestHandoff(handoffInput);

// A caller AbortSignal is accepted on every operation.
const controller = new AbortController();
const cancelled = client.getConversation({ conversationId: CONVERSATION_ID, signal: controller.signal });
controller.abort();
await cancelled.catch((error: unknown) => {
  if (error instanceof ConversationsError) {
    const code: ConversationsErrorCode = error.code;
    const status: number = error.status;
    const requestId: string | null = error.requestId;
    const retryAfterSeconds: number | null = error.retryAfterSeconds;
    const commitUnknown: boolean = error.commitUnknown;
    void [code, status, requestId, retryAfterSeconds, commitUnknown];
  }
});

// Local validation failures are typed and send nothing.
try {
  await client.getConversation({ conversationId: 'not-a-uuid' });
} catch (error: unknown) {
  if (error instanceof ConversationsInputError) {
    void error.message;
  }
}

void [started, sent, retriedReceipt, access, challengeId, page, verdict, retriedVerdict, handoff, SUBJECT];
