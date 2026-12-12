import type {
  Challenge,
  ConversationAccess,
  ConversationHandoff,
  ConversationMessage,
  ConversationStart,
  ConversationState,
  HandoffResult,
  HandoffStatus,
  MessagePage,
  MessageReceipt,
  MessageRole,
  VerificationOutcome,
  VerificationResult,
  VerificationState,
} from './types.js';
import { hasUnpairedSurrogate, isUuid, isUuidV4 } from './validation.js';

/** Internal marker for a payload outside the published contract. */
export class ResponseShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResponseShapeError';
  }
}

type JsonObject = { readonly [key: string]: unknown };

/** UTC RFC 3339 with exactly millisecond precision, as the wire contract states. */
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const ACCESS: readonly ConversationAccess[] = ['empty', 'locked', 'verified'];
const VERIFICATION_STATE: readonly VerificationState[] = [
  'none',
  'issuing',
  'answerable',
  'checking',
  'verified',
  'locked',
  'expired',
  'unavailable',
];
const MESSAGE_ROLE: readonly MessageRole[] = ['customer', 'assistant', 'adviser'];
const OUTCOME: readonly VerificationOutcome[] = ['verified', 'mismatched', 'locked', 'expired'];
const HANDOFF_STATUS: readonly HandoffStatus[] = ['requested', 'accepted', 'in_progress', 'completed', 'cancelled'];

function invalid(message: string): never {
  throw new ResponseShapeError(message);
}

function asObject(value: unknown, label: string): JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    invalid(`${label} must be an object.`);
  }
  return value as JsonObject;
}

function asString(record: JsonObject, key: string, label: string): string {
  const value = record[key];
  if (typeof value !== 'string' || value.length === 0) {
    invalid(`${label}.${key} must be a non-empty string.`);
  }
  return value;
}

function asUuidString(record: JsonObject, key: string, label: string, v4: boolean): string {
  const value = asString(record, key, label);
  const ok = v4 ? isUuidV4(value) : isUuid(value);
  if (!ok) {
    invalid(
      v4
        ? `${label}.${key} must be a canonical lowercase UUIDv4.`
        : `${label}.${key} must be a hyphenated UUID in either hex case.`,
    );
  }
  return value;
}

/**
 * Page message text is any string in the published response schema, so an empty
 * projection is preserved exactly and never treated as a missing field.
 */
function asText(record: JsonObject, key: string, label: string): string {
  const value = record[key];
  if (typeof value !== 'string') {
    invalid(`${label}.${key} must be a string.`);
  }
  return value;
}

function asTimestamp(record: JsonObject, key: string, label: string): string {
  const value = asString(record, key, label);
  if (!TIMESTAMP.test(value)) {
    invalid(`${label}.${key} must be a UTC RFC 3339 timestamp with milliseconds.`);
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime()) || date.toISOString() !== value) {
    invalid(`${label}.${key} must be a valid UTC RFC 3339 timestamp.`);
  }
  return value;
}

/**
 * `nextCursor` is the published opaque scalar string, or null for the last page.
 * Its characters are kept exactly; it must be a scalar because an isolated
 * UTF-16 unit is not a cursor the server can have issued.
 */
function asNullableCursor(record: JsonObject, key: string, label: string): string | null {
  if (record[key] === null) {
    return null;
  }
  const value = asString(record, key, label);
  if (hasUnpairedSurrogate(value)) {
    invalid(`${label}.${key} must not contain an isolated UTF-16 unit.`);
  }
  return value;
}

function asNullableUuid(record: JsonObject, key: string, label: string, v4: boolean): string | null {
  if (record[key] === null) {
    return null;
  }
  return asUuidString(record, key, label, v4);
}

function asEnum<T extends string>(record: JsonObject, key: string, label: string, values: readonly T[]): T {
  const value = record[key];
  if (typeof value !== 'string' || !values.includes(value as T)) {
    invalid(`${label}.${key} must be one of ${values.join(', ')}.`);
  }
  return value as T;
}

function asNullableObject(record: JsonObject, key: string, label: string): JsonObject | null {
  const value = record[key];
  if (value === null) {
    return null;
  }
  if (typeof value !== 'object' || Array.isArray(value)) {
    invalid(`${label}.${key} must be an object or null.`);
  }
  return value as JsonObject;
}

