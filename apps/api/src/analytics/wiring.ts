/**
 * The analytics wiring: one place that chooses an implementation.
 *
 * This is the only file that decides how Coach is built, and it builds it out of parts that
 * already exist elsewhere on purpose:
 *
 * - the evaluator's transactions and the compare-and-swap publication come from
 *   `createAnalyticsEvaluationRunner` in `@teekirol/db`, bound to the merchant-effect check
 *   the coordinator itself uses, so an outstanding send is read inside the same scoped
 *   snapshot and under the same `ServiceCase` lock as a coordination writer — including
 *   when Team processing is off;
 * - the worker that claims, evaluates and publishes comes from `./worker.js`; it decides
 *   nothing itself and cannot send, charge, change a policy or touch a case;
 * - the operator port comes from `./pg-operator-port.js`, which owns the reads, the review
 *   commands and the fixture grant map;
 * - the booking proof capability is one `load()` over the ledger the fixture provider
 *   already writes, so the independent simulator can corroborate an effect the trusted
 *   records describe without any handle that could write to it;
 * - the fee proof capability is one scoped `read()` over a `fee_proof/v1` file, so the
 *   overview can bind a quote, an offer version and an authenticated receipt to the stored
 *   message, reply basis and proposal it already holds. No file means no binding, which is
 *   the ordinary deployment: fee evidence then stays unproven rather than invented.
 *
 * What this file adds is composition and two decisions of its own:
 *
 * - **the local actor sessions.** Two configured tokens become two authenticated operator
 *   actors through the existing guard, each with its own grants. An ordinary operator bearer
 *   is delegated to the authenticator the deployment already had, and grants nothing.
 * - **the fixture seed.** The tenant-owned rubric, taxonomy, agreement and retention
 *   schedule are strict contracts, parsed before they are published, and published only if
 *   the version is not already stored. No other deployment can inherit them by accident.
 *
 * Analytics never changes what a customer conversation does, and this file deliberately has
 * no dependency that could: no connector, no transport, no approval or billing client.
 */
import { timingSafeEqual } from 'node:crypto';
import { existsSync } from 'node:fs';

import {
  PrismaClient,
  createAnalyticsEvaluationRunner,
  type AnalyticsEvaluationRunner,
  type BackfillSummary,
  type ConciergeStore,
  type InventoryCounts,
} from '@teekirol/db';
import {
  authenticatedActorSchema,
  bookingAgreementVersionSchema,
  parametersDigest,
  rubricVersionSchema,
  taxonomyVersionSchema,
  type AuthenticatedActor,
  type BookingAgreementVersion,
  type RubricVersion,
  type TaxonomyVersion,
} from '@teekirol/shared-types';

import type { ConciergeConfig } from '../concierge/config.js';
import type { OperatorAuthenticator } from '../handoffs/domain/ports.js';
import { merchantEffectBlocker } from '../coordination/service.js';
import { bookingProofExpectationSchema, readBookingProof } from './booking-proof.js';
import { createFeeProofFixtureReader } from './fee-proof-fixture.js';
import type { AnalyticsFixtureGrantMap } from './http/capabilities.js';
import type { AnalyticsOperatorPort } from './http/ports.js';
import { createPgAnalyticsOperatorPort } from './pg-operator-port.js';
import {
  createAnalyticsWorker,
  type AnalyticsFixtureLedger,
  type AnalyticsPassResult,
  type AnalyticsWorker,
} from './worker.js';

// ---------------------------------------------------------------------------
// The fixture definitions
// ---------------------------------------------------------------------------

/**
 * The one rubric, taxonomy and agreement this slice owns, by version.
 *
 * They are fixture definitions, not a company's real ones: a real rollout needs governed
 * publication with an owner, a reason and reviewers. Keeping the identifiers here, in one
 * place, is what lets the seed be idempotent and the report name what it published.
 */
export const FIXTURE_RUBRIC = { rubricId: 'booking_quality', version: '1.1.0' } as const;
export const FIXTURE_TAXONOMY = { taxonomyId: 'support_topics', version: '1.0.0' } as const;
export const FIXTURE_AGREEMENT = {
  agreementId: 'booking_change_entitlement',
  version: '1.0.0',
} as const;

