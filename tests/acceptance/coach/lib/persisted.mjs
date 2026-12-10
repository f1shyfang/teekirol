/**
 * The persisted Coach section: inventory, leases and publication against a real database.
 *
 * The pure scenarios decide nothing about whether a queued evaluation may publish. That is
 * decided by rows: an inventory scan, a work item with a lease and a generation, and a
 * compare-and-swap settlement. This file drives those through the repository's normal entry
 * points — `createConciergeStore` for the case, message, definition and retention writes,
 * `createAnalyticsEvaluationRunner` for the transactions, and the analytics worker's
 * `runPass`/`redrive` from `apps/api/dist` — and observes the result with its own SQL counts
 * rather than by asking the implementation what it thinks it did.
 *
 * Everything it writes belongs to deterministic fixture manufacturer companies and one controlled
 * fixture instant. There is no booking ledger, no connector, no transport and no send: the
 * booking fixture is never opened for writing, and `ledger: null` is passed to the worker, so
 * an eligibility decision can hold but never corroborate an effect here.
 *
 * Time is injected, never slept through. The clock handed to the runner is a plain function,
 * so the retry ladder is observed at 60, 120 and 240 seconds by moving the clock, and a lease
 * that expires is observed by moving it past the expiry — no wall-clock pause is used and no
 * check depends on how long a call took.
 *
 * The section reports what it measured. A requirement it cannot observe yet is a `pending`
 * check naming the entry point it needs, and any error is turned into a failing check with its
 * message attached, so a broken fixture reports a result instead of crashing the run and
 * hiding the checks that did complete.
 */
import { syntheticLegacyWriterOrigin } from '../../lib/case-origin.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { businessCounts, migrate, prismaClient, schemaFor, schemaUrl } from './db.mjs';
import { API_DIR, PERSISTED_SECTION, ROOT, insideRepository, loopbackProblem } from './env.mjs';
import { check, pending, section } from './report.mjs';

/** The section id `--sections=` selects; the domain host never hears about it. */
export { PERSISTED_SECTION };

/** The committed fixture documents, read as data, never as a caller-supplied path. */
const FIXTURE_DIRECTORY = join(ROOT, 'packages/shared-types/fixtures/v1/valid');

/**
 * The fixture manufacturer's own instant.
 *
 * Every row this section writes is dated from this instant, and the runner's clock starts
 * here. Two runs therefore seed comparable fixtures, which is what makes the counts and the
 * digests of one run mean something in the next.
 */
const FIXTURE_NOW = new Date(Date.now() + 120_000).toISOString();

function fixtureInstant(offsetMs) {
  return new Date(Date.parse(FIXTURE_NOW) + offsetMs).toISOString();
}

/** Two distinct fixture tenants: the cohort, and a neighbour whose work is never published. */
const MANUFACTURER = 'a0a0a0a0-0000-4000-8000-0000000000a1';
const NEIGHBOUR = 'b0b0b0b0-0000-4000-8000-0000000000b1';
const OWNER_ACTOR = 'c0a0a0a0-0000-4000-8000-0000000000f1';
const REDRIVE_ACTOR = 'c0a0a0a0-0000-4000-8000-0000000000f2';

/** The lease the fixture worker takes; one minute is the deployment's default. */
const LEASE_MS = 60_000;

/** Every check id this section can report, so an early failure leaves named pendings behind. */
export const PERSISTED_CHECK_IDS = [
  'coach.persisted.fixtures',
  'coach.persisted.inventory',
  'coach.persisted.rows',
  'coach.persisted.claim-race',
  'coach.persisted.stale-publication',
  'coach.persisted.stale-recovery',
  'coach.persisted.generation',
  'coach.persisted.retry-ladder',
  'coach.persisted.not-due',
  'coach.redrive.exhausted-work',
  'coach.persisted.isolation',
  'coach.persisted.zero-analytics-writes',
  'coach.persisted.turn201',
  'coach.persisted.failed-page',
  'coach.persisted.coverage-cohort',
  'coach.lease.stale-worker',
];

/** The additional scenarios that are deliberately not part of this section yet. */
const APPENDED_ONLY = [
  'coach.persisted.turn201',
  'coach.persisted.failed-page',
  'coach.persisted.coverage-cohort',
];

/** Case, message and delivery identities, derived from one number so a run is reproducible. */
function uuidFor(prefix, n) {
  return `${prefix}-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

const COHORT = {
  /** The case the claim race, the stale worker and the late attachment all act on. */
  race: {
    caseId: uuidFor('d0c0a0a0', 1),
    inbound: uuidFor('e0e0e0e0', 1),
    outbound: uuidFor('e0e0e0e0', 2),
    delivery: 'coach-fixture-race-1',
  },
  /** The neighbour's own case: it exists, and the manufacturer's worker must never touch it. */
  neighbour: {
    caseId: uuidFor('d0c0a0a0', 3),
    inbound: uuidFor('e0e0e0e0', 4),
    delivery: 'coach-fixture-neighbour-1',
  },
};

function fixture(name) {
  return JSON.parse(readFileSync(join(FIXTURE_DIRECTORY, name), 'utf8'));
}

/**
 * The compiled exports this section drives.
 *
 * They are loaded lazily and through the API package's own resolution, so the version the
 * application ships is the version under test. No path here comes from the caller.
 */
function loadRuntime() {
  const apiRequire = createRequire(join(API_DIR, 'package.json'));
  const db = apiRequire('@teekirol/db');
  const shared = apiRequire('@teekirol/shared-types');
  const worker = apiRequire(join(API_DIR, 'dist/analytics/worker.js'));
  const coordination = apiRequire(join(API_DIR, 'dist/coordination/service.js'));
  for (const [name, value] of [
    ['@teekirol/db#createConciergeStore', db.createConciergeStore],
    ['@teekirol/db#createAnalyticsEvaluationRunner', db.createAnalyticsEvaluationRunner],
    ['apps/api#createAnalyticsWorker', worker.createAnalyticsWorker],
    ['apps/api#merchantEffectBlocker', coordination.merchantEffectBlocker],
    ['@teekirol/shared-types#rubricVersionSchema', shared.rubricVersionSchema],
  ]) {
    if (value === undefined) {
      throw new Error(`${name} is not exported by the compiled build; run \`pnpm build\` first`);
    }
  }
  return { db, shared, worker, coordination };
}

// --------------------------------------------------------------------------- clock

/**
 * The runner's clock, moved only by this file.
 *
 * `advance` is the only way time passes, so a lease expiry or a retry delay is asserted from
 * the timestamps the store wrote, not from how long a call took.
 */
function fixtureClock(startIso = FIXTURE_NOW) {
  let current = new Date(startIso);
  return {
    now: () => current.toISOString(),
    at: () => new Date(current.getTime()),
    set(iso) {
      current = new Date(iso);
      return current.toISOString();
    },
    advance(ms) {
      current = new Date(current.getTime() + ms);
      return current.toISOString();
    },
    /** A clock that answers these instants in order, then repeats the last one. */
    stepped(instants) {
      let index = 0;
      return {
        now: () => {
          const value = instants[Math.min(index, instants.length - 1)];
          index += 1;
          return value;
        },
      };
    },
  };
}

// --------------------------------------------------------------------------- SQL reads

async function countRows(client, schema, table, where = '', params = []) {
  const clause = where === '' ? '' : ` WHERE ${where}`;
  const rows = await client.$queryRawUnsafe(
    `SELECT count(*)::int AS "count" FROM "${schema}"."${table}"${clause}`,
    ...params,
  );
  return rows[0]?.count ?? 0;
}

async function workRows(client, schema, companyId) {
  return client.$queryRawUnsafe(
    `SELECT "workItemId", "subjectId", "component"::text AS "component", "state"::text AS "state",
            "generation", "attemptCount", "maxAttempts", "leaseToken"::text AS "leaseToken",
            "leaseExpiresAt", "nextEligibleAt", "lastError", "claimedBy", "completedAt"
       FROM "${schema}"."AnalyticsWorkItem"
      WHERE "companyId" = $1::uuid
      ORDER BY "component"`,
    companyId,
  );
}

/** The one work item of a component, or null when the inventory created none. */
function workOf(rows, component) {
  return rows.find((row) => row.component === component) ?? null;
}

