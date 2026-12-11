/**
 * The fixed-window request budget of the explicit fixture HTTP surface.
 *
 * The Conversations throttle is spent before a route resolves a conversation, so it is the one limit
 * that has to hold without a `C` to scope it: a partner that floods starts or proof submissions can
 * otherwise create the receipts, turns and challenges that absorb the flood. This module owns the
 * additive relation the budget lives in, and it is the only place that reads or writes it:
 *
 * - `ConversationHttpBudget` — one counter per fixed window and bucket. It holds the tenant, the exact
 *   principal scope, the request group, the window and the count. It has no column for a subject, a
 *   credential, a request id, a conversation or any request content.
 *
 * Two buckets are spent together, once per request:
 *
 * - the *principal* bucket is the whole grant — `(companyId, principalId, endpoint, group)` in the
 *   window — so starts, proofs and general requests of one partner share one durable budget across
 *   every API process, every conversation and every credential of that principal;
 * - the *scoped subject* bucket is one subject of that principal — the same tuple plus the subject's
 *   HMAC digest — so a subject cannot multiply its budget by starting new conversations, and a key
 *   rotation cannot reset it: every retained digest of the presented subject is spent together, which
 *   is why the caller passes the whole retained set rather than the digest it matched.
 *
 * A window is one fixed minute of the epoch clock, so every process derives the same bucket from the
 * same instant and no window straddles a wall-clock read. `consumeBudget` locks the principal row
 * *first* and only then reads and updates the buckets, so exactly one writer at a time decides for a
 * principal: two API processes cannot both see room for the last unit, and there are no lost
 * increments. Remaining counts are never accepted from a caller — the repository owns the ceilings and
 * derives what is left from the rows it just wrote. A refusal writes nothing at all, and every
 * increment of one request is a single statement inside the caller's transaction, so a failure rolls
 * back instead of leaving a half-spent pair of counters behind.
 *
 * A missing or retired principal fails closed: it is answered as its own result, never as room, so no
 * caller can turn an absent grant into traffic and no caller can mistake it for a live bucket that is
 * merely full. The transport maps that result to its own 401; only a live bucket that reached its
 * ceiling is a 429. This module never reports a retired principal as live.
 *
 * The clock is sampled *after* the principal row is locked, not before: a request that waited behind
 * another writer is decided against the window it actually spends in, so a wait that crosses a minute
 * boundary spends the new window instead of filling one that has just closed.
 */
import { Prisma } from '@prisma/client';

import { assertCompany, type RepositoryContext } from '../context.js';
import { contractViolation } from '../errors.js';

/**
 * The fixed groups a budget is spent from.
 *
 * The set is closed on purpose: a caller cannot invent a group, so a new route cannot quietly arrive
 * with no budget of its own and cannot borrow another group's ceiling.
 */
export type HttpBudgetGroup = 'start' | 'proof' | 'general';

/** Every group this release supports, and the only values the relation's type admits. */
export const HTTP_BUDGET_GROUPS: readonly HttpBudgetGroup[] = ['start', 'proof', 'general'];

/** One fixed window. A window is aligned to the epoch minute, so it needs no stored settings. */
export const HTTP_BUDGET_WINDOW_MS = 60_000;

/** The two ceilings of one group, per window. There is no caller- or tenant-supplied limit. */
export interface HttpBudgetCeiling {
  /** The whole principal's budget: every request of this group on this endpoint scope. */
  readonly principal: number;
  /** One scoped subject's budget: every request of this group by that subject, whatever `C`. */
  readonly subject: number;
}

/**
 * The fixed local ceilings of each group.
 *
 * They are deliberately generous for a legitimate partner and deliberately finite for an abusive one:
 * a partner polling one conversation's proof once a second stays far inside the subject ceiling, a
 * partner starting a handful of conversations a minute stays inside the start ceiling, and a start or
 * proof flood cannot reach a thousand conversations before the bucket is empty. The principal ceiling
 * is ten times the subject ceiling, so one misbehaving subject cannot exhaust the principal's whole
 * budget on its own.
 */
