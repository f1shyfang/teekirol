#!/usr/bin/env node
/**
 * The Coach rehearsal and calibration harness.
 *
 * `pnpm test:coach` runs this file. It has three parts, in order:
 *
 * 1. the pure domain scenarios, run by `lib/host.mts` under `tsx` against the repository's
 *    TypeScript sources: calibration on the frozen corpus, reply-time QA, emerging drivers,
 *    fee evidence and the coaching review, shadow eligibility, and source scope;
 * 2. a disposable loopback PostgreSQL: the committed migrations applied to a schema of this
 *    run's own, the analytics tables checked, and business-table counts taken before and
 *    after the domain pass to show analytics wrote nothing;
 * 3. the booking-fixture simulator, read only. Point `COACH_SIMULATOR_LEDGER` at a ledger the
 *    supported fixture process already wrote (the pilot’s retained fixture directory), or set
 *    `COACH_RUN_PILOT=1` to let this run drive `tests/acceptance/pilot/run-pilot.mjs` itself.
 *    This harness never writes a booking effect.
 *
 * Every requirement this run cannot observe is a `PENDING` check and keeps the exit code
 * non-zero. The report is written outside the repository as compact JSON and Markdown.
 *
 * Flags:
 *   --sections=calibration,qa,trends,reviews,shadow,scope   run a subset of the domain host
 *   --quiet                                                only print failures and the summary
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  ALL_SECTIONS,
  HOST_ENTRY,
  PERSISTED_SECTION,
  ROOT,
  TSX_LOADER,
  apiBuildPresent,
  calibrationDir,
  databaseUrl,
  insideRepository,
  preflight,
  pythonPath,
  reportDir,
  webBuildPresent,
} from './lib/env.mjs';
import {
  ANALYTICS_TABLES,
  analyticsTableReport,
  businessCounts,
  migrate,
  prismaClient,
  schemaFor,
  schemaUrl,
} from './lib/db.mjs';
import {
  mergeMeasuredChecks,
  pendingPersistedSection,
  runCoverageCohort,
  runPersistedSections,
} from './lib/persisted.mjs';
import { runPersistedReviews } from './lib/persisted-reviews.mjs';
import { runPersistedShadow } from './lib/persisted-shadow.mjs';
import { simulatorDigest } from './lib/simulator.mjs';
import { check, exitCode, markdown, pending, printSummary, section, totals } from './lib/report.mjs';
import { start } from '../team/lib/harness.mjs';
import { existsSync } from 'node:fs';

function parseArgs(argv) {
  const options = { sections: [...ALL_SECTIONS], quiet: false };
  for (const argument of argv) {
    if (argument === '--quiet') options.quiet = true;
    else if (argument.startsWith('--sections=')) options.sections = argument.slice('--sections='.length).split(',').filter(Boolean);
  }
  return options;
}

async function runHost(sections, calibration, requestPath) {
  writeFileSync(
    requestPath,
    JSON.stringify({ sections, ...(calibration === null ? {} : { calibrationDir: calibration }) }, null, 1),
  );
  const host = start('coach-domain-host', process.execPath, [
    '--no-experimental-strip-types',
    '--import',
    TSX_LOADER,
    HOST_ENTRY,
    requestPath,
  ], { cwd: ROOT, env: {} });
  await host.exited;
  const output = host.log.join('');
  const exit = host.child.exitCode;
  const parsed = (() => {
    const line = output.trim().split('\n').filter((row) => row.startsWith('{')).pop();
    if (line === undefined) return null;
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  })();
  if (exit !== 0 || parsed === null) {
    return {
      sections: [
        section('domain', 'Domain scenarios', [
          pending(
            'coach.domain.host',
            `the domain host did not produce a result (exit ${exit}). Its output is included below; run \`pnpm build\` if a package the sources import has no build output.`,
            { exit },
            [output.slice(-2_000)],
          ),
        ]),
      ],
    };
  }
  return parsed;
}

function runSection(options) {
  const checks = [];
  const major = Number(process.versions.node.split('.')[0]);
  checks.push(check('coach.run.node', { atLeast: 22, met: true }, { atLeast: 22, met: major >= 22 }, 'Node 22 or newer supplies the loaders and APIs this harness uses.'));
  checks.push(
    check(
      'coach.run.loader',
      { present: true },
      { present: existsSync(TSX_LOADER) },
      'The repository’s own TypeScript loader runs the domain sources without a separate build of the test tree.',
      [TSX_LOADER.replace(ROOT, '<repo>')],
    ),
  );
  return section('run', 'Run preconditions', checks);
}

function simulatorSection({ before, after, provided, pilotRan }) {
  const checks = [];
  if (before === null || !provided) {
    checks.push(
      pending(
        'coach.simulator.digest',
        'No booking-fixture ledger was available to digest, so "analytics changed no business effect" is unproven. Produce one with the supported booking process — `pnpm test:pilot` with CONCIERGE_FIXTURE_DIR set to a retained directory — then point COACH_SIMULATOR_LEDGER at that directory, or set COACH_RUN_PILOT=1 to let this run drive the pilot first.',
        { requiredEntryPoint: 'tests/acceptance/pilot/run-pilot.mjs (normal web-chat form)' },
      ),
    );
    return section('simulator', 'Booking-fixture simulator', checks, { provided: false });
  }
  checks.push(
    check(
      'coach.simulator.unchanged',
      { digest: before.digest, counts: before.counts },
      { digest: after?.digest ?? after, counts: after?.counts ?? null },
      'The booking ledger after the analytics pass is byte-for-byte the ledger before it: no fee, charge, slot, operation or reference changed.',
      [before.file.replace(ROOT, '<repo>'), before.digest],
    ),
  );
  return section('simulator', 'Booking-fixture simulator', checks, {
    provided: true,
    pilotRan,
    ledger: before.file.replace(ROOT, '<repo>'),
    counts: before.counts,
  });
}

async function databaseSection({
  url,
  urlProblem,
  run,
  countsBefore,
  countsFixtures,
  countsAfter,
  tables,
  migration,
  persisted,
}) {
  const checks = [];
  if (urlProblem !== null) {
    checks.push(
      check(
        'coach.db.loopback',
        { refusedNonLoopback: true },
        { refusedNonLoopback: false },
        `The configured database URL was refused: ${urlProblem}. Point COACH_DATABASE_URL at a disposable local PostgreSQL.`,
        [urlProblem],
      ),
    );
  }
  if (url === null) {
    checks.push(
      pending(
        'coach.db.migration',
        'No loopback database URL was configured, so the committed migration was not applied and the analytics tables were not inspected. Set COACH_DATABASE_URL (or DATABASE_URL) to a disposable local PostgreSQL; a non-loopback host is refused.',
        { requiredEntryPoint: 'prisma migrate deploy on a disposable loopback schema' },
      ),
    );
    checks.push(
      pending(
        'coach.db.zero-writes',
        'Without a disposable database the business-table counts cannot be compared before and after the analytics pass.',
        { requiredEntryPoint: 'loopback PostgreSQL business-table snapshot' },
      ),
    );
    return section('database', 'Disposable PostgreSQL and migration', checks, { configured: false });
  }

  checks.push(
    check(
      'coach.db.migration',
      { applied: true, analyticsTables: ANALYTICS_TABLES.length },
      { applied: migration.ok, analyticsTables: tables.present },
      `The committed migrations apply to a schema of this run’s own, and all ${ANALYTICS_TABLES.length} analytics tables arrive with them. The expectation is the table list itself, so adding a table cannot leave the count behind.`,
      [schemaFor(run), ...(migration.ok ? [] : [migration.log.slice(-800)])],
    ),
  );
  checks.push(
    check(
      'coach.db.analytics-tables',
      { missing: [] },
      { missing: tables.missing },
      'Every analytics table the migration creates exists in the migrated schema.',
      [schemaFor(run)],
    ),
  );
  checks.push(
    check(
      'coach.db.pure-stage',
      { businessRowsBeforeFixtures: 0 },
      { businessRowsBeforeFixtures: sumCounts(countsBefore) },
      'The business counts were taken on the freshly migrated schema, before any fixture wrote a row, so the comparison below starts from the pure stage rather than from a database another step already filled.',
      [`${schemaFor(run)}:${JSON.stringify(countsBefore)}`],
    ),
  );
  // The comparison is around the analytics-only stage: the fixture cohort (the cases and the
  // one late customer turn) is written first, then measured, then every analytics pass runs.
  // Setting `after` to the earlier reading is what this replaces: an observation that cannot
  // fail is not an observation.
  const zeroWriteFrom = countsFixtures ?? countsBefore;
  if (persisted.requested && persisted.ran && countsFixtures === null) {
    checks.push(
      pending(
        'coach.db.zero-writes',
        `The persisted section did not reach its fixture snapshot (${persisted.error ?? 'no reason recorded'}), so the analytics-only before and after counts do not exist for this run.`,
        { before: null, after: countsAfter },
        [`${schemaFor(run)}`],
      ),
    );
  } else {
    checks.push(
      check(
        'coach.db.zero-writes',
        { before: zeroWriteFrom, after: zeroWriteFrom },
        { before: zeroWriteFrom, after: countsAfter ?? zeroWriteFrom },
        'Business rows are identical across the analytics-only stage: the inventory, the claim/publish passes, the refused settlements, the retry ladder and the redrive altered no case, message, operation, delivery or publication. The fixture cohort, including one late customer turn, was written before this snapshot.',
        [`${schemaFor(run)}:${JSON.stringify(zeroWriteFrom)}`],
      ),
    );
  }
  return section('database', 'Disposable PostgreSQL and migration', checks, {
    configured: true,
    schema: schemaFor(run),
    tables,
    counts: countsBefore,
    analyticsStage: { before: zeroWriteFrom, after: countsAfter },
  });
}

/** The number of business rows a snapshot holds, so the empty stage is one number. */
function sumCounts(counts) {
  return Object.values(counts ?? {}).reduce((total, value) => total + Number(value), 0);
}