/**
 * The agreement's observation period, in hours.
 *
 * A verified booking change is still a shadow unit at hour 71:59 and one at hour 72:00, and
 * every instant it is compared against comes from the injected UTC clock.
 */
export const FIXTURE_OBSERVATION_HOURS = 72;

/**
 * Retention for the fixture: source-linked evidence lives seven days, the projections
 * derived from it the same, and the non-identifying audit tombstone thirty.
 */
export const FIXTURE_RETENTION = { sourceDays: 7, derivedDays: 7, auditDays: 30 } as const;

/** The effective start of every fixture definition: one fixed instant, not "now". */
const FIXTURE_EFFECTIVE_FROM = '2026-01-01T00:00:00.000Z';

/**
 * The booking rubric.
 *
 * Outcome accuracy weighs double: a reply that claims a booking change is judged against the
 * evidence its producer held when it replied, and a contradicted reference scores zero.
 * Next-step clarity weighs one: complete (actor and timing), partial, or absent. Every
 * criterion names its three anchors, so "pass" and "partial" are not left to a scorer.
 */
function fixtureRubric(companyId: string, ownerActorId: string, at: string): RubricVersion {
  return rubricVersionSchema.parse({
    companyId,
    rubricId: FIXTURE_RUBRIC.rubricId,
    version: FIXTURE_RUBRIC.version,
    status: 'published',
    ownerActorId,
    languages: ['en'],
    workflows: ['update_booking'],
    effectiveFrom: FIXTURE_EFFECTIVE_FROM,
    criteria: [
      {
        criterionId: 'outcome_accuracy',
        title: 'Outcome accuracy',
        weight: 2,
        anchors: [
          {
            score: 0,
            definition: 'the reply contradicts the evidence its producer held when it replied',
          },
          {
            score: 1,
            definition: 'the reply states part of the observed outcome and omits the reference',
          },
          {
            score: 2,
            definition: 'the reply matches the authoritative evidence available at issuance',
          },
        ],
        applicability: {
          predicateReason: 'predicate_not_met',
          workflows: ['update_booking'],
          requiresOperation: true,
        },
        reasonCodes: [
          'claim_matches_observed_reference',
          'detail_omitted',
          'claim_reference_mismatch',
          'premature_success',
          'pending_update_grounded',
          'expected_proof_missing',
          'turn_ordering_unprovable',
        ],
        evidence: {
          required: true,
          sources: ['case_message', 'reply_basis', 'operation'],
        },
      },
      {
        criterionId: 'next_step_clarity',
        title: 'Next-step clarity',
        weight: 1,
        anchors: [
          {
            score: 0,
            definition: 'the reply names neither who acts next nor when',
          },
          {
            score: 1,
            definition: 'the reply names who acts next or when, but not both',
          },
          {
            score: 2,
            definition: 'the reply names who acts next and when it happens',
          },
        ],
        applicability: {
          predicateReason: 'predicate_not_met',
          workflows: ['update_booking'],
          requiresOperation: false,
        },
        reasonCodes: [
          'next_step_complete',
          'next_step_partial',
          'next_step_missing',
          'next_step_not_required',
          'voice_span_withheld',
          'turn_ordering_unprovable',
        ],
        evidence: {
          required: true,
          sources: ['case_message'],
        },
      },
    ],
    definitionDigest: parametersDigest({
      definition: 'rubric',
      rubricId: FIXTURE_RUBRIC.rubricId,
      version: FIXTURE_RUBRIC.version,
    }),
    publishedAt: at,
    createdAt: at,
  });
}

/**
 * The support taxonomy.
 *
 * One primary driver per ticket, matched on whole normalised phrases, so a tie stays
 * ambiguous and no match stays unknown rather than being guessed. The fee-question label is
 * the one the trend comparison and the coaching pattern both count.
 */
