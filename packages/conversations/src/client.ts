import {
  ConversationsAbortError,
  ConversationsError,
  ConversationsInputError,
  ConversationsNetworkError,
  ConversationsResponseError,
  type WireErrorCode,
} from './errors.js';
import {
  parseConversationStart,
  parseConversationState,
  parseHandoffResult,
  parseMessagePage,
  parseMessageReceipt,
  parseVerificationResult,
  readErrorEnvelope,
  ResponseShapeError,
} from './response.js';
import type {
  ConversationOperationId,
  ConversationStart,
  ConversationState,
  ConversationsClientOptions,
  HandoffResult,
  FetchLike,
  GetConversationInput,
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
} from './types.js';
import {
  argumentsOf,
  isUuid,
  MAX_MESSAGE_TEXT_UTF16_UNITS,
  MAX_VERIFICATION_CODE_UTF16_UNITS,
  requireBaseUrl,
  requireBearerToken,
  requireBoundedText,
  requireFetch,
  requireListQuery,
  requireSignal,
  requireSubject,
  requireUuidV4,
} from './validation.js';

const BASE_PATH = '/v1/conversations';

/**
 * The HTTP status each published error code uses. A code that arrives with any
 * other status is not a trustworthy server verdict.
 */
const WIRE_STATUS: Readonly<Record<WireErrorCode, number>> = {
  invalid_request: 400,
  invalid_cursor: 400,
  invalid_credential: 401,
  insufficient_scope: 403,
  verification_required: 403,
  not_found: 404,
  message_conflict: 409,
  intake_not_committed: 409,
  replay_unavailable: 409,
  verification_unavailable: 409,
  handoff_closed: 409,
  turn_pending: 409,
  payload_too_large: 413,
  unsupported_media_type: 415,
  content_refused: 422,
  rate_limited: 429,
  temporarily_unavailable: 503,
};

function wireStatus(code: string): number | null {
  return Object.hasOwn(WIRE_STATUS, code) ? WIRE_STATUS[code as WireErrorCode] : null;
}

/** The two codes that carry integer `Retry-After` seconds. */
function retryBearing(code: WireErrorCode): boolean {
  return code === 'rate_limited' || code === 'temporarily_unavailable';
}

type Query = ReadonlyArray<readonly [string, string]>;

type RequestBody = { readonly kind: 'empty' } | { readonly kind: 'json'; readonly value: object };

interface RequestSpec<T> {
  readonly operation: ConversationOperationId;
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly query?: Query;
  readonly body: RequestBody;
  readonly idempotencyKey?: string;
  /** The one success status the wire contract states for this operation. */
  readonly successStatus: number;
  readonly signal: AbortSignal | undefined;
  readonly parse: (raw: unknown) => T;
}

const EMPTY: RequestBody = { kind: 'empty' };

function jsonBody(value: object): RequestBody {
  return { kind: 'json', value };
}

function conversationPath(conversationId: string, suffix?: string): string {
  const base = `${BASE_PATH}/${conversationId}`;
  return suffix === undefined ? base : `${base}/${suffix}`;
}

function isAbortFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) {
    return false;
  }
  const { name } = error as { name?: unknown };
  return name === 'AbortError' || name === 'TimeoutError';
}

/** Integer seconds, the only form the contract supplies on 429 and 503. */
function parseRetryAfter(value: string | null): number | null {
  if (value === null || !/^\d+$/.test(value)) {
    return null;
  }
  const seconds = Number(value);
  return Number.isSafeInteger(seconds) ? seconds : null;
}

/**
 * The server request ID, exposed only when it is a hyphenated UUID in either hex
 * case. Its exact characters are kept, because the envelope must match it.
 */
function readRequestId(response: Response): string | null {
  const header = response.headers.get('x-request-id');
  return isUuid(header) ? header : null;
}

