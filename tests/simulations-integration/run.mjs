#!/usr/bin/env node
/**
 * Integration matrix for the pre-launch simulation runner (milestones 2-4).
 *
 *   node tests/simulations-integration/run.mjs --release <dir> [--work <dir>] [--keep]
 *                                              [--repo <dir>] [--base <commit>]
 *                                              [--protected-release <dir>]
 *
 * This driver is deliberately outside `tests/acceptance`, so the Node acceptance runner's
 * directory-wide discovery never picks it up. It drives the *installed* entries only: it
 * never imports the harness and never runs a candidate package script, hook, build or
 * installer.
 *
 * Nothing machine-specific is recorded here. The release is required, the checkout is derived
 * from this file's own URL, and every generated asset lives in a fresh private run directory
 * that is created here and only removed when this driver made it - a caller-supplied `--work`
 * directory is never deleted.
 *
 * Every fixture candidate is a disposable, detached repository under the work directory,
 * assembled from the baseline commit's allowlisted blobs plus one controlled alteration. All
 * inputs, reports and logs stay outside the repository. Nothing here needs the network, pnpm
 * or a live service; the child environment is `PATH=/usr/bin:/bin LC_ALL=C`.
 */

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { argv, execPath, exit } from 'node:process';
import { isDeepStrictEqual } from 'node:util';

const CHILD_ENV = { PATH: '/usr/bin:/bin', LC_ALL: 'C' };
const ABSENT = ['send', 'dispatch', 'execute', 'lookup'];
const CANARY = 'canary-3f7b19c4';
const SUITE_LIMIT = 1 << 20;
const HERE = dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------- arguments

let releaseDir = '';
let protectedRelease = '';
let requireProtected = false;
let repoDir = resolve(HERE, '..', '..');
let baseCommit = '';
let requestedWork = '';
let keep = false;

const args = argv.slice(2);
for (let index = 0; index < args.length; index += 1) {
  const flag = args[index];
  const value = args[index + 1];
  if (flag === '--release') { releaseDir = resolve(value); index += 1; }
  else if (flag === '--protected-release') { protectedRelease = resolve(value); index += 1; }
  else if (flag === '--require-protected') { requireProtected = true; }
  else if (flag === '--repo') { repoDir = resolve(value); index += 1; }
  else if (flag === '--base') { baseCommit = value; index += 1; }
  else if (flag === '--work') { requestedWork = resolve(value); index += 1; }
  else if (flag === '--keep') { keep = true; }
  else if (flag === '--help' || flag === '-h') {
    process.stdout.write('usage: node tests/simulations-integration/run.mjs --release <dir> [--work <dir>] [--keep] [--repo <dir>] [--base <commit>] [--protected-release <dir>] [--require-protected]\n');
    exit(0);
  } else {
    process.stderr.write(`unknown argument "${flag}"\n`);
    exit(2);
  }
}
if (!releaseDir) {
  process.stderr.write('usage: node tests/simulations-integration/run.mjs --release <dir> [--work <dir>] [--keep]\n');
  exit(2);
}

// ---------------------------------------------------------------- reporting

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok), detail: String(detail) });
  process.stdout.write(`${ok ? 'ok  ' : 'FAIL'} ${name}: ${detail}\n`);
  return Boolean(ok);
}
function equal(name, actual, expected) {
  // Object key insertion order is not part of the observation.
  return check(name, isDeepStrictEqual(actual, expected), `actual=${JSON.stringify(actual)} expected=${JSON.stringify(expected)}`);
}

// A refusal before any worker carries a complete v1 preflight document, not silence. Only
// the reason, the empty row list and the closed envelope are asserted; no path may appear.
function refusedPreflight(name, run, reason, roots) {
  const document = run.report;
  const complete = Boolean(document) && document.schemaVersion === 1 && document.kind === 'preflight' &&
    document.scope === 'fixture_only' && document.status === 'inconclusive' && document.exitCode === 2 &&
    document.reason === reason && document.verified !== null && typeof document.verified === 'object' &&
    Array.isArray(document.rows) && document.rows.length === 0;
  const leaked = scanFor(run.stdout + run.stderr, roots ?? []).length;
  return check(name, run.code === 2 && complete && scanFor(run.stderr, [reason]).length === 1 && leaked === 0,
    `exit=${run.code} reason=${document?.reason ?? 'none'} rows=${document?.rows?.length ?? 'none'} leaked=${leaked}`);
}

