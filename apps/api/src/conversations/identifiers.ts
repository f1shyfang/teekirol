import { randomUUID } from 'node:crypto';

/**
 * Identifier shapes and the private namespaced identifiers of one API conversation.
 *
 * The public identifiers the partner supplies (C, K, M, S, H) are canonical lowercase UUIDv4
 * values. The kid is a canonical lowercase UUID too, but the schema pins no version to it, so a
 * provisioned kid is accepted whatever its version nibble says.
 *
 * The internal session and address are *separately generated* random UUIDv4 values inside the
 * reserved `conversations-session_` / `conversations-address_` namespaces. They are never derived
 * from C, are never returned to the caller and are never handed to the legacy resolver, which is
 * what keeps a client-chosen legacy address from naming, adopting or colliding with an API
 * conversation. The legacy `DurableChatSessionStore` and `caseIdFor` address-only adoption are
 * deliberately not used here at all.
 */

const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CANONICAL_UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The reserved namespaces, shared with the migration's namespace checks. */
export const CONVERSATION_SESSION_PREFIX = 'conversations-session_';
export const CONVERSATION_ADDRESS_PREFIX = 'conversations-address_';

/** A canonical lowercase UUID, as the token's kid is written. */
export function isCanonicalUuid(value: string): boolean {
  return typeof value === 'string' && CANONICAL_UUID.test(value);
}

/** A canonical lowercase UUIDv4, as C, K, M, S and H are written. */
export function isCanonicalUuidV4(value: string): boolean {
  return typeof value === 'string' && CANONICAL_UUID_V4.test(value);
}

export interface ConversationPrivateIdentifiers {
  readonly sessionId: string;
  readonly address: string;
}

/**
 * The private session and address for one conversation.
 *
 * Both values are drawn independently, and each is re-drawn in the impossible case that it
 * repeats C or the other value: neither may be predictable from the public identifier, and the
 * database's namespace checks refuse a value whose suffix is C.
 */
export function conversationPrivateIdentifiers(
  conversationId: string,
): ConversationPrivateIdentifiers {
  const sessionSuffix = distinctUuidV4([conversationId]);
  const addressSuffix = distinctUuidV4([conversationId, sessionSuffix]);
  return {
    sessionId: `${CONVERSATION_SESSION_PREFIX}${sessionSuffix}`,
    address: `${CONVERSATION_ADDRESS_PREFIX}${addressSuffix}`,
  };
}

/** A random UUIDv4 that is none of the values it must differ from. */
function distinctUuidV4(disallowed: readonly string[]): string {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = randomUUID();
    if (!disallowed.includes(candidate)) return candidate;
  }
  throw new Error('a distinct private identifier could not be generated');
}
