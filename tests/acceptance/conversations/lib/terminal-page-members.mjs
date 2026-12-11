/**
 * The membership one delivered page answer carried, and the comparison that makes it evidence.
 *
 * The terminal repeat's one journey reads the transcript page through the installed binary, and the
 * observer between that binary and the compiled listener holds the answer as opaque bytes. What the
 * lane needs from it is the membership that answer actually projected — one id and one role per
 * returned member, in the order returned — so the same request can be compared with the durable
 * ordered scoped visibility rows read separately. Nothing else of the entity is kept: no text, no
 * instant, no header, no raw body. The extraction below is the only place a page entity is parsed, and
 * what leaves it is a fresh list of `{messageId, role}` pairs and nothing more.
 *
 * It is deliberately small and dependency-free: the public page of this surface is
 * `{messages: [{messageId, role, createdAt, text}], nextCursor}`, so a structural read of `messages`
 * needs no schema library, and a helper that guessed at a shape would be worse evidence than one
 * that refuses. Every rejection is total — the whole extraction answers `null` rather than skipping a
 * member — because a list with one malformed entry is not the membership of the answer it came from,
 * and comparing a shortened list against durable rows would be a weaker claim than no claim at all.
 *
 * Two comparisons use those pairs, and both report a boolean only:
 *
 *  * `sameOrderedMembers` — the two lists are the same length and, at every index, the same id under
 *    the same role. A different order, a different length or a repeated member all fail it, and so
 *    does anything that is not a member on either side.
 *  * `isOrderedPrefix` — the first list is exactly the start of the second: the two or three rows a
 *    journey's page answered with are a valid durable prefix of the settled order, and no instant at
 *    which they became durable is measured or implied by that.
 *
 * No caller prints a member id: a report names a length or a boolean, and the pairs themselves live
 * only as long as the comparison.
 */

/** The two fields of a page member this module ever keeps, in the order they are rebuilt. */
export const PAGE_MEMBER_KEYS = ['messageId', 'role'];

/**
 * The shape one kept id has: the contract's own `Uuid` schema, case included.
 *
 * That schema spells hex in both cases, so an uppercase id is well-formed here too, and it is kept
 * exactly as the answer returned it: this module normalises nothing, and two ids that differ only in
 * case are two ids rather than one.
 */
const ID_SHAPE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/u;

/** The documented members of the page's own role enum, and nothing else. */
const PAGE_ROLES = ['customer', 'assistant', 'adviser'];

/** One page member, rebuilt from exactly two fields, or `null` when it is not one. */
function keptMember(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const { messageId, role } = value;
  if (typeof messageId !== 'string' || !ID_SHAPE.test(messageId)) return null;
  if (typeof role !== 'string' || !PAGE_ROLES.includes(role)) return null;
  return { messageId, role };
}

/** The decoded text of one entity, or `null` when the caller handed over something else. */
function decoded(entity) {
  if (typeof entity === 'string') return entity;
  if (entity instanceof Uint8Array) return Buffer.from(entity).toString('utf8');
  return null;
}

/**
 * The allowlisted membership of one page entity, or `null` when this answer is not that.
 *
 * `overflow` is the caller's own bounded byte counter: an entity that ran past the bound was not read
 * whole, so nothing about its membership can be claimed and the extraction refuses before looking at
 * what arrived. An empty entity, a body that is not JSON, an object without a `messages` array, and a
 * `messages` array with one member that is not an object carrying an id of the contract's shape under
 * a role of the page's own enum are all refused the same way. A well-formed page with no members is
 * `[]`: this module never decides how many members a lane should find, only whether what it was given
 * is that shape.
 */
export function extractPageMembers({ payload, overflow = false } = {}) {
  if (overflow === true) return null;
  const text = decoded(payload);
  if (text === null || text === '') return null;
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  const { messages } = body;
  if (!Array.isArray(messages)) return null;
  const members = [];
  for (const entry of messages) {
    const member = keptMember(entry);
    if (member === null) return null;
    members.push(member);
  }
  return members;
}

/**
 * Whether two member lists are the same membership in the same order.
 *
 * Length is part of the answer, so a repeated or a missing member fails, and each index is compared on
 * both kept fields, so a swapped pair and a right id under the wrong role both fail. Both sides are
 * rebuilt as members first, so two objects that merely look alike — and are not members at all — are
 * not equal to each other.
 */
export function sameOrderedMembers(actual, expected) {
  if (!Array.isArray(actual) || !Array.isArray(expected)) return false;
  if (actual.length !== expected.length) return false;
  for (let index = 0; index < actual.length; index += 1) {
    const one = keptMember(actual[index]);
    const other = keptMember(expected[index]);
    if (one === null || other === null) return false;
    if (one.messageId !== other.messageId || one.role !== other.role) return false;
  }
  return true;
}

/**
 * Whether the first list is exactly the start of the second.
 *
 * A returned page can be a valid durable prefix of the settled order, so a shorter list is compared as
 * the start of the longer one rather than as a missing member, and nothing here dates a row. An empty
 * prefix of a non-empty list is not a prefix of it — an answer that returned nothing is not evidence
 * that it returned the beginning of something.
 */
export function isOrderedPrefix(prefix, full) {
  if (!Array.isArray(prefix) || !Array.isArray(full)) return false;
  if (prefix.length === 0 || prefix.length > full.length) return false;
  return sameOrderedMembers(prefix, full.slice(0, prefix.length));
}
