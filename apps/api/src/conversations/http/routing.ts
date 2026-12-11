import { isCanonicalUuidV4 } from '../identifiers.js';
import { CONVERSATION_API_PATH, conversationFailure, type ConversationFailure } from '../outcomes.js';
import type { ConversationOperation } from '../scopes.js';

/**
 * Method and path classification for the eight declared v1 operations, and nothing else.
 *
 * This module is the single place that says which method-and-suffix pair is which operation. It
 * reads no header, no body, no credential and no database row: it answers one question — is this
 * request one of the eight, and if so which identifiers and which shape does the contract attach
 * to it — so the ordered checks that follow can be written against a decision instead of a regular
 * expression each.
 *
 * A path is compared segment by segment against the templates in the table. Literal segments match
 * exactly (the wire spelling is lowercase), identifier slots capture the raw segment, and nothing is
 * percent-decoded: a segment that reaches an identifier slot is later refused unless it is a
 * canonical lowercase UUIDv4, so `..`, `%2F` and any other encoding cannot be normalised into an
 * identifier this release would accept.
 *
 * "Unrouted" is one answer for a path outside the base path and for a well-based path that is not
 * one of the eight. Both are the absence of an operation here; which status that becomes is the
 * mounted surface's decision, not this table's.
 */

/** The eight operations, named as the contract's table names them. */
export type ConversationOperationId =
  | 'start'
  | 'send'
  | 'send_retry'
  | 'read'
  | 'read_messages'
  | 'verify'
  | 'verify_retry'
  | 'handoff';

/** The identifiers a path may carry. C, M, H and S in the contract's shorthand. */
export interface ConversationPathIdentifiers {
  readonly conversationId: string | null;
  readonly clientMessageId: string | null;
  readonly challengeAlias: string | null;
  readonly submissionId: string | null;
}

const NO_IDENTIFIERS: ConversationPathIdentifiers = {
  conversationId: null,
  clientMessageId: null,
  challengeAlias: null,
  submissionId: null,
};

/** Whether the operation's body is a JSON object of named fields, or must be zero bytes. */
export type ConversationBodyExpectation = 'object' | 'none';

/** Whether the operation accepts the paging query, or no query at all. */
export type ConversationQueryExpectation = 'none' | 'page';

export interface ConversationOperationRoute {
  readonly kind: 'operation';
  readonly operation: ConversationOperationId;
  readonly method: 'GET' | 'POST';
  /**
   * The key into `CONVERSATION_REQUIRED_SCOPES`, so the required set is never respelled here.
   *
   * Handoff's key is `handoff`, whose entry is read *and* send: a route that carried a single scope
   * name would understate what the later check has to require.
   */
  readonly scopeOperation: ConversationOperation;
  readonly bodyExpectation: ConversationBodyExpectation;
  readonly queryExpectation: ConversationQueryExpectation;
  readonly identifiers: ConversationPathIdentifiers;
}

export type ConversationRouteMatch =
  | ConversationOperationRoute
  /** Not one of the eight: outside the base path, another method, or another suffix. */
  | { readonly kind: 'unrouted' };

interface ConversationOperationPattern {
  readonly operation: ConversationOperationId;
  readonly method: 'GET' | 'POST';
  readonly scope: ConversationOperation;
  readonly bodyExpectation: ConversationBodyExpectation;
  readonly queryExpectation: ConversationQueryExpectation;
  /** Segments after the base path. A one-letter uppercase token is an identifier slot. */
  readonly template: readonly string[];
}

/**
 * The identifier slots, by the contract's own shorthand.
 *
 * A template token is a slot only when it is exactly one of these keys, so a literal segment can
 * never be mistaken for an identifier by its position alone.
 */
const IDENTIFIER_SLOTS: Readonly<Record<string, keyof ConversationPathIdentifiers>> = {
  C: 'conversationId',
  M: 'clientMessageId',
  H: 'challengeAlias',
  S: 'submissionId',
};

const OPERATION_PATTERNS: readonly ConversationOperationPattern[] = [
  {
    operation: 'start',
    method: 'POST',
    scope: 'start',
    bodyExpectation: 'object',
    queryExpectation: 'none',
    template: [],
  },
  {
    operation: 'send',
    method: 'POST',
    scope: 'send',
    bodyExpectation: 'object',
    queryExpectation: 'none',
    template: ['C', 'messages'],
  },
  {
    operation: 'send_retry',
    method: 'POST',
    scope: 'retry',
    bodyExpectation: 'none',
    queryExpectation: 'none',
    template: ['C', 'messages', 'M', 'retry'],
  },
  {
    operation: 'read',
    method: 'GET',
    scope: 'read',
    bodyExpectation: 'none',
    queryExpectation: 'none',
    template: ['C'],
  },
  {
    operation: 'read_messages',
    method: 'GET',
    scope: 'read',
    bodyExpectation: 'none',
    queryExpectation: 'page',
    template: ['C', 'messages'],
  },
  {
    operation: 'verify',
    method: 'POST',
    scope: 'verify',
    bodyExpectation: 'object',
    queryExpectation: 'none',
    template: ['C', 'verification'],
  },
  {
    operation: 'verify_retry',
    method: 'POST',
    scope: 'verify',
    bodyExpectation: 'none',
    queryExpectation: 'none',
    template: ['C', 'verification', 'H', 'submissions', 'S', 'retry'],
  },
  {
    operation: 'handoff',
    method: 'POST',
    scope: 'handoff',
    bodyExpectation: 'object',
    queryExpectation: 'none',
    template: ['C', 'handoff'],
  },
];

/** The eight operations in the contract's table order. */
export const CONVERSATION_OPERATION_IDS: readonly ConversationOperationId[] = OPERATION_PATTERNS.map(
  (pattern) => pattern.operation,
);