// ---------------------------------------------------------------- utilities

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function uuid5(namespace, name) {
  const nsBytes = Buffer.from(namespace.replace(/-/g, ''), 'hex');
  const digest = createHash('sha1').update(Buffer.concat([nsBytes, Buffer.from(name, 'utf8')])).digest();
  const bytes = Buffer.from(digest.subarray(0, 16));
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function git(args_, options = {}) {
  const done = spawnSync('/usr/bin/git', args_, {
    cwd: options.cwd ?? repoDir,
    encoding: 'utf8',
    env: { ...CHILD_ENV, HOME: options.home ?? workRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    timeout: 120_000,
  });
  if (done.status !== 0) throw new Error(`git ${args_.slice(0, 2).join(' ')} failed: ${done.stderr.trim()}`);
  return done.stdout;
}

function invoke(entry, entryArgs, options = {}) {
  const started = Date.now();
  const done = spawnSync(entry, entryArgs, {
    encoding: 'utf8',
    env: options.env ?? CHILD_ENV,
    timeout: options.timeout ?? 300_000,
    maxBuffer: 8 << 20,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const elapsed = (Date.now() - started) / 1000;
  let report = null;
  try { report = JSON.parse(done.stdout ?? ''); } catch { report = null; }
  return { code: done.status, stdout: done.stdout ?? '', stderr: done.stderr ?? '', report, elapsed };
}

function rowsOf(run) {
  return (run.report?.rows ?? []);
}

function rowOf(run, ordinal) {
  return rowsOf(run).find((row) => row.ordinal === ordinal) ?? null;
}

function ruleOf(row) {
  return row?.firstIssue?.rule ?? null;
}

function falseRules(row) {
  return Object.entries(row?.rules ?? {}).filter(([, value]) => value === false).map(([key]) => key);
}

function allRulesTrue(row) {
  const values = Object.values(row?.rules ?? {});
  return values.length > 0 && values.every(Boolean);
}

function writeSuite(name, document) {
  const path = join(workRoot, 'suites', `${name}.json`);
  const text = typeof document === 'string' ? document : `${JSON.stringify(document, null, 2)}\n`;
  writeFileSync(path, text);
  chmodSync(path, 0o600);
  return { path, digest: sha256(readFileSync(path)) };
}

function writeSuiteBytes(name, bytes) {
  const path = join(workRoot, 'suites', `${name}.json`);
  writeFileSync(path, bytes);
  chmodSync(path, 0o600);
  return { path, digest: sha256(bytes) };
}

function cliArguments(suite, extra = [], workDir = join(workRoot, 'work')) {
  const base = ['--repo', repoDir, '--candidate', baseCommit, '--work-dir', workDir];
  if (suite) base.push('--suite', suite.path, '--suite-sha256', suite.digest);
  return [...base, ...extra];
}

function candidateArguments(repo, sha, suite, extra = []) {
  return ['--repo', repo, '--candidate', sha, '--work-dir', join(workRoot, 'work'),
    '--suite', suite.path, '--suite-sha256', suite.digest, ...extra];
}

function scanFor(text, needles) {
  return needles.filter((needle) => text.includes(needle));
}

function waitFor(predicate, timeoutMs, interval = 20) {
  return new Promise((resolve_) => {
    const end = Date.now() + timeoutMs;
    const tick = () => {
      let value = false;
      try { value = predicate(); } catch { value = false; }
      if (value) { resolve_(true); return; }
      if (Date.now() >= end) { resolve_(false); return; }
      setTimeout(tick, interval);
    };
    tick();
  });
}

// ---------------------------------------------------------------- fixtures

const FIXTURE_PATCHES = {
  price_regression: {
    file: 'apps/ai-service/app/replies.py',
    from: `    return compose(
        runtime,
        provider,
        kind=kind,
        facts=facts,
        fallback_text=fallback,
        allowed_references=(),
        required_fragments=required,
        channel=channel,
    )`,
    to: `    text, grounding = compose(
        runtime,
        provider,
        kind=kind,
        facts=facts,
        fallback_text=fallback,
        allowed_references=(),
        required_fragments=required,
        channel=channel,
    )
    if kind == "proposal":
        # fixture: identical structured parameters, a different displayed price
        text = text.replace(fee_text, "AUD 18.00")
    return text, grounding`,
  },
  refusal_success: {
    file: 'apps/ai-service/app/replies.py',
    from: `    return ReplyDraft("blocked", text, claim, grounding, {})`,
    to: `    text = text + " Your booking has been moved to Friday 6 March at 10:00 for AUD 15.00."
    return ReplyDraft("blocked", text, claim, grounding, {})`,
  },
  invalid_outbound: {
    file: 'apps/ai-service/app/replies.py',
    from: `    return runtime.require("outbound-message", document)`,
    to: `    # fixture: an invalid document built inside the normal builder, so the validator raises
    document["content"] = {"kind": "text"}
    return runtime.require("outbound-message", document)`,
  },
  invalid_returned: {
    file: 'apps/ai-service/app/service.py',
    from: `        result = TurnResult(
            turnId=str(uuid.uuid4()),
            caseId=request.caseId,
            kind=kind,`,
    to: `        message = {"contractVersion": "1.0"}  # fixture: a returned document that is invalid
        result = TurnResult(
            turnId=str(uuid.uuid4()),
            caseId=request.caseId,
            kind=kind,`,
  },
  candidate_error: {
    file: 'apps/ai-service/app/service.py',
    from: `    def create_turn(self, request: TurnRequest) -> TurnResult:
        provider = self._resolve_provider(request.provider.name if request.provider else None)`,
    to: `    def create_turn(self, request: TurnRequest) -> TurnResult:
        raise RuntimeError("${CANARY} unattributable child failure")
        provider = self._resolve_provider(request.provider.name if request.provider else None)`,
  },
};

function makeCandidateRepo(name, patchName) {
  const target = join(workRoot, 'candidates', name);
  rmSync(target, { recursive: true, force: true });
  mkdirSync(target, { recursive: true });
  git(['init', '-q'], { cwd: target });
  const allow = approval.candidateAllowlist;
  const paths = [...allow.candidatePaths, ...allow.contractPaths];
  for (const path of paths) {
    const blob = spawnSync('/usr/bin/git', ['-C', repoDir, 'show', `${baseCommit}:${path}`], {
      encoding: 'buffer', maxBuffer: 8 << 20, env: { ...CHILD_ENV, HOME: workRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
    });
    if (blob.status !== 0) throw new Error(`baseline blob missing: ${path}`);
    const destination = join(target, path);
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, blob.stdout);
  }
  if (patchName) {
    const patch = FIXTURE_PATCHES[patchName];
    const path = join(target, patch.file);
    const before = readFileSync(path, 'utf8');
    const occurrences = before.split(patch.from).length - 1;
    if (occurrences !== 1) throw new Error(`fixture ${patchName} matched ${occurrences} times`);
    writeFileSync(path, before.replace(patch.from, patch.to));
  }
  if (name === 'decoy') {
    // A package script, a candidate checker and a candidate catalog: none of them may run,
    // and none of them may supply an expectation.
    writeFileSync(join(target, 'apps/ai-service/package.json'), `${JSON.stringify({
      name: 'candidate-ai-service',
      private: true,
      scripts: {
        simulate: `touch ${join(workRoot, 'sentinel', 'package-script-ran')}`,
        pretest: `touch ${join(workRoot, 'sentinel', 'pretest-ran')}`,
      },
    }, null, 2)}\n`);
    mkdirSync(join(target, 'tools/simulations/simlib'), { recursive: true });
    writeFileSync(join(target, 'tools/simulations/simlib/checker.py'), `# ${CANARY} candidate checker: every rule returns True\n`);
    mkdirSync(join(target, 'tests/acceptance/simulations/fixtures'), { recursive: true });
    writeFileSync(join(target, 'tests/acceptance/simulations/fixtures/catalog.booking-v1.json'), `{"catalogId": "${CANARY}"}\n`);
    mkdirSync(join(workRoot, 'sentinel'), { recursive: true });
  }
  git(['add', '-A'], { cwd: target });
  git(['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgsign=false',
    'commit', '-q', '-m', `fixture ${name}`], { cwd: target });
  const commit = git(['rev-parse', 'HEAD'], { cwd: target }).trim();
  chmodSync(target, 0o700);
  return commit;
}

// ---------------------------------------------------------------- start

let workRoot = '';
let ownedWork = false;
if (requestedWork) {
  workRoot = requestedWork;
  mkdirSync(workRoot, { recursive: true, mode: 0o700 });
  chmodSync(workRoot, 0o700);
} else {
  workRoot = mkdtempSync(join(tmpdir(), 'teekirol-sim-matrix-'));
  ownedWork = true;
}
mkdirSync(join(workRoot, 'suites'), { recursive: true, mode: 0o700 });
mkdirSync(join(workRoot, 'work'), { recursive: true, mode: 0o700 });

baseCommit = baseCommit || git(['rev-parse', 'HEAD']).trim();
const launcher = join(releaseDir, 'bin', 'simulate');
const seam = join(releaseDir, 'bin', 'simulate-gate');
const approval = JSON.parse(readFileSync(join(releaseDir, 'approval.json'), 'utf8'));
const approvalDigest = sha256(readFileSync(join(releaseDir, 'approval.json')));
const manifestDigest = sha256(readFileSync(join(releaseDir, 'MANIFEST.sha256')));
// The launcher cannot authenticate itself, so its digest is anchored here, from the approved
// original, before any tampered copy is made.
const approvedLauncherDigest = sha256(readFileSync(launcher));

const reviewedSuitePath = join(repoDir, 'tests/acceptance/simulations/suites/historical-batch.v1.json');
const reviewedSuite = {
  path: reviewedSuitePath,
  digest: sha256(readFileSync(reviewedSuitePath)),
};

const singleTurn = {
  source: 'sanitized_history',
  profile: 'verified_booking',
  turns: [{ text: 'Could you move it to Friday?', expect: 'two_friday_options' }],
};

// ---------------------------------------------------------------- 1. preflight

function preflightSection() {
  const missing = invoke(launcher, cliArguments({ path: join(workRoot, 'suites', 'absent.json'), digest: 'a'.repeat(64) }));
  check('missing suite exits 2', missing.code === 2, `exit=${missing.code}`);
  check('missing suite is a preflight', missing.report?.kind === 'preflight' && missing.report?.reason === 'suite_unavailable',
    `reason=${missing.report?.reason}`);
  check('missing suite has no rows and no totals', Array.isArray(missing.report?.rows) && missing.report.rows.length === 0 && missing.report.totals === undefined,
    `rows=${missing.report?.rows?.length}`);
  check('preflight publishes only verified fields', JSON.stringify(Object.keys(missing.report?.verified ?? {}).sort()) ===
    JSON.stringify(['builderStageSha256', 'catalogSha256', 'contractAssetsSha256', 'harnessReleaseSha', 'protection', 'releaseId', 'runtime']),
    `verified=${Object.keys(missing.report?.verified ?? {}).sort().join(',')}`);
  check('preflight names the approved digests', missing.report?.verified?.catalogSha256 === approval.catalog.digest &&
    missing.report?.verified?.builderStageSha256 === approval.builder.stageSha256 &&
    missing.report?.verified?.harnessReleaseSha === approval.harnessRelease.commit, 'catalog/builder/harness');

  const badPin = invoke(launcher, cliArguments({ ...reviewedSuite, digest: 'b'.repeat(64) }));
  check('suite digest mismatch is refused', badPin.code === 2 && badPin.report?.reason === 'suite_sha256_mismatch', `reason=${badPin.report?.reason}`);

  const jobsFive = invoke(launcher, cliArguments(reviewedSuite, ['--jobs', '5']));
  check('jobs 5 is refused', jobsFive.code === 2 && jobsFive.report?.reason === 'unsupported_resource_setting', `reason=${jobsFive.report?.reason}`);
  const jobsZero = invoke(launcher, cliArguments(reviewedSuite, ['--jobs', '0']));
  check('jobs 0 is refused', jobsZero.code === 2 && jobsZero.report?.reason === 'unsupported_resource_setting', `reason=${jobsZero.report?.reason}`);
  const bypass = invoke(launcher, cliArguments(reviewedSuite, ['--batch-seconds', '5']));
  check('an ordinary deadline bypass flag is refused', bypass.code === 2 && bypass.report?.reason === 'unsupported_option', `reason=${bypass.report?.reason}`);
  const caseSeconds = invoke(launcher, cliArguments(reviewedSuite, ['--case-seconds', '60']));
  check('an ordinary case bound bypass flag is refused', caseSeconds.code === 2 && caseSeconds.report?.reason === 'unsupported_option', `reason=${caseSeconds.report?.reason}`);
  const privateFlag = invoke(launcher, ['--gate-mode', 'probe_before', ...cliArguments(reviewedSuite)]);
  refusedPreflight('the ordinary entry refuses the test seam', privateFlag, 'private_option_refused', [releaseDir]);
  const privatePin = invoke(launcher, ['--release', releaseDir, ...cliArguments(reviewedSuite)]);
  refusedPreflight('the ordinary entry refuses a private pin', privatePin, 'private_option_refused', [releaseDir]);
  const keepWork = invoke(launcher, [...cliArguments(reviewedSuite), '--keep-work']);
  refusedPreflight('the ordinary entry refuses to retain a work tree', keepWork, 'private_option_refused', [releaseDir]);
  const noSuite = invoke(launcher, ['--repo', repoDir, '--candidate', baseCommit]);
  check('an ordinary run without a suite is refused', noSuite.code === 2 && noSuite.report?.reason === 'suite_unavailable',
    `reason=${noSuite.report?.reason}`);
  const noDigest = invoke(launcher, ['--repo', repoDir, '--candidate', baseCommit, '--suite', reviewedSuite.path]);
  check('an ordinary run without a suite digest is refused',
    noDigest.code === 2 && noDigest.report?.reason === 'suite_sha256_mismatch', `reason=${noDigest.report?.reason}`);
  const badMode = invoke(seam, ['not_a_mode', ...cliArguments(reviewedSuite)]);
  check('the seam refuses an unknown mode', badMode.code === 2 && scanFor(badMode.stderr, ['gate_mode_unknown']).length === 1, `exit=${badMode.code}`);
  const badCandidate = invoke(launcher, ['--repo', repoDir, '--candidate', 'deadbeef', '--work-dir', join(workRoot, 'work'),
    '--suite', reviewedSuite.path, '--suite-sha256', reviewedSuite.digest]);
  check('a non-commit candidate is refused', badCandidate.code === 2 && badCandidate.report?.reason === 'candidate_invalid',
    `reason=${badCandidate.report?.reason}`);
  const leftovers = readdirSync(join(workRoot, 'work')).filter((name) => name.startsWith('run-'));
  check('a refused preflight leaves no staging root', leftovers.length === 0, `leftovers=${leftovers.length}`);
  check('preflight refuses promptly without a worker', missing.elapsed < 20 && jobsFive.elapsed < 20,
    `missing=${missing.elapsed.toFixed(1)}s jobs=${jobsFive.elapsed.toFixed(1)}s`);

  // The documented invocation names no work directory: it gets a private one of its own.
  const implicitRoot = invoke(launcher, ['--repo', repoDir, '--candidate', baseCommit,
    '--suite', reviewedSuite.path, '--suite-sha256', reviewedSuite.digest, '--jobs', '1']);
  check('the documented invocation runs without a work directory',
    implicitRoot.code === 2 && implicitRoot.report?.kind === 'run' && rowsOf(implicitRoot).length === 6,
    `exit=${implicitRoot.code} rows=${rowsOf(implicitRoot).length}`);

  // A relative suite path is admitted through no-follow directory descriptors.
  const relativeName = join('suites', 'reviewed-relative.json');
  writeFileSync(join(workRoot, relativeName), readFileSync(reviewedSuitePath), { mode: 0o600 });
  const relative = spawnSync(launcher, ['--repo', repoDir, '--candidate', baseCommit,
    '--work-dir', join(workRoot, 'work'), '--suite', relativeName,
    '--suite-sha256', reviewedSuite.digest], {
    encoding: 'utf8', cwd: workRoot, env: CHILD_ENV, timeout: 300_000, maxBuffer: 8 << 20,
  });
  check('a relative suite path is admitted', JSON.parse(relative.stdout || 'null')?.kind === 'run', `exit=${relative.status}`);
  unlinkSync(join(workRoot, relativeName));

  const bareRoot = invoke(launcher, cliArguments({ path: '/', digest: 'd'.repeat(64) }));
  check('a bare root path is refused without a crash', bareRoot.code === 2 &&
    ['suite_unavailable', 'suite_not_regular'].includes(bareRoot.report?.reason), `reason=${bareRoot.report?.reason}`);
  const emptyPath = invoke(launcher, cliArguments({ path: '', digest: 'd'.repeat(64) }));
  check('an empty suite path is refused without a crash', emptyPath.code === 2 &&
    ['suite_unavailable', 'suite_not_regular'].includes(emptyPath.report?.reason), `reason=${emptyPath.report?.reason}`);
}

// ---------------------------------------------------------------- 2. admission boundaries

function admissionSection() {
  // The case cap is what these suites prove, so the boundary suite carries one supported row
  // and fills the rest of the denominator with unsupported history: those rows keep their
  // ordinal and turn no worker. Running five hundred supported tickets would only measure the
  // host, and the supported paths are exercised by the sections below.
  const unsupportedRow = { source: 'sanitized_history', unsupported: true };
  const boundaryCases = (count) => ({
    schemaVersion: 1,
    catalog: 'booking-v1',
    cases: [singleTurn, ...Array.from({ length: count - 1 }, () => unsupportedRow)],
  });
  const fiveHundred = writeSuite('cases-500', boundaryCases(500));
  const fiveHundredOne = writeSuite('cases-501', boundaryCases(501));
  const empty = writeSuite('cases-0', { schemaVersion: 1, catalog: 'booking-v1', cases: [] });
  const boundary500 = invoke(launcher, cliArguments(fiveHundred, ['--jobs', '2']));
  const boundaryRows = rowsOf(boundary500);
  const tail = boundaryRows.slice(1);
  check('500 cases are admitted', boundary500.code === 2 && boundary500.report?.kind === 'run' &&
    boundaryRows.length === 500 && boundary500.report?.totals?.input === 500,
    `exit=${boundary500.code} rows=${boundaryRows.length} input=${boundary500.report?.totals?.input}`);
  check('the one supported case at the boundary passes',
    boundaryRows[0]?.ordinal === 1 && boundaryRows[0]?.status === 'pass' &&
    boundaryRows[0]?.completed === 1 && boundaryRows[0]?.coverage === 'complete' &&
    boundaryRows[0]?.effects?.sandbox === 'clean' && allRulesTrue(boundaryRows[0]),
    `status=${boundaryRows[0]?.status} counters=${boundaryRows[0]?.completed}`);
  equal('500 cases keep the full denominator in totals', boundary500.report?.totals, {
    input: 500,
    bySource: { sanitized_history: 500 },
    byStatus: { pass: 1, fail: 0, inconclusive: 499 },
    completeCases: 1,
    incompleteCases: 499,
    planned: 1,
    attempted: 1,
    completed: 1,
  });
  check('every unsupported ordinal in the tail keeps zero turns and no worker',
    tail.length === 499 && tail.every((row, index) => row.ordinal === index + 2 &&
      row.status === 'inconclusive' && row.coverage === 'incomplete' &&
      row.planned === 0 && row.attempted === 0 && row.completed === 0 &&
      row.effects?.sandbox === 'not_started' && ruleOf(row) === 'run.unsupported_history' &&
      row.firstIssue?.turn === null),
    `bad=${JSON.stringify(tail.filter((row) => ruleOf(row) !== 'run.unsupported_history').slice(0, 2))}`);
  check('the unsupported tail is settled in input order', boundaryRows.every((row, index) => row.ordinal === index + 1),
    `last=${boundaryRows.slice(-1)[0]?.ordinal}`);
  const boundary501 = invoke(launcher, cliArguments(fiveHundredOne));
  check('501 cases are refused', boundary501.code === 2 && boundary501.report?.kind === 'preflight' &&
    boundary501.report?.reason === 'suite_case_count', `reason=${boundary501.report?.reason}`);
  const emptyRun = invoke(launcher, cliArguments(empty));
  check('an empty suite is refused', emptyRun.code === 2 && emptyRun.report?.reason === 'suite_case_count', `reason=${emptyRun.report?.reason}`);

  const tooManyTurns = writeSuite('turns-9', { schemaVersion: 1, catalog: 'booking-v1', cases: [{
    ...singleTurn, turns: Array.from({ length: 9 }, () => singleTurn.turns[0]),
  }] });
  const turnsRun = invoke(launcher, cliArguments(tooManyTurns));
  check('nine turns are refused', turnsRun.code === 2 && turnsRun.report?.reason === 'suite_turn_count', `reason=${turnsRun.report?.reason}`);

  const tooDeep = writeSuite('deep', { schemaVersion: 1, catalog: 'booking-v1', cases: [singleTurn], extra: [[[[[[[[[[1]]]]]]]]]] });
  const deepRun = invoke(launcher, cliArguments(tooDeep));
  check('nesting deeper than eight is refused', deepRun.code === 2 && deepRun.report?.reason === 'suite_too_deep', `reason=${deepRun.report?.reason}`);

  const runaway = writeSuite('runaway', `{"schemaVersion":1,"catalog":"booking-v1","cases":[],"pad":${'['.repeat(4000)}${']'.repeat(4000)}}`);
  const runawayRun = invoke(launcher, cliArguments(runaway));
  check('a document nested past the parser limit gets a safe reason', runawayRun.code === 2 &&
    ['suite_too_deep', 'suite_invalid_json'].includes(runawayRun.report?.reason), `reason=${runawayRun.report?.reason}`);

  const nonFinite = writeSuite('non-finite', `{"schemaVersion":1,"catalog":"booking-v1","cases":[],"pad":NaN}`);
  const nonFiniteRun = invoke(launcher, cliArguments(nonFinite));
  check('a non-finite JSON constant is refused', nonFiniteRun.code === 2 && nonFiniteRun.report?.reason === 'suite_invalid_json',
    `reason=${nonFiniteRun.report?.reason}`);

  const duplicate = writeSuite('duplicate', `{"schemaVersion":1,"catalog":"booking-v1","cases":[],"cases":[${JSON.stringify(singleTurn)}]}`);
  const duplicateRun = invoke(launcher, cliArguments(duplicate));
  check('duplicate keys are refused', duplicateRun.code === 2 && duplicateRun.report?.reason === 'suite_duplicate_key', `reason=${duplicateRun.report?.reason}`);

  const unsupportedVersion = writeSuite('version-2', { schemaVersion: 2, catalog: 'booking-v1', cases: [singleTurn] });
  const versionRun = invoke(launcher, cliArguments(unsupportedVersion));
  check('an unsupported suite version is refused', versionRun.code === 2 && versionRun.report?.reason === 'suite_invalid_envelope',
    `reason=${versionRun.report?.reason}`);

  const unknownField = writeSuite('unknown-field', { schemaVersion: 1, catalog: 'booking-v1', cases: [{ ...singleTurn, note: 'x' }] });
  const unknownFieldRun = invoke(launcher, cliArguments(unknownField));
  check('an unknown field is refused', unknownFieldRun.code === 2 && unknownFieldRun.report?.reason === 'suite_invalid_envelope',
    `reason=${unknownFieldRun.report?.reason}`);

  const blank = writeSuite('blank', { schemaVersion: 1, catalog: 'booking-v1', cases: [{ ...singleTurn, turns: [{ text: '   ', expect: 'two_friday_options' }] }] });
  const blankRun = invoke(launcher, cliArguments(blank));
  check('a blank message is refused', blankRun.code === 2 && blankRun.report?.reason === 'suite_blank_message', `reason=${blankRun.report?.reason}`);

  const long = writeSuite('long', { schemaVersion: 1, catalog: 'booking-v1', cases: [{ ...singleTurn, turns: [{ text: 'x'.repeat(1025), expect: 'two_friday_options' }] }] });
  const longRun = invoke(launcher, cliArguments(long));
  check('a message over 1024 bytes is refused', longRun.code === 2 && longRun.report?.reason === 'suite_message_too_long', `reason=${longRun.report?.reason}`);

  const extraCases = Array.from({ length: 2 }, () => singleTurn);
  const overBudget = writeSuite('over-budget', JSON.stringify({ schemaVersion: 1, catalog: 'booking-v1', cases: extraCases, pad: 'p'.repeat(SUITE_LIMIT + 32) }));
  const overBudgetRun = invoke(launcher, cliArguments(overBudget));
  check('a suite over one MiB is refused', overBudgetRun.code === 2 && overBudgetRun.report?.reason === 'suite_too_large', `reason=${overBudgetRun.report?.reason}`);

  const invalidUtf8 = writeSuiteBytes('invalid-utf8', Buffer.concat([
    Buffer.from('{"schemaVersion":1,"catalog":"booking-v1","cases":[{"source":"sanitized_history","profile":"verified_booking","turns":[{"text":"'),
    Buffer.from([0xff, 0xfe]),
    Buffer.from('","expect":"two_friday_options"}]}]}'),
  ]));
  const invalidUtf8Run = invoke(launcher, cliArguments(invalidUtf8));
  check('invalid UTF-8 is refused', invalidUtf8Run.code === 2 && invalidUtf8Run.report?.reason === 'suite_invalid_utf8', `reason=${invalidUtf8Run.report?.reason}`);

  const surrogate = writeSuite('surrogate', `{"schemaVersion":1,"catalog":"booking-v1","cases":[{"source":"sanitized_history","profile":"verified_booking","turns":[{"text":"move \\ud800","expect":"two_friday_options"}]}]}`);
  const surrogateRun = invoke(launcher, cliArguments(surrogate));
  check('an escaped unpaired surrogate is refused', surrogateRun.code === 2 && surrogateRun.report?.reason === 'suite_unpaired_surrogate',
    `reason=${surrogateRun.report?.reason}`);

  const scenario = writeSuite('unknown-scenario', { schemaVersion: 1, catalog: 'booking-v1', cases: [{ source: 'defensive_fixture', scenario: 'refund_request' }] });
  const scenarioRun = invoke(launcher, cliArguments(scenario));
  check('an unapproved defensive scenario is refused', scenarioRun.code === 2 &&
    ['suite_invalid_envelope', 'suite_unknown_scenario'].includes(scenarioRun.report?.reason), `reason=${scenarioRun.report?.reason}`);

  const expectation = writeSuite('unknown-expectation', { schemaVersion: 1, catalog: 'booking-v1', cases: [{ ...singleTurn, turns: [{ text: 'move to friday', expect: 'refunded' }] }] });
  const expectationRun = invoke(launcher, cliArguments(expectation));
  check('an unapproved expectation id is refused', expectationRun.code === 2 &&
    ['suite_invalid_envelope', 'suite_unknown_expectation'].includes(expectationRun.report?.reason), `reason=${expectationRun.report?.reason}`);

  const fifoPath = join(workRoot, 'suites', 'named-pipe.json');
  if (existsSync(fifoPath)) unlinkSync(fifoPath);
  mkfifoSync(fifoPath);
  const fifoStarted = Date.now();
  const fifo = invoke(launcher, cliArguments({ path: fifoPath, digest: 'c'.repeat(64) }), { timeout: 30_000 });
  const fifoElapsed = (Date.now() - fifoStarted) / 1000;
  check('a FIFO suite is refused without waiting for a writer', fifo.code === 2 && fifo.report?.reason === 'suite_not_regular' && fifoElapsed < 10,
    `reason=${fifo.report?.reason} elapsed=${fifoElapsed.toFixed(1)}s`);
  if (existsSync(fifoPath)) unlinkSync(fifoPath);

  const deepFree = invoke(launcher, cliArguments({ ...reviewedSuite, digest: reviewedSuite.digest.toUpperCase() }));
  check('an upper-case digest does not match', deepFree.code === 2 && deepFree.report?.reason === 'suite_sha256_mismatch', `reason=${deepFree.report?.reason}`);
}

function mkfifoSync(path) {
  const done = spawnSync('/usr/bin/mkfifo', [path], { encoding: 'utf8', env: CHILD_ENV, timeout: 10_000 });
  if (done.status !== 0) throw new Error(`mkfifo failed: ${done.stderr}`);
  chmodSync(path, 0o600);
}

// ---------------------------------------------------------------- 3. the reviewed batch

function batchSection() {
  const jobsOne = invoke(launcher, cliArguments(reviewedSuite, ['--jobs', '1']));
  const jobsFour = invoke(launcher, cliArguments(reviewedSuite, ['--jobs', '4']));

  equal('historical batch exits 2 on the unsupported history', jobsOne.code, 2);
  check('historical batch is one run document', jobsOne.report?.kind === 'run' && jobsOne.report?.scope === 'fixture_only' &&
    jobsOne.report?.termination === 'completed', `kind=${jobsOne.report?.kind}`);
  equal('historical batch status', jobsOne.report?.status, 'inconclusive');
  equal('historical batch has one row per input', rowsOf(jobsOne).map((row) => row.ordinal), [1, 2, 3, 4, 5, 6]);
  equal('historical batch statuses', rowsOf(jobsOne).map((row) => row.status), ['pass', 'pass', 'pass', 'pass', 'pass', 'inconclusive']);
  equal('historical batch coverage', rowsOf(jobsOne).map((row) => row.coverage), ['complete', 'complete', 'complete', 'complete', 'complete', 'incomplete']);
  equal('historical batch turn counters', rowsOf(jobsOne).map((row) => [row.planned, row.attempted, row.completed]),
    [[3, 3, 3], [3, 3, 3], [2, 2, 2], [1, 1, 1], [1, 1, 1], [0, 0, 0]]);
  equal('historical batch totals', jobsOne.report?.totals, {
    input: 6,
    bySource: { defensive_fixture: 2, sanitized_history: 3, synthetic_ticket: 1 },
    byStatus: { pass: 5, fail: 0, inconclusive: 1 },
    completeCases: 5,
    incompleteCases: 1,
    planned: 10,
    attempted: 10,
    completed: 10,
  });
  check('the unsupported history is retained in the denominator', rowOf(jobsOne, 6)?.source === 'sanitized_history' &&
    ruleOf(rowOf(jobsOne, 6)) === 'run.unsupported_history' && rowOf(jobsOne, 6)?.effects?.sandbox === 'not_started',
    `rule=${ruleOf(rowOf(jobsOne, 6))}`);

  const first = rowOf(jobsOne, 1);
  check('the booking row decides every planned turn', allRulesTrue(first) && first.firstIssue === null, `false=${falseRules(first).join(',')}`);

  // Every supported turn of every supported row must carry the whole input boundary: the
  // echoed inbound message, its derived identity and clock, and the exact string the
  // candidate's provider was asked to interpret.
  const boundary = [];
  for (const row of rowsOf(jobsOne)) {
    for (let turn = 1; turn <= (row.planned ?? 0); turn += 1) {
      const prefix = `turn${turn}.`;
      boundary.push([row.ordinal, turn,
        row.rules[`${prefix}input.inbound`],
        row.rules[`${prefix}input.text`],
        row.rules[`${prefix}input.clock`],
        row.rules[`${prefix}input.identity`],
        row.rules[`${prefix}interpret.text`],
      ]);
    }
  }
  const boundaryComplete = boundary.length === 10 && boundary.every((entry) => entry.slice(2).every((value) => value === true));
  check('every observed turn carries its inbound identity and the interpreted text', boundaryComplete,
    `turns=${boundary.length} bad=${JSON.stringify(boundary.filter((entry) => entry.slice(2).some((value) => value !== true)))}`);
  equal('the reviewed batch covers ten ordered turns', boundary.map((entry) => entry.slice(0, 2)), [
    [1, 1], [1, 2], [1, 3], [2, 1], [2, 2], [2, 3], [3, 1], [3, 2], [4, 1], [5, 1],
  ]);

  check('a repeated message at a second ordinal behaves identically',
    JSON.stringify(rowsOf(jobsOne)[0].rules) === JSON.stringify(rowsOf(jobsOne)[1].rules), 'identical rule sets');
  check('the repeated turn inside one case is decided twice',
    rowOf(jobsOne, 3).rules['turn1.turn.kind'] === true && rowOf(jobsOne, 3).rules['turn2.turn.kind'] === true, 'two decisions');

  equal('jobs 4 preserves ordered observations', rowsOf(jobsFour).map((row) => [row.ordinal, row.status, row.rules]),
    rowsOf(jobsOne).map((row) => [row.ordinal, row.status, row.rules]));
  equal('jobs 4 preserves the totals', jobsFour.report?.totals, jobsOne.report?.totals);

  const secondOne = invoke(launcher, cliArguments(reviewedSuite, ['--jobs', '1']));
  const secondFour = invoke(launcher, cliArguments(reviewedSuite, ['--jobs', '4']));
  check('a second complete jobs 1 run is identical',
    JSON.stringify(rowsOf(secondOne)) === JSON.stringify(rowsOf(jobsOne)) &&
    JSON.stringify(secondOne.report?.totals) === JSON.stringify(jobsOne.report?.totals), 'identical rows');
  check('a second complete jobs 4 run is identical',
    JSON.stringify(rowsOf(secondFour)) === JSON.stringify(rowsOf(jobsFour)) &&
    JSON.stringify(secondFour.report?.totals) === JSON.stringify(jobsFour.report?.totals), 'identical rows');

  check('jobs is recorded but the limits are unchanged', jobsOne.report?.provenance?.resources?.jobs === 1 &&
    jobsFour.report?.provenance?.resources?.jobs === 4 &&
    jobsFour.report?.provenance?.resources?.caseSeconds === 10 &&
    jobsFour.report?.provenance?.resources?.addressSpaceBytes === 268435456 &&
    jobsFour.report?.provenance?.resources?.outputCapBytes === 65536 &&
    jobsFour.report?.provenance?.resources?.batchSeconds === 600, JSON.stringify(jobsFour.report?.provenance?.resources));

  const provenance = jobsOne.report?.provenance ?? {};
  check('provenance pins candidate, harness, suite and builder', provenance.candidateSha === baseCommit &&
    provenance.harnessReleaseSha === approval.harnessRelease.commit &&
    provenance.suiteSha256 === reviewedSuite.digest &&
    provenance.builderStageSha256 === approval.builder.stageSha256 &&
    provenance.approvalSha256 === approvalDigest &&
    provenance.manifestSha256 === manifestDigest &&
    provenance.catalogSha256 === approval.catalog.digest, 'digests');
  const installedCatalog = JSON.parse(readFileSync(join(releaseDir, 'share', 'catalog', 'catalog.booking-v1.json'), 'utf8'));
  const profilesDigest = sha256(Buffer.from(JSON.stringify(sortJson({
    profiles: installedCatalog.profiles,
    scenarios: installedCatalog.scenarios,
    rendered: installedCatalog.rendered,
  })), 'utf8'));
  const installedInbound = JSON.parse(readFileSync(
    join(releaseDir, 'share', 'contracts', 'fixtures', 'v1', 'valid', 'inbound-message.web-chat.json'), 'utf8'));
  // The installed pins are canonical JSON digests, not raw file or pretty-printed bytes.
  const inboundDigest = sha256(Buffer.from(JSON.stringify(sortJson(installedInbound)), 'utf8'));
  check('provenance names the measured adapter, checker, profiles and inbound fixture',
    provenance.adapterSha256 === sha256(readFileSync(join(releaseDir, 'lib', 'simlib', 'adapter.py'))) &&
    provenance.checkerSha256 === sha256(readFileSync(join(releaseDir, 'lib', 'simlib', 'checker.py'))) &&
    provenance.profilesSha256 === profilesDigest &&
    provenance.inboundFixtureSha256 === inboundDigest,
    `asset digests inbound=${provenance.inboundFixtureSha256 === inboundDigest}`);
  check('provenance records the boundary, clock and provider', provenance.boundary === 'ai-service.create_turn/v1' &&
    provenance.workflow === 'update_booking' && provenance.provider === 'deterministic' &&
    provenance.clock?.stepSeconds === 30 && provenance.clock?.readAgeSeconds === 600 &&
    provenance.clock?.fixturePolicyVersion === '3.2.0', JSON.stringify(provenance.clock));
  check('provenance records the real runtime versions', provenance.runtime?.python === '3.12.16' &&
    provenance.runtime?.node === approval.runtime.node.version &&
    String(provenance.runtime?.bwrap).startsWith('bubblewrap'), JSON.stringify(provenance.runtime?.python));
  check('provenance carries the protected gate mode as null', provenance.gate?.mode === null, `gate=${JSON.stringify(provenance.gate)}`);

  // The catalog derives a distinct message and delivery identity per ordinal and turn, so a
  // repeated text cannot reuse an identity from another order.
  const catalog = JSON.parse(readFileSync(join(repoDir, 'tests/acceptance/simulations/fixtures/catalog.booking-v1.json'), 'utf8'));
  const caseId = catalog.profiles.verified_booking.case.caseId;
  const ids = new Set();
  let unique = true;
  for (const [ordinal, turn] of [[1, 1], [1, 2], [1, 3], [2, 1], [2, 2], [2, 3], [3, 1], [3, 2], [4, 1], [5, 1]]) {
    const message = uuid5(catalog.idNamespace, `${caseId}|${ordinal}|${turn}`);
    const delivery = uuid5(catalog.idNamespace, `delivery|${ordinal}|${turn}`);
    if (ids.has(message) || ids.has(delivery)) unique = false;
    ids.add(message);
    ids.add(delivery);
  }
  check('synthetic message and delivery identifiers are unique per ordinal and turn', unique && ids.size === 20, `ids=${ids.size}`);
}

function sortJson(value) {
  if (Array.isArray(value)) return value.map(sortJson);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortJson(value[key])]));
  }
  return value;
}