function asArray(record: JsonObject, key: string, label: string): unknown[] {
  const value = record[key];
  if (!Array.isArray(value)) {
    invalid(`${label}.${key} must be an array.`);
  }
  return value;
}

function hasExactKeys(record: JsonObject, keys: readonly string[]): boolean {
  const actual = Object.keys(record);
  return actual.length === keys.length && keys.every((key) => Object.hasOwn(record, key));
}

/**
 * Read the exact error envelope `{ error: { code, requestId } }`, or `null` when
 * it does not match. No other key is accepted at either level, so the envelope
 * round-trips unchanged, while success payloads may carry optional additions.
 * The envelope request ID must be a hyphenated UUID in either hex case, so no
 * arbitrary server text can reach a typed error.
 */
export function readErrorEnvelope(raw: unknown): { code: string; requestId: string } | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return null;
  }
  const envelope = raw as JsonObject;
  if (!hasExactKeys(envelope, ['error'])) {
    return null;
  }
  const error = envelope.error;
  if (typeof error !== 'object' || error === null || Array.isArray(error)) {
    return null;
  }
  if (!hasExactKeys(error as JsonObject, ['code', 'requestId'])) {
    return null;
  }
  const { code, requestId } = error as JsonObject;
  if (typeof code !== 'string' || code.length === 0 || !isUuid(requestId)) {
    return null;
  }
  return { code, requestId };
}

export function parseConversationStart(raw: unknown): ConversationStart {
  const record = asObject(raw, 'response');
  return {
    conversationId: asUuidString(record, 'conversationId', 'response', true),
    createdAt: asTimestamp(record, 'createdAt', 'response'),
  };
}

export function parseMessageReceipt(raw: unknown): MessageReceipt {
  const record = asObject(raw, 'receipt');
  return {
    conversationId: asUuidString(record, 'conversationId', 'receipt', true),
    clientMessageId: asUuidString(record, 'clientMessageId', 'receipt', true),
    messageId: asUuidString(record, 'messageId', 'receipt', false),
    acceptedAt: asTimestamp(record, 'acceptedAt', 'receipt'),
    status: asEnum(record, 'status', 'receipt', ['accepted'] as const),
  };
}

function parseChallenge(value: JsonObject): Challenge {
  return {
    challengeId: asUuidString(value, 'challengeId', 'state.challenge', true),
    expiresAt: asTimestamp(value, 'expiresAt', 'state.challenge'),
  };
}

function parseHandoff(value: JsonObject): ConversationHandoff {
  return { status: asEnum(value, 'status', 'state.handoff', HANDOFF_STATUS) };
}

export function parseConversationState(raw: unknown): ConversationState {
  const record = asObject(raw, 'state');
  const challenge = asNullableObject(record, 'challenge', 'state');
  const handoff = asNullableObject(record, 'handoff', 'state');
  return {
    conversationId: asUuidString(record, 'conversationId', 'state', true),
    createdAt: asTimestamp(record, 'createdAt', 'state'),
    access: asEnum(record, 'access', 'state', ACCESS),
    verificationState: asEnum(record, 'verificationState', 'state', VERIFICATION_STATE),
    challenge: challenge === null ? null : parseChallenge(challenge),
    retrySubmissionId: asNullableUuid(record, 'retrySubmissionId', 'state', true),
    handoff: handoff === null ? null : parseHandoff(handoff),
  };
}

function parseMessage(value: unknown): ConversationMessage {
  const record = asObject(value, 'message');
  return {
    messageId: asUuidString(record, 'messageId', 'message', false),
    role: asEnum(record, 'role', 'message', MESSAGE_ROLE),
    createdAt: asTimestamp(record, 'createdAt', 'message'),
    text: asText(record, 'text', 'message'),
  };
}

export function parseMessagePage(raw: unknown): MessagePage {
  const record = asObject(raw, 'page');
  return {
    messages: asArray(record, 'messages', 'page').map(parseMessage),
    nextCursor: asNullableCursor(record, 'nextCursor', 'page'),
  };
}

export function parseVerificationResult(raw: unknown): VerificationResult {
  const record = asObject(raw, 'verification');
  return { outcome: asEnum(record, 'outcome', 'verification', OUTCOME) };
}

export function parseHandoffResult(raw: unknown): HandoffResult {
  const record = asObject(raw, 'handoff');
  return { status: asEnum(record, 'status', 'handoff', HANDOFF_STATUS) };
}