/** The base path's segments, so the literal is never respelled in this directory. */
function baseSegments(basePath: string): readonly string[] | null {
  return pathSegments(basePath);
}

/**
 * The segments of an absolute path, or `null` when the shape is not one this surface routes.
 *
 * A single trailing slash is tolerated because the framework's own routing tolerates it. An empty
 * segment anywhere else (`/v1//conversations`) is refused rather than collapsed, so two different
 * request lines can never resolve to the same operation.
 */
function pathSegments(path: string): readonly string[] | null {
  if (!path.startsWith('/')) return null;
  const trimmed = path.replace(/\/+$/, '');
  if (trimmed === '') return [];
  const segments = trimmed.slice(1).split('/');
  return segments.some((segment) => segment === '') ? null : segments;
}

/** The path part of a request target: no query string, no fragment. */
export function conversationRequestPath(url: string | null | undefined): string {
  const raw = url ?? '';
  const end = raw.search(/[?#]/);
  return end === -1 ? raw : raw.slice(0, end);
}

/**
 * Whether a request target is under the v1 base path, whatever its method.
 *
 * The comparison is case-insensitive and a superset of the routes the mount will serve, for the
 * same reason the merchant callback's adapter is: capturing the bytes of a path that ends up as a
 * 404 costs nothing, while missing a route's bytes would answer a well-formed request with the
 * wrong failure. It never matches any other path, so every other route is untouched.
 */
export function isConversationV1Path(
  url: string | null | undefined,
  basePath: string = CONVERSATION_API_PATH,
): boolean {
  const base = baseSegments(basePath);
  if (base === null) return false;
  const segments = pathSegments(conversationRequestPath(url));
  if (segments === null || segments.length < base.length) return false;
  return base.every((segment, index) => segments[index].toLowerCase() === segment.toLowerCase());
}

/**
 * The operation this request is, or `unrouted`.
 *
 * The method is normalised once and then compared exactly: `HEAD`, `PUT` and a lower-case verb are
 * all the absence of an operation, so nothing reaches a stage that has not classified it.
 */
export function matchConversationRoute(
  method: string | null | undefined,
  url: string | null | undefined,
  basePath: string = CONVERSATION_API_PATH,
): ConversationRouteMatch {
  const base = baseSegments(basePath);
  if (base === null) return { kind: 'unrouted' };
  const segments = pathSegments(conversationRequestPath(url));
  if (segments === null || segments.length < base.length) return { kind: 'unrouted' };
  if (!base.every((segment, index) => segments[index] === segment)) return { kind: 'unrouted' };

  const normalizedMethod = (method ?? '').toUpperCase();
  const suffixes = segments.slice(base.length);

  for (const pattern of OPERATION_PATTERNS) {
    if (pattern.method !== normalizedMethod) continue;
    if (pattern.template.length !== suffixes.length) continue;
    const identifiers: Record<keyof ConversationPathIdentifiers, string | null> = { ...NO_IDENTIFIERS };
    let matched = true;
    for (let index = 0; index < pattern.template.length; index += 1) {
      const token = pattern.template[index];
      const segment = suffixes[index];
      const slot = Object.hasOwn(IDENTIFIER_SLOTS, token) ? IDENTIFIER_SLOTS[token] : null;
      if (slot === null) {
        if (token !== segment) {
          matched = false;
          break;
        }
        continue;
      }
      identifiers[slot] = segment;
    }
    if (!matched) continue;
    return {
      kind: 'operation',
      operation: pattern.operation,
      method: pattern.method,
      scopeOperation: pattern.scope,
      bodyExpectation: pattern.bodyExpectation,
      queryExpectation: pattern.queryExpectation,
      identifiers,
    };
  }

  return { kind: 'unrouted' };
}

/** The metadata of one operation, for a layer that already knows which operation it is serving. */
export function conversationOperationRoute(
  operation: ConversationOperationId,
): Omit<ConversationOperationRoute, 'identifiers'> {
  const pattern = OPERATION_PATTERNS.find((entry) => entry.operation === operation);
  if (pattern === undefined) {
    throw new TypeError('a conversation operation must be one of the eight declared ones');
  }
  return {
    kind: 'operation',
    operation: pattern.operation,
    method: pattern.method,
    scopeOperation: pattern.scope,
    bodyExpectation: pattern.bodyExpectation,
    queryExpectation: pattern.queryExpectation,
  };
}

/**
 * The path-identifier syntax check the ordered checks perform after scope, as a shared failure.
 *
 * Each identifier the path supplied is held to the canonical lowercase UUIDv4 the contract states,
 * and the refusal keeps the reason `outcomes.ts` already names for it, so the answer is a 400
 * `invalid_request` carrying internal telemetry naming the check — never the segment itself.
 */
export function validateConversationPathIdentifiers(
  route: ConversationOperationRoute,
): ConversationFailure | null {
  const checks: readonly {
    readonly value: string | null;
    readonly reason: 'malformed_conversation_id' | 'malformed_client_message_id'
      | 'malformed_challenge_alias' | 'malformed_submission_id';
  }[] = [
    { value: route.identifiers.conversationId, reason: 'malformed_conversation_id' },
    { value: route.identifiers.clientMessageId, reason: 'malformed_client_message_id' },
    { value: route.identifiers.challengeAlias, reason: 'malformed_challenge_alias' },
    { value: route.identifiers.submissionId, reason: 'malformed_submission_id' },
  ];
  for (const check of checks) {
    if (check.value === null) continue;
    if (!isCanonicalUuidV4(check.value)) return conversationFailure('invalid_request', check.reason);
  }
  return null;
}