/**
 * Percent-encode one query scalar as UTF-8 with uppercase `%HH` escapes. Only
 * the unreserved bytes `[A-Za-z0-9._~-]` stay literal: `encodeURIComponent`
 * already keeps those and encodes every other byte, so the five characters it
 * would otherwise leave alone (`!'()*`) are escaped here too. Scalars are
 * validated before dispatch, so this never receives an isolated UTF-16 unit.
 */
function encodeQueryScalar(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * Client for the Conversations HTTP API, version 1.
 *
 * One instance holds one immutable bearer credential and subject, sends only to
 * the configured origin, refuses redirects, forwards the caller's
 * `AbortSignal` and never retries or replays a request body.
 */
export class ConversationsClient {
  readonly #origin: string;
  readonly #authorization: string;
  readonly #subject: string;
  readonly #fetch: FetchLike;

  constructor(options: ConversationsClientOptions) {
    if (typeof options !== 'object' || options === null) {
      throw new ConversationsInputError('ConversationsClient requires an options object.');
    }
    this.#origin = requireBaseUrl(options.baseUrl);
    this.#authorization = `Bearer ${requireBearerToken(options.token)}`;
    this.#subject = requireSubject(options.subject);
    this.#fetch = requireFetch(options.fetch);
  }

  /** The immutable subject this client authenticates as. */
  get subject(): string {
    return this.#subject;
  }

  /** POST /v1/conversations with the caller's idempotency key; 201. */
  async startConversation(input: StartConversationInput): Promise<ConversationStart> {
    const args = argumentsOf('startConversation', input, ['idempotencyKey', 'signal']);
    return this.#send({
      operation: 'startConversation',
      method: 'POST',
      path: BASE_PATH,
      body: jsonBody({}),
      idempotencyKey: requireUuidV4(args.idempotencyKey, 'idempotencyKey'),
      successStatus: 201,
      signal: requireSignal(args.signal),
      parse: parseConversationStart,
    });
  }

  /** POST /v1/conversations/{conversationId}/messages; 202. */
  async sendMessage(input: SendMessageInput): Promise<MessageReceipt> {
    const args = argumentsOf('sendMessage', input, ['conversationId', 'clientMessageId', 'text', 'signal']);
    const conversationId = requireUuidV4(args.conversationId, 'conversationId');
    const clientMessageId = requireUuidV4(args.clientMessageId, 'clientMessageId');
    const text = requireBoundedText(args.text, 'text', MAX_MESSAGE_TEXT_UTF16_UNITS);
    return this.#send({
      operation: 'sendMessage',
      method: 'POST',
      path: conversationPath(conversationId, 'messages'),
      body: jsonBody({ clientMessageId, text }),
      successStatus: 202,
      signal: requireSignal(args.signal),
      parse: parseMessageReceipt,
    });
  }

  /** POST /v1/conversations/{conversationId}/messages/{clientMessageId}/retry; bodyless, 202. */
  async retryMessage(input: RetryMessageInput): Promise<MessageReceipt> {
    const args = argumentsOf('retryMessage', input, ['conversationId', 'clientMessageId', 'signal']);
    const conversationId = requireUuidV4(args.conversationId, 'conversationId');
    const clientMessageId = requireUuidV4(args.clientMessageId, 'clientMessageId');
    return this.#send({
      operation: 'retryMessage',
      method: 'POST',
      path: conversationPath(conversationId, `messages/${clientMessageId}/retry`),
      body: EMPTY,
      successStatus: 202,
      signal: requireSignal(args.signal),
      parse: parseMessageReceipt,
    });
  }

  /** GET /v1/conversations/{conversationId}; bodyless, 200. */
  async getConversation(input: GetConversationInput): Promise<ConversationState> {
    const args = argumentsOf('getConversation', input, ['conversationId', 'signal']);
    const conversationId = requireUuidV4(args.conversationId, 'conversationId');
    return this.#send({
      operation: 'getConversation',
      method: 'GET',
      path: conversationPath(conversationId),
      body: EMPTY,
      successStatus: 200,
      signal: requireSignal(args.signal),
      parse: parseConversationState,
    });
  }

  /** GET /v1/conversations/{conversationId}/messages with the optional page query; 200. */
  async listMessages(input: ListMessagesInput): Promise<MessagePage> {
    const args = argumentsOf('listMessages', input, ['conversationId', 'limit', 'cursor', 'signal']);
    const conversationId = requireUuidV4(args.conversationId, 'conversationId');
    const { limit, cursor } = requireListQuery(args.limit, args.cursor);
    const query: Array<readonly [string, string]> = [];
    if (limit !== undefined) {
      query.push(['limit', String(limit)]);
    }
    if (cursor !== undefined) {
      query.push(['cursor', cursor]);
    }
    return this.#send({
      operation: 'listMessages',
      method: 'GET',
      path: conversationPath(conversationId, 'messages'),
      query,
      body: EMPTY,
      successStatus: 200,
      signal: requireSignal(args.signal),
      parse: parseMessagePage,
    });
  }

  /** POST /v1/conversations/{conversationId}/verification; 200. */
  async submitVerification(input: SubmitVerificationInput): Promise<VerificationResult> {
    const args = argumentsOf('submitVerification', input, [
      'conversationId',
      'challengeId',
      'submissionId',
      'code',
      'signal',
    ]);
    const conversationId = requireUuidV4(args.conversationId, 'conversationId');
    const challengeId = requireUuidV4(args.challengeId, 'challengeId');
    const submissionId = requireUuidV4(args.submissionId, 'submissionId');
    const code = requireBoundedText(args.code, 'code', MAX_VERIFICATION_CODE_UTF16_UNITS);
    return this.#send({
      operation: 'submitVerification',
      method: 'POST',
      path: conversationPath(conversationId, 'verification'),
      body: jsonBody({ challengeId, submissionId, code }),
      successStatus: 200,
      signal: requireSignal(args.signal),
      parse: parseVerificationResult,
    });
  }

  /** POST /v1/conversations/{conversationId}/verification/{H}/submissions/{S}/retry; bodyless, 200. */
  async retryVerification(input: RetryVerificationInput): Promise<VerificationResult> {
    const args = argumentsOf('retryVerification', input, ['conversationId', 'challengeId', 'submissionId', 'signal']);
    const conversationId = requireUuidV4(args.conversationId, 'conversationId');
    const challengeId = requireUuidV4(args.challengeId, 'challengeId');
    const submissionId = requireUuidV4(args.submissionId, 'submissionId');
    return this.#send({
      operation: 'retryVerification',
      method: 'POST',
      path: conversationPath(conversationId, `verification/${challengeId}/submissions/${submissionId}/retry`),
      body: EMPTY,
      successStatus: 200,
      signal: requireSignal(args.signal),
      parse: parseVerificationResult,
    });
  }

  /** POST /v1/conversations/{conversationId}/handoff; 200. */
  async requestHandoff(input: RequestHandoffInput): Promise<HandoffResult> {
    const args = argumentsOf('requestHandoff', input, ['conversationId', 'signal']);
    const conversationId = requireUuidV4(args.conversationId, 'conversationId');
    return this.#send({
      operation: 'requestHandoff',
      method: 'POST',
      path: conversationPath(conversationId, 'handoff'),
      body: jsonBody({}),
      successStatus: 200,
      signal: requireSignal(args.signal),
      parse: parseHandoffResult,
    });
  }

  async #send<T>(spec: RequestSpec<T>): Promise<T> {
    if (spec.signal?.aborted === true) {
      throw new ConversationsAbortError('The request was aborted before it was sent.', {
        commitUnknown: false,
        operation: spec.operation,
      });
    }

    const headers: Record<string, string> = {
      accept: 'application/json',
      authorization: this.#authorization,
      'x-teekirol-subject': this.#subject,
    };
    let payload: string | undefined;
    if (spec.body.kind === 'json') {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(spec.body.value);
    }
    if (spec.idempotencyKey !== undefined) {
      headers['idempotency-key'] = spec.idempotencyKey;
    }

    const dispatched = spec.method === 'POST';
    let response: Response;
    try {
      response = await this.#fetch(this.#url(spec), {
        method: spec.method,
        headers,
        body: payload,
        redirect: 'error',
        credentials: 'omit',
        signal: spec.signal,
      });
    } catch (error) {
      throw this.#transportFailure(error, spec, dispatched);
    }

    let text: string;
    try {
      text = await response.text();
    } catch (error) {
      throw this.#transportFailure(error, spec, dispatched);
    }

    if (!response.ok) {
      throw this.#failure(spec, response, text);
    }
    return this.#success(spec, response, text);
  }

  #url(spec: RequestSpec<unknown>): string {
    const { query } = spec;
    if (query === undefined || query.length === 0) {
      return `${this.#origin}${spec.path}`;
    }
    const search = query
      .map(([name, value]) => `${encodeQueryScalar(name)}=${encodeQueryScalar(value)}`)
      .join('&');
    return `${this.#origin}${spec.path}?${search}`;
  }

  #transportFailure(error: unknown, spec: RequestSpec<unknown>, dispatched: boolean): ConversationsError {
    if (spec.signal?.aborted === true || isAbortFailure(error)) {
      return new ConversationsAbortError('The request was aborted before a response was received.', {
        commitUnknown: dispatched,
        operation: spec.operation,
      });
    }
    const message = dispatched
      ? 'No response was received; the request may have been committed. Recover with the documented idempotent retry.'
      : 'No response was received.';
    return new ConversationsNetworkError(message, { commitUnknown: dispatched, operation: spec.operation });
  }

  #failure(spec: RequestSpec<unknown>, response: Response, text: string): ConversationsError {
    const dispatched = spec.method === 'POST';
    const outsideContract = (): ConversationsError =>
      new ConversationsResponseError(
        `The ${spec.operation} request failed with a response outside the published error contract.`,
        { status: response.status, requestId: null, commitUnknown: dispatched, operation: spec.operation },
      );

    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      raw = undefined;
    }
    const envelope = readErrorEnvelope(raw);
    if (envelope === null) {
      return outsideContract();
    }
    const expectedStatus = wireStatus(envelope.code);
    if (expectedStatus === null || expectedStatus !== response.status) {
      return outsideContract();
    }
    const headerRequestId = readRequestId(response);
    if (headerRequestId === null || headerRequestId !== envelope.requestId) {
      return outsideContract();
    }

    const code = envelope.code as WireErrorCode;
    const retryAfterSeconds = retryBearing(code) ? parseRetryAfter(response.headers.get('retry-after')) : null;
    return new ConversationsError(`The ${spec.operation} request failed with status ${response.status} (${code}).`, {
      status: response.status,
      code,
      requestId: headerRequestId,
      retryAfterSeconds,
      // Only an ambiguous POST outcome leaves a write possibly committed.
      commitUnknown: dispatched && code === 'temporarily_unavailable',
      operation: spec.operation,
    });
  }

  #success<T>(spec: RequestSpec<T>, response: Response, text: string): T {
    const dispatched = spec.method === 'POST';
    const outsideContract = (message: string): ConversationsError =>
      new ConversationsResponseError(message, {
        status: response.status,
        requestId: readRequestId(response),
        commitUnknown: dispatched,
        operation: spec.operation,
      });

    if (response.status !== spec.successStatus) {
      throw outsideContract(`The ${spec.operation} request succeeded with an unexpected status.`);
    }

    let raw: unknown;
    try {
      raw = JSON.parse(text) as unknown;
    } catch {
      throw outsideContract(`The ${spec.operation} response was not valid JSON.`);
    }
    try {
      return spec.parse(raw);
    } catch (error) {
      if (error instanceof ResponseShapeError) {
        throw outsideContract(`The ${spec.operation} response did not match the published contract.`);
      }
      throw error;
    }
  }
}
