import { isCursorPageSize } from '../cursor.js';
import { isCanonicalUuidV4 } from '../identifiers.js';
import {
  conversationWireRefusal,
  type ConversationWireField,
  type ConversationWireRefusal,
} from './wire-errors.js';
import type { ConversationOperationId } from './routing.js';

/**
 * The wire shapes of the eight operations, parsed only when the authenticated, owned stage asks.
 *
 * The pre-parser adapter captures bytes and stops. Everything here runs afterwards, on the bytes
 * that adapter captured, once the ordering the contract fixes has reached the shape checks: strict
 * UTF-8, a JSON object with exactly the named fields, zero bytes where the contract says empty, and the
 * two paging parameters read with strict, standard percent-decoding — a malformed escape is refused
 * rather than repaired, and no parameter is ever matched by a guess at its spelling.
 *
 * A refusal never carries a submitted value — not the text, not the code, not a cursor — and it
 * names only the declared field it refused, from a closed list, so a logged refusal is telemetry
 * rather than a copy of the caller's content.
 *
 * The numeric limits mirror the contract's bounds. Page bounds are taken from the cursor codec that
 * enforces them, so the wire layer and the walk cannot disagree about what a page size is.
 */

/** The largest message text, measured in UTF-16 units before trimming. */
export const CONVERSATION_SEND_TEXT_MAX_UNITS = 8_000;

/** The largest verification code, measured in UTF-16 units before trimming. */
export const CONVERSATION_PROOF_CODE_MAX_UNITS = 200;

/**
 * The page size a read uses when the caller names none.
 *
 * It is documentation of the read service's own default, not something this stage applies: an omitted
 * `limit` stays omitted here so a continuation inherits the size its cursor carries.
 */
export const CONVERSATION_MESSAGE_PAGE_DEFAULT = 50;

/** The longest opaque cursor string the wire layer will even look at. */
export const CONVERSATION_WIRE_CURSOR_MAX_CHARACTERS = 1_024;

/** The alphabet the cursor codec emits; anything else is refused before the codec runs. */
const CURSOR_ALPHABET = /^[A-Za-z0-9_-]+$/;

/** A chat handshake is never this long, so a leading-zero form is refused rather than normalised. */
const CANONICAL_DECIMAL = /^[1-9][0-9]{0,2}$/;

/** The decoded shape of one operation's body, once it has been accepted. */
export type ConversationParsedBody =
  | { readonly shape: 'none' }
  | { readonly shape: 'empty_object' }
  | {
      readonly shape: 'send';
      readonly clientMessageId: string;
      readonly text: string;
    }
  | {
      readonly shape: 'verification';
      readonly challengeId: string;
      readonly submissionId: string;
      readonly code: string;
    };

export type ConversationBodyParseResult =
  | { readonly ok: true; readonly body: ConversationParsedBody }
  | ConversationWireRefusal;

/**
 * Decode exactly what arrived as UTF-8, or refuse.
 *
 * `fatal` is the whole point: a body that is not well-formed UTF-8 is a 400, never a replacement
 * character that a later shape check might accept. Nothing is normalised — no BOM is stripped, no
 * whitespace is trimmed — so the JSON that is parsed is the text the caller wrote.
 */
export function decodeConversationBody(
  wireBytes: Uint8Array,
): { readonly ok: true; readonly text: string } | ConversationWireRefusal {
  try {
    return { ok: true, text: new TextDecoder('utf-8', { fatal: true }).decode(wireBytes) };
  } catch {
    return conversationWireRefusal('invalid_request', 'body_not_utf8');
  }
}

function refusal(
  reason: Parameters<typeof conversationWireRefusal>[1],
  field: ConversationWireField | null = null,
): ConversationWireRefusal {
  return conversationWireRefusal('invalid_request', reason, field);
}

type JsonObject = Readonly<Record<string, unknown>>;

function parseJsonObject(
  text: string,
): { readonly ok: true; readonly value: JsonObject } | ConversationWireRefusal {
  if (text.length === 0) return refusal('body_missing');
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return refusal('body_invalid_json');
  }
  // `null` and an array are both objects to `typeof`; neither is the contract's body.
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return refusal('body_not_object');
  }
  return { ok: true, value: parsed as JsonObject };
}

/**
 * Refuse any field the contract did not name for this operation.
 *
 * The key that was refused is not reported: only that an undeclared field was present, so a
 * refusal cannot be used to read back what was sent.
 */
function checkDeclaredFields(
  value: JsonObject,
  declared: readonly string[],
): ConversationWireRefusal | null {
  for (const key of Object.keys(value)) {
    if (!declared.includes(key)) return refusal('body_unknown_field');
  }
  for (const key of declared) {
    if (!Object.hasOwn(value, key)) return refusal('body_missing_field', key as ConversationWireField);
  }
  return null;
}

