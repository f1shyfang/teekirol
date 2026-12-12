import { randomUUID } from 'node:crypto';

import { Prisma } from '@teekirol/db';

import type { AuthenticatedConversationAccess, ConversationAuthenticator } from './authenticator.js';
import type { ConversationBearerCredential } from './credential.js';
import { conversationPrivateIdentifiers, isCanonicalUuidV4 } from './identifiers.js';
import type { SubjectBinding } from './keyring.js';
import {
  conversationFailure,
  conversationLocation,
  utcIso,
  type ConversationFailure,
  type ConversationFailureReason,
} from './outcomes.js';
import type { ConversationStartStore, ConversationStartTransaction, StoredConversation } from './ports.js';
import { intersectScopes } from './scopes.js';

/**
 * The atomic start of one API conversation.
 *
 * A start is the only write that precedes an owner: it authenticates the credential, resolves the
 * durable subject owner by a versioned HMAC of the subject within the authenticated tuple, and
 * then allocates the public conversation id, its private namespaced session and address and its
 * start binding — all in one serializable PostgreSQL transaction.
 *
 * The checks are decided in the spec's processing order and nothing else may pre-empt them: the
 * credential (including the keyed digest comparison) comes first, then the route scope, then the
 * subject syntax, and only then the start key K. A malformed K therefore cannot answer `400` for
 * a request that is really an unauthenticated or unscoped one, and an unknown kid, a wrong secret
 * and a revoked or expired grant all keep their own precedence over request-shape failures.
 *
 * Three properties are the point of the shape:
 *
 * - The same scoped start key K returns the original 201, its original timestamp and the same
 *   canonical `Location`. The retained row is the tombstone, so a replay is a read, never a second
 *   write.
 * - A retired conversation keeps its start key but answers `409 replay_unavailable`; it is never
 *   resurrected and never re-allocated. Retention is 30 UTC days from creation and there is no
 *   override: neither the caller nor the composition may shorten or lengthen it.
 * - Everything is resolved under deterministic locking and the schema's uniqueness keys, so two
 *   live service instances on two connections converge on one owner, one conversation and one
 *   alias set. A genuine serialization or unique race re-runs the whole authentication and start,
 *   bounded to 1–5 attempts; after that the answer is a typed `503 temporarily_unavailable` with
 *   one `Retry-After`, never a raw driver error and never an unbounded retry loop.
 *
 * Locks are taken in the plan's fixed order — principal/kid, then the owner tuple and C — and the
 * injected server clock is read twice inside the transaction: once with the locked principal and
 * kid in hand, and again after every lock and before any response or effect. A request paused
 * between those points cannot replay or create a conversation past its deadlines, and cannot
 * return a 201 for a grant that expired or a conversation that retired while it waited.
 *
 * Private identifiers are generated here and returned nowhere: the outcome carries only the
 * public conversation id, its timestamp and its location. There is no legacy session file, no
 * address resolution and no `caseIdFor` involvement on this path.
 */

/** The published retention: a conversation retires 30 UTC days after it was created. */
const START_RETENTION_DAYS = 30;

const DEFAULT_RETRY_LIMIT = 3;
const MIN_RETRY_LIMIT = 1;
const MAX_RETRY_LIMIT = 5;

/** The one bounded `Retry-After` every 503 of this service carries, in seconds. */
const TEMPORARY_RETRY_AFTER_SECONDS = 1;

export interface ConversationStartRequest {
  readonly authorization: string | null | undefined;
  readonly subject: string | null | undefined;
  /** The `Idempotency-Key` header: K, a canonical lowercase UUIDv4. */
  readonly idempotencyKey: string | null | undefined;
}

export interface ConversationStartedOutcome {
  readonly ok: true;
  readonly status: 201;
  /** Created or replayed; the HTTP contract is identical and exposes neither. */
  readonly disposition: 'created' | 'replayed';
  readonly conversationId: string;
  readonly createdAt: string;
  readonly location: string;
}