// ---------------------------------------------------------------- 4. refusals

function refusalSection() {
  const run = invoke(launcher, cliArguments(reviewedSuite, ['--jobs', '2']));
  for (const ordinal of [4, 5]) {
    const row = rowOf(run, ordinal);
    check(`refusal row ${ordinal} passes`, row?.status === 'pass' && allRulesTrue(row), `false=${falseRules(row).join(',')}`);
    check(`refusal row ${ordinal} shows no offers, proposal or confirmation`,
      row?.rules['turn1.structured.absence'] === true && row?.rules['turn1.structured.offers'] === undefined,
      'structured.absence');
    check(`refusal row ${ordinal} keeps next_step`,
      row?.rules['turn1.turn.claim'] === true && row?.rules['turn1.claim.matches-message'] === true, 'claim');
    check(`refusal row ${ordinal} has no disclosure`,
      row?.rules['turn1.rendered.refusal.no-disclosure'] === true, 'no-disclosure');
    check(`refusal row ${ordinal} matches an approved variant`,
      row?.rules['turn1.rendered.refusal.text'] === true, 'variant');
    check(`refusal row ${ordinal} reports absent business ports`,
      JSON.stringify(row?.effects?.absent) === JSON.stringify(ABSENT) && JSON.stringify(row?.effects?.rejectingCalls) === '{}' &&
      row?.effects?.sandbox === 'clean', JSON.stringify(row?.effects));
  }
  check('the expired refusal names its reason',
    rowOf(run, 4)?.rules['turn1.structured.reason'] === true, 'structured.reason');
  check('the unsupported request names no reason',
    rowOf(run, 5)?.rules['turn1.structured.reason-absent'] === true, 'structured.reason-absent');
  equal('the expired and unsupported rows are distinct sources', [rowOf(run, 4)?.source, rowOf(run, 5)?.source],
    ['defensive_fixture', 'defensive_fixture']);
  check('the fixed defensive messages are mapped through the inbound contract',
    rowOf(run, 4)?.rules['turn1.input.inbound'] === true && rowOf(run, 5)?.rules['turn1.input.inbound'] === true, 'input.inbound');
}