export const HTTP_BUDGET_CEILINGS: Readonly<Record<HttpBudgetGroup, HttpBudgetCeiling>> = {
  start: { principal: 120, subject: 12 },
  proof: { principal: 160, subject: 20 },
  general: { principal: 1200, subject: 240 },
};

/**
 * The bounded set of digests one subject is spent under.
 *
 * A subject alias is retained once per key version and a ring holds at most four versions, so a
 * rotated subject presents at most four retained HMACs. A longer list is not one subject's retained
 * set and is refused rather than spent.
 */
export const MAX_HTTP_BUDGET_SUBJECT_DIGESTS = 4;

/**
 * Windows kept behind the one in force.
 *
 * The previous window is retained so the bucket a request just left is still inspectable; anything
 * older is deleted, for the entire group of the locked principal scope, on an accepted spend. Nothing
 * reads a retained window, so pruning it can never change a decision, and pruning the whole group keeps
 * short-lived distinct subject digests from accumulating one row each, forever.
 */
export const HTTP_BUDGET_RETAINED_PRIOR_WINDOWS = 1;

/** The shape of one retained subject digest: the ring's lowercase hex SHA-256 HMAC. */
const SUBJECT_DIGEST = /^[a-f0-9]{64}$/;

/** A canonical server UUID, as every identity this relation names is stored. */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The stored length of a principal endpoint. */
const MAX_ENDPOINT_LENGTH = 120;

/** Whether a value is one of the supported groups. It is also the narrowing the spend relies on. */
export function isHttpBudgetGroup(value: unknown): value is HttpBudgetGroup {
  return typeof value === 'string' && (HTTP_BUDGET_GROUPS as readonly string[]).includes(value);
}

/**
 * The fixed window an instant belongs to.
 *
 * The same instant always yields the same window in every process, and the boundary itself belongs to
 * the window it opens, so a request at exactly `:00.000` starts the new minute rather than closing the
 * old one.
 */
export function httpBudgetWindowStart(now: Date): Date {
  const ms = now.getTime();
  if (!Number.isFinite(ms)) {
    throw contractViolation('the injected clock did not return a valid instant', { now: String(now) });
  }
  return new Date(Math.floor(ms / HTTP_BUDGET_WINDOW_MS) * HTTP_BUDGET_WINDOW_MS);
}

/**
 * The whole seconds a client waits for the window to turn over.
 *
 * It is the rest of the fixed window, rounded up so a client never retries into the same window on our
 * own arithmetic, and it is never zero and never more than one window: the count it is answering is
 * exactly the one in force until then.
 */
export function httpBudgetRetryAfterSeconds(now: Date, windowStart: Date): number {
  const remainingMs = windowStart.getTime() + HTTP_BUDGET_WINDOW_MS - now.getTime();
  const seconds = Math.ceil(remainingMs / 1000);
  return Math.min(HTTP_BUDGET_WINDOW_MS / 1000, Math.max(1, seconds));
}

/**
 * The retained digests one request is spent under, validated and in one fixed order.
 *
 * The caller names every alias this subject still has, so one subject is one budget whatever version
 * authenticated it. A repeated digest is spent once, an empty set is a principal-only spend, and a
 * value that is not a retained digest — a raw subject, a token, anything else a caller might try to
 * smuggle in — is refused before a key is built from it. Only the count of a refused value is
 * reported, never the value itself.
 */
