#!/usr/bin/env node
/**
 * Reproducible local acceptance entry point.
 *
 *   node tests/acceptance/run.mjs              run the specification suite,
 *                                              print the suite result and gate table
 *   node tests/acceptance/run.mjs --markdown   same, then print RESULTS.md to stdout
 *   node tests/acceptance/run.mjs --quiet      run the suite, print only the summary
 *   node tests/acceptance/run.mjs --markdown --generated-at 2026-01-01T00:00:00.000Z
 *                                              pin the timestamp so a regeneration
 *                                              diff shows only real changes
 *
 * No dependencies, no database, no credentials, no network. The suite covers
 * measurement and counting rules on synthetic data; it cannot and does not
 * verify a launch gate.
 */

import { spawnSync } from 'node:child_process';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { SCENARIOS } from './lib/scenarios.mjs';
import { renderResultsMarkdown, rollupGates } from './lib/report.mjs';

const USAGE = `usage: node tests/acceptance/run.mjs [--markdown] [--quiet] [--generated-at <iso>]`;

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..', '..');

let wantsMarkdown = false;
let quiet = false;
/** @type {string | undefined} */
let generatedAt;

const argv = process.argv.slice(2);
for (let index = 0; index < argv.length; index += 1) {
  const arg = argv[index];
  if (arg === '--markdown') {
    wantsMarkdown = true;
  } else if (arg === '--quiet') {
    quiet = true;
  } else if (arg === '--generated-at') {
    generatedAt = argv[index + 1];
    index += 1;
    if (generatedAt === undefined || Number.isNaN(Date.parse(generatedAt))) {
      process.stderr.write(`--generated-at needs an ISO 8601 timestamp\n${USAGE}\n`);
      process.exit(2);
    }
  } else if (arg === '--help' || arg === '-h') {
    process.stdout.write(`${USAGE}\n`);
    process.exit(0);
  } else {
    process.stderr.write(`unknown argument "${arg}"\n${USAGE}\n`);
    process.exit(2);
  }
}

// Node 22 resolves an `--test` path as a module, so a bare directory becomes a
// failing pseudo-test. Pass an absolute glob instead: spawnSync takes an argv
// array, so the pattern reaches Node unquoted and Node expands it.
const suiteGlob = resolve(here, '**', '*.test.mjs');

const suite = spawnSync(process.execPath, ['--test', '--test-reporter=spec', suiteGlob], {
  cwd: repoRoot,
  encoding: 'utf8',
  timeout: 120_000,
});

const output = `${suite.stdout ?? ''}${suite.stderr ?? ''}`;
const total = Number((output.match(/^ℹ tests (\d+)$/m) ?? [])[1] ?? 0);
const passed = Number((output.match(/^ℹ pass (\d+)$/m) ?? [])[1] ?? 0);
const failed = Number((output.match(/^ℹ fail (\d+)$/m) ?? [])[1] ?? 0);
const exitCode = suite.status ?? 1;
const suiteOk = exitCode === 0 && failed === 0 && total > 0 && passed === total;

const branchResult = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
  cwd: repoRoot,
  encoding: 'utf8',
});
const branch = branchResult.status === 0 ? branchResult.stdout.trim() : 'unknown';

const at = generatedAt ?? new Date().toISOString();
const commands = [
  'node tests/acceptance/run.mjs',
  'node --test tests/acceptance',
  'node tests/acceptance/run.mjs --markdown > tests/acceptance/RESULTS.md',
  `node tests/acceptance/run.mjs --markdown --generated-at ${at} | diff - tests/acceptance/RESULTS.md`,
];

const markdown = renderResultsMarkdown({
  suite: { passed, failed, total, commands, exitCode },
  environment: { node: process.version, branch, generatedAt: at },
});

if (total === 0) {
  process.stderr.write(
    'no tests were discovered under tests/acceptance; refusing to report a green suite\n',
  );
}

if (wantsMarkdown) {
  process.stderr.write(output);
  process.stdout.write(markdown);
  process.exit(suiteOk ? 0 : 1);
}

if (!quiet) process.stdout.write(`${output}\n`);

const rollup = rollupGates();
const automated = SCENARIOS.filter((scenario) => scenario.automated).length;
const pending = SCENARIOS.length - automated;
const relDir = relative(repoRoot, here);

process.stdout.write(
  [
    `Local specification suite: ${passed} passing, ${failed} failing, ${total} discovered (exit ${exitCode}).`,
    `Scenarios: ${SCENARIOS.length} (${automated} executable locally, ${pending} pending external evidence).`,
    '',
    '| Gate | Scenarios | Automated locally | Status |',
    '| --- | --- | --- | --- |',
    ...rollup.map(
      (gate) => `| ${gate.id} ${gate.title} | ${gate.scenarioCount} | ${gate.automatedCount} | ${gate.status} |`,
    ),
    '',
    `Gate status cannot change from this suite: it needs provider, sandbox, and end-to-end evidence.`,
    `Full results table: node ${relDir}/run.mjs --markdown > ${relDir}/RESULTS.md`,
  ].join('\n') + '\n',
);

process.exit(suiteOk ? 0 : 1);