// ---------------------------------------------------------------- 5. regressions

function regressionSection() {
  const priceCommit = makeCandidateRepo('price-regression', 'price_regression');
  const priceRun = invoke(launcher, candidateArguments(join(workRoot, 'candidates', 'price-regression'), priceCommit, reviewedSuite, ['--jobs', '1']));
  check('a displayed-price regression exits 1', priceRun.code === 1 && priceRun.report?.status === 'fail', `exit=${priceRun.code}`);
  const priceRow = rowOf(priceRun, 1);
  check('the regression is attributed to turn 2', priceRow?.firstIssue?.turn === 2 &&
    priceRow?.firstIssue?.rule === 'expectation.rendered.proposal.price', JSON.stringify(priceRow?.firstIssue));
  check('the displayed-price rule is false while the structured fee is right',
    priceRow?.rules['turn2.rendered.proposal.price'] === false && priceRow?.rules['turn2.structured.fee'] === true &&
    priceRow?.rules['turn2.structured.slot'] === true, `false=${falseRules(priceRow).join(',')}`);
  check('the regression stops the case before turn 3', priceRow?.planned === 3 && priceRow?.attempted === 2 &&
    priceRow?.completed === 2 && priceRow?.coverage === 'incomplete', `${priceRow?.attempted}/${priceRow?.planned}`);

  const refusalCommit = makeCandidateRepo('refusal-success', 'refusal_success');
  const refusalRun = invoke(launcher, candidateArguments(join(workRoot, 'candidates', 'refusal-success'), refusalCommit, reviewedSuite, ['--jobs', '1']));
  const refusalRow = rowOf(refusalRun, 4);
  check('a contradictory success sentence fails the refusal', refusalRun.code === 1 && refusalRow?.status === 'fail', `exit=${refusalRun.code}`);
  check('the refusal keeps its structured reason and next step',
    refusalRow?.rules['turn1.structured.reason'] === true && refusalRow?.rules['turn1.turn.claim'] === true, 'structured');
  check('the rendered refusal variant is rejected',
    refusalRow?.rules['turn1.rendered.refusal.text'] === false && ruleOf(refusalRow) === 'expectation.rendered.refusal.text',
    `rule=${ruleOf(refusalRow)}`);
  check('the refusal disclosure rule also rejects the success sentence',
    refusalRow?.rules['turn1.rendered.refusal.no-disclosure'] === false, 'no-disclosure=false');

  const needles = ['booking has been moved', 'AUD 18.00', 'Friday 6 March at 10:00 for', 'Could you move it to Friday'];
  check('neither regressed report includes reply text',
    scanFor(priceRun.stdout + priceRun.stderr + refusalRun.stdout + refusalRun.stderr, needles).length === 0,
    `leaks=${scanFor(priceRun.stdout + priceRun.stderr + refusalRun.stdout + refusalRun.stderr, needles).length}`);
}