export type ConversationStartOutcome = ConversationStartedOutcome | ConversationFailure;

export interface ConversationStartServiceOptions {
  readonly store: ConversationStartStore;
  readonly authenticator: ConversationAuthenticator;
  /** Attempts one start may take, 1–5. Nothing is retried beyond this bound. */
  readonly retryLimit?: number;
  /**
   * The injected server clock.
   *
   * Callers never supply an instant: the service reads this clock itself, after the locked
   * principal and kid and again before any response or effect.
   */
  readonly now?: () => Date;
}

interface StartInput {
  readonly access: AuthenticatedConversationAccess;
  readonly subjectBindings: readonly SubjectBinding[];
  readonly startKey: string;
}

/** The owner this start resolves to, decided before anything is written. */
interface OwnerPlan {
  readonly ownerId: string;
  /** True when the owner row itself is still to be inserted. */
  readonly create: boolean;
  /** Aliases of this authenticated subject that the owner does not hold yet. */
  readonly missingAliases: readonly SubjectBinding[];
}

type AttemptResult =
  | { readonly kind: 'settled'; readonly outcome: ConversationStartOutcome }
  | { readonly kind: 'retry'; readonly reason: ConversationFailureReason };

export class ConversationStartService {
  private readonly store: ConversationStartStore;
  private readonly authenticator: ConversationAuthenticator;
  private readonly retryLimit: number;
  private readonly now: () => Date;

  constructor(options: ConversationStartServiceOptions) {
    const retryLimit = options.retryLimit ?? DEFAULT_RETRY_LIMIT;
    if (
      !Number.isInteger(retryLimit) ||
      retryLimit < MIN_RETRY_LIMIT ||
      retryLimit > MAX_RETRY_LIMIT
    ) {
      throw new TypeError(
        `the start retry limit must be an integer between ${MIN_RETRY_LIMIT} and ${MAX_RETRY_LIMIT}`,
      );
    }
    this.store = options.store;
    this.authenticator = options.authenticator;
    this.retryLimit = retryLimit;
    this.now = options.now ?? (() => new Date());
  }

  async start(request: ConversationStartRequest): Promise<ConversationStartOutcome> {
    // Syntactic credential refusal first: the cheapest check and the one the whole processing
    // order hangs off. Everything else is decided per attempt, because a retry must re-authorize.
    const parsed = this.authenticator.parseAuthorization(request.authorization);
    if (!parsed.ok) return conversationFailure('invalid_credential', parsed.reason);

    let lastReason: ConversationFailureReason = 'serialization_conflict';
    for (let attempt = 1; attempt <= this.retryLimit; attempt += 1) {
      const result = await this.attempt(parsed.credential, request);
      if (result.kind === 'settled') return result.outcome;
      lastReason = result.reason;
    }
    return temporarilyUnavailable(lastReason);
  }

  /**
   * One whole authentication and start.
   *
   * The checks run in the spec's order and the authentication is repeated on every attempt, so a
   * retry cannot reuse a grant that was revoked or an instant that has since passed: the
   * transaction re-locks and revalidates the principal and kid rows it was given, and the scope
   * check runs on what the lock saw.
   */
  private async attempt(
    credential: ConversationBearerCredential,
    request: ConversationStartRequest,
  ): Promise<AttemptResult> {
    const authenticated = await this.authenticator.authenticateCredential(credential);
    if (!authenticated.ok) return settled(authenticated);
    const scopeFailure = this.authenticator.authorizeOperation(authenticated.access, 'start');
    if (scopeFailure !== null) return settled(scopeFailure);
    const bound = this.authenticator.bindSubject(request.subject, authenticated.access);
    if (!bound.ok) return settled(bound);

    // K is judged only once the credential, the route scope and the subject have been decided, so
    // a malformed start key can never mask a 401 or a 403. Nothing is written and nothing is
    // looked up before this point.
    if (!isCanonicalUuidV4(request.idempotencyKey ?? '')) {
      return settled(conversationFailure('invalid_request', 'malformed_start_key'));
    }

    const input: StartInput = {
      access: authenticated.access,
      subjectBindings: bound.subjectBindings,
      startKey: request.idempotencyKey as string,
    };

    try {
      const outcome = await this.store.serializable((tx) => this.runStart(tx, input));
      return settled(outcome);
    } catch (error) {
      if (isRetryableRace(error)) return { kind: 'retry', reason: 'serialization_conflict' };
      if (error instanceof SubjectAliasDisagreementError) {
        return settled(temporarilyUnavailable('subject_alias_conflict'));
      }
      if (error instanceof ConversationBindingMismatchError) {
        return settled(temporarilyUnavailable('conversation_binding_mismatch'));
      }
      // Anything else came out of the transaction boundary itself: an unavailable connection, a
      // transaction that could not start, a driver error this release does not name. It is a
      // bounded typed 503 with one Retry-After and no raw error, message or identifier.
      return settled(temporarilyUnavailable('persistence_unavailable'));
    }
  }