/**
 * The client this run opened, and the schema it is bound to.
 *
 * Kept at module scope so the release happens on the normal path and on the error path: a
 * run that stops early must not leave a connection or a schema behind.
 */
let activeClient = null;
let activeSchema = null;

async function releaseDatabase() {
  if (activeClient === null) return;
  const client = activeClient;
  const schema = activeSchema;
  activeClient = null;
  if (schema !== null && process.env.COACH_DROP_SCHEMA === '1') {
    try {
      await client.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } catch {
      // The schema stays for inspection; a failed drop is not a failed assertion.
    }
  }
  try {
    await client.$disconnect();
  } catch {
    // A pool that cannot close must not replace the report with a crash.
  }
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const problems = preflight();
  if (problems.length > 0) {
    for (const problem of problems) console.error(`coach: ${problem}`);
    process.exitCode = 2;
    return;
  }

  const now = new Date();
  const outDir = reportDir(now);
  mkdirSync(outDir, { recursive: true });
  const requestPath = join(outDir, 'host-request.json');
  const run = `${now.getTime().toString(36)}`;

  const sections = [runSection(options)];
  let calibration = calibrationDir();
  if (calibration !== null && insideRepository(calibration)) {
    // The labels are external input: a copy inside the working tree is refused outright, so the
    // corpus is neither read nor handed to the host.
    options.sections = options.sections.filter((id) => id !== 'calibration');
    sections.push(
      section('calibration', 'Frozen calibration corpus', [
        pending(
          'coach.calibration.location',
          'COACH_CALIBRATION_DIR points inside the repository. The frozen labels must stay outside the working tree, so the calibration section was not executed and its corpus was not read.',
          { refused: calibration.replace(ROOT, '<repo>') },
        ),
      ]),
    );
    calibration = null;
  }

  // -- the loopback database, before any domain work ----------------------------------------
  let url = null;
  let urlProblem = null;
  try {
    url = databaseUrl();
  } catch (error) {
    urlProblem = error instanceof Error ? error.message : String(error);
  }
  let client = null;
  let countsBefore = null;
  let countsAfter = null;
  let migration = { ok: false, log: urlProblem ?? 'not attempted' };
  let tables = { expected: 0, present: 0, missing: [] };
  if (url !== null) {
    const scoped = schemaUrl(url, run);
    migration = await migrate(scoped, 'coach-prisma-migrate');
    try {
      client = prismaClient(scoped);
      activeClient = client;
      activeSchema = schemaFor(run);
      tables = await analyticsTableReport(client, schemaFor(run));
      countsBefore = await businessCounts(client, schemaFor(run));
    } catch (error) {
      migration = { ok: false, log: `${migration.log}\n${error instanceof Error ? error.message : String(error)}`.trim() };
      client = null;
    }
  }

  const ledgerBefore = simulatorDigest(process.env.COACH_SIMULATOR_LEDGER);

  // -- the supported booking process, only when asked ---------------------------------------
  let pilotRan = false;
  if (ledgerBefore === null && process.env.COACH_RUN_PILOT === '1') {
    if (!apiBuildPresent() || !webBuildPresent() || !existsSync(pythonPath())) {
      pilotRan = false;
    } else {
      const fixtureDir = join(outDir, 'pilot-fixture');
      mkdirSync(fixtureDir, { recursive: true });
      const pilot = start('coach-pilot', process.execPath, ['tests/acceptance/pilot/run-pilot.mjs'], {
        cwd: ROOT,
        env: { CONCIERGE_FIXTURE_DIR: fixtureDir },
      });
      await pilot.exited;
      pilotRan = pilot.child.exitCode === 0;
      writeFileSync(join(outDir, 'pilot.log'), pilot.log.join(''));
    }
  }
  const ledger = simulatorDigest(ledgerBefore === null && pilotRan ? join(outDir, 'pilot-fixture') : process.env.COACH_SIMULATOR_LEDGER);

  // -- the domain pass ---------------------------------------------------------------------
  // The host runs the pure scenarios only: `persisted` is executed in this process, against
  // the migrated schema, and its measured checks are merged back by id afterwards.
  const hostSections = options.sections.filter((id) => id !== PERSISTED_SECTION);
  const host = await runHost(hostSections, calibration, requestPath);
  sections.push(...host.sections);

  // -- the persisted pass, on the schema this run migrated --------------------------------
  const persisted = { requested: options.sections.includes(PERSISTED_SECTION), ran: false, error: null };
  let persistedResult = { sections: [], countsAfterFixtures: null, countsAfterAnalytics: null };
  if (persisted.requested) {
    if (client === null || url === null) {
      persisted.error =
        urlProblem ?? 'no loopback database was configured, so the persisted section did not run';
    } else {
      try {
        persistedResult = await runPersistedSections({
          client,
          url,
          schema: schemaFor(run),
          sections: options.sections,
          outDir,
          clock: { now: () => new Date().toISOString() },
        });
        const [reviewSections, coverageSection, shadowSection, retentionSection, freshShadowSection] = await Promise.all([
          runPersistedReviews({ databaseUrl: url, outDir: join(outDir, 'review'), run }),
          runCoverageCohort({ url, run }),
          runPersistedShadow({ url, outDir, run }),
          runPersistedShadow({ url, outDir: join(outDir, 'retention'), run, mode: 'retention' }),
          runPersistedShadow({ url, outDir: join(outDir, 'fresh'), run, mode: 'fresh' }),
        ]);
        persistedResult.sections.push(...reviewSections, coverageSection, shadowSection, retentionSection, freshShadowSection);
        persisted.ran = true;
      } catch (error) {
        // The section turns its own errors into checks; this is the last resort, so a failure
        // in the harness itself is still a reported check rather than a crash.
        persisted.error = error instanceof Error ? error.message : String(error);
      }
    }
  }
  if (!persisted.ran && persisted.requested) {
    persistedResult = { sections: [pendingPersistedSection(persisted.error)], countsAfterFixtures: null, countsAfterAnalytics: null };
  }

  // Measured checks replace the pending check with the same id wherever it was declared, and
  // any pending requirement they do not measure stays pending.
  if (persisted.ran) {
    const measured = persistedResult.sections.flatMap((entry) => entry.checks);
    const byId = new Map(measured.map((row) => [row.id, row.status]));
    const group = (id, detail, ids) => check(id, ids.map(() => 'pass'),
      ids.map((foreignId) => byId.get(foreignId) ?? 'unexecuted'), detail, ids);
    const clockGroup = (kind, size) =>
      Array.from({ length: size }, (_value, index) => `coach.${kind}.persisted-clock.${index + 1}`);
    persistedResult.sections.push(section('persisted-entry-points', 'Measured entry-point requirements', [
      group('coach.review.service-rules', 'Nest and PostgreSQL enforce exact coaching review authorization, generations, races and idempotency.', [
        'coach.reviews.self-review', 'coach.reviews.stale-revision', 'coach.reviews.stale-evidence',
        'coach.reviews.racing-decisions', 'coach.reviews.replay-receipt', 'coach.reviews.same-key-different-content',
      ]),
      group('coach.scope.partial-source', 'Built Nest and Remix withhold the missing denominator and protect the two inaccessible sources.', [
        'coach.topics.unindexed-hides-ranking', 'coach.topics.reconciled', 'coach.scope.reader-counts',
        'coach.scope.overview-no-forbidden', 'coach.scope.forbidden-case-detail', 'coach.scope.proposal-shell',
        'coach.scope.loader', 'coach.scope.rendered', 'coach.scope.provisional-ungranted',
      ]),
      group('coach.shadow.worker-entry-point', 'The persisted claimant checks historical authority and outstanding delivery proof across all case runs, publishes one unit and retracts it at intake.',
        [...clockGroup('shadow', 30), ...clockGroup('fresh', 24)]),
      group('coach.retention.sweep', 'Independent rolling proof and audit clocks, deletion, stale publication and fresh scan preserve the removal of evidence.',
        [...clockGroup('retention', 15), 'coach.retention.persisted-deletion']),
    ]));
  }
  const calculated = mergeMeasuredChecks(sections, persistedResult.sections);
  sections.push(...calculated);

  const executed = new Set([...host.sections.map((entry) => entry.id), ...(persisted.ran ? [PERSISTED_SECTION] : [])]);
  sections[0].checks.push(
    check(
      'coach.run.sections',
      { allRequestedExecuted: true, requested: options.sections },
      {
        allRequestedExecuted: options.sections.every((id) => executed.has(id)),
        requested: options.sections,
      },
      'Every section this run was asked for produced a result, so a partial run names exactly what it covered.',
      options.sections,
    ),
  );

  // -- after the pass ----------------------------------------------------------------------
  const ledgerAfter = ledger === null ? null : simulatorDigest(ledger.file);
  if (client !== null && countsBefore !== null) {
    // The final reading is taken after every analytics pass, so the comparison around the
    // analytics-only stage is a real observation rather than the earlier reading echoed back.
    countsAfter = await businessCounts(client, schemaFor(run));
    sections.push(
      await databaseSection({
        url,
        urlProblem,
        run,
        countsBefore,
        countsFixtures: persistedResult.countsAfterFixtures,
        countsAfter,
        tables,
        migration,
        persisted,
      }),
    );
  } else {
    sections.push(
      await databaseSection({
        url,
        urlProblem,
        run,
        countsBefore: null,
        countsFixtures: null,
        countsAfter: null,
        tables,
        migration,
        persisted,
      }),
    );
  }
  sections.push(simulatorSection({ before: ledger, after: ledgerAfter, provided: ledger !== null, pilotRan }));

  const report = {
    generatedAt: now.toISOString(),
    environment: {
      node: process.versions.node,
      repository: ROOT,
      calibrationDir: calibration === null ? null : calibration,
      database: url === null ? null : schemaFor(run),
      sections: options.sections,
      simulatorLedger: ledger === null ? null : ledger.file,
    },
    totals: totals(sections),
    sections,
  };
  const jsonPath = join(outDir, 'coach-report.json');
  const markdownPath = join(outDir, 'coach-report.md');
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 1)}\n`);
  writeFileSync(markdownPath, markdown(report));

  if (options.quiet) {
    const counts = totals(sections);
    for (const entry of sections) {
      for (const row of entry.checks) {
        if (row.status === 'pass') continue;
        console.log(`${row.status.toUpperCase()} ${row.id}: ${row.detail}`);
      }
    }
    console.log('');
    console.log(`${counts.pass} of ${counts.checks} checks passed; ${counts.fail} failed; ${counts.pending} pending.`);
    console.log(`report: ${jsonPath}`);
    console.log(`markdown: ${markdownPath}`);
  } else {
    printSummary(sections, jsonPath);
    console.log(`markdown: ${markdownPath}`);
  }

  process.exitCode = exitCode(sections);
  await releaseDatabase();
}

main().catch(async (error) => {
  // A crash in the runner itself is reported as one, and the report files it managed to write
  // stay as they are: nothing is deleted because a later step failed.
  console.error(`coach rehearsal failed: ${error instanceof Error ? error.message : String(error)}`);
  await releaseDatabase();
  process.exitCode = 1;
});