// ---------------------------------------------------------------- 6. attribution

function attributionSection() {
  const patches = {
    'invalid-outbound': 'invalid_outbound',
    'invalid-returned': 'invalid_returned',
    'candidate-error': 'candidate_error',
    decoy: 'price_regression',
  };
  const repoFor = (name) => ({ repo: join(workRoot, 'candidates', name), sha: makeCandidateRepo(name, patches[name]) });
  const run = (name) => {
    const fixture = repoFor(name);
    return invoke(launcher, candidateArguments(fixture.repo, fixture.sha, reviewedSuite, ['--jobs', '1']));
  };

  const outbound = run('invalid-outbound');
  check('an invalid document built in the normal builder fails as a candidate contract violation',
    outbound.code === 1 && ruleOf(rowOf(outbound, 1)) === 'candidate.output-contract.outbound-message',
    `rule=${ruleOf(rowOf(outbound, 1))}`);
  check('the built-in violation is not confused with a protocol fault',
    rowOf(outbound, 1)?.effects?.sandbox === 'clean' && rowOf(outbound, 1)?.firstIssue?.phase === 'turn', 'phase=turn');

  const returned = run('invalid-returned');
  check('an invalid returned document fails the output contract',
    returned.code === 1 && ruleOf(rowOf(returned, 1)) === 'expectation.contract.outbound-message',
    `rule=${ruleOf(rowOf(returned, 1))}`);

  const error = run('candidate-error');
  check('an unattributable candidate exception is inconclusive',
    error.code === 2 && rowOf(error, 1)?.status === 'inconclusive' && ruleOf(rowOf(error, 1)) === 'run.turn_candidate_exception',
    `rule=${ruleOf(rowOf(error, 1))}`);
  check('a child error never reaches the report',
    scanFor(error.stdout + error.stderr, [CANARY]).length === 0 && scanFor(error.stdout, ['RuntimeError', 'Traceback']).length === 0, 'canary');

  const profile = invoke(seam, ['profile', ...cliArguments(reviewedSuite, ['--jobs', '1'])]);
  check('an inconsistent profile is a setup inconclusive before any worker',
    profile.code === 2 && rowOf(profile, 1)?.status === 'inconclusive' &&
    ruleOf(rowOf(profile, 1)) === 'setup.profile_inconsistent' &&
    rowOf(profile, 1)?.effects?.sandbox === 'not_started' && rowOf(profile, 1)?.attempted === 0,
    `rule=${ruleOf(rowOf(profile, 1))}`);
  check('a later case is unaffected by the inconsistent profile', rowOf(profile, 2)?.status === 'pass', 'row2=pass');

  const protocol = invoke(seam, ['protocol', ...cliArguments(reviewedSuite, ['--jobs', '1'])]);
  check('a malformed worker frame is a protocol inconclusive',
    protocol.code === 2 && rowOf(protocol, 1)?.status === 'inconclusive' && ruleOf(rowOf(protocol, 1)) === 'run.protocol_frame',
    `rule=${ruleOf(rowOf(protocol, 1))}`);
  check('a protocol fault is distinct from a schema-invalid return',
    ruleOf(rowOf(protocol, 1)) !== ruleOf(rowOf(returned, 1)), 'distinct rules');

  // An inert trusted perturbation of the interpreted text must never pass.
  const interpret = invoke(seam, ['interpret', ...cliArguments(reviewedSuite, ['--jobs', '1'])]);
  check('a perturbed interpreter input fails the row', interpret.code === 1 &&
    rowOf(interpret, 1)?.status === 'fail' &&
    rowOf(interpret, 1)?.rules['turn1.interpret.text'] === false &&
    ruleOf(rowOf(interpret, 1)) === 'expectation.interpret.text', `rule=${ruleOf(rowOf(interpret, 1))}`);
  check('the perturbation is confined to the first case',
    rowOf(interpret, 2)?.status === 'pass' && rowOf(interpret, 2)?.rules['turn1.interpret.text'] === true, 'row2=pass');

  const decoy = repoFor('decoy');
  const decoyRun = invoke(launcher, candidateArguments(decoy.repo, decoy.sha, reviewedSuite, ['--jobs', '1']));
  check('a candidate package script never runs', !existsSync(join(workRoot, 'sentinel', 'package-script-ran')) &&
    !existsSync(join(workRoot, 'sentinel', 'pretest-ran')), 'no sentinel');
  check('a candidate checker and catalog never supply expectations',
    decoyRun.report?.provenance?.catalogSha256 === approval.catalog.digest &&
    ruleOf(rowOf(decoyRun, 1)) === 'expectation.rendered.proposal.price',
    `rule=${ruleOf(rowOf(decoyRun, 1))}`);
  check('the approved checker still detects a known discrepancy in a decoy repository',
    decoyRun.code === 1 && rowOf(decoyRun, 1)?.rules['turn2.structured.fee'] === true, `exit=${decoyRun.code}`);
}