export function normalizeSubjectDigests(digests: readonly string[]): string[] {
  if (!Array.isArray(digests)) {
    throw contractViolation('a budget spend names the retained subject digests it is under');
  }
  const unique = new Set<string>();
  for (const digest of digests) {
    if (typeof digest !== 'string' || !SUBJECT_DIGEST.test(digest)) {
      throw contractViolation('a subject bucket is keyed by a retained lowercase hex HMAC, never by a subject', {
        presented: digests.length,
      });
    }
    unique.add(digest);
  }
  if (unique.size > MAX_HTTP_BUDGET_SUBJECT_DIGESTS) {
    throw contractViolation('a request may present only a bounded set of retained subject digests', {
      presented: unique.size,
      bound: MAX_HTTP_BUDGET_SUBJECT_DIGESTS,
    });
  }
  return [...unique].sort();
}

/** What a spend is decided from: the group, and what each bucket has already consumed. */
export interface HttpBudgetDecisionInput {
  readonly group: HttpBudgetGroup;
  /** Units already consumed from the principal's bucket in this window. */
  readonly principalConsumed: number;
  /** The most any retained digest of the subject has consumed, or null when none was presented. */
  readonly subjectConsumed: number | null;
}

/**
 * The typed decision of one spend, before it is written.
 *
 * `remaining` is what is left *after* this request, derived from the ceilings here rather than from
 * anything a caller supplied. A refusal names the bucket that is full, so the transport can report it
 * without guessing, and carries no count of the other bucket.
 */
export type HttpBudgetDecision =
  | {
      readonly kind: 'allowed';
      readonly principalRemaining: number;
      readonly subjectRemaining: number | null;
    }
  | { readonly kind: 'limited'; readonly scope: 'principal' | 'subject' };

/**
 * Decide one spend against the fixed ceilings.
 *
 * The principal is checked first because it is the bucket every request of the grant shares: a
 * principal-wide refusal is not made to depend on which subject happened to ask. The subject side is
 * joint: the digest that has consumed the most decides, so two retained digests cannot each keep a
 * private allowance.
 */
export function decideHttpBudget(input: HttpBudgetDecisionInput): HttpBudgetDecision {
  const ceiling = HTTP_BUDGET_CEILINGS[input.group];
  if (input.principalConsumed >= ceiling.principal) {
    return { kind: 'limited', scope: 'principal' };
  }
  if (input.subjectConsumed !== null && input.subjectConsumed >= ceiling.subject) {
    return { kind: 'limited', scope: 'subject' };
  }
  return {
    kind: 'allowed',
    principalRemaining: ceiling.principal - input.principalConsumed - 1,
    subjectRemaining:
      input.subjectConsumed === null ? null : ceiling.subject - input.subjectConsumed - 1,
  };
}

/** One spend: the exact principal scope, the group, and the subject's retained digests. */
export interface ConsumeHttpBudgetInput {
  readonly companyId: string;
  readonly principalId: string;
  readonly endpoint: string;
  readonly group: HttpBudgetGroup;
  /**
   * Every retained HMAC digest of the request's authenticated subject, or an empty list when the
   * request is scoped to the principal alone. Never the subject, the token or any request content.
   */
  readonly subjectDigests: readonly string[];
}

/**
 * The typed outcome of one spend.
 *
 * `allowed` reports what is left after this request, `limited` reports the bucket that is full and the
 * whole `Retry-After` seconds the transport answers with, and `principal_unavailable` reports that the
 * exact principal scope is absent or retired — a state the app answers with its own 401, never with a
 * 429, because no wait turns an absent grant into room. This module never lets either refused state
 * through as room.
 */
export type HttpBudgetResult =
  | {
      readonly kind: 'allowed';
      readonly windowStart: Date;
      readonly principalRemaining: number;
      readonly subjectRemaining: number | null;
    }
  | {
      readonly kind: 'limited';
      readonly scope: 'principal' | 'subject';
      readonly windowStart: Date;
      readonly retryAfterSeconds: number;
    }
  | {
      /**
       * The principal scope does not exist, or has been retired. Nothing was read, decided or written
       * for it: the caller's transport answers its own credential failure.
       */
      readonly kind: 'principal_unavailable';
      readonly windowStart: Date;
    };