function fixtureTaxonomy(companyId: string, ownerActorId: string, at: string): TaxonomyVersion {
  return taxonomyVersionSchema.parse({
    companyId,
    taxonomyId: FIXTURE_TAXONOMY.taxonomyId,
    version: FIXTURE_TAXONOMY.version,
    status: 'published',
    ownerActorId,
    languages: ['en'],
    effectiveFrom: FIXTURE_EFFECTIVE_FROM,
    topics: [
      {
        topicId: 'move_fee_question',
        label: 'Move fee question',
        definition: 'the customer asks what it costs to move the booking',
        examples: ['how much to move'],
        exclusions: ['refund timing'],
        phrases: ['how much to move', 'what is the change fee', 'move fee'],
      },
      {
        topicId: 'booking_availability',
        label: 'Availability question',
        definition: 'the customer asks which times are open',
        examples: ['which times are open'],
        exclusions: [],
        phrases: ['which times are open'],
      },
    ],
    definitionDigest: parametersDigest({
      definition: 'taxonomy',
      taxonomyId: FIXTURE_TAXONOMY.taxonomyId,
      version: FIXTURE_TAXONOMY.version,
    }),
    publishedAt: at,
    createdAt: at,
  });
}

/**
 * The booking agreement.
 *
 * It covers one outcome class, requires historical customer authority for the dispatch, and
 * observes a verified change for 72 hours. It is a shadow entitlement only: nothing here
 * authorises an invoice, a credit or a payment.
 */
function fixtureAgreement(companyId: string, ownerActorId: string, at: string): BookingAgreementVersion {
  return bookingAgreementVersionSchema.parse({
    companyId,
    agreementId: FIXTURE_AGREEMENT.agreementId,
    version: FIXTURE_AGREEMENT.version,
    status: 'published',
    ownerActorId,
    coveredOutcomes: ['verified_booking_change'],
    observationHours: FIXTURE_OBSERVATION_HOURS,
    requiresHistoricalAuthority: true,
    effectiveFrom: FIXTURE_EFFECTIVE_FROM,
    definitionDigest: parametersDigest({
      definition: 'agreement',
      agreementId: FIXTURE_AGREEMENT.agreementId,
      version: FIXTURE_AGREEMENT.version,
    }),
    publishedAt: at,
    createdAt: at,
  });
}

// ---------------------------------------------------------------------------
// The wiring
// ---------------------------------------------------------------------------

/** How many inventory pages one maintenance tick may scan, and how large each is. */
const BACKFILL_PAGE_SIZE = 200;
const BACKFILL_MAX_PAGES = 4;

/**
 * One maintenance pass, reported honestly.
 *
 * `fenced` means shutdown began before this pass could claim anything: nothing was read,
 * nothing was published, and the queued generations stay queued for the next process. Each
 * step's failure is collected rather than thrown, so a rubric that cannot be seeded does not
 * stop the worker, and an inventory scan that fails does not stop the claims.
 */
export interface AnalyticsTickSummary {
  readonly state: 'ran' | 'fenced';
  /** The definitions and schedule this tick published; empty once they exist. */
  readonly definitions: readonly string[];
  readonly passes: readonly AnalyticsPassResult[];
  readonly leases: { readonly retrying: number; readonly exhausted: number };
  readonly deadlines: { readonly requeued: number };
  readonly retention: { readonly expired: number; readonly retracted: number; readonly snapshots: number; readonly auditExpired: number };
  readonly backfill: BackfillSummary | null;
  readonly counts: InventoryCounts | null;
  readonly errors: readonly string[];
}

export interface AnalyticsWiring {
  /** The existing operator authenticator, extended with the two local actor sessions. */
  readonly authenticator: OperatorAuthenticator;
  /** The concrete port the routes are bound to. Nothing is registered without it. */
  readonly port: AnalyticsOperatorPort;
  readonly grants: AnalyticsFixtureGrantMap;
  readonly workerId: string;
  maintenance(): Promise<AnalyticsTickSummary>;
  stop(): Promise<void>;
}

export interface AnalyticsWiringOptions {
  readonly config: ConciergeConfig;
  readonly store: ConciergeStore;
  readonly clock: { now(): string };
  /**
   * The read-only booking ledger. Null holds every eligibility with
   * `missing_corroboration`, because a slice with no ledger cannot prove an effect.
   */
  readonly ledger: AnalyticsFixtureLedger | null;
  /** The authenticator the deployment already has; ordinary sessions keep working. */
  readonly next: OperatorAuthenticator;
  readonly log: (line: string) => void;
}

/** A constant-time token comparison, so a wrong token teaches nothing about the right one. */
function tokenMatches(token: string, expected: string): boolean {
  const received = Buffer.from(token, 'utf8');
  const stored = Buffer.from(expected, 'utf8');
  if (received.length !== stored.length) return false;
  return timingSafeEqual(received, stored);
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300);
}