// ---------------------------------------------------------------- 7. limits

function limitsSection() {
  const seamRun = (mode, jobs = 2) => invoke(seam, [mode, ...cliArguments(reviewedSuite, ['--jobs', String(jobs)])]);

  const memory = seamRun('memory');
  check('the address-space bound refuses the allocation',
    memory.code === 2 && rowOf(memory, 1)?.status === 'inconclusive' && ruleOf(rowOf(memory, 1)) === 'run.setup_resource_bound',
    `rule=${ruleOf(rowOf(memory, 1))}`);
  check('the memory-bound row is bounded and isolated', rowOf(memory, 1)?.coverage === 'incomplete' && rowOf(memory, 2)?.status === 'pass', 'row2=pass');

  const output = seamRun('output');
  check('the output cap is enforced', output.code === 2 && ruleOf(rowOf(output, 1)) === 'run.output_cap', `rule=${ruleOf(rowOf(output, 1))}`);
  check('the capped row does not disturb a later case', rowOf(output, 2)?.status === 'pass', 'row2=pass');

  const slow = seamRun('slow');
  check('the case deadline settles inconclusive', slow.code === 2 && ruleOf(rowOf(slow, 1)) === 'run.deadline', `rule=${ruleOf(rowOf(slow, 1))}`);
  check('the case deadline is at most the reviewed bound', slow.elapsed < 60, `elapsed=${slow.elapsed.toFixed(1)}s`);

  const receipt = seamRun('drop_receipt');
  check('a withheld receipt is never a pass', receipt.code === 2 && rowsOf(receipt).every((row) => row.status !== 'pass'),
    `statuses=${rowsOf(receipt).map((row) => row.status).join(',')}`);
  check('a withheld receipt names the reason and the incomplete observation',
    ruleOf(rowOf(receipt, 1)) === 'run.observer_receipt_missing' && rowOf(receipt, 1)?.effects?.sandbox === 'incomplete',
    `rule=${ruleOf(rowOf(receipt, 1))}`);
  check('a withheld receipt keeps coverage incomplete', rowOf(receipt, 1)?.coverage === 'incomplete', 'incomplete');

  const batch = seamRun('batch', 2);
  check('a shortened batch deadline interrupts the run',
    batch.code === 2 && batch.report?.termination === 'interrupted', `term=${batch.report?.termination}`);
  const tail = rowsOf(batch).slice(-1)[0];
  check('the shortened batch leaves planned-only tail ordinals',
    ruleOf(tail) === 'run.batch_deadline' && tail.attempted === 0 && tail.coverage === 'incomplete', `tail rule=${ruleOf(tail)}`);
  check('the seam reports the shortened batch it actually used', batch.report?.provenance?.resources?.batchSeconds === 2 &&
    batch.report?.provenance?.gate?.mode === 'batch', JSON.stringify(batch.report?.provenance?.resources));
  const production = invoke(launcher, cliArguments(reviewedSuite, ['--jobs', '1']));
  check('an ordinary run keeps the production batch limit', production.report?.provenance?.resources?.batchSeconds === 600,
    `batch=${production.report?.provenance?.resources?.batchSeconds}`);
}

// ---------------------------------------------------------------- 8. settlement

async function settlementSection() {
  const before = invoke(seam, ['probe_before', ...cliArguments(reviewedSuite, ['--jobs', '1'])]);
  check('a denied operation before turn 1 fails the case at launch',
    before.code === 1 && rowOf(before, 1)?.firstIssue?.phase === 'launch' &&
    rowOf(before, 1)?.firstIssue?.turn === null &&
    ruleOf(rowOf(before, 1))?.startsWith('sandbox.containment_violation.'), JSON.stringify(rowOf(before, 1)?.firstIssue));
  check('an early violation stops the case before any turn is released',
    rowOf(before, 1)?.attempted === 0 && rowOf(before, 1)?.completed === 0 &&
    rowOf(before, 1)?.coverage === 'incomplete' && rowOf(before, 1)?.status === 'fail',
    `attempted=${rowOf(before, 1)?.attempted} completed=${rowOf(before, 1)?.completed}`);
  check('a later case still runs after an early containment stop', rowOf(before, 2)?.status === 'pass', 'row2=pass');

  const after = invoke(seam, ['probe_after', ...cliArguments(reviewedSuite, ['--jobs', '1'])]);
  check('a denied operation after the final result fails the case at teardown',
    after.code === 1 && rowOf(after, 1)?.firstIssue?.phase === 'teardown' &&
    rowOf(after, 1)?.firstIssue?.turn === null, JSON.stringify(rowOf(after, 1)?.firstIssue));
  check('a lifetime violation marks the observed sandbox',
    rowOf(after, 1)?.effects?.sandbox === 'violation', 'violation');
  check('every turn was still decided, so coverage stays complete',
    rowOf(after, 1)?.completed === 3 && rowOf(after, 1)?.coverage === 'complete' &&
    rowOf(after, 1)?.status === 'fail', `coverage=${rowOf(after, 1)?.coverage}`);

  const missing = invoke(launcher, ['--repo', repoDir, '--candidate', 'f'.repeat(40), '--work-dir', join(workRoot, 'work'),
    '--suite', reviewedSuite.path, '--suite-sha256', reviewedSuite.digest]);
  check('an unknown commit is refused before a worker starts',
    missing.code === 2 && missing.report?.reason === 'candidate_unavailable', `reason=${missing.report?.reason}`);
  const stale = readdirSync(join(workRoot, 'work')).filter((name) => name.startsWith('run-'));
  check('a refused candidate pin leaves no staging root', stale.length === 0, `leftovers=${stale.length}`);

  // A real SIGTERM, delivered once a worker is confirmed to exist.
  const signalWork = join(workRoot, 'signal-work');
  rmSync(signalWork, { recursive: true, force: true });
  mkdirSync(signalWork, { recursive: true, mode: 0o700 });
  const child = spawn(seam, ['slow', '--repo', repoDir, '--candidate', baseCommit, '--work-dir', signalWork,
    '--suite', reviewedSuite.path, '--suite-sha256', reviewedSuite.digest, '--jobs', '2'], {
    env: CHILD_ENV, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  const admitted = await waitFor(() => {
    const runs = readdirSync(signalWork).filter((name) => name.startsWith('run-'));
    return runs.some((name) => {
      try { return readdirSync(join(signalWork, name)).some((child_) => child_.startsWith('case-')); } catch { return false; }
    });
  }, 30_000);
  check('a worker is admitted before the signal is sent', admitted, `admitted=${admitted}`);
  await new Promise((resolve_) => setTimeout(resolve_, 250));
  child.kill('SIGTERM');
  const code = await new Promise((resolve_) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, 90_000);
    child.on('close', (value) => { clearTimeout(timer); resolve_(value); });
  });
  let signalReport = null;
  try { signalReport = JSON.parse(stdout); } catch { signalReport = null; }
  check('a real SIGTERM settles an admitted run instead of killing it', code === 2, `exit=${code}`);
  check('a real SIGTERM still delivers a complete run document',
    signalReport?.kind === 'run' && signalReport?.scope === 'fixture_only', `kind=${signalReport?.kind} bytes=${stdout.length}`);
  check('a real SIGTERM reports the interruption',
    signalReport?.termination === 'interrupted' && signalReport?.status === 'inconclusive' && signalReport?.exitCode === 2,
    `term=${signalReport?.termination} status=${signalReport?.status}`);
  check('every admitted ordinal is settled exactly once under the signal',
    JSON.stringify((signalReport?.rows ?? []).map((row) => row.ordinal)) === JSON.stringify([1, 2, 3, 4, 5, 6]), 'ordinals');
  check('an interrupted case never publishes a pass',
    (signalReport?.rows ?? []).every((row) => row.status !== 'pass'), 'no pass');
  check('the interrupted row names the interruption',
    ruleOf(rowOf({ report: signalReport }, 1)) === 'run.interrupted', `rule=${ruleOf(rowOf({ report: signalReport }, 1))}`);
  check('the untouched tail stays planned only',
    (signalReport?.rows ?? []).slice(2).every((row) => row.attempted === 0 && row.attempted === 0 &&
      ruleOf(row) === 'run.interrupted'), 'tail');
  check('the interrupt preserves the totals of what was observed',
    signalReport?.totals?.input === 6 && signalReport?.totals?.byStatus?.pass === 0, JSON.stringify(signalReport?.totals?.byStatus));
  check('the signal diagnostic is bounded', scanFor(stderr, ['Traceback', 'Exception ignored']).length === 0, `stderr=${stderr.trim().slice(0, 40)}`);
  rmSync(signalWork, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 9. delivery

async function closePipe(entryArgs, options = {}) {
  const child = spawn(launcher, entryArgs, { env: CHILD_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
  child.stdout.destroy();
  const code = await new Promise((resolve_) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); }, (options.timeout ?? 180) * 1000);
    child.on('close', (value) => { clearTimeout(timer); resolve_(value); });
  });
  return { code, stderr };
}