function parseIdentifierField(
  value: JsonObject,
  field: Extract<ConversationWireField, 'clientMessageId' | 'challengeId' | 'submissionId'>,
): { readonly ok: true; readonly value: string } | ConversationWireRefusal {
  const raw = value[field];
  if (typeof raw !== 'string') return refusal('field_not_string', field);
  if (!isCanonicalUuidV4(raw)) return refusal('field_not_uuid', field);
  return { ok: true, value: raw };
}

/**
 * One text field, measured in UTF-16 units before trimming.
 *
 * A message body over its ceiling is the size contract, so it is answered 413; a verification code
 * over its ceiling is still the contract's 400 `invalid_request`, because the contract names only the
 * body-size answer for a submission that is too large — the field itself is merely malformed.
 */
function parseTextField(
  value: JsonObject,
  field: Extract<ConversationWireField, 'text' | 'code'>,
  maxUnits: number,
  oversizeCode: 'payload_too_large' | 'invalid_request',
): { readonly ok: true; readonly value: string } | ConversationWireRefusal {
  const raw = value[field];
  if (typeof raw !== 'string') return refusal('field_not_string', field);
  // Measured before trimming, and emptiness judged after it, exactly as the contract states.
  if (raw.length < 1) return refusal('field_blank', field);
  if (raw.length > maxUnits) {
    return conversationWireRefusal(oversizeCode, 'field_too_long', field);
  }
  if (raw.trim().length === 0) return refusal('field_blank', field);
  return { ok: true, value: raw };
}

/**
 * Parse one operation's body from the bytes that arrived.
 *
 * The operation decides which shape is accepted; every other shape is a refusal. An operation whose
 * body must be empty accepts zero bytes and refuses everything else — including `{}` — because
 * "empty" in this contract means no body bytes at all.
 */
export function parseConversationBody(
  operation: ConversationOperationId,
  text: string,
): ConversationBodyParseResult {
  switch (operation) {
    case 'start':
    case 'handoff': {
      const parsed = parseJsonObject(text);
      if (!parsed.ok) return parsed;
      const fields = checkDeclaredFields(parsed.value, []);
      if (fields !== null) return fields;
      return { ok: true, body: { shape: 'empty_object' } };
    }
    case 'send': {
      const parsed = parseJsonObject(text);
      if (!parsed.ok) return parsed;
      const fields = checkDeclaredFields(parsed.value, ['clientMessageId', 'text']);
      if (fields !== null) return fields;
      const clientMessageId = parseIdentifierField(parsed.value, 'clientMessageId');
      if (!clientMessageId.ok) return clientMessageId;
      const sendText = parseTextField(
        parsed.value,
        'text',
        CONVERSATION_SEND_TEXT_MAX_UNITS,
        'payload_too_large',
      );
      if (!sendText.ok) return sendText;
      return {
        ok: true,
        body: {
          shape: 'send',
          clientMessageId: clientMessageId.value,
          text: sendText.value,
        },
      };
    }
    case 'verify': {
      const parsed = parseJsonObject(text);
      if (!parsed.ok) return parsed;
      const fields = checkDeclaredFields(parsed.value, ['challengeId', 'submissionId', 'code']);
      if (fields !== null) return fields;
      const challengeId = parseIdentifierField(parsed.value, 'challengeId');
      if (!challengeId.ok) return challengeId;
      const submissionId = parseIdentifierField(parsed.value, 'submissionId');
      if (!submissionId.ok) return submissionId;
      const code = parseTextField(
        parsed.value,
        'code',
        CONVERSATION_PROOF_CODE_MAX_UNITS,
        'invalid_request',
      );
      if (!code.ok) return code;
      return {
        ok: true,
        body: {
          shape: 'verification',
          challengeId: challengeId.value,
          submissionId: submissionId.value,
          code: code.value,
        },
      };
    }
    case 'send_retry':
    case 'verify_retry':
    case 'read':
    case 'read_messages':
      if (text.length !== 0) return refusal('body_not_empty');
      return { ok: true, body: { shape: 'none' } };
  }
}

/**
 * One operation's body, read from the bytes that arrived rather than from a decoded string.
 *
 * The raw length is decided first: an operation whose body must be empty refuses any entity at all,
 * and it does so before decoding, so three bytes of UTF-8 BOM cannot become an empty string that a
 * later check would accept. Only a body that may carry an object is decoded, and the decoder is the
 * strict one above.
 */
export function parseConversationWireBody(
  operation: ConversationOperationId,
  wireBytes: Uint8Array,
): ConversationBodyParseResult {
  if (operation === 'send_retry' || operation === 'verify_retry' || operation === 'read'
    || operation === 'read_messages') {
    // Zero bytes means zero bytes: not whitespace, not a BOM, not `{}`.
    if (wireBytes.length !== 0) return refusal('body_not_empty');
    return { ok: true, body: { shape: 'none' } };
  }
  const decoded = decodeConversationBody(wireBytes);
  if (!decoded.ok) return decoded;
  return parseConversationBody(operation, decoded.text);
}