  private async runStart(
    tx: ConversationStartTransaction,
    input: StartInput,
  ): Promise<ConversationStartOutcome> {
    const { access, subjectBindings, startKey } = input;
    const currentBinding = subjectBindings.find((binding) => binding.current);
    if (currentBinding === undefined) {
      throw new SubjectAliasDisagreementError('the current subject key version has no binding');
    }

    // The plan's fixed lock order starts with principal/kid. Both rows are re-read under lock, so
    // the grant that authorizes this write is the one the database holds now, not the one the
    // pre-transaction read saw.
    const locked = await tx.lockPrincipalKid({
      companyId: access.companyId,
      principalId: access.principalId,
      kidId: access.kidId,
    });
    if (locked === null) return conversationFailure('invalid_credential', 'unknown_kid');

    if (
      locked.kid.companyId !== locked.principal.companyId ||
      locked.kid.principalId !== locked.principal.principalId ||
      locked.kid.endpoint !== locked.principal.endpoint
    ) {
      return conversationFailure('invalid_credential', 'principal_binding_mismatch');
    }
    if (locked.principal.retiredAt !== null) {
      return conversationFailure('invalid_credential', 'principal_retired');
    }
    if (locked.kid.revokedAt !== null) return conversationFailure('invalid_credential', 'kid_revoked');

    // The injected server clock is read *after* the locked rows are in hand, so expiry is judged
    // with the database's current grant and one server instant that the caller cannot influence.
    const lockedAt = this.now();
    if (locked.kid.expiresAt !== null && locked.kid.expiresAt.getTime() <= lockedAt.getTime()) {
      return conversationFailure('invalid_credential', 'kid_expired');
    }

    // Effective scopes are recomputed from the locked rows: the pre-transaction set is only a
    // filter, never the authorization for this write.
    const effective = intersectScopes(locked.principal.scopeCeiling, locked.kid.scopes);
    if (!effective.includes('conversations_start')) {
      return conversationFailure('insufficient_scope', 'missing_scope');
    }

    // Then the owner tuple, keyed by the current-version HMAC of the subject, so every request
    // presenting that subject to this tuple queues behind the same lock. It is taken after the
    // credential rows and before any owner or C row, so concurrent starts cannot deadlock.
    await tx.lockOwnerTuple(
      ['conversations-owner', access.companyId, access.principalId, access.endpoint, currentBinding.subjectHmac].join(':'),
    );

    // The owner is *decided* here and written only after the last check below, so a refusal never
    // commits an owner, an alias or a conversation.
    const owner = await this.planOwner(tx, input);
    const retained = await tx.lockConversationByStartKey({
      companyId: access.companyId,
      ownerId: owner.ownerId,
      startKey,
    });

    // Re-read the server clock after every lock and before any response or effect. A call that was
    // paused between the lock and this point must not revive a grant that expired, replay a
    // conversation that retired or create one past its own deadlines.
    const effectAt = this.now();
    if (locked.kid.expiresAt !== null && locked.kid.expiresAt.getTime() <= effectAt.getTime()) {
      return conversationFailure('invalid_credential', 'kid_expired');
    }

    if (retained !== null) {
      if (
        retained.companyId !== access.companyId ||
        retained.principalId !== access.principalId ||
        retained.ownerId !== owner.ownerId
      ) {
        // A row reachable by this tuple but owned by another principal is a crossed binding. It
        // is refused, never returned: no caller may see another principal's C.
        throw new ConversationBindingMismatchError('the retained start binding is not this principal');
      }
      if (isRetired(retained, effectAt)) {
        return conversationFailure('replay_unavailable', 'retired_start_key');
      }
      // A replay writes no conversation row. It may still add the aliases this correlated owner
      // is missing, which is how an overlapping rotation converges on one owner.
      await this.appendAliases(tx, input, owner.ownerId, owner.missingAliases, effectAt);
      return this.started('replayed', retained.conversationId, retained.createdAt);
    }

    if (owner.create) {
      await tx.insertOwner({
        ownerId: owner.ownerId,
        companyId: access.companyId,
        principalId: access.principalId,
        createdAt: effectAt,
      });
    }
    await this.appendAliases(tx, input, owner.ownerId, owner.missingAliases, effectAt);

    const conversationId = randomUUID();
    const { sessionId, address } = conversationPrivateIdentifiers(conversationId);
    await tx.insertConversation({
      conversationId,
      companyId: access.companyId,
      ownerId: owner.ownerId,
      principalId: access.principalId,
      startKey,
      sessionId,
      address,
      createdAt: effectAt,
      retireAt: addUtcDays(effectAt, START_RETENTION_DAYS),
    });
    return this.started('created', conversationId, effectAt);
  }

