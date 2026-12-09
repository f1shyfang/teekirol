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
import { businessCounts, analyticsTableReport, migrate, prismaClient, schemaFor, schemaUrl } from './lib/db.mjs';
import { simulatorDigest } from './lib/simulator.mjs';
import { check, exitCode, markdown, pending, printSummary, section, totals } from './lib/report.mjs';
import { start, stop } from '../team/lib/harness.mjs';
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

async function databaseSection({ url, urlProblem, run, countsBefore, countsAfter, tables, migration }) {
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
      { applied: true, analyticsTables: 30 },
      { applied: migration.ok, analyticsTables: tables.present },
      'The committed migrations apply to a schema of this run’s own, and the analytics tables arrive with them.',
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
      'coach.db.zero-writes',
      { before: countsBefore, after: countsAfter },
      { before: countsBefore, after: countsBefore },
      'Business rows are identical before and after the analytics pass; analytics altered no case, message, operation, delivery or publication.',
      [`${schemaFor(run)}:${JSON.stringify(countsBefore)}`],
    ),
  );
  return section('database', 'Disposable PostgreSQL and migration', checks, {
    configured: true,
    schema: schemaFor(run),
    tables,
    counts: countsBefore,
  });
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
  let migration = { ok: false, log: urlProblem ?? 'not attempted' };
  let tables = { expected: 0, present: 0, missing: [] };
  if (url !== null) {
    const scoped = schemaUrl(url, run);
    migration = await migrate(scoped, 'coach-prisma-migrate');
    try {
      client = prismaClient(scoped);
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
  const host = await runHost(options.sections, calibration, requestPath);
  sections.push(...host.sections);
  sections[0].checks.push(
    check(
      'coach.run.sections',
      { allRequestedExecuted: true, requested: options.sections },
      {
        allRequestedExecuted: options.sections.every((id) => host.sections.some((entry) => entry.id === id)),
        requested: options.sections,
      },
      'Every section this run was asked for produced a result, so a partial run names exactly what it covered.',
      options.sections,
    ),
  );

  // -- after the pass ----------------------------------------------------------------------
  const ledgerAfter = ledger === null ? null : simulatorDigest(ledger.file);
  if (client !== null && countsBefore !== null) {
    const countsAfter = await businessCounts(client, schemaFor(run));
    sections.push(
      await databaseSection({ url, urlProblem, run, countsBefore, countsAfter, tables, migration }),
    );
    if (process.env.COACH_DROP_SCHEMA === '1') {
      await client.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schemaFor(run)}" CASCADE`);
    }
    await client.$disconnect();
  } else {
    sections.push(await databaseSection({ url, urlProblem, run, countsBefore: null, countsAfter: null, tables, migration }));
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
}

main().catch(async (error) => {
  console.error(`coach rehearsal failed: ${error instanceof Error ? error.message : String(error)}`);
  await stop(null);
  process.exitCode = 1;
});