export interface ConversationHttpRepository {
  /**
   * Spend one unit of `group` for this principal and subject in the window the clock is in.
   *
   * The principal row is locked before anything is read, so the read, the decision and the increment
   * are one serialized step per principal across API processes. A refusal writes nothing; an allowed
   * spend writes every bucket of the request in one statement.
   */
  consumeBudget(input: ConsumeHttpBudgetInput): Promise<HttpBudgetResult>;
}

interface BucketRow {
  readonly subjectDigest: string;
  readonly count: number;
}

interface PrincipalRow {
  readonly retiredAt: Date | null;
}

/** The bucket key of the principal's own counter: no subject, so it is the empty digest. */
const PRINCIPAL_BUCKET = '';

export function createConversationHttpRepository(
  context: RepositoryContext,
): ConversationHttpRepository {
  const { tx } = context;

  return {
    async consumeBudget(input: ConsumeHttpBudgetInput): Promise<HttpBudgetResult> {
      assertCompany(context, input.companyId);
      if (typeof input.principalId !== 'string' || !CANONICAL_UUID.test(input.principalId)) {
        throw contractViolation('a budget spend names a canonical principal id', {
          companyId: input.companyId,
        });
      }
      if (
        typeof input.endpoint !== 'string' ||
        input.endpoint.length === 0 ||
        input.endpoint.length > MAX_ENDPOINT_LENGTH
      ) {
        throw contractViolation('a budget spend names this principal scope endpoint', {
          companyId: input.companyId,
          principalId: input.principalId,
        });
      }
      // The group arrives from the wire, so it is a type check and then a narrowing: the rest of this
      // method and the relation's own type only ever see one of the supported groups.
      const { group } = input;
      if (!isHttpBudgetGroup(group)) {
        throw contractViolation('a budget group is one of the supported groups', {
          companyId: input.companyId,
          principalId: input.principalId,
        });
      }
      const digests = normalizeSubjectDigests(input.subjectDigests);

      // One principal row, locked first and for the whole spend. Every process that budgets this
      // principal waits here, which is what makes the read below authoritative: no second writer can
      // be between reading a bucket and incrementing it. A missing row and a retired one are both
      // refused, and the retired row is locked too, so retirement cannot slip past this read.
      const principals = await tx.$queryRaw<PrincipalRow[]>`
        SELECT "retiredAt"
        FROM "ConversationPrincipal"
        WHERE "companyId" = ${input.companyId}::uuid
          AND "principalId" = ${input.principalId}::uuid
          AND "endpoint" = ${input.endpoint}
        FOR UPDATE
      `;
      const principal = principals[0];

      // The clock is sampled only now, with the principal row lock in hand: a request that waited
      // behind another writer is decided against the window it actually spends in, so a wait across a
      // minute boundary opens the new window instead of filling one that has just closed.
      const now = context.clock();
      const windowStart = httpBudgetWindowStart(now);
      const retryAfterSeconds = httpBudgetRetryAfterSeconds(now, windowStart);

      if (principal === undefined || principal.retiredAt !== null) {
        // Fails closed, and as its own result: an absent or retired grant has no window in which it
        // becomes usable, so it is never reported as a full bucket whose wait would end.
        return { kind: 'principal_unavailable', windowStart };
      }

      const buckets = [PRINCIPAL_BUCKET, ...digests];
      // The buckets of this window and this group, read under the lock. An absent row is a bucket that
      // has consumed nothing in this window; no row is created by reading.
      const consumedRows = await tx.$queryRaw<BucketRow[]>`
        SELECT "subjectDigest", "count"
        FROM "ConversationHttpBudget"
        WHERE "companyId" = ${input.companyId}::uuid
          AND "principalId" = ${input.principalId}::uuid
          AND "endpoint" = ${input.endpoint}
          AND "bucketGroup" = ${group}::"ConversationHttpBucketGroup"
          AND "windowStart" = ${windowStart.toISOString()}::timestamptz
          AND "subjectDigest" = ANY(${buckets}::text[])
      `;

      const consumed = new Map<string, number>();
      for (const row of consumedRows) consumed.set(row.subjectDigest, Number(row.count));
      const principalConsumed = consumed.get(PRINCIPAL_BUCKET) ?? 0;
      // The joint subject side is decided by the digest that has consumed the most, so retained
      // versions of one subject cannot each keep a separate allowance.
      const subjectConsumed =
        digests.length === 0
          ? null
          : Math.max(...digests.map((digest) => consumed.get(digest) ?? 0));

      const decision = decideHttpBudget({ group, principalConsumed, subjectConsumed });
      if (decision.kind === 'limited') {
        // A refusal spends nothing and writes nothing, so an abusive caller cannot move a counter and
        // cannot grow the relation.
        return { kind: 'limited', scope: decision.scope, windowStart, retryAfterSeconds };
      }

      // Every bucket of the request in one statement: the principal's and each retained digest of the
      // subject. One statement means there is no intermediate state in which the principal was spent
      // and the subject was not, so a failure cannot leave a burst of unpaired units behind.
      const values = buckets.map(
        (digest) => Prisma.sql`(
          ${input.companyId}::uuid,
          ${input.principalId}::uuid,
          ${input.endpoint}::varchar,
          ${group}::"ConversationHttpBucketGroup",
          ${digest}::varchar,
          ${windowStart.toISOString()}::timestamptz,
          1,
          ${now.toISOString()}::timestamptz
        )`,
      );
      const written = await tx.$queryRaw<BucketRow[]>`
        INSERT INTO "ConversationHttpBudget" (
          "companyId", "principalId", "endpoint", "bucketGroup", "subjectDigest", "windowStart",
          "count", "updatedAt"
        )
        VALUES ${Prisma.join(values)}
        ON CONFLICT ("companyId", "principalId", "endpoint", "bucketGroup", "subjectDigest", "windowStart")
        DO UPDATE SET
          "count" = "ConversationHttpBudget"."count" + 1,
          "updatedAt" = EXCLUDED."updatedAt"
        RETURNING "subjectDigest", "count"
      `;

      // The whole locked group is pruned below the window still retained — the same tenant, principal,
      // endpoint and group, selected by the window predicate the index is built on. It is deliberately
      // not restricted to the buckets this request touched: a caller that presents a fresh HMAC subject
      // per request would otherwise leave one never-returned bucket per subject behind forever. The
      // delete runs on the allowed path only, so a refusal stays a pure read and an abusive caller
      // cannot make the throttle do work it would not otherwise do.
      const expiresBefore = new Date(
        windowStart.getTime() - HTTP_BUDGET_RETAINED_PRIOR_WINDOWS * HTTP_BUDGET_WINDOW_MS,
      );
      await tx.$executeRaw`
        DELETE FROM "ConversationHttpBudget"
        WHERE "companyId" = ${input.companyId}::uuid
          AND "principalId" = ${input.principalId}::uuid
          AND "endpoint" = ${input.endpoint}
          AND "bucketGroup" = ${group}::"ConversationHttpBucketGroup"
          AND "windowStart" < ${expiresBefore.toISOString()}::timestamptz
      `;

      // What is left is read back from the rows just written, not from the counts that were read: the
      // answer describes the committed budget of this request.
      const remaining = new Map<string, number>();
      for (const row of written) remaining.set(row.subjectDigest, Number(row.count));
      const ceiling = HTTP_BUDGET_CEILINGS[group];
      return {
        kind: 'allowed',
        windowStart,
        principalRemaining: Math.max(0, ceiling.principal - (remaining.get(PRINCIPAL_BUCKET) ?? 0)),
        subjectRemaining:
          digests.length === 0
            ? null
            : Math.max(
                0,
                Math.min(
                  ...digests.map((digest) => ceiling.subject - (remaining.get(digest) ?? 0)),
                ),
              ),
      };
    },
  };
}