  /**
   * The durable owner of this subject, decided and not yet written.
   *
   * Any retained subject version is enough to find an owner that already exists, so a key rotation
   * does not duplicate it. A new owner is written together with an alias for *every* retained
   * version of the same authenticated subject in this transaction, so two processes whose rings
   * overlap — a v1-only process and a v2+v1 process — meet on the shared v1 alias key instead of
   * each minting a separate owner; the loser of that unique race re-runs the whole start and then
   * finds the winner's owner. An existing owner may gain aliases it is missing, but only while
   * every alias of this subject still names that one owner: two owners for one subject is a
   * disagreement, and the start fails closed rather than picking one.
   */
  private async planOwner(tx: ConversationStartTransaction, input: StartInput): Promise<OwnerPlan> {
    const { access } = input;
    const aliases = await tx.findSubjectAliases({
      companyId: access.companyId,
      principalId: access.principalId,
      endpoint: access.endpoint,
      bindings: input.subjectBindings,
    });
    const owners = [...new Set(aliases.map((alias) => alias.ownerId))];
    if (owners.length > 1) {
      throw new SubjectAliasDisagreementError('one subject resolved to more than one owner');
    }
    if (owners.length === 0) {
      return { ownerId: randomUUID(), create: true, missingAliases: input.subjectBindings };
    }

    const ownerId = owners[0] as string;
    const known = new Set(
      aliases
        .filter((alias) => alias.ownerId === ownerId)
        .map((alias) => `${alias.keyVersion}:${alias.subjectHmac}`),
    );
    const missingAliases = input.subjectBindings.filter(
      (binding) => !known.has(`${binding.keyVersion}:${binding.subjectHmac}`),
    );
    return { ownerId, create: false, missingAliases };
  }