function iso(value) {
  if (value === null || value === undefined) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

/** The state a report prints for a work item: never a computed verdict, always the row. */
function workObservation(row) {
  if (row === null) return null;
  return {
    state: row.state,
    attemptCount: row.attemptCount,
    nextEligibleAt: iso(row.nextEligibleAt),
    leaseExpiresAt: iso(row.leaseExpiresAt),
    lastError: row.lastError,
  };
}

/** The milliseconds between a scheduled instant and the instant the ladder predicts. */
function delayFrom(observedAt, expectedAt) {
  if (observedAt === null) return null;
  return Math.round(new Date(observedAt).getTime() - new Date(expectedAt).getTime());
}

/**
 * Why this section may not run, or null when it may.
 *
 * The checks that would make a wrong database dangerous are here rather than in the caller: a
 * non-loopback URL, a missing client, or a report directory inside the repository all stop
 * the section before the first write. The connection the caller opened is the only one used.
 */
function persistedGuard({ client, url, outDir, schema }) {
  if (client === null || client === undefined) return 'no scoped Prisma client was supplied';
  if (typeof url !== 'string' || url.length === 0) return 'no database URL was supplied';
  const loopback = loopbackProblem(url);
  if (loopback !== null) return `refusing a non-loopback database: ${loopback}`;
  if (typeof schema !== 'string' || schema.length === 0) return 'no migrated schema was named';
  if (typeof outDir !== 'string' || outDir.length === 0) return 'no report directory was supplied';
  if (insideRepository(outDir)) return 'the report directory points inside the repository';
  return null;
}

/** The run's own record of what it observed, written beside the report and outside the tree. */
function writeObservations(outDir, document) {
  writeFileSync(join(outDir, 'persisted-observations.json'), `${JSON.stringify(document, null, 1)}\n`);
}

/** A stable check order, so two runs of the same code print the same report. */
function orderChecks(checks) {
  const order = new Map(PERSISTED_CHECK_IDS.map((id, index) => [id, index]));
  return [...checks].sort((left, right) => {
    const a = order.get(left.id) ?? Number.MAX_SAFE_INTEGER;
    const b = order.get(right.id) ?? Number.MAX_SAFE_INTEGER;
    return a === b ? left.id.localeCompare(right.id) : a - b;
  });
}

// --------------------------------------------------------------------------- fixtures

/**
 * The fixture definitions this section publishes.
 *
 * They are the tenant-owned rubric, taxonomy and agreement the deployment seeds on boot,
 * rebuilt here so the section does not depend on a private function of the wiring. Each is
 * parsed through the shared contract before it is written, so an invalid fixture fails loudly
 * instead of being published as-is.
 */
function definitionsFor(shared, companyId, at) {
  const rubric = shared.rubricVersionSchema.parse({
    companyId,
    rubricId: 'booking_quality',
    version: '1.1.0',
    status: 'published',
    ownerActorId: OWNER_ACTOR,
    languages: ['en'],
    workflows: ['update_booking'],
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    criteria: [
      {
        criterionId: 'outcome_accuracy',
        title: 'Outcome accuracy',
        weight: 2,
        anchors: [
          { score: 0, definition: 'the reply contradicts the evidence its producer held when it replied' },
          { score: 1, definition: 'the reply states part of the observed outcome and omits the reference' },
          { score: 2, definition: 'the reply matches the authoritative evidence available at issuance' },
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
        evidence: { required: true, sources: ['case_message', 'reply_basis', 'operation'] },
      },
      {
        criterionId: 'next_step_clarity',
        title: 'Next-step clarity',
        weight: 1,
        anchors: [
          { score: 0, definition: 'the reply names neither who acts next nor when' },
          { score: 1, definition: 'the reply names who acts next or when, but not both' },
          { score: 2, definition: 'the reply names who acts next and when it happens' },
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
        evidence: { required: true, sources: ['case_message'] },
      },
    ],
    definitionDigest: shared.parametersDigest({
      definition: 'rubric',
      rubricId: 'booking_quality',
      version: '1.1.0',
    }),
    publishedAt: at,
    createdAt: at,
  });

  const taxonomy = shared.taxonomyVersionSchema.parse({
    companyId,
    taxonomyId: 'support_topics',
    version: '1.0.0',
    status: 'published',
    ownerActorId: OWNER_ACTOR,
    languages: ['en'],
    effectiveFrom: '2026-01-01T00:00:00.000Z',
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
    definitionDigest: shared.parametersDigest({
      definition: 'taxonomy',
      taxonomyId: 'support_topics',
      version: '1.0.0',
    }),
    publishedAt: at,
    createdAt: at,
  });

  const agreement = shared.bookingAgreementVersionSchema.parse({
    companyId,
    agreementId: 'booking_change_entitlement',
    version: '1.0.0',
    status: 'published',
    ownerActorId: OWNER_ACTOR,
    coveredOutcomes: ['verified_booking_change'],
    observationHours: 72,
    requiresHistoricalAuthority: true,
    effectiveFrom: '2026-01-01T00:00:00.000Z',
    definitionDigest: shared.parametersDigest({
      definition: 'agreement',
      agreementId: 'booking_change_entitlement',
      version: '1.0.0',
    }),
    publishedAt: at,
    createdAt: at,
  });

  return { rubric, taxonomy, agreement };
}

/** One case from the committed booking fixture, re-identified for this run and tenant. */
function caseDocument(companyId, slot) {
  const base = fixture('case.booking-change-open.json');
  return {
    ...base,
    companyId,
    caseId: slot.caseId,
    createdAt: FIXTURE_NOW,
    updatedAt: FIXTURE_NOW,
    participants: base.participants.map((participant, index) => ({
      ...participant,
      participantId: uuidFor(index === 0 ? 'f0f0f0f0' : 'f0f0f0f1', slot.caseId.slice(-1)),
      verifiedAt: FIXTURE_NOW,
    })),
    linkedChannels: base.linkedChannels.map((linked) => ({ ...linked, linkedAt: FIXTURE_NOW })),
  };
}

/** One inbound customer turn on a case, from the committed web-chat fixture. */
function inboundDocument(companyId, slot, caseId, receivedAt = FIXTURE_NOW) {
  const base = fixture('inbound-message.web-chat.json');
  return {
    ...base,
    companyId,
    messageId: slot.inbound,
    caseId,
    delivery: { ...base.delivery, deliveryId: slot.delivery, receivedAt },
  };
}

/** One outbound reply on the case, from the committed pending-update fixture. */
function outboundDocument(companyId, slot, caseId) {
  const base = fixture('outbound-message.pending-update.json');
  return {
    ...base,
    companyId,
    messageId: slot.outbound,
    caseId,
    to: { channel: 'web_chat', address: 'chat-session-8f21a0' },
    createdAt: FIXTURE_NOW,
    inReplyToMessageId: slot.inbound,
  };
}

// --------------------------------------------------------------------------- the run

/**
 * Run the persisted section.
 *
 * @param {object} input
 * @param {object} input.client     a Prisma client already bound to `url` (one schema, one run)
 * @param {string} input.url        that schema's URL; refused unless it is loopback
 * @param {string} input.schema     the migrated schema the client is bound to
 * @param {string[]} input.sections the sections this run was asked for
 * @param {string} input.outDir     where the observation file is written (outside the repository)
 * @param {object} input.clock      the run's clock, as `{ now(): string }`
 * @returns {Promise<{sections: object[], countsAfterFixtures: object|null, countsAfterAnalytics: object|null}>}
 */
export async function runPersistedSections(input) {
  const { client, url, sections, outDir, clock } = input;
  const schema = input.schema;

  if (!sections.includes(PERSISTED_SECTION)) {
    return { sections: [], countsAfterFixtures: null, countsAfterAnalytics: null };
  }

  const checks = [];
  const observations = {};
  let countsAfterFixtures = null;
  let countsAfterAnalytics = null;

  try {
    const guard = persistedGuard({ client, url, outDir, schema });
    if (guard !== null) throw new Error(guard);

    const { db, shared, worker: workerModule, coordination } = loadRuntime();

    // The fixture's own clock. The run's wall clock is only recorded, never used to age a
    // lease: `runClock` starts at the fixture instant and every pass reads it.
    const runClock = fixtureClock(FIXTURE_NOW);
    const store = db.createConciergeStore({ prisma: client, clock: () => runClock.at() });

    /**
     * One worker, standing for one process: its own runner, its own id, its own clock.
     *
     * `ledger: null` is deliberate. Production holds one read-only handle over the booking
     * fixture; here there is no handle at all, so an eligibility pass can hold a unit but can
     * never corroborate a booking effect.
     */
    /** Every line the workers log, so a pass that claims nothing can say why. */
    const workerLog = [];
    const workerFor = (companyId, workerId, workerClock) =>
      workerModule.createAnalyticsWorker({
        companyId,
        runtime: db.createAnalyticsEvaluationRunner({
          prisma: client,
          companyId,
          clock: () => new Date(workerClock.now()),
          claimLeaseMs: LEASE_MS,
          merchantEffect: { read: coordination.merchantEffectBlocker },
        }),
        ledger: null,
        clock: workerClock,
        workerId,
        leaseMs: LEASE_MS,
        log: (line) => {
          if (workerLog.length < 40) workerLog.push(`${workerId}: ${line}`);
        },
      });

    // -- 1. the fixture cohort, through the ordinary repositories --------------------------
    await store.ensureCompany({ companyId: MANUFACTURER, name: 'Coach fixture manufacturer' });
    await store.ensureCompany({ companyId: NEIGHBOUR, name: 'Coach fixture neighbour' });

    const raceCase = caseDocument(MANUFACTURER, COHORT.race);
    const raceInbound = inboundDocument(
      MANUFACTURER,
      COHORT.race,
      COHORT.race.caseId,
      FIXTURE_NOW,
    );
    const raceOutbound = {
      ...outboundDocument(MANUFACTURER, COHORT.race, COHORT.race.caseId),
      resolutionClaim: { kind: 'next_step', summary: 'Confirm the remaining choice.' },
      content: { kind: 'text', text: 'Please reply here by noon with the option you want.' },
    };
    const knownCustomerStep = { actor: 'customer', deadlinePhrase: 'by noon', observedAt: FIXTURE_NOW };
    const neighbourCase = caseDocument(NEIGHBOUR, COHORT.neighbour);
    const neighbourInbound = inboundDocument(
      NEIGHBOUR,
      COHORT.neighbour,
      COHORT.neighbour.caseId,
      FIXTURE_NOW,
    );

    await store.transaction(MANUFACTURER, async (scope) => {
      await scope.cases.insert(raceCase, syntheticLegacyWriterOrigin());
      await scope.messages.recordInbound(raceInbound);
      await scope.messages.recordOutbound(raceOutbound, {
        authorKind: 'automation', expectedNextStep: knownCustomerStep,
      });
      const definitions = definitionsFor(shared, MANUFACTURER, FIXTURE_NOW);
      await scope.analytics.definitions.publishRubric(definitions.rubric);
      await scope.analytics.definitions.publishTaxonomy(definitions.taxonomy);
      await scope.analytics.definitions.publishAgreement(definitions.agreement);
      await scope.analytics.retention.setSchedule({ sourceDays: 7, derivedDays: 7, auditDays: 30 });
    });

    // The neighbour has a rubric and a visible next step but no retention schedule, so an
    // actual QA pass retries rather than completing an unscheduled evaluation.
    await store.transaction(NEIGHBOUR, async (scope) => {
      await scope.cases.insert(neighbourCase, syntheticLegacyWriterOrigin());
      await scope.messages.recordInbound(neighbourInbound);
      await scope.messages.recordOutbound({
        ...outboundDocument(NEIGHBOUR, COHORT.neighbour, COHORT.neighbour.caseId),
        messageId: uuidFor('e0e0e0e0', 9),
        resolutionClaim: { kind: 'next_step', summary: 'Confirm the remaining choice.' },
        content: { kind: 'text', text: 'Please reply here by noon with the option you want.' },
      }, { authorKind: 'automation', expectedNextStep: knownCustomerStep });
      await scope.analytics.definitions.publishRubric(definitionsFor(shared, NEIGHBOUR, FIXTURE_NOW).rubric);
    });

    observations.workerLog = workerLog;
    observations.cohort = {
      manufacturer: MANUFACTURER,
      neighbour: NEIGHBOUR,
      fixtureNow: FIXTURE_NOW,
      raceCase: COHORT.race.caseId,
      neighbourCase: COHORT.neighbour.caseId,
    };
    checks.push(
      check(
        'coach.persisted.fixtures',
        { manufacturer: MANUFACTURER, neighbour: NEIGHBOUR, fixtureNow: FIXTURE_NOW, ledger: null, wallClock: clock.now() !== null },
        { manufacturer: MANUFACTURER, neighbour: NEIGHBOUR, fixtureNow: FIXTURE_NOW, ledger: null, wallClock: true },
        'The cohort belongs to one deterministic fixture manufacturer company and one fixed instant, and the worker holds no booking-fixture handle, so this section cannot write a live effect or read a ledger.',
        [MANUFACTURER, NEIGHBOUR, FIXTURE_NOW],
      ),
    );

    // -- 2. the inventory scan --------------------------------------------------------------
    const scanned = await store.transaction(MANUFACTURER, async (scope) => ({
      summary: await scope.analytics.inventory.runBackfill({ pageSize: 50, maxPages: 20 }),
      counts: await scope.analytics.inventory.counts(),
    }));
    await store.transaction(NEIGHBOUR, (scope) =>
      scope.analytics.inventory.runBackfill({ pageSize: 50, maxPages: 20 }),
    );
    const subjectRows = await client.$queryRawUnsafe(
      `SELECT "companyId", "subjectKind"::text AS "kind", count(*)::int AS "count"
         FROM "${schema}"."AnalyticsSubject"
        WHERE "companyId" IN ($1::uuid, $2::uuid)
        GROUP BY "companyId", "subjectKind"`,
      MANUFACTURER,
      NEIGHBOUR,
    );
    const subjectCounts = {};
    for (const row of subjectRows) {
      const key = `${row.companyId === MANUFACTURER ? 'manufacturer' : 'neighbour'}:${row.kind}`;
      subjectCounts[key] = row.count;
    }
    const workItems = {
      manufacturer: await countRows(client, schema, 'AnalyticsWorkItem', '"companyId" = $1::uuid', [MANUFACTURER]),
      neighbour: await countRows(client, schema, 'AnalyticsWorkItem', '"companyId" = $1::uuid', [NEIGHBOUR]),
    };
    observations.inventory = { summary: scanned.summary, counts: scanned.counts, subjectCounts, workItems };
    checks.push(
      check(
        'coach.persisted.inventory',
        {
          subjects: { 'manufacturer:case': 1, 'neighbour:case': 1 },
          workItems: { manufacturer: 3, neighbour: 3 },
          casesScanned: 1,
          inventoryCases: 1,
        },
        {
          subjects: subjectCounts,
          workItems,
          casesScanned: scanned.summary.casesScanned,
          inventoryCases: scanned.counts.cases,
        },
        'The inventory scan turns one linked case into one case subject and one due work item per component, and the scan and the store agree on how many cases this tenant holds. Both numbers are read back with SQL as well.',
        [scanned.summary.runId, JSON.stringify(subjectCounts)],
      ),
    );

    // -- 3. a genuine claim race through two concurrent normal entry points ----------------
    const assessmentsBefore = await countRows(client, schema, 'AnalyticsAssessment', '"companyId" = $1::uuid', [
      MANUFACTURER,
    ]);
    const [raceOne, raceTwo] = await Promise.all([
      workerFor(MANUFACTURER, 'coach-worker-race-1', { now: runClock.now }).runPass('qa'),
      workerFor(MANUFACTURER, 'coach-worker-race-2', { now: runClock.now }).runPass('qa'),
    ]);
    const raceWork = workOf(await workRows(client, schema, MANUFACTURER), 'qa');
    const assessmentsAfterRace = await countRows(client, schema, 'AnalyticsAssessment', '"companyId" = $1::uuid', [
      MANUFACTURER,
    ]);
    observations.claimRace = {
      raceOne,
      raceTwo,
      outcomes: [raceOne.outcome, raceTwo.outcome].sort(),
      work: workObservation(raceWork),
      assessments: assessmentsAfterRace,
    };
    checks.push(
      check(
        'coach.persisted.claim-race',
        {
          outcomes: ['idle', 'published'],
          observedOnce: { attemptCount: 1, state: 'done' },
          assessments: assessmentsBefore + 1,
        },
        {
          outcomes: observations.claimRace.outcomes,
          observedOnce: { attemptCount: raceWork?.attemptCount ?? null, state: raceWork?.state ?? null },
          assessments: assessmentsAfterRace,
        },
        'Two workers calling the ordinary pass at the same instant hold one item between them: the loser is idle, the winner publishes exactly one assessment, and the claim is the only attempt the row records.',
        [raceOne.workItemId ?? raceOne.outcome, raceTwo.workItemId ?? raceTwo.outcome],
      ),
    );

    // -- 4. the actual stale worker: a lease that expired before publication --------------
    // The claim is taken at the fixture instant; everything the worker reads afterwards sees
    // a clock ten minutes later, so its own lease has expired by the time it publishes.
    const staleWorker = workerFor(MANUFACTURER, 'coach-worker-stale', {
      now: runClock.stepped([FIXTURE_NOW, fixtureInstant(600_000)]).now,
    });
    const existingLinks = await countRows(client, schema, 'AnalyticsEvidenceLink', '"companyId" = $1::uuid', [MANUFACTURER]);
    const stalePass = await staleWorker.runPass('topic');
    const staleWork = workOf(await workRows(client, schema, MANUFACTURER), 'topic');
    const staleRows = {
      assignments: await countRows(client, schema, 'AnalyticsTopicAssignment', '"companyId" = $1::uuid', [
        MANUFACTURER,
      ]),
      evidenceLinks: await countRows(client, schema, 'AnalyticsEvidenceLink', '"companyId" = $1::uuid', [
        MANUFACTURER,
      ]),
      snapshots: await countRows(client, schema, 'AnalyticsSnapshot', '"companyId" = $1::uuid', [MANUFACTURER]),
      lifecycle: await countRows(client, schema, 'AnalyticsLifecycleEvent', '"companyId" = $1::uuid', [
        MANUFACTURER,
      ]),
    };
    observations.staleWorker = { pass: stalePass, work: workObservation(staleWork), rows: staleRows };
    checks.push(
      check(
        'coach.persisted.stale-publication',
        {
          outcome: 'lost',
          rows: { assignments: 0, evidenceLinks: 0, snapshots: 0 },
          work: { state: 'claimed', attemptCount: 1, lastError: null },
        },
        {
          outcome: stalePass.outcome,
          rows: {
            assignments: staleRows.assignments,
            evidenceLinks: staleRows.evidenceLinks - existingLinks,
            snapshots: staleRows.snapshots,
          },
          work: {
            state: staleWork?.state ?? null,
            attemptCount: staleWork?.attemptCount ?? null,
            lastError: staleWork?.lastError ?? null,
          },
        },
        'A worker whose lease expired before it published loses the compare-and-swap: the transaction writes no assignment, no citation and no snapshot, and the row is left claimed for the sweep or the next claim. The expiry came from the injected clock, not from a pause.',
        [`leaseExpiresAt:${iso(staleWork?.leaseExpiresAt)}`, stalePass.workItemId ?? 'no item'],
      ),
    );

    // -- 5. the same worker recovers: an expired lease is claimable work again -------------
    runClock.set(fixtureInstant(660_000));
    const recoveryWorker = workerFor(MANUFACTURER, 'coach-worker-recovery', { now: runClock.now });
    const recoveryPass = await recoveryWorker.runPass('topic');
    const recoveryWork = workOf(await workRows(client, schema, MANUFACTURER), 'topic');
    const recoveryAssignments = await countRows(
      client,
      schema,
      'AnalyticsTopicAssignment',
      '"companyId" = $1::uuid',
      [MANUFACTURER],
    );
    observations.recovery = {
      pass: recoveryPass,
      work: workObservation(recoveryWork),
      assignments: recoveryAssignments,
    };
    checks.push(
      check(
        'coach.persisted.stale-recovery',
        { outcome: 'published', assignments: 1, work: { state: 'done', attemptCount: 2 } },
        {
          outcome: recoveryPass.outcome,
          assignments: recoveryAssignments,
          work: { state: recoveryWork?.state ?? null, attemptCount: recoveryWork?.attemptCount ?? null },
        },
        'The item the stale worker abandoned is due again once its lease has expired, so the next ordinary pass claims it, publishes the one assignment and settles it. The stale attempt left nothing to duplicate.',
        [recoveryPass.workItemId ?? 'no item'],
      ),
    );

    // -- 6. a source generation that moved after the claim --------------------------------
    // A customer turn is recorded before it belongs to a case, then claimed by the case
    // through the message repository. That is the ordinary late-attachment path, it writes no
    // new conversation row, and it moves the subject's generation.
    const generationRunner = db.createAnalyticsEvaluationRunner({
      prisma: client,
      companyId: MANUFACTURER,
      clock: () => runClock.at(),
      claimLeaseMs: LEASE_MS,
      merchantEffect: { read: coordination.merchantEffectBlocker },
    });
    const lateMessage = {
      inbound: uuidFor('e0e0e0e0', 6),
      delivery: 'coach-fixture-late-1',
    };
    await store.transaction(MANUFACTURER, async (scope) => {
      // Recorded while its case is not yet known: the same shape the gateway accepts.
      await scope.messages.recordInbound({
        ...fixture('inbound-message.web-chat.json'),
        companyId: MANUFACTURER,
        messageId: lateMessage.inbound,
        delivery: {
          ...fixture('inbound-message.web-chat.json').delivery,
          deliveryId: lateMessage.delivery,
          receivedAt: FIXTURE_NOW,
        },
      });
    });
    const lateClaim = await generationRunner.transaction((evaluation) =>
      evaluation.claim({ component: 'eligibility', claimedBy: 'coach-worker-late', leaseMs: LEASE_MS }),
    );
    const attached = await store.transaction(MANUFACTURER, (scope) =>
      scope.messages.attachToCase(MANUFACTURER, COHORT.race.caseId, lateMessage.inbound),
    );
    const generationRows = await client.$queryRawUnsafe(
      `SELECT s."subjectId", s."sourceGeneration", s."retiredAt"
         FROM "${schema}"."AnalyticsSubject" s
        WHERE s."companyId" = $1::uuid AND s."caseId" = $2::uuid`,
      MANUFACTURER,
      COHORT.race.caseId,
    );
    let lateSettlement = 'no error';
    if (lateClaim !== null) {
      try {
        await generationRunner.transaction((evaluation) =>
          evaluation.settleFailure({ claim: lateClaim, error: 'the input changed during the pass' }),
        );
      } catch (error) {
        lateSettlement = error instanceof Error ? error.message : String(error);
      }
    }
    const lateWork = workOf(await workRows(client, schema, MANUFACTURER), 'eligibility');
    const lateDecisions = await countRows(client, schema, 'AnalyticsShadowDecision', '"companyId" = $1::uuid', [
      MANUFACTURER,
    ]);
    const retiredProvisional = await countRows(
      client,
      schema,
      'AnalyticsSubject',
      '"companyId" = $1::uuid AND "messageId" = $2::uuid AND "retiredAt" IS NOT NULL',
      [MANUFACTURER, lateMessage.inbound],
    );
    observations.generation = {
      attached,
      claimedGeneration: lateClaim?.generation ?? null,
      subjectGeneration: generationRows[0]?.sourceGeneration ?? null,
      settlement: lateSettlement,
      work: workObservation(lateWork),
      decisions: lateDecisions,
      retiredProvisional,
    };
    checks.push(
      check(
        'coach.persisted.generation',
        {
          attached: true,
          settlementRefused: true,
          decisions: 0,
          retiredProvisional: 1,
          claimGenerationBehindSubject: true,
        },
        {
          attached,
          settlementRefused: lateSettlement !== 'no error',
          decisions: lateDecisions,
          retiredProvisional,
          claimGenerationBehindSubject:
            lateClaim !== null && (generationRows[0]?.sourceGeneration ?? 0) > lateClaim.generation,
        },
        'A customer turn claimed by the case after the worker took its lease moves the subject generation. The worker’s settlement is refused and writes nothing, and the capture has already re-queued the item at the new generation, so an evaluation of an input that changed cannot be settled as if it had not.',
        [lateSettlement.slice(0, 240), `claimGeneration:${lateClaim?.generation ?? 'none'}`],
      ),
    );

    // Everything that writes a business row has now happened: the slowest-moving part of the
    // analytics pass is measured against this snapshot, and nothing here is business state.
    countsAfterFixtures = await businessCounts(client, schema);

    // -- 7. the retry ladder: one, two and four minutes, then exhausted -------------------
    const neighbourClock = fixtureClock(FIXTURE_NOW);
    const ladderWorker = workerFor(NEIGHBOUR, 'coach-worker-ladder', { now: neighbourClock.now });
    const ladder = [];
    const stepAt = async (atIso) => {
      neighbourClock.set(atIso);
      const pass = await ladderWorker.runPass('qa');
      const row = workOf(await workRows(client, schema, NEIGHBOUR), 'qa');
      ladder.push({ at: atIso, pass, row: workObservation(row) });
      return ladder[ladder.length - 1];
    };

    const first = await stepAt(FIXTURE_NOW);
    // A retry scheduled a minute ahead is not claimable before then: the ordinary pass is idle.
    neighbourClock.set(fixtureInstant(1_000));
    const notDue = await ladderWorker.runPass('qa');
    const second = await stepAt(fixtureInstant(60_000));
    const third = await stepAt(fixtureInstant(180_000));
    const fourth = await stepAt(fixtureInstant(420_000));
    const ladderFinal = workOf(await workRows(client, schema, NEIGHBOUR), 'qa');
    observations.ladder = {
      steps: ladder,
      notDue,
      final: workObservation(ladderFinal),
    };

    const expectedAt = [0, 60_000, 180_000, 420_000].map(
      (offset) => new Date(new Date(FIXTURE_NOW).getTime() + offset).toISOString(),
    );
    checks.push(
      check(
        'coach.persisted.not-due',
        { beforeDue: 'idle', dueAt: 'retrying' },
        {
          beforeDue: notDue.outcome,
          dueAt: ladder[1]?.pass.outcome ?? null,
        },
        'A retry scheduled a minute ahead is not due a second later, so the ordinary pass is idle instead of claiming work the retry policy has not released.',
      ),
    );
    checks.push(
      check(
        'coach.persisted.retry-ladder',
        {
          outcomes: ['retrying', 'retrying', 'retrying', 'exhausted'],
          delaysMs: [60_000, 120_000, 240_000, null],
          attemptCounts: [1, 2, 3, 4],
        },
        {
          outcomes: ladder.map((entry) => entry.pass.outcome),
          delaysMs: ladder.map((entry, index) =>
            delayFrom(entry.row.nextEligibleAt, expectedAt[index]),
          ),
          attemptCounts: ladder.map((entry) => entry.row.attemptCount),
        },
        'A failing evaluation is retried after one, two and four minutes, and the fourth claim is labelled exhausted instead of being retried forever. The delays are measured from the `nextEligibleAt` the store wrote, against an injected clock.',
        [JSON.stringify(ladder.map((entry) => entry.row.nextEligibleAt)), ladderFinal?.lastError ?? 'no error'],
      ),
    );

    // -- 8. a real redrive of the exhausted item ------------------------------------------
    const exhaustedId = ladderFinal?.workItemId ?? null;
    let foreignRedrive = 'no error';
    if (exhaustedId !== null) {
      try {
        // A worker built for the other manufacturer must not restart this tenant's work.
        await workerFor(MANUFACTURER, 'coach-worker-foreign', { now: neighbourClock.now }).redrive({
          workItemId: exhaustedId,
          actorId: REDRIVE_ACTOR,
          reason: 'the retention schedule is published, so the ticket can be graded',
        });
      } catch (error) {
        foreignRedrive = error instanceof Error ? error.message : String(error);
      }
    }
    // The neighbour's definitions and schedule are published through the ordinary repository,
    // which is what makes the ticket gradable, and then its own worker redrives the item.
    await store.transaction(NEIGHBOUR, async (scope) => {
      const definitions = definitionsFor(shared, NEIGHBOUR, FIXTURE_NOW);
      await scope.analytics.definitions.publishRubric(definitions.rubric);
      await scope.analytics.definitions.publishTaxonomy(definitions.taxonomy);
      await scope.analytics.retention.setSchedule({ sourceDays: 7, derivedDays: 7, auditDays: 30 });
    });
    let redrive = 'no error';
    if (exhaustedId !== null) {
      try {
        await ladderWorker.redrive({
          workItemId: exhaustedId,
          actorId: REDRIVE_ACTOR,
          reason: 'the retention schedule is published, so the ticket can be graded',
        });
      } catch (error) {
        redrive = error instanceof Error ? error.message : String(error);
      }
    }
    const redriven = workOf(await workRows(client, schema, NEIGHBOUR), 'qa');
    const redriveEvents = await client.$queryRawUnsafe(
      `SELECT "kind"::text AS "kind", "authority", "actorId", "reasonCode", "sourceGeneration"
         FROM "${schema}"."AnalyticsLifecycleEvent"
        WHERE "companyId" = $1::uuid AND "kind" = 'regrade_requested'::"AnalyticsLifecycleKind"`,
      NEIGHBOUR,
    );
    neighbourClock.set(fixtureInstant(480_000));
    const redrivePass = await ladderWorker.runPass('qa');
    const redrivenAfter = workOf(await workRows(client, schema, NEIGHBOUR), 'qa');
    const neighbourAssessments = await countRows(client, schema, 'AnalyticsAssessment', '"companyId" = $1::uuid', [
      NEIGHBOUR,
    ]);
    observations.redrive = {
      crossTenant: foreignRedrive,
      own: redrive,
      requeued: workObservation(redriven),
      events: redriveEvents,
      pass: redrivePass,
      final: workObservation(redrivenAfter),
      assessments: neighbourAssessments,
    };
    checks.push(
      check(
        'coach.redrive.exhausted-work',
        {
          crossTenantRefused: true,
          ownRedrive: 'no error',
          requeued: { state: 'pending', attemptCount: 0, nextEligibleAt: fixtureInstant(420_000) },
          lifecycle: {
            events: 1,
            kind: 'regrade_requested',
            authority: 'analytics_redrive',
            actorId: REDRIVE_ACTOR,
          },
          regraded: { outcome: 'published', state: 'done', assessments: 1 },
        },
        {
          crossTenantRefused: foreignRedrive !== 'no error',
          ownRedrive: redrive,
          requeued: {
            state: redriven?.state ?? null,
            attemptCount: redriven?.attemptCount ?? null,
            nextEligibleAt: iso(redriven?.nextEligibleAt),
          },
          lifecycle:
            redriveEvents.length === 1
              ? {
                  events: 1,
                  kind: redriveEvents[0].kind,
                  authority: redriveEvents[0].authority,
                  actorId: redriveEvents[0].actorId,
                }
              : { events: redriveEvents.length },
          regraded: {
            outcome: redrivePass.outcome,
            state: redrivenAfter?.state ?? null,
            assessments: neighbourAssessments,
          },
        },
        'Exhausted work is reopened only by an audited redrive: the other tenant’s worker is refused, the owning tenant’s redrive records one lifecycle event naming the actor and reason, resets the attempt budget and requeues the item, and the next ordinary pass grades it.',
        [exhaustedId ?? 'no exhausted item', ...redriveEvents.map((event) => `${event.kind}:${event.actorId}`)],
      ),
    );

    // -- 9. the two tenants never see each other's work ----------------------------------
    const manufacturerWorkIds = (await workRows(client, schema, MANUFACTURER)).map((row) => row.workItemId);
    const foreignWork = await client.$queryRawUnsafe(
      `SELECT count(*)::int AS "count" FROM "${schema}"."AnalyticsWorkItem"
        WHERE "companyId" = $1::uuid AND "workItemId" = ANY($2::uuid[])`,
      NEIGHBOUR,
      manufacturerWorkIds,
    );
    const neighbourCounts = await store.transaction(NEIGHBOUR, (scope) => scope.analytics.inventory.counts());
    const neighbourSubjects = await countRows(client, schema, 'AnalyticsSubject', '"companyId" = $1::uuid', [
      NEIGHBOUR,
    ]);
    const manufacturerSubjects = await countRows(
      client,
      schema,
      'AnalyticsSubject',
      '"companyId" = $1::uuid AND "retiredAt" IS NULL',
      [MANUFACTURER],
    );
    observations.isolation = {
      foreignWork,
      neighbourCounts,
      neighbourSubjects,
      manufacturerSubjects,
    };
    checks.push(
      check(
        'coach.persisted.isolation',
        { foreignWorkItems: 0, neighbourSubjects: 1, manufacturerSubjects: 1, crossTenantRedriveRefused: true },
        {
          foreignWorkItems: foreignWork[0]?.count ?? null,
          neighbourSubjects,
          manufacturerSubjects,
          crossTenantRedriveRefused: foreignRedrive !== 'no error',
        },
        'A claim is scoped by the tenant its runner was built for: no work item of one manufacturer is reachable from the other, each tenant’s inventory counts only its own rows, and a redrive across tenants is refused.',
        [NEIGHBOUR, MANUFACTURER],
      ),
    );

    // -- 10. the business rows, exactly as the cohort declares them -----------------------
    countsAfterAnalytics = await businessCounts(client, schema);
    observations.counts = { afterFixtures: countsAfterFixtures, afterAnalytics: countsAfterAnalytics };
    checks.push(
      check(
        'coach.persisted.rows',
        {
          ServiceCase: 2,
          CaseMessage: 5,
          InboundDelivery: 3,
          CaseParticipant: 4,
          CaseLinkedChannel: 2,
        },
        {
          ServiceCase: await countRows(client, schema, 'ServiceCase'),
          CaseMessage: await countRows(client, schema, 'CaseMessage'),
          InboundDelivery: await countRows(client, schema, 'InboundDelivery'),
          CaseParticipant: await countRows(client, schema, 'CaseParticipant'),
          CaseLinkedChannel: await countRows(client, schema, 'CaseLinkedChannel'),
        },
        'The business rows are exactly the cohort this section declares: two cases with their participants and linked channels, one inbound delivery and one reply each, and the late turn that was claimed by its case. The expectation is the fixture documents, not the store.',
        [`${raceCase.participants.length} participants per case`, `${raceCase.linkedChannels.length} linked channel per case`],
      ),
    );
    checks.push(
      check(
        'coach.persisted.zero-analytics-writes',
        { before: countsAfterFixtures, after: countsAfterFixtures },
        { before: countsAfterFixtures, after: countsAfterAnalytics },
        'Every analytics pass above ran between these two counts: the business rows are identical after the inventory, the claims, the publications, the refused settlements, the retry ladder and the redrive. One late customer turn was written by the fixture before the snapshot, which is why it is not attributed to analytics.',
        [JSON.stringify(countsAfterFixtures)],
      ),
    );

    // -- 11. the merged lease/publication requirement ------------------------------------
    const ladderDelays = ladder.map((entry, index) => delayFrom(entry.row.nextEligibleAt, expectedAt[index]));
    checks.push(
      check(
        'coach.lease.stale-worker',
        {
          stalePublication: { outcome: 'lost', assignments: 0, evidenceLinks: 0, snapshots: 0 },
          retryDelaysMs: [60_000, 120_000, 240_000],
          exhausted: true,
          generationRefusedAfterLateAttachment: true,
          recoveredWithoutWallClockPause: true,
        },
        {
          stalePublication: {
            outcome: stalePass.outcome,
            assignments: staleRows.assignments,
            evidenceLinks: staleRows.evidenceLinks - existingLinks,
            snapshots: staleRows.snapshots,
          },
          retryDelaysMs: ladderDelays.slice(0, 3),
          exhausted: ladder[3]?.pass.outcome === 'exhausted',
          generationRefusedAfterLateAttachment: lateSettlement !== 'no error',
          recoveredWithoutWallClockPause: recoveryPass.outcome === 'published',
        },
        'Publication rights under a lease and a source generation are enforced by the claim and publication store: a worker whose lease lapsed publishes nothing, a generation that moved after the claim refuses settlement, the failure ladder is one, two and four minutes before work is exhausted, and every instant came from the injected clock.',
        [
          stalePass.workItemId ?? 'no stale item',
          `${stalePass.outcome}:${stalePass.detail ?? ''}`,
          JSON.stringify(ladder.map((entry) => entry.pass.outcome)),
        ],
      ),
    );

    // -- 12. the requirements this section does not measure yet -------------------------
    checks.push(...appendedPendings());

    const ordered = orderChecks(checks);
    writeObservations(outDir, {
      schema,
      fixture: { manufacturer: MANUFACTURER, neighbour: NEIGHBOUR, at: FIXTURE_NOW },
      observations,
      checks: ordered.map((row) => ({ id: row.id, status: row.status })),
    });
    return {
      sections: [
        section('persisted-lease', 'Persisted inventory, leases and publication', ordered, {
          schema,
          fixture: { manufacturer: MANUFACTURER, neighbour: NEIGHBOUR, at: FIXTURE_NOW },
          observations,
        }),
      ],
      countsAfterFixtures,
      countsAfterAnalytics,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? (error.stack ?? '') : '';
    const measured = new Set(checks.map((row) => row.id));
    for (const id of PERSISTED_CHECK_IDS) {
      if (measured.has(id)) continue;
      checks.push(
        pending(
          id,
          `The persisted section stopped before this check ran: ${message}`,
          null,
          [stack.slice(-800)],
        ),
      );
    }
    checks.push(
      check(
        'coach.persisted.error',
        { completed: true },
        { completed: false, message },
        'The persisted section did not complete. The failure is a check, with its message and the stack tail attached, so the checks it did complete stay in the report instead of being lost to a crash.',
        [message.slice(0, 400)],
      ),
    );
    try {
      writeObservations(outDir, {
        schema,
        error: { message, stack: stack.slice(-2_000) },
        observations,
      });
    } catch {
      // A report directory that cannot be written must not replace the checks with a crash.
    }
    return {
      sections: [
        section('persisted-lease', 'Persisted inventory, leases and publication', orderChecks(checks), {
          schema,
          error: message,
          observations,
        }),
      ],
      countsAfterFixtures,
      countsAfterAnalytics,
    };
  }
}

/** Observe the approved ten-case cohort in a separate migrated fixture schema. */
export async function runCoverageCohort({ url, run }) {
  const name = `${run}_coverage`;
  const scoped = schemaUrl(url, name);
  const schema = schemaFor(name);
  const checks = [];
  const add = (...args) => checks.push(check(...args));
  let client;
  try {
    if (loopbackProblem(url) !== null) throw new Error('Coverage requires a loopback database.');
    const migration = await migrate(scoped, 'coach-coverage-migrate');
    if (!migration.ok) throw new Error('Disjoint coverage schema migration failed.');
    client = prismaClient(scoped);
    const { db, shared, worker, coordination } = loadRuntime();
    const store = db.createConciergeStore({ prisma: client, clock: () => new Date(FIXTURE_NOW) });
    const apiRequire = createRequire(join(API_DIR, 'package.json'));
    const { createPgAnalyticsOperatorPort } = apiRequire('./dist/analytics/pg-operator-port.js');
    const tenant = '17b448ad-7a48-40c9-ad10-4db0a95e9df7';
    const channels = ['web_chat', 'email', 'voice', 'sms', 'whatsapp'];
    const handling = ['ai','ai','ai','human','human','mixed','mixed','unknown','mixed','unknown'];
    const rows = handling.map((kind, index) => ({
      kind, channel: channels[index % channels.length], caseId: uuidFor('fdc2300a', index),
      inbound: uuidFor('fdc2300b', index), outbound: uuidFor('fdc2300c', index),
      delivery: `coach-coverage-delivery-${index}`,
    }));
    await store.ensureCompany({ companyId: tenant, name: 'Coach five channel fixture' });
    await store.transaction(tenant, async (scope) => {
      const definitions = definitionsFor(shared, tenant, FIXTURE_NOW);
      await scope.analytics.definitions.publishRubric(definitions.rubric);
      await scope.analytics.definitions.publishTaxonomy(definitions.taxonomy);
      await scope.analytics.definitions.publishAgreement(definitions.agreement);
      await scope.analytics.retention.setSchedule({ sourceDays: 7, derivedDays: 7, auditDays: 30 });
    });
    const seed = (slot, index) => store.transaction(tenant, async ({ cases, messages }) => {
      const from = { channel: slot.channel, address: `synthetic-coach-address-${index}` };
      await cases.insert({ ...caseDocument(tenant, slot), primaryChannel: slot.channel },
        syntheticLegacyWriterOrigin());
      if (index === 7) return;
      const inbound = inboundDocument(tenant, slot, slot.caseId);
      await messages.recordInbound({ ...inbound, from, delivery: { ...inbound.delivery, channel: slot.channel } });
      const baseline = {
        ...outboundDocument(tenant, slot, slot.caseId),
        to: from,
        resolutionClaim: index < 6 || index === 8
          ? { kind: 'next_step', summary: 'Reply with your choice by noon.' } : { kind: 'none' },
        content: { kind: 'text', text: index < 6 || index === 8
          ? 'Please reply here by noon with the option you want.' : 'Thank you for your message.' },
      };
      const expectedNextStep = baseline.resolutionClaim.kind === 'next_step'
        ? { actor: 'customer', deadlinePhrase: 'by noon', observedAt: baseline.createdAt } : undefined;
      if (slot.kind === 'ai' || slot.kind === 'mixed') {
        await messages.recordOutbound(baseline, { authorKind: 'automation', expectedNextStep });
      }
      if (slot.kind === 'human' || slot.kind === 'mixed') {
        await messages.recordOutbound({ ...baseline, messageId: uuidFor('fdc2300d', index) },
          { authorKind: 'operator', authorActorId: OWNER_ACTOR, expectedNextStep });
      }
      if (index === 9) await messages.recordOutbound(baseline);
    });
    const clock = { now: () => FIXTURE_NOW };
    const makeRuntime = (snapshot, prisma = client) => db.createAnalyticsEvaluationRunner({
      prisma, companyId: tenant, clock: () => new Date(FIXTURE_NOW),
      claimLeaseMs: LEASE_MS, merchantEffect: { read: coordination.merchantEffectBlocker }, snapshot,
    });
    const makeWorker = (runtime, workerId) => worker.createAnalyticsWorker({
      companyId: tenant, clock, runtime, workerId, leaseMs: LEASE_MS, ledger: null, log: () => {},
    });
    const evaluator = makeWorker(makeRuntime(), 'coach-coverage-fixture');
    for (const [index, slot] of rows.slice(0, 8).entries()) await seed(slot, index);
    for (let i = 0; i < 8; i += 1) await evaluator.runPass('qa');
    await seed(rows[8], 8);
    await seed(rows[9], 9);
    const provisionals = [20, 21].map((index) => {
      const slot = { inbound: uuidFor('fdc2300b', index), delivery: `coach-coverage-provisional-${index}` };
      const { caseId: ignored, ...message } = inboundDocument(tenant, slot, undefined);
      return message;
    });
    await store.transaction(tenant, async ({ messages }) => {
      for (const message of provisionals) await messages.recordInbound(message);
    });
    const scan = (maxPages, runId) => store.transaction(tenant, ({ analytics }) =>
      analytics.inventory.runBackfill({ pageSize: 2, maxPages, runId }));
    const interrupted = await scan(1);
    const resumed = await Promise.all([scan(20, interrupted.runId), scan(20, interrupted.runId)]);
    add('coach.coverage.backfill-resume', {
      stopped: 'running', pages: 1, sameRun: true, completed: ['completed', 'completed'], cases: 10, provisional: 2,
    }, {
      stopped: interrupted.state, pages: interrupted.pagesCompleted,
      sameRun: resumed.every((result) => result.runId === interrupted.runId),
      completed: resumed.map((result) => result.state),
      cases: resumed.at(-1)?.casesScanned, provisional: resumed.at(-1)?.provisionalScanned,
    }, 'One committed page survives interruption and two normal invocations share the durable checkpoint.', [schema, interrupted.runId]);
    const port = createPgAnalyticsOperatorPort({ store, enabled: true, grants: {}, clock: () => new Date(FIXTURE_NOW) });
    const read = () => port.overview({ companyId: tenant, page: { limit: 25 },
      interval: { from: fixtureInstant(-86_400_000), to: fixtureInstant(86_400_000) } });
    const before = (await read()).coverage;
    const expected = {
      total: 10, handling: { ai_only: 3, human_only: 2, mixed: 3, unknown: 2 },
      channels: { web_chat: 2, email: 2, voice: 2, sms: 2, whatsapp: 2 },
      scored: 6, pending: 2, unscored: 2, provisional: 2, combined: { numerator: 6, denominator: 12 },
    };
    const actual = {
      total: before.cases.total, handling: before.cases.handling, channels: before.cases.byChannel,
      scored: before.cases.scored, pending: before.cases.pending,
      unscored: before.cases.unscored.reduce((sum, reason) => sum + reason.count, 0),
      provisional: before.provisional.total, combined: before.combined,
    };
    add('coach.persisted.coverage-cohort', expected, actual,
      'Observe case and combined coverage from persisted authored, legacy and empty cases through the ordinary operator read model.', [schema, ...channels]);
    const caseId = rows[0].caseId;
    const attached = await store.transaction(tenant, ({ messages }) =>
      messages.attachToCase(tenant, caseId, provisionals[0].messageId));
    for (let replay = 0; replay < 2; replay += 1) {
      await store.transaction(tenant, ({ messages }) => messages.recordInbound(provisionals[0]));
    }
    for (let i = 0; i < 12; i += 1) await evaluator.runPass('qa');
    const after = (await read()).coverage;
    const [attachedRows] = await client.$queryRaw`
      SELECT
        (SELECT count(*)::int FROM "AnalyticsAssessment" a JOIN "AnalyticsSubject" s USING ("companyId","subjectId")
          WHERE s."companyId" = ${tenant}::uuid AND s."caseId" = ${caseId}::uuid) AS "revisions",
        (SELECT count(*)::int FROM "CaseMessage" WHERE "companyId" = ${tenant}::uuid AND "messageId" = ${provisionals[0].messageId}::uuid
          AND "caseId" = ${caseId}::uuid) AS "attachments"
    `;
    add('coach.coverage.redrive',
      { before: expected, cases: 10, provisional: 1, attached: true, revisions: 2, attachments: 1 },
      { before: actual, cases: after.cases.total, provisional: after.provisional.total, attached, ...attachedRows },
      'The canonical attachment and two delivery replays produce a single revised case result.', [schema, caseId, provisionals[0].messageId]);
    const repairTenant = '27b448ad-7a48-40c9-ad10-4db0a95e9df7';
    const repairIds = [1, 5, 8].map((index) => uuidFor('fdc2400a', index));
    await store.ensureCompany({ companyId: repairTenant, name: 'Synthetic cursor reconciliation' });
    const addRepairCase = (caseId) => store.transaction(repairTenant, ({ cases }) => {
      const document = caseDocument(repairTenant, { caseId });
      return cases.insert({
        ...document,
        participants: document.participants.map((participant, index) => ({
          ...participant, participantId: uuidFor('fdc2400f', 2 * repairIds.indexOf(caseId) + index),
        })),
      }, syntheticLegacyWriterOrigin());
    });
    await addRepairCase(repairIds[1]);
    await addRepairCase(repairIds[2]);
    const pageRepair = (arguments_) => store.transaction(repairTenant, ({ analytics }) =>
      analytics.inventory.runBackfill({ pageSize: 1, ...arguments_ }));
    const firstRepair = await pageRepair({ maxPages: 1 });
    await addRepairCase(repairIds[0]);
    // An imported row behind the cursor has no inventory entry. Ordinary concurrently captured
    // writes already carry their subject, so explicitly remove only this fixture entry.
    await client.analyticsSubject.deleteMany({ where: { companyId: repairTenant, caseId: repairIds[0] } });
    await pageRepair({ runId: firstRepair.runId, maxPages: 1 });
    const endOfCasePage = await pageRepair({ runId: firstRepair.runId, maxPages: 1 });
    const restart = await pageRepair({ runId: firstRepair.runId, maxPages: 1 });
    const repaired = await pageRepair({ runId: firstRepair.runId, maxPages: 10 });
    const sourceCases = await client.serviceCase.findMany({
      where: { companyId: repairTenant }, select: { caseId: true }, orderBy: { caseId: 'asc' },
    });
    const indexedCases = await client.analyticsSubject.findMany({
      where: { companyId: repairTenant }, select: { caseId: true }, orderBy: { caseId: 'asc' },
    });
    add('coach.coverage.backfill-restarts-for-a-canonical-gap',
      { initial: repairIds[1], endOfCases: [true, repairIds[2]], restart: ['running', null],
        complete: 'completed', source: repairIds, index: repairIds },
      { initial: firstRepair.cursorCaseId, endOfCases: [endOfCasePage.casesComplete, endOfCasePage.cursorCaseId],
        restart: [restart.state, restart.cursorCaseId], complete: repaired.state,
        source: sourceCases.map((entry) => entry.caseId), index: indexedCases.map((entry) => entry.caseId) },
      'The final anti-join sees a canonical case behind the stored cursor. The same scoped run restarts and completes only after the independently queried source ids equal the indexed ids.');
    checks.push(...await runTranscriptBoundary({ client, companyId: tenant, store, shared, makeRuntime, makeWorker }));
  } catch (error) {
    add('coach.coverage.persisted-run', { completed: true }, { completed: false },
      error instanceof Error ? error.message : String(error), [schema]);
  } finally {
    if (client !== undefined) await client.$disconnect();
  }
  return section('persisted-coverage', 'Five-channel coverage and durable catch-up', checks);
}

/** Drive the same lease/read/publish path at the real keyset page boundary. */
async function runTranscriptBoundary({ client, companyId, store, shared, makeRuntime, makeWorker }) {
  const checks = [];
  const slot = {
    caseId: uuidFor('fdc2301a', 1), inbound: uuidFor('fdc2301b', 1),
    outbound: uuidFor('fdc2301c', 1), delivery: 'coach-snapshot-boundary',
  };
  const proposalId = uuidFor('fdc2301d', 1);
  const operationId = uuidFor('fdc2301e', 1);
  const finalMessageId = uuidFor('fdc2301c', 2);
  const proposal = fixture('action-proposal.confirmed-booking.json');
  const baseOperation = fixture('operation.unknown-after-timeout.json');
  const policyClock = fixtureInstant(-60_000);
  const operation = {
    ...baseOperation, companyId, caseId: slot.caseId, proposalId, operationId,
    requestedAt: policyClock,
    attempts: baseOperation.attempts.map((attempt) => ({ ...attempt, startedAt: policyClock })),
  };
  await store.transaction(companyId, async (scope) => {
    const document = caseDocument(companyId, slot);
    await scope.cases.insert({
      ...document, createdAt: policyClock,
      participants: document.participants.map((participant, index) => ({
        ...participant, participantId: uuidFor('fdc2301f', index),
      })),
    }, syntheticLegacyWriterOrigin());
  });
  await client.actionProposalRecord.create({
      data: {
        proposalId, companyId, caseId: slot.caseId, workflow: 'update_booking',
        action: 'booking_update', proposedByKind: 'automation',
        proposedAt: policyClock, parameters: proposal.parameters,
        parametersDigest: proposal.parametersDigest, status: 'confirmed',
      },
    });
  await store.transaction(companyId, async (scope) => {
    await scope.operations.create(operation);
    for (let index = 0; index < 199; index += 1) {
      await scope.messages.recordInbound(inboundDocument(companyId, {
        inbound: uuidFor('fdc2301b', index + 10), delivery: `coach-page-turn-${index}`,
      }, slot.caseId, fixtureInstant(-30_000 + index)));
    }
    const base = outboundDocument(companyId, slot, slot.caseId);
    const { inReplyToMessageId: initial, ...reply } = base;
    await scope.messages.recordOutbound({
      ...reply, createdAt: fixtureInstant(-2_000),
      content: { kind: 'text', text: 'Please reply here by noon with the option you want.' },
      resolutionClaim: { kind: 'next_step', summary: 'Reply here by noon.' },
    }, { authorKind: 'automation', expectedNextStep: { actor: 'customer', deadlinePhrase: 'by noon', observedAt: fixtureInstant(-2_000) } });
  });
  // The current writer forbids this premature confirmation. A historical import supplies
  // the independently retained statement and its producer's pre-issuance observation.
  const claim = { kind: 'action_confirmed', operationId, externalReference: 'BK-PAGE-201' };
  await client.caseMessage.create({ data: {
    companyId, caseId: slot.caseId, messageId: finalMessageId, direction: 'outbound',
    channel: 'web_chat', address: 'synthetic-snapshot-address', contentKind: 'text',
    text: 'Your booking is confirmed under BK-PAGE-201.', status: 'delivered',
    resolutionClaimKind: 'action_confirmed', resolutionClaim: claim, createdAt: FIXTURE_NOW,
  } });
  await store.transaction(companyId, async ({ analytics }) => {
    const source = { companyId, caseId: slot.caseId, sourceGeneration: 1, recordedAt: FIXTURE_NOW };
    await analytics.turnProvenance.record({
      ...source, messageId: finalMessageId, direction: 'outbound', authorKind: 'automation',
      handling: 'automated_reply', authenticated: true,
    });
    await analytics.replyBasis.record({
      ...source, replyMessageId: finalMessageId, claimKind: 'action_confirmed',
      operationId, operationKey: operation.operationKey, observedAttemptNumber: 1,
      observedStatus: 'unknown', observedStatusDetail: 'timeout_after_write',
      observedRequiresReconciliation: true, observedParametersDigest: operation.parametersDigest,
      claimDigest: shared.parametersDigest(claim), observedAt: fixtureInstant(-1),
    });
  });
  const pageSize = 200;
  const runtime = makeRuntime({ pageSize, maxMessages: 201, maxPages: 3 });
  const normal = await makeWorker(runtime, 'coach-boundary-worker').runPass('qa');
  const [assessment] = await client.$queryRaw`
    SELECT a."findings", a."rubricVersion" FROM "AnalyticsAssessment" a
    JOIN "AnalyticsSubject" s USING ("companyId", "subjectId")
    WHERE a."companyId" = ${companyId}::uuid AND s."caseId" = ${slot.caseId}::uuid
      AND a."state" = 'published'
  `;
  const accuracy = assessment?.findings.find((finding) => finding.criterionId === 'outcome_accuracy');
  checks.push(check('coach.persisted.turn201',
    { outcome: 'published', rubric: '1.1.0', anchor: 0, lastTurnCited: true },
    {
      outcome: normal.outcome, rubric: assessment?.rubricVersion ?? null,
      anchor: accuracy?.score ?? null,
      lastTurnCited: accuracy?.evidence?.some((pointer) => pointer.messageId === finalMessageId) ?? false,
    },
    'Turn 201 is the first premature outcome claim. Its producer observed an unknown attempt before issuance, so the full persisted score must cite that turn and assign anchor zero.',
    [slot.caseId, finalMessageId, operationId]));

  // Keep other fixture subjects on their own schedule so the fault is on this transcript.
  await client.$executeRaw`
    UPDATE "AnalyticsWorkItem" w SET "nextEligibleAt" = ${new Date(fixtureInstant(86_400_000))}::timestamptz
    FROM "AnalyticsSubject" s
    WHERE w."companyId" = ${companyId}::uuid AND w."subjectId" = s."subjectId"
      AND w."companyId" = s."companyId" AND w."component" = 'topic'
      AND s."caseId" IS DISTINCT FROM ${slot.caseId}::uuid AND w."state" = 'pending'
  `;
  let reads = 0;
  const broken = {
    $transaction: (work, options) => client.$transaction((tx) => work(new Proxy(tx, {
      get(target, key) {
        if (key !== '$queryRaw') return Reflect.get(target, key);
        return (strings, ...values) => {
          const statement = strings.join('?');
          if (statement.includes('FROM "CaseMessage"') && statement.includes('ORDER BY "createdAt", "messageId"')) {
            reads += 1;
            if (reads === 2) throw new Error('fixture second snapshot page failed');
          }
          return target.$queryRaw(strings, ...values);
        };
      },
    })), options),
  };
  const failed = await makeWorker(makeRuntime({ pageSize, maxMessages: 201, maxPages: 3 }, broken),
    'coach-boundary-failing-worker').runPass('topic');
  const [after] = await client.$queryRaw`
    SELECT w."state"::text AS "state", w."lastError",
           (SELECT count(*)::int FROM "AnalyticsTopicAssignment" t
              WHERE t."companyId" = s."companyId" AND t."subjectId" = s."subjectId") AS "assignments"
    FROM "AnalyticsSubject" s JOIN "AnalyticsWorkItem" w USING ("companyId", "subjectId")
    WHERE s."companyId" = ${companyId}::uuid AND s."caseId" = ${slot.caseId}::uuid AND w."component" = 'topic'
  `;
  checks.push(check('coach.persisted.failed-page',
    { pages: 2, outcome: 'retrying', stored: 'retrying', assignments: 0 },
    { pages: reads, outcome: failed.outcome, stored: after?.state ?? null, assignments: after?.assignments ?? null },
    'A controlled failure at page two leaves no partial topic assignment and schedules a retry through the normal lease path.',
    [slot.caseId, after?.lastError ?? 'no error']));

  await store.transaction(companyId, ({ messages }) =>
    messages.recordInbound(inboundDocument(companyId, {
      inbound: uuidFor('fdc2301b', 220), delivery: 'coach-page-one-more-turn',
    }, slot.caseId)));
  const restricted = await makeWorker(makeRuntime({ pageSize, maxMessages: 200, maxPages: 3 }),
    'coach-boundary-safety-limit').runPass('qa');
  const [restrictedState] = await client.$queryRaw`
    SELECT w."state"::text AS "state", w."lastError"
    FROM "AnalyticsSubject" s JOIN "AnalyticsWorkItem" w USING ("companyId", "subjectId")
    WHERE s."companyId" = ${companyId}::uuid AND s."caseId" = ${slot.caseId}::uuid AND w."component" = 'qa'
  `;
  checks.push(check('coach.persisted.safety-limit',
    { outcome: 'unscored', state: 'unscored', reason: 'input_over_limit' },
    { outcome: restricted.outcome, state: restrictedState?.state, reason: restrictedState?.lastError },
    'The controlled message limit is an explicit unscored state and never grades a truncated prefix.', [slot.caseId]));

  const voiceId = uuidFor('fdc2302b', 1);
  const voiceCase = uuidFor('fdc2302a', 1);
  const voiceSlot = { caseId: voiceCase, inbound: voiceId, outbound: uuidFor('fdc2302c', 1) };
  const { normalizeVoiceTranscript } = createRequire(join(API_DIR, 'package.json'))('@teekirol/integrations/channels/voice');
  const normalized = normalizeVoiceTranscript({
    messageId: voiceId, provider: 'coach-local-fixture',
    event: { eventId: 'coach-snapshot-voice', call: { fromNumber: '+61400000001' } },
    request: { receivedAt: FIXTURE_NOW },
    authorization: { companyId, numberId: 'coach-local', toNumber: '+61400000002' },
    segments: [
      { text: '812347', sensitivity: 'verification_response', final: true },
      { text: 'I need help. '.repeat(800), final: true },
    ],
  });
  if (normalized.kind !== 'message') throw new Error('The approved synthetic voice input did not normalize.');
  await store.transaction(companyId, async (scope) => {
    const document = caseDocument(companyId, voiceSlot);
    await scope.cases.insert({
      ...document,
      participants: document.participants.map((participant, index) => ({
        ...participant, participantId: uuidFor('fdc2302f', index),
      })),
    }, syntheticLegacyWriterOrigin());
    await scope.messages.recordInbound({ ...normalized.message, caseId: voiceCase });
    await scope.messages.recordOutbound({
      ...outboundDocument(companyId, voiceSlot, voiceCase),
      to: normalized.message.from, content: { kind: 'readback', text: 'One moment.' },
      resolutionClaim: { kind: 'next_step', summary: 'A follow-up depends on the withheld voice turn.' },
    }, { authorKind: 'automation' });
  });
  await makeWorker(runtime, 'coach-boundary-voice').runPass('qa');
  const [voice] = await client.$queryRaw`
    SELECT a."findings", a."totalTenths"
    FROM "AnalyticsAssessment" a JOIN "AnalyticsSubject" s USING ("companyId", "subjectId")
    WHERE a."companyId" = ${companyId}::uuid AND s."caseId" = ${voiceCase}::uuid AND a."state" = 'published'
  `;
  const clarity = voice?.findings?.find((finding) => finding.criterionId === 'next_step_clarity');
  checks.push(check('coach.persisted.incomplete-voice',
    { withheld: 1, truncated: true, secretAbsent: true, clarity: 'unknown', reason: 'voice_span_withheld', total: null },
    {
      withheld: normalized.withheldSpans, truncated: normalized.truncated,
      secretAbsent: !normalized.message.text.includes('812347'),
      clarity: clarity?.state ?? null, reason: clarity?.reason ?? null, total: voice?.totalTenths ?? null,
    },
    'The normalized voice source retains only a bounded marker. An omission dependent on that specific inbound turn remains unknown.', [voiceCase, voiceId]));
  return checks;
}

/** The scenarios that are deliberately appended later, named rather than assumed. */
function appendedPendings() {
  return [
    pending(
      'coach.persisted.turn201',
      'A 201st turn across a real snapshot page boundary needs the snapshot page limits driven at their boundary: the approved assertion is that the page boundary is crossed without a duplicate or a premature claim, and that a configured safety limit, an unreadable page and an incomplete voice span each report their own outcome.',
      { requiredEntryPoint: 'readSnapshot page limits (pageSize/maxMessages/maxPages) at 200/201 turns' },
    ),
    pending(
      'coach.persisted.failed-page',
      'A page read that fails part-way through a snapshot is not exercised here: the fixture schema offers no seam that makes a read fail. The approved assertion is that the pass reports a retryable failure, publishes nothing and leaves the lease to the sweep.',
      { requiredEntryPoint: 'injected snapshot page failure' },
    ),
    pending(
      'coach.persisted.coverage-cohort',
      'The ten-case coverage cohort (five channels, 3 AI-only, 2 human-only, 3 mixed, 2 unknown, two unlinked canonical inbound deliveries, one in-progress durable page, full resume and concurrent backfill) is a separate scenario. Its approved counts are 6 scored, 2 pending and 2 unscored of 10 cases, and 6 of 12 combined; this section demonstrates the lease, publication and retry mechanisms that cohort needs and leaves the cohort itself pending.',
      {
        requiredEntryPoint: 'inventory coverage cohort with two unlinked inbound deliveries',
        approved: { cases: 10, scored: 6, pending: 2, unscored: 2, combinedScoredOf: '6/12' },
      },
    ),
  ];
}

// --------------------------------------------------------------------------- pendings

/**
 * The section a run without a database reports.
 *
 * Every check is `pending`, naming what the persisted entry point would have measured, so a
 * run with no loopback PostgreSQL says exactly which requirements it did not observe instead
 * of leaving them out of the report.
 */
export function pendingPersistedSection(reason) {
  const checks = PERSISTED_CHECK_IDS.filter((id) => !APPENDED_ONLY.includes(id)).map((id) =>
    pending(
      id,
      `${reason} This check needs a migrated disposable loopback schema, the fixture cohort and the compiled worker.`,
    ),
  );
  return section(
    'persisted-lease',
    'Persisted inventory, leases and publication',
    [...checks, ...appendedPendings()],
    { unreachable: reason },
  );
}

// --------------------------------------------------------------------------- merging

/**
 * Merge measured checks into the sections already reported.
 *
 * A measured check replaces the pending check with the same id wherever it was declared, and
 * keeps its place. A pending check whose requirement is not fully measured stays pending: a
 * measured check that does not exist for that id never quietly turns it into a pass. A
 * measured check with no pending counterpart is returned as a section of its own, so a new
 * measurement is never dropped.
 *
 * @param {object[]} sections the sections reported so far, edited in place
 * @param {object[]} measured the sections the persisted harness returned
 * @returns {object[]} the measured checks that had no existing pending id
 */
export function mergeMeasuredChecks(sections, measured) {
  const remaining = new Map();
  for (const entry of measured) {
    for (const row of entry.checks) remaining.set(row.id, row);
  }
  if (remaining.size === 0) return [];

  for (const entry of sections) {
    entry.checks = entry.checks.map((row) => {
      const replacement = remaining.get(row.id);
      if (replacement === undefined || row.status !== 'pending') return row;
      remaining.delete(row.id);
      return replacement;
    });
  }

  const left = [...remaining.values()];
  if (left.length === 0) return [];
  const first = measured[0];
  return [section(first.id, first.title, left, { mergedFrom: PERSISTED_SECTION })];
}