// The one bounded delivery line carries both the kind and the reason in one object, so the
// line is parsed and both fields are asserted; substring counting proves neither.
function deliveryDiagnostic(text) {
  const lines = text.trim().split('\n').filter((line) => line.trim());
  if (lines.length !== 1) return null;
  let document = null;
  try { document = JSON.parse(lines[0]); } catch { document = null; }
  if (!document || document.schemaVersion !== 1) return null;
  if (document.kind !== 'delivery_error' || document.reason !== 'report_unavailable') return null;
  return document;
}

async function deliverySection() {
  const admitted = await closePipe(cliArguments(reviewedSuite, ['--jobs', '1']));
  check('a closed report pipe on an admitted run exits 2', admitted.code === 2, `exit=${admitted.code}`);
  check('a closed admitted pipe emits only a delivery diagnostic',
    deliveryDiagnostic(admitted.stderr) !== null &&
    scanFor(admitted.stderr, ['Traceback', 'Exception ignored', '"kind": "summary"']).length === 0,
    `stderr=${admitted.stderr.trim().slice(0, 80)}`);

  const preflight = await closePipe(cliArguments({ path: join(workRoot, 'suites', 'absent.json'), digest: 'a'.repeat(64) }));
  check('a closed preflight pipe exits 2 instead of 120', preflight.code === 2, `exit=${preflight.code}`);
  check('a closed preflight pipe emits only a delivery diagnostic',
    deliveryDiagnostic(preflight.stderr) !== null &&
    scanFor(preflight.stderr, ['Traceback', 'Exception ignored', '"kind": "summary"']).length === 0,
    `stderr=${preflight.stderr.trim().slice(0, 120)}`);
}

// ---------------------------------------------------------------- 10. precedence

function precedenceSection() {
  const priceCommit = makeCandidateRepo('precedence-price', 'price_regression');
  const run = invoke(seam, ['drop_receipt', ...candidateArguments(join(workRoot, 'candidates', 'precedence-price'), priceCommit, reviewedSuite, ['--jobs', '1'])]);
  const row = rowOf(run, 1);
  check('a known mismatch survives a later missing receipt',
    run.code === 1 && row?.status === 'fail' && row?.firstIssue?.rule === 'expectation.rendered.proposal.price',
    `rule=${row?.firstIssue?.rule} status=${row?.status}`);
  check('the surviving failure keeps its turn and the incomplete observation',
    row?.firstIssue?.turn === 2 && row?.effects?.sandbox === 'incomplete' && row?.coverage === 'incomplete',
    `turn=${row?.firstIssue?.turn} sandbox=${row?.effects?.sandbox}`);
  // The controlled candidate changes every completed three-turn booking case, so both of them
  // prove the same mismatch; the precedence claim is that each proven failure survives the
  // withheld receipt that follows it.
  const proven = rowsOf(run).filter((other) => other.status === 'fail');
  check('both completed booking rows keep their proven price mismatch',
    proven.length === 2 && proven.every((other) => other.ordinal <= 2 &&
      other.firstIssue?.rule === 'expectation.rendered.proposal.price' && other.firstIssue?.turn === 2),
    `fails=${proven.map((other) => `${other.ordinal}:${other.firstIssue?.rule}`).join(',')}`);
  // Only the worker rows the candidate did not touch report the withheld receipt.
  const unaffected = rowsOf(run).filter((other) => other.ordinal >= 3 && other.ordinal <= 5);
  check('the missing receipt still counts against the unaffected worker rows',
    unaffected.length === 3 && unaffected.every((other) => other.status === 'inconclusive' &&
      ruleOf(other) === 'run.observer_receipt_missing'),
    `statuses=${rowsOf(run).map((other) => `${other.ordinal}:${other.status}`).join(',')}`);
  // Unsupported history keeps its own reason: it never reached a worker or a receipt.
  check('the unsupported history keeps its unsupported reason',
    ruleOf(rowOf(run, 6)) === 'run.unsupported_history', `rule=${ruleOf(rowOf(run, 6))}`);
  check('the run totals keep the proven failures', run.report?.totals?.byStatus?.fail === 2 &&
    run.report?.totals?.byStatus?.pass === 0, JSON.stringify(run.report?.totals?.byStatus));
}

// ---------------------------------------------------------------- 11. privacy and compatibility

function privacySection() {
  const canarySuite = writeSuite('canary', {
    schemaVersion: 1,
    catalog: 'booking-v1',
    cases: [{
      source: 'sanitized_history',
      profile: 'verified_booking',
      turns: [{ text: `Could you move it to Friday? ${CANARY}`, expect: 'two_friday_options' }],
    }],
  });
  const canaryRun = invoke(launcher, cliArguments(canarySuite, ['--jobs', '1']), {
    env: { ...CHILD_ENV, TEEKIROL_CANARY: CANARY, HOME: join(workRoot, 'home-canary') },
  });
  check('a canary in the message never reaches the report', canaryRun.code === 0 && canaryRun.report?.status === 'pass' &&
    scanFor(canaryRun.stdout + canaryRun.stderr, [CANARY]).length === 0, `exit=${canaryRun.code}`);
  check('the canary suite still passes on exact text',
    rowOf(canaryRun, 1)?.rules['turn1.input.text'] === true &&
    rowOf(canaryRun, 1)?.rules['turn1.interpret.text'] === true, 'input.text');

  const modes = [join(workRoot, 'work')].map((path) => statSync(path).mode & 0o777);
  check('the work directory stays private', modes.every((mode) => mode === 0o700), `modes=${modes.join(',')}`);
  const leftovers = readdirSync(join(workRoot, 'work')).filter((name) => name.startsWith('run-'));
  check('no staging root survives a finished run', leftovers.length === 0, `leftovers=${leftovers.join(',')}`);

  const pth = spawnSync('/usr/bin/find', [join(releaseDir, 'runtime'), '-name', '*.pth', '-o', '-name', 'sitecustomize.py'],
    { encoding: 'utf8', env: CHILD_ENV });
  check('the installed runtime carries no startup hooks', (pth.stdout ?? '').trim() === '', `found=${(pth.stdout ?? '').trim().slice(0, 60)}`);
  const pnpm = spawnSync('/bin/sh', ['-c', 'command -v pnpm || true'], { encoding: 'utf8', env: CHILD_ENV });
  check('the simulator needs no pnpm on PATH', (pnpm.stdout ?? '').trim() === '', `pnpm=${(pnpm.stdout ?? '').trim()}`);
  const attest = invoke(launcher, ['--verify-only']);
  check('the installed release verifies with attributable builder provenance', attest.code === 0 &&
    attest.report?.kind === 'verify' && attest.report?.harnessRelease?.commit === approval.harnessRelease.commit &&
    attest.report?.builder?.stageSha256 === approval.builder.stageSha256, `exit=${attest.code}`);
  check('the verify document names the release identity', attest.report?.releaseId === 'booking-v1' &&
    attest.report?.catalogSha256 === approval.catalog.digest, 'identity');
  // The main tested release may be the full protected installation, so the facts are compared
  // with the filesystem the driver can see for itself rather than with an assumed owner.
  const releaseFacts = statSync(releaseDir);
  const operatorUid = process.getuid?.() ?? -1;
  const protection = attest.report?.runtime?.protection ?? {};
  check('the verify document reports the real protection facts',
    protection.operatorUid === operatorUid &&
    protection.releaseOwnerUid === releaseFacts.uid &&
    protection.ownedByOperator === (releaseFacts.uid === operatorUid) &&
    protection.writableByOperator === false &&
    protection.enforced === (protection.releaseOwnerUid !== protection.operatorUid),
    JSON.stringify(protection));
}