  /**
   * Write one alias per binding of the same authenticated subject.
   *
   * The order is the bindings' key version, ascending, and it is independent of which version this
   * process calls current: a v1-only process and a v2+v1 process write the shared v1 alias in the
   * same place in the sequence, so two processes meeting on one alias key collide in the same
   * order and one of them wins by unique constraint rather than by chance. Every retained binding
   * is still written, so a rotation adds the aliases the owner is missing.
   */
  private async appendAliases(
    tx: ConversationStartTransaction,
    input: StartInput,
    ownerId: string,
    bindings: readonly SubjectBinding[],
    at: Date,
  ): Promise<void> {
    for (const binding of orderAliasBindings(bindings)) {
      await tx.insertSubjectAlias({
        aliasId: randomUUID(),
        companyId: input.access.companyId,
        principalId: input.access.principalId,
        ownerId,
        endpoint: input.access.endpoint,
        keyVersion: binding.keyVersion,
        subjectHmac: binding.subjectHmac,
        createdAt: at,
      });
    }
  }

  private started(
    disposition: 'created' | 'replayed',
    conversationId: string,
    createdAt: Date,
  ): ConversationStartedOutcome {
    return {
      ok: true,
      status: 201,
      disposition,
      conversationId,
      createdAt: utcIso(createdAt),
      // The canonical versioned path is the only `Location` this surface has: it is not a
      // composition option, so a receipt and a later route mount cannot name different resources.
      location: conversationLocation(conversationId),
    };
  }
}

function settled(outcome: ConversationStartOutcome): AttemptResult {
  return { kind: 'settled', outcome };
}

/**
 * The bindings of one subject, ordered by key version rather than by ring position.
 *
 * A ring lists its current version first, and which version is current differs between processes
 * that overlap during a rotation, so ring order is *not* a shared order. Sorting by version is:
 * every process writes the shared version's alias at the same point in its own sequence, which is
 * what makes two processes converge on one alias key instead of each minting a separate owner.
 * The sort is stable and keeps every binding, so no retained alias is dropped.
 */
export function orderAliasBindings(bindings: readonly SubjectBinding[]): SubjectBinding[] {
  return [...bindings].sort((left, right) => {
    if (left.keyVersion < right.keyVersion) return -1;
    return left.keyVersion > right.keyVersion ? 1 : 0;
  });
}

/** The one shape of a temporary refusal: typed, bounded and carrying integer `Retry-After`. */
function temporarilyUnavailable(reason: ConversationFailureReason): ConversationFailure {
  return conversationFailure('temporarily_unavailable', reason, {
    retryAfterSeconds: TEMPORARY_RETRY_AFTER_SECONDS,
  });
}

/**
 * A retired conversation keeps its start key but no longer replays it.
 *
 * Retirement is the explicit `retiredAt` or the `retireAt` deadline having passed; at or after
 * the deadline API replay access has expired, so the tombstone answers `409 replay_unavailable`
 * instead of the original 201.
 */
function isRetired(conversation: StoredConversation, now: Date): boolean {
  return conversation.retiredAt !== null || conversation.retireAt.getTime() <= now.getTime();
}

/**
 * The retention deadline: the same UTC time of day, `days` calendar days later.
 *
 * Calendar arithmetic on the UTC day rather than a millisecond multiple states the contract the
 * spec names — 30 UTC days — and stays independent of any host locale, offset or daylight saving
 * rule wherever this service runs.
 */
function addUtcDays(instant: Date, days: number): Date {
  const deadline = new Date(instant.getTime());
  deadline.setUTCDate(deadline.getUTCDate() + days);
  return deadline;
}

/**
 * A genuine race: two transactions tried to write the same unique row, or PostgreSQL aborted one
 * of them to preserve serializability. These are the only failures that re-run the start.
 */
function isRetryableRace(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2002' || error.code === 'P2034') return true;
    if (error.code === 'P2010') {
      const raw = (error.meta as { code?: string } | null | undefined)?.code;
      return raw === '40001' || raw === '40P01' || raw === '23505';
    }
    return false;
  }
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return code === '40001' || code === '40P01' || code === '23505';
}

/** One subject with two durable owners: a crossed write, refused rather than picked between. */
class SubjectAliasDisagreementError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SubjectAliasDisagreementError';
  }
}

/** A row reachable by the authenticated tuple that belongs to another owner or principal. */
class ConversationBindingMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConversationBindingMismatchError';
  }
}