/** The accepted paging query of a transcript read. */
export interface ConversationMessagePageQuery {
  /**
   * The requested page size, or `null` when the caller named none.
   *
   * An omitted limit is not defaulted here: a first page takes the read service's default and a
   * continuation inherits the size its cursor carries, which only the service can decide.
   */
  readonly limit: number | null;
  readonly cursor: string | null;
}

export type ConversationPageQueryResult =
  | { readonly ok: true; readonly query: ConversationMessagePageQuery }
  | ConversationWireRefusal;

/** One `%`-escape, as the query component grammar spells it. */
const PERCENT_ESCAPE = /%[0-9A-Fa-f]{2}/g;

/**
 * One query name or value, percent-decoded strictly.
 *
 * A component is accepted as written when it carries no escape. Otherwise every `%` in it must start a
 * two-digit hexadecimal escape: a truncated escape, a stray `%` or a sequence the UTF-8 decoder rejects
 * makes the whole query malformed rather than being replaced or dropped, so two different request
 * lines can never resolve to the same parameter. `+` is not translated: this surface declares no
 * form-encoded value, and treating it as a space would change a cursor's alphabet.
 *
 * Exported only so the wire-shape tests can state that one decode in isolation: it is internal to this
 * module's own query parsing and is not part of any package's public surface. The gate below still
 * decides what a decoded component may become, so an exported decode widens nothing.
 */
export function decodeQueryComponent(raw: string): string | null {
  if (!raw.includes('%')) return raw;
  if (/%/.test(raw.replace(PERCENT_ESCAPE, ''))) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/** The query string of a request target, or `''` when it carries none. */
function requestQuery(url: string | null | undefined): string {
  const target = url ?? '';
  const fragment = target.indexOf('#');
  const withoutFragment = fragment === -1 ? target : target.slice(0, fragment);
  const separator = withoutFragment.indexOf('?');
  return separator === -1 ? '' : withoutFragment.slice(separator + 1);
}

/**
 * The paging query, read strictly.
 *
 * Exactly two parameter names are declared, and both are compared after decoding, so an encoded
 * spelling of a declared name is the same parameter — including for the duplicate check, which is by
 * decoded name: `limit=1&%6Cimit=2` is one parameter sent twice and is refused, never merged. An
 * undeclared name and a bare name with no value are refused as well. The cursor's own length and
 * alphabet are bounded here, before the codec is asked, and its refusal keeps the contract's
 * `invalid_cursor` code.
 */
export function parseConversationPageQuery(url: string | null | undefined): ConversationPageQueryResult {
  const query = requestQuery(url);
  if (query === '') return { ok: true, query: { limit: null, cursor: null } };

  let limit: number | null = null;
  let cursor: string | null = null;

  const seen = new Set<string>();
  for (const part of query.split('&')) {
    const equals = part.indexOf('=');
    if (part === '' || equals <= 0) {
      return conversationWireRefusal('invalid_request', 'query_malformed');
    }
    const name = decodeQueryComponent(part.slice(0, equals));
    const value = decodeQueryComponent(part.slice(equals + 1));
    if (name === null || value === null) {
      return conversationWireRefusal('invalid_request', 'query_malformed');
    }
    if (name !== 'limit' && name !== 'cursor') {
      return conversationWireRefusal('invalid_request', 'query_unknown_parameter');
    }
    if (seen.has(name)) {
      return conversationWireRefusal('invalid_request', 'query_repeated_parameter');
    }
    seen.add(name);

    if (name === 'limit') {
      if (!CANONICAL_DECIMAL.test(value)) {
        return conversationWireRefusal('invalid_request', 'query_limit_malformed', 'limit');
      }
      const parsed = Number(value);
      if (!isCursorPageSize(parsed)) {
        return conversationWireRefusal('invalid_request', 'query_limit_malformed', 'limit');
      }
      limit = parsed;
      continue;
    }

    if (value.length < 1 || value.length > CONVERSATION_WIRE_CURSOR_MAX_CHARACTERS) {
      return conversationWireRefusal('invalid_cursor', 'query_cursor_malformed', 'cursor');
    }
    if (!CURSOR_ALPHABET.test(value)) {
      return conversationWireRefusal('invalid_cursor', 'query_cursor_malformed', 'cursor');
    }
    cursor = value;
  }

  return { ok: true, query: { limit, cursor } };
}

/**
 * The route's query, for the seven operations that declare none.
 *
 * A declared query is a closed set, so a request that carries any parameter at all on another
 * operation is refused before the body is read: an ignored parameter would let a caller believe it
 * selected something. A bare `?` carries no parameter and is tolerated.
 */
export function parseConversationNoQuery(url: string | null | undefined): ConversationWireRefusal | null {
  if (requestQuery(url) === '') return null;
  return conversationWireRefusal('invalid_request', 'query_unknown_parameter');
}