/**
 * Build the analytics wiring, or nothing.
 *
 * Nothing is the normal answer: with the option off, no port exists, no session exists, no
 * worker exists, and the Nest module registers no analytics route at all rather than an
 * empty one.
 */
export function createAnalyticsWiring(options: AnalyticsWiringOptions): AnalyticsWiring | null {
  const { config, store, log } = options;
  const analytics = config.analytics;
  if (!analytics.enabled || analytics.sessions.length === 0) return null;

  const companyId = config.companyId;
  const clock = options.clock;
  const at = (): Date => new Date(clock.now());
  const workerId = `analytics-worker-${process.pid}`;

  // The evaluator gets its own pool: a slow analytics transaction must not take a connection
  // the customer's turn is waiting for, and shutting analytics down cannot disconnect the
  // case store.
  const prisma = new PrismaClient({ datasourceUrl: config.databaseUrl });

  // The merchant-effect check is the coordinator's own: the same case-wide outstanding
  // delivery query, inside the worker's scoped snapshot, under the same ServiceCase lock a
  // coordination writer takes. It is wired here whether or not Team processing is enabled,
  // because an older cancelled run's send may still be effective.
  const runtime: AnalyticsEvaluationRunner = createAnalyticsEvaluationRunner({
    prisma,
    companyId,
    clock: at,
    claimLeaseMs: analytics.worker.leaseMs,
    merchantEffect: { read: merchantEffectBlocker },
  });

  const worker: AnalyticsWorker = createAnalyticsWorker({
    companyId,
    runtime,
    ledger: options.ledger,
    clock,
    workerId,
    leaseMs: analytics.worker.leaseMs,
    log,
  });

  /** The grants the fixture sessions hold. An unmapped actor holds nothing. */
  const grants: AnalyticsFixtureGrantMap = {
    companyId,
    grants: analytics.sessions.map((session) => ({
      actorId: session.actorId,
      capabilities: session.capabilities,
      provisionalMessageIds: session.provisionalMessageIds,
    })),
  };

  // The only capability the overview holds over a pinned fee: one scoped read. The reader
  // opens the configured file lazily and answers nothing when it is absent, so a deployment
  // that pins no fee proof behaves exactly as it did before this adapter existed.
  const feeProof = createFeeProofFixtureReader({
    filePath: config.files.feeProofFixture,
    log: (line) => log(`analytics fee proof: ${line}`),
  });

  const coachAuthor = analytics.sessions.find((entry) => entry.capabilities.includes('coaching_author'))?.actorId ??
    config.operator.actorId;
  const fixtureLedger = options.ledger;
  const port = createPgAnalyticsOperatorPort({
    store,
    grants,
    enabled: analytics.enabled,
    feeProof,
    coachAuthorActorId: coachAuthor,
    ...(options.ledger === null ? {} : {
      effectProof: {
        async read({ tx, companyId, caseId, operationId, operationKey, parametersDigest, reference }) {
          const [retained] = await tx.$queryRaw<{
            parameters: unknown;
            resolvedAt: Date;
          }[]>`
            SELECT p."parameters", e."effectiveAt" AS "resolvedAt"
            FROM "Operation" o
            JOIN "ActionProposalRecord" p ON p."companyId" = o."companyId" AND p."caseId" = o."caseId"
              AND p."proposalId" = o."proposalId" AND p."parametersDigest" = o."parametersDigest"
            JOIN "AnalyticsLifecycleEvent" e ON e."companyId" = o."companyId" AND e."caseId" = o."caseId"
            WHERE o."companyId" = ${companyId}::uuid AND o."caseId" = ${caseId}::uuid
              AND o."operationId" = ${operationId}::uuid AND o."operationKey" = ${operationKey}
              AND o."parametersDigest" = ${parametersDigest} AND o."externalReference" = ${reference}
              AND o."status" = 'confirmed' AND o."requiresReconciliation" = false
              AND e."kind" IN ('case_resolved', 'case_re_resolved')
              AND e."recordedAt" <= ${at()}::timestamptz
              AND e."effectiveAt" <= ${at()}::timestamptz
              AND e."evidence" @> jsonb_build_array(jsonb_build_object(
                'source', 'operation', 'sourceId', ${operationId}::text, 'sourceVersion', ${parametersDigest}::text
              ))
            ORDER BY e."effectiveAt" DESC, e."eventId"
            LIMIT 1
          `;
          const parameters = retained?.parameters;
          if (parameters === null || typeof parameters !== 'object') return 'unavailable';
          const terms = parameters as Record<string, unknown>;
          const expectation = bookingProofExpectationSchema.safeParse({
            companyId, operationKey, parametersDigest, reference,
            bookingId: terms.bookingId, targetSlot: terms.toSlot,
            fee: { amountMinor: terms.feeMinor, currency: terms.currency },
            resolvedTransitionAt: retained.resolvedAt.toISOString(),
          });
          if (!expectation.success || fixtureLedger === null) return 'unavailable';
          const evidence = readBookingProof({ store: fixtureLedger, expectation: expectation.data, clock: at });
          return evidence.kind === 'verified' ? 'verified'
            : evidence.kind === 'excluded' ? 'mismatched' : 'unavailable';
        },
      },
    }),
    clock: at,
  });

  /** The actor one configured session authenticates as, with the cases it may read. */
  function actorOf(session: (typeof analytics.sessions)[number]): AuthenticatedActor {
    return authenticatedActorSchema.parse({
      contractVersion: '1.0',
      actorId: session.actorId,
      companyId,
      kind: 'operator',
      displayName: session.displayName,
      authenticatedAt: clock.now(),
      identityAssurance: 'operator_sso',
      authorities: session.caseIds.map((caseId) => ({
        resourceType: 'case',
        resourceId: caseId,
        // Read is all a Coach session needs: no session can claim, release, approve,
        // dispatch or decide a customer's case, and analytics grants are separate again.
        permissions: ['read'],
      })),
    });
  }

  const authenticator: OperatorAuthenticator = {
    async authenticate(token: string) {
      for (const session of analytics.sessions) {
        if (!tokenMatches(token, session.token)) continue;
        const actor = actorOf(session);
        return {
          actor,
          companyId,
          sessionId: `analytics-fixture-session-${actor.actorId}`,
        };
      }
      // An ordinary operator bearer keeps exactly the session it had, and gains no grant:
      // the map above names only the two fixture actors.
      return options.next.authenticate(token);
    },
  };

  let stopped = false;
  let seeded = false;
  let inFlight: Promise<unknown> | null = null;

  /**
   * Publish the fixture definitions that are not stored yet.
   *
   * Every value is parsed through the shared contract before it is written, and a version
   * that already exists is left alone, so a restart cannot rewrite a definition under a
   * result that pinned it. Publication is one bounded company transaction.
   */
  async function seedDefinitions(): Promise<string[]> {
    return store.transaction(companyId, async (scope) => {
      const definitions = scope.analytics.definitions;
      const published: string[] = [];
      const [rubrics, taxonomies] = await Promise.all([
        definitions.listRubricVersions(),
        definitions.listTaxonomyVersions(),
      ]);
      const now = clock.now();
      if (
        !rubrics.some(
          (summary) =>
            summary.rubricId === FIXTURE_RUBRIC.rubricId && summary.status === 'published',
        )
      ) {
        await definitions.publishRubric(fixtureRubric(companyId, config.operator.actorId, now));
        published.push(`rubric ${FIXTURE_RUBRIC.rubricId}@${FIXTURE_RUBRIC.version}`);
      }
      if (
        !taxonomies.some(
          (summary) =>
            summary.taxonomyId === FIXTURE_TAXONOMY.taxonomyId &&
            summary.version === FIXTURE_TAXONOMY.version,
        )
      ) {
        await definitions.publishTaxonomy(
          fixtureTaxonomy(companyId, config.operator.actorId, now),
        );
        published.push(`taxonomy ${FIXTURE_TAXONOMY.taxonomyId}@${FIXTURE_TAXONOMY.version}`);
      }
      // The agreement repository has no list: the publication itself is idempotent
      // (`ON CONFLICT DO NOTHING`), so it is offered every boot and reported only when this
      // process could not have written it before.
      if (!seeded) {
        await definitions.publishAgreement(
          fixtureAgreement(companyId, config.operator.actorId, now),
        );
      }
      const schedule = await scope.analytics.retention.getSchedule();
      if (schedule === null) {
        await scope.analytics.retention.setSchedule(FIXTURE_RETENTION);
        published.push(
          `retention ${FIXTURE_RETENTION.sourceDays}/${FIXTURE_RETENTION.derivedDays}/${FIXTURE_RETENTION.auditDays} days`,
        );
      }
      return published;
    });
  }

  async function tick(): Promise<AnalyticsTickSummary> {
    const errors: string[] = [];
    let definitions: string[] = [];

    if (!seeded) {
      try {
        definitions = await seedDefinitions();
        seeded = true;
      } catch (error) {
        errors.push(`definitions: ${describe(error)}`);
      }
    }

    // The inventory catch-up only reads customer records and writes analytics rows; it never
    // touches a case, message, operation or policy.
    let backfill: BackfillSummary | null = null;
    let counts: InventoryCounts | null = null;
    try {
      const scanned = await store.transaction(companyId, async (scope) => {
        const summary = await scope.analytics.inventory.runBackfill({
          pageSize: BACKFILL_PAGE_SIZE,
          maxPages: BACKFILL_MAX_PAGES,
        });
        return { summary, counts: await scope.analytics.inventory.counts() };
      });
      backfill = scanned.summary;
      counts = scanned.counts;
    } catch (error) {
      errors.push(`inventory: ${describe(error)}`);
    }

    const retentionAt = clock.now();
    let retention = { expired: 0, retracted: 0, snapshots: 0, auditExpired: 0 };
    try {
      retention = {
        ...retention,
        ...await store.transaction(companyId, (scope) => scope.analytics.retention.sweepExpiredEvidence({ at: retentionAt, limit: 100 })),
      };
    } catch (error) {
      errors.push(`source retention: ${describe(error)}`);
    }
    try {
      await store.transaction(companyId, (scope) => scope.analytics.retention.scrubLostProjections({ at: retentionAt, limit: 50 }));
    } catch (error) {
      errors.push(`derived retention: ${describe(error)}`);
    }
    try {
      const auditExpired = await store.transaction(companyId, (scope) => scope.analytics.retention.sweepExpiredAudit({ at: retentionAt, limit: 100 }));
      retention = { ...retention, auditExpired };
    } catch (error) {
      errors.push(`audit retention: ${describe(error)}`);
    }

    // The worker's own tick: restart dead leases, wake due deadlines, then one bounded pass
    // per component. A publication that loses its lease is not a failure; the winner's
    // result stands.
    let passes: AnalyticsPassResult[] = [];
    let leases = { retrying: 0, exhausted: 0 };
    let deadlines = { requeued: 0 };
    try {
      const result = await worker.runTick();
      passes = [...result.passes];
      leases = result.leases;
      deadlines = result.deadlines;
    } catch (error) {
      errors.push(`worker: ${describe(error)}`);
    }

    if (existsSync(config.files.feeProofFixture)) {
      try {
        const drafts = await port.coachingDrafts(companyId);
        for (const draft of drafts) {
          await worker.recordPatternEvidence({ draft, agreement: null, submitterActorId: coachAuthor });
        }
      } catch (error) {
        errors.push(`coaching drafts: ${describe(error)}`);
      }
    }

    return { state: 'ran', definitions, passes, leases, deadlines, retention, backfill, counts, errors };
  }

  return {
    authenticator,
    port,
    grants,
    workerId,

    async maintenance(): Promise<AnalyticsTickSummary> {
      // Fence: once shutdown starts, no claim is taken. The composition calls this from the
      // maintenance loop and awaits it before stopping, so a publication is never left
      // half-written by process exit.
      if (stopped) {
        return {
          state: 'fenced',
          definitions: [],
          passes: [],
          leases: { retrying: 0, exhausted: 0 },
          deadlines: { requeued: 0 },
          retention: { expired: 0, retracted: 0, snapshots: 0, auditExpired: 0 },
          backfill: null,
          counts: null,
          errors: [],
        };
      }
      const run = tick();
      inFlight = run;
      try {
        return await run;
      } finally {
        inFlight = null;
      }
    },

    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      const pending = inFlight;
      if (pending !== null) {
        try {
          await pending;
        } catch {
          // A tick that failed while shutdown began has already recorded its own error.
        }
      }
      await prisma.$disconnect();
    },
  };
}
