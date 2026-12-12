import { ConversationScope } from '@teekirol/db';

/**
 * The four scopes, in both representations.
 *
 * The database stores Prisma enum members (`conversations_start`); the wire and the provisioning
 * fixture use the spec's colon form (`conversations:start`). Every conversion goes through this
 * module: a value read out of a row is mapped and checked here, so a row written by another
 * release or by hand cannot smuggle an unknown member into an authorization decision.
 *
 * The two directions are separate checks, not one lenient parser. A stored value is validated as
 * a stored member (`parseStoredScope`) and a wire value as a wire scope (`parseWireScopeList`);
 * neither spelling is accepted where the other belongs, so a colon value can never be read as a
 * row member and an underscore value can never be read as a request scope.
 */

export type ConversationWireScope =
  | 'conversations:start'
  | 'conversations:send'
  | 'conversations:read'
  | 'conversations:verify';

export const CONVERSATION_WIRE_SCOPES: readonly ConversationWireScope[] = [
  'conversations:start',
  'conversations:send',
  'conversations:read',
  'conversations:verify',
];

const PRISMA_BY_WIRE: Readonly<Record<ConversationWireScope, ConversationScope>> = {
  'conversations:start': 'conversations_start',
  'conversations:send': 'conversations_send',
  'conversations:read': 'conversations_read',
  'conversations:verify': 'conversations_verify',
};

const WIRE_BY_PRISMA: Readonly<Record<ConversationScope, ConversationWireScope>> = {
  conversations_start: 'conversations:start',
  conversations_send: 'conversations:send',
  conversations_read: 'conversations:read',
  conversations_verify: 'conversations:verify',
};

/** The scopes each v1 operation needs, in wire form. Handoff needs send *and* read. */
export const CONVERSATION_REQUIRED_SCOPES = {
  start: ['conversations:start'],
  send: ['conversations:send'],
  retry: ['conversations:send'],
  read: ['conversations:read'],
  verify: ['conversations:verify'],
  handoff: ['conversations:read', 'conversations:send'],
} as const satisfies Readonly<Record<string, readonly ConversationWireScope[]>>;

export type ConversationOperation = keyof typeof CONVERSATION_REQUIRED_SCOPES;

/** The verification scope, kept as its own name so a proof route cannot borrow send or read. */
export const CONVERSATION_VERIFY_SCOPE: ConversationWireScope = 'conversations:verify';

/**
 * The wire form of a stored member, or `null` for a value this release does not know.
 *
 * The stored-side mapping only: it never accepts the spelling a request carries.
 */
export function toWireScope(scope: string): ConversationWireScope | null {
  return Object.hasOwn(WIRE_BY_PRISMA, scope)
    ? WIRE_BY_PRISMA[scope as ConversationScope]
    : null;
}

/**
 * The stored member for a *wire* value, or `null` for anything else.
 *
 * This is the request-side mapping only: it never accepts the spelling a row is stored in, so a
 * stored member cannot be presented as a request scope.
 */
export function toPrismaScope(scope: string): ConversationScope | null {
  return Object.hasOwn(PRISMA_BY_WIRE, scope) ? PRISMA_BY_WIRE[scope as ConversationWireScope] : null;
}

/**
 * A stored member, checked rather than cast.
 *
 * The column holds the Prisma enum member itself (`conversations_read`), so this is the
 * stored-side membership check and it is the only one a row goes through: wiring it to the wire
 * mapping would refuse every row PostgreSQL actually stores. The result is the canonical member
 * from the mapping table, never the caller's string, so a differently-cased or padded value
 * cannot pass the check and travel onward.
 *
 * A row that names a scope this release does not know is a contract failure, not a partial
 * grant: an authorization that silently ignored it could widen or narrow the effective set.
 */
export function parseStoredScope(scope: string): ConversationScope {
  const wire = toWireScope(scope);
  if (wire === null) {
    throw new TypeError('a stored conversation scope is not one of the four members');
  }
  return PRISMA_BY_WIRE[wire];
}

export function parseStoredScopes(scopes: readonly string[]): ConversationScope[] {
  return scopes.map(parseStoredScope);
}

export function toWireScopes(scopes: readonly ConversationScope[]): ConversationWireScope[] {
  return scopes.map((scope) => WIRE_BY_PRISMA[scope]);
}

/** A comma-separated wire list, as the fixture configuration and the provisioning file write it. */
export function parseWireScopeList(value: string): ConversationWireScope[] {
  const parts = value
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  const parsed: ConversationWireScope[] = [];
  for (const part of parts) {
    const mapped = toPrismaScope(part);
    if (mapped === null) throw new TypeError(`unknown conversation scope ${JSON.stringify(part)}`);
    const wire = toWireScope(mapped);
    if (wire === null) continue;
    if (!parsed.includes(wire)) parsed.push(wire);
  }
  return parsed;
}

/**
 * Effective scopes are the intersection of the live principal ceiling and the live kid grant.
 *
 * The order of the principal's declaration is kept, so a logged set is stable across requests.
 */
export function intersectScopes(
  ceiling: readonly ConversationScope[],
  grant: readonly ConversationScope[],
): ConversationScope[] {
  return ceiling.filter((scope) => grant.includes(scope));
}

export function hasScope(
  scopes: readonly ConversationScope[],
  scope: ConversationScope,
): boolean {
  return scopes.includes(scope);
}

/** The stored members a v1 operation needs, each checked through the mapping. */
export function requiredScopesFor(operation: ConversationOperation): ConversationScope[] {
  return CONVERSATION_REQUIRED_SCOPES[operation].map((wire) => PRISMA_BY_WIRE[wire]);
}

/**
 * Every member of the Prisma enum has exactly one wire form and back.
 *
 * Exported for the tests and for a startup sanity check: the mapping is data, and a member added
 * to the schema without a mapping must fail loudly rather than resolve to `undefined`.
 */
export function describeScopeMapping(): readonly {
  readonly stored: ConversationScope;
  readonly wire: ConversationWireScope;
}[] {
  return Object.values(ConversationScope).map((stored) => {
    const wire = toWireScope(stored);
    if (wire === null) {
      throw new TypeError('a Prisma conversation scope has no wire form in this release');
    }
    return { stored, wire };
  });
}