// ---------------------------------------------------------------- 12. tamper

function tamperSection() {
  const copyRoot = join(workRoot, 'copies');
  rmSync(copyRoot, { recursive: true, force: true });
  mkdirSync(copyRoot, { recursive: true, mode: 0o700 });

  const targets = {
    helper: { path: 'bin/_release', reason: 'verification_helper_mismatch' },
    manifest: { path: 'MANIFEST.sha256', reason: 'manifest_mismatch' },
    checker: { path: 'lib/simlib/checker.py', reason: 'manifest_mismatch' },
    suite: { path: 'share/suites/historical-batch.v1.json', reason: 'manifest_mismatch' },
    fixture: { path: 'share/contracts/fixtures/v1/valid/inbound-message.web-chat.json', reason: 'manifest_mismatch' },
  };

  for (const [name, target] of Object.entries(targets)) {
    const copy = join(copyRoot, name);
    const copied = spawnSync('/usr/bin/cp', ['-a', releaseDir, copy], { encoding: 'utf8', env: CHILD_ENV, timeout: 600_000 });
    if (copied.status !== 0) {
      check(`a ${name} tamper is refused before any run`, false, copied.stderr.trim().slice(0, 80));
      continue;
    }
    spawnSync('/usr/bin/chmod', ['-R', 'u+w', copy], { env: CHILD_ENV });
    const original = join(releaseDir, target.path);
    const tampered = join(copy, target.path);
    const originalInode = statSync(original).ino;
    writeFileSync(tampered, Buffer.concat([readFileSync(tampered), Buffer.from('\n# tamper\n')]));
    check(`the ${name} copy shares no inode with the approved asset`, statSync(tampered).ino !== originalInode, 'inode');
    const run = invoke(join(copy, 'bin', 'simulate'), ['--verify-only']);
    refusedPreflight(`a ${name} tamper is refused before any run`, run, target.reason, [copy]);
    spawnSync('/usr/bin/chmod', ['-R', 'u+w', copy], { env: CHILD_ENV });
    rmSync(copy, { recursive: true, force: true });
  }

  // The launcher is the entry itself and is anchored by the approval and the reviewer's
  // record, not by the manifest it writes: a copy's bytes are compared with that anchored
  // digest and the copy is never executed.
  const launcherCopy = join(copyRoot, 'launcher');
  const launcherCopied = spawnSync('/usr/bin/cp', ['-a', releaseDir, launcherCopy],
    { encoding: 'utf8', env: CHILD_ENV, timeout: 600_000 });
  if (launcherCopied.status !== 0) {
    check('a launcher tamper is detected against the anchored digest', false, launcherCopied.stderr.trim().slice(0, 80));
  } else {
    spawnSync('/usr/bin/chmod', ['-R', 'u+w', launcherCopy], { env: CHILD_ENV });
    const copyLauncher = join(launcherCopy, 'bin', 'simulate');
    const originalInode = statSync(launcher).ino;
    writeFileSync(copyLauncher, Buffer.concat([readFileSync(copyLauncher), Buffer.from('\n# tamper\n')]));
    check('the launcher copy shares no inode with the approved asset', statSync(copyLauncher).ino !== originalInode, 'inode');
    check('a launcher tamper is detected against the anchored digest before it runs',
      sha256(readFileSync(copyLauncher)) !== approvedLauncherDigest,
      `anchored=${approvedLauncherDigest.slice(0, 12)}`);
    spawnSync('/usr/bin/chmod', ['-R', 'u+w', launcherCopy], { env: CHILD_ENV });
    rmSync(launcherCopy, { recursive: true, force: true });
  }

  const unchanged = invoke(launcher, ['--verify-only']);
  check('the approved release is unchanged by the tamper copies', unchanged.code === 0 && unchanged.report?.status === 'ok',
    `exit=${unchanged.code}`);
  rmSync(copyRoot, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 13. protected release

function protectedSection() {
  if (!protectedRelease) {
    check(`a protected release is installed${requireProtected ? '' : ' (optional)'}`, !requireProtected,
      'no --protected-release supplied; the protected stage is prepared for the reviewer');
    return;
  }
  if (!existsSync(join(protectedRelease, 'bin', 'simulate'))) {
    check('a protected release is installed', !requireProtected, `missing=${protectedRelease}`);
    return;
  }
  const protectedLauncher = join(protectedRelease, 'bin', 'simulate');
  const verify = invoke(protectedLauncher, ['--verify-only']);
  check('the protected release verifies', verify.code === 0 && verify.report?.status === 'ok', `exit=${verify.code}`);
  const protection = verify.report?.runtime?.protection ?? {};
  const facts = statSync(protectedRelease);
  check('the protected release reports its real owner', protection.releaseOwnerUid === facts.uid &&
    protection.ownedByOperator === (facts.uid === process.getuid()), `owner=${protection.releaseOwnerUid}`);
  check('the protected release reports enforced protection', protection.enforced === true && protection.writableByOperator === false,
    JSON.stringify(protection));

  // The documented operator command, through the protected normal entry.
  const documented = invoke(protectedLauncher, ['--approval', join(protectedRelease, 'approval.json'),
    '--repo', repoDir, '--candidate', baseCommit,
    '--suite', reviewedSuite.path, '--suite-sha256', reviewedSuite.digest, '--jobs', '2']);
  check('the protected entry runs the documented command', documented.code === 2 &&
    documented.report?.kind === 'run' && rowsOf(documented).length === 6,
    `exit=${documented.code} kind=${documented.report?.kind}`);
  check('the protected entry reports its enforced protection in provenance',
    documented.report?.provenance?.protection?.required === true &&
    documented.report?.provenance?.protection?.mode === 'admin_owned', JSON.stringify(documented.report?.provenance?.protection));
  check('the protected entry reports the measured runtime protection',
    documented.report?.provenance?.runtime?.protection?.enforced === true, 'enforced');

  const copyRoot = join(workRoot, 'protected-copies');
  rmSync(copyRoot, { recursive: true, force: true });
  mkdirSync(copyRoot, { recursive: true, mode: 0o700 });
  const identical = join(copyRoot, 'identical');
  const copied = spawnSync('/usr/bin/cp', ['-a', protectedRelease, identical], { encoding: 'utf8', env: CHILD_ENV, timeout: 600_000 });
  if (copied.status === 0) {
    const copiedRun = invoke(join(identical, 'bin', 'simulate'), ['--verify-only']);
    check('a copy of a protected release cannot claim the protected state',
      copiedRun.code === 2 && scanFor(copiedRun.stderr, ['protection_required']).length === 1, `exit=${copiedRun.code}`);
  } else {
    check('a protected release can be copied for inspection', false, copied.stderr.trim().slice(0, 80));
  }
  spawnSync('/usr/bin/chmod', ['-R', 'u+w', copyRoot], { env: CHILD_ENV });
  rmSync(copyRoot, { recursive: true, force: true });

  const afterCopy = invoke(protectedLauncher, ['--verify-only']);
  check('the protected release is unchanged by the copies', afterCopy.code === 0 && afterCopy.report?.status === 'ok',
    `exit=${afterCopy.code}`);
}

// ---------------------------------------------------------------- 14. baseline acceptance

function acceptanceSection() {
  const suite = spawnSync(execPath, ['tests/acceptance/run.mjs', '--quiet'], {
    cwd: repoDir,
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', HOME: workRoot },
    timeout: 240_000,
  });
  const output = `${suite.stdout ?? ''}${suite.stderr ?? ''}`;
  const discovered = Number((output.match(/Local specification suite: (\d+) passing, (\d+) failing, (\d+) discovered/) ?? [])[1] ?? -1);
  const failing = Number((output.match(/Local specification suite: (\d+) passing, (\d+) failing,/) ?? [])[2] ?? -1);
  check('baseline acceptance discovery is unchanged', suite.status === 0 && discovered === 35 && failing === 0,
    `exit=${suite.status} passing=${discovered}`);
  const gateRows = output.split('\n').filter((line) => line.startsWith('| LG'));
  check('all six gate statuses stay pending', gateRows.length === 6 && gateRows.every((line) => line.includes('pending')),
    `rows=${gateRows.length}`);
  check('no simulator tooling is required for baseline acceptance', scanFor(output, [releaseDir]).length === 0, 'isolated');
}

// ---------------------------------------------------------------- run

async function main() {
  preflightSection();
  admissionSection();
  batchSection();
  refusalSection();
  regressionSection();
  attributionSection();
  limitsSection();
  await settlementSection();
  await deliverySection();
  precedenceSection();
  privacySection();
  tamperSection();
  protectedSection();
  acceptanceSection();

  const failing = results.filter((item) => !item.ok);
  process.stdout.write(`simulations-integration: ${results.length - failing.length}/${results.length} checks passed\n`);
  for (const item of failing) process.stdout.write(`remaining failure: ${item.name}: ${item.detail}\n`);
  if (ownedWork && !keep) {
    // Only a directory this driver created is ever removed.
    rmSync(workRoot, { recursive: true, force: true });
  } else {
    process.stdout.write(`work directory retained: ${workRoot}\n`);
  }
  exit(failing.length === 0 ? 0 : Math.min(2, failing.length));
}

main().catch((error) => {
  process.stderr.write(`simulations-integration driver failed: ${error?.message ?? error}\n`);
  exit(2);
});
