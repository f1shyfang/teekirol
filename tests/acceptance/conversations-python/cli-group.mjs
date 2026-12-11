/**
 * The `cli` group: one ordinary mounted scenario of the installed console script, per invocation.
 *
 * This group is the composition, not a second harness. Everything it needs is an external input the
 * operator supplies, and everything it observes belongs to the checked-in HTTP fixture driver:
 *
 *  * `http-fixture-acceptance.mjs` is spawned on this worktree's compiled tree with the opt-in
 *    switch of its installed CLI lane named and exactly one scenario, so the driver keeps its own
 *    preconditions, deterministic assistant, flag-off publication, offline signed provisioning,
 *    named booking ledger and close;
 *  * the lane's own half — the caller relay, the three console invocations, the packaged example, the
 *    journal readings and the bounded comparisons — is `mounted-cli.mjs` and `cli_lifecycle.py` beside
 *    this module. The driver injects the lifecycle it shares and nothing else, so this code is
 *    exactly what runs when the switch is named and is not reached at all when it is not;
 *  * the Python scenario itself lives in `cli_lifecycle.py` and is executed by the *installed* SDK's
 *    own venv interpreter, so what is exercised is the console entry an operator installed rather
 *    than this tree's `src` layout. That interpreter also carries the oracle's YAML reader, because
 *    the case reads its contract out of its own installation instead of being handed one;
 *  * the two databases are fresh ones the operator provisions and migrates per scenario. They are
 *    read from the environment only, never from a flag, and this group prints no DSN, database name,
 *    credential or subject — only counts, booleans and digests;
 *  * the ports are the group's own distinct literals (16502, 16501 and the relay's 16511 by default),
 *    so one scenario can run beside a default driver run on 16472/16471 and beside the Python journey
 *    group on 16482/16481 without any of them binding another's listener.
 *
 * One invocation is one scenario, chosen explicitly. The closed set is `lost-start`, `lost-send`,
 * `lost-proof`, `example` and `node-quickstart`; there is no default and no matrix. A lost start, a
 * lost first send and a lost completed proof each need their own fresh application database, provider
 * ledger, compiled process and assistant, because each of them really commits work that must not be
 * shared. The example scenario runs the resource the installed wheel ships, at the path its own
 * installation puts it, with the same protected input on standard input. The `node-quickstart`
 * scenario runs the checked-in offline helper on a packed tarball the operator names, on the same
 * fixture and with the same after-reads, so the ordinary Node quickstart is evidence of this group.
 *
 * The operator's setup, per scenario, is the driver's own documented one — two fresh loopback
 * databases, one migrated application database and one empty provider ledger with
 * `fixture-issuance-ledger.sql` applied — plus a compiled `apps/api/dist` tree and one external
 * project that installed the packed Node client:
 *
 *   pnpm build
 *   DATABASE_URL=postgresql://...@127.0.0.1:5432/teekirol_conversations_cli \
 *     pnpm db:migrate:deploy
 *   psql "postgresql://...@127.0.0.1:5432/teekirol_provider_cli" -v ON_ERROR_STOP=1 \
 *     -f tests/acceptance/conversations/fixture-issuance-ledger.sql
 *
 *   cd "$EXTERNAL_SCRATCH"
 *   CONVERSATIONS_CLI_APPLICATION_DSN=postgresql://.../teekirol_conversations_cli \
 *   CONVERSATIONS_CLI_LEDGER_DSN=postgresql://.../teekirol_provider_cli \
 *     node "$REPO/tests/acceptance/conversations-python/run.mjs" cli \
 *       --repo "$REPO" --sha "$SDK_SHA" --contract-blob "$CONTRACT_BLOB" \
 *       --scenario lost-start \
 *       --assistant-python /abs/assistant-venv/bin/python \
 *       --sdk-python /abs/sdk-venv/bin/python \
 *       --http-consumer /abs/npm-consumer \
 *       --work /abs/private/scratch --report /abs/private/cli.json
 *
 * `--contract-blob` is the same independently reviewed YAML blob the `journey` group requires: this
 * group carries it through `resolveCliOptions`, checks it is one full Git blob id, and the contract
 * check below resolves it against the commit under test before any fixture I/O.
 *
 * The compiled tree is this worktree's own `apps/api/dist`, which is why a `--compiled-api` is
 * refused here instead of being read as the tree that ran.
 *
 * The one scenario whose caller is not the console script is `node-quickstart`: the driver runs the
 * checked-in `tests/acceptance/conversations/offline-consumer.sh --cli` on the packed tarball the
 * operator names in `CONVERSATIONS_CLI_NODE_TARBALL`, with `CONVERSATIONS_CLI_TSC` as its pinned
 * standalone compiler, while this lane's own relay — with no drop — is the fixture it reaches. That
 * reuses the scenario, the lifecycle and the after-reads above unchanged, so the ordinary Python and
 * Node quickstarts are compared on one fixture; it does not add a second runner.
 *
 * Not covered here, and reported as pending rather than attempted: the item 20 aggregate command.
 */

import { existsSync, mkdtempSync, readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { CLI_SCENARIOS } from './mounted-cli.mjs';

const CLI_RELATIVE = 'tests/acceptance/conversations-python';
/** The one adapter the driver may execute; the switch is this exact repository-relative path. */
const ADAPTER_RELATIVE = `${CLI_RELATIVE}/cli_lifecycle.py`;
/** The driver's seam module and the driver itself. */
const LANE_MODULE_RELATIVE = `${CLI_RELATIVE}/mounted-cli.mjs`;
const DRIVER_RELATIVE = 'tests/acceptance/conversations/http-fixture-acceptance.mjs';
/** The packed-tarball consumer helper the `node-quickstart` scenario runs unchanged. */
const OFFLINE_HELPER_RELATIVE = 'tests/acceptance/conversations/offline-consumer.sh';
const COMPILED_API_RELATIVE = 'apps/api/dist';
/** The compiled entries the driver starts and provisions with, all inside a build tree. */
const COMPILED_ENTRIES = [
  'main.js',
  'conversations/provision.js',
  'conversations/database-url.js',
  'conversations/handoff-copy.js',
];
/** This group's own loopback ports; the driver's pair is 16472/16471 and the journey's 16482/16481. */
const DEFAULT_APP_PORT = '16502';
const DEFAULT_AI_PORT = '16501';
const DEFAULT_RELAY_PORT = '16511';

/**
 * What the group leaves to a later batch instead of pretending to have run it.
 *
 * Empty: every scenario of this lane is one the group actually runs, the packed Node quickstart's own
 * `--cli` stage included.
 */
export const CLI_PENDING = [];

/** One literal loopback DSN, read from the environment only. */
function environmentDsn(assert, name) {
  const raw = process.env[name]?.trim() ?? '';
  assert(raw !== '', `${name} must name a fresh loopback database (it is never a flag)`);
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    assert(false, `${name} is not a PostgreSQL URL`);
  }
  assert(
    parsed.protocol === 'postgresql:' || parsed.protocol === 'postgres:',
    `${name} is not a PostgreSQL URL`,
  );
  assert(
    ['127.0.0.1', '::1', '[::1]'].includes(parsed.hostname),
    `${name} must name a literal numeric loopback address`,
  );
  const database = parsed.pathname.replace(/^\//u, '');
  assert(database !== '', `${name} names no database`);
  return { raw, database };
}

/** One literal loopback port from the environment, or this group's own default. */
function environmentPort(assert, name, fallback) {
  const raw = (process.env[name]?.trim() ?? '') || fallback;
  assert(/^[0-9]{4,5}$/u.test(raw), `${name} must be one decimal loopback port`);
  const port = Number(raw);
  assert(port > 1024 && port <= 65_535, `${name} is not a port a process may bind`);
  return port;
}

/** One absolute input file of the `node-quickstart` scenario, read from the environment only. */
function environmentFile(assert, name) {
  const raw = process.env[name]?.trim() ?? '';
  assert(raw !== '', `${name} must name the absolute file this scenario runs (it is never a flag)`);
  assert(path.isAbsolute(raw), `${name} must be an absolute path`);
  assert(existsSync(raw), `${name} does not exist: ${raw}`);
  return raw;
}

/**
 * The observing oracle is the reviewed one, and not a second reading beside it.
 *
 * The mounted scenario judges real wire bytes, so the code that judges them has to be the code the
 * phase 6 contract group already tests: the strict closed-keyword validator of
 * `accepted_contract_support`, loaded with that module's duplicate-key-safe loader from the bytes the
 * installation ships. This is a source assertion made before the group binds anything, and it fails
 * if the adapter ever grows a walker of its own again.
 */
function assertSharedOracle(assert, repo) {
  const source = readFileSync(path.join(repo, ADAPTER_RELATIVE), 'utf8');
  assert(
    source.includes('import wire_oracle'),
    `${ADAPTER_RELATIVE} must read the wire with the reviewed oracle`,
  );
  for (const call of ['wire_oracle.load_accepted_contract(', 'wire_oracle.WireContract(']) {
    assert(source.includes(call), `${ADAPTER_RELATIVE} must delegate to ${call.slice(0, -1)}`);
  }
  assert(
    !source.includes('def _validate('),
    `${ADAPTER_RELATIVE} must not keep a schema walker of its own`,
  );
  assert(
    source.includes("CONSOLE_NAME"),
    `${ADAPTER_RELATIVE} must resolve the installed console entry by name`,
  );
}

/**
 * Resolve the group's own inputs: the exact checkout, the installed interpreters, the external Node
 * installation, a compiled tree, one explicit scenario and the operator's fresh database pair.
 */
export function resolveCliOptions(options, host) {
  const { assert, inputs } = host;
  const resolved = {
    group: options.group,
    sha: inputs.selected(options, 'sha'),
    contractBlob: inputs.selected(options, 'contractBlob'),
    repo: path.resolve(inputs.optionalValue(options, 'repo') ?? host.repoFromScript),
    scenario: inputs.requiredValue(options, 'scenario', 'the one scenario of this invocation'),
    assistantPython: inputs.requiredPath(
      options,
      'assistantPython',
      'the assistant interpreter',
    ),
    sdkPython: inputs.requiredPath(
      options,
      'sdkPython',
      'the installed SDK venv interpreter',
    ),
    consumer: inputs.requiredPath(
      options,
      'consumer',
      'the external Node consumer directory',
    ),
    work: path.resolve(inputs.optionalValue(options, 'work') ?? tmpdir()),
    report: inputs.optionalValue(options, 'report'),
  };
  resolved.locks = path.join(resolved.repo, 'packages/conversations-python/locks');
  assert(
    realpathSync(resolved.repo) === realpathSync(host.repoFromScript),
    `--repo must be the worktree containing this script (${host.repoFromScript})`,
  );
  const outsideCheckout = (key, value) =>
    assert(
      value !== resolved.repo && !value.startsWith(`${resolved.repo}${path.sep}`),
      `--${key} must be outside the checkout: ${value}`,
    );
  outsideCheckout('http-consumer', resolved.consumer);
  outsideCheckout('work', resolved.work);
  assert(
    /^[0-9a-f]{40}$/u.test(resolved.sha ?? ''),
    `--sha must be one full 40-character commit id, got ${inputs.shownValue(options, 'sha')}`,
  );
  assert(
    /^[0-9a-f]{40}$/u.test(resolved.contractBlob ?? ''),
    `--contract-blob must be one full Git blob id, got ${inputs.shownValue(options, 'contractBlob')}`,
  );
  assert(
    CLI_SCENARIOS.includes(resolved.scenario),
    `--scenario must be exactly one of ${CLI_SCENARIOS.join(', ')}, got ${inputs.shownValue(options, 'scenario')}`,
  );
  for (const [flag, value] of [
    ['assistant-python', resolved.assistantPython],
    ['sdk-python', resolved.sdkPython],
  ]) {
    assert(existsSync(value), `--${flag} does not exist: ${value}`);
  }
  assert(
    existsSync(
      path.join(resolved.consumer, 'node_modules', '@teekirol', 'conversations', 'package.json'),
    ),
    `${inputs.origin(options, 'consumer')} holds no installed Node client: ${resolved.consumer}`,
  );
  //: The mount's own named inputs are resolved before anything is read from the build tree: the
  //: database pair is never a flag, and a port this group would bind is proved to be one port.
  const application = environmentDsn(assert, 'CONVERSATIONS_CLI_APPLICATION_DSN');
  const ledger = environmentDsn(assert, 'CONVERSATIONS_CLI_LEDGER_DSN');
  assert(
    application.database !== ledger.database,
    'the group needs two different databases: one migrated application database and one provider ledger',
  );
  resolved.applicationDsn = application.raw;
  resolved.ledgerDsn = ledger.raw;
  resolved.appPort = environmentPort(assert, 'CONVERSATIONS_CLI_APP_PORT', DEFAULT_APP_PORT);
  resolved.aiPort = environmentPort(assert, 'CONVERSATIONS_CLI_AI_PORT', DEFAULT_AI_PORT);
  resolved.relayPort = environmentPort(assert, 'CONVERSATIONS_CLI_RELAY_PORT', DEFAULT_RELAY_PORT);
  assert(
    new Set([resolved.appPort, resolved.aiPort, resolved.relayPort]).size === 3,
    'the application, assistant and caller relay ports must differ',
  );
  //: The one scenario whose caller is the packed Node quickstart names two inputs of its own: the
  //: tarball the offline helper installs and the standalone compiler it compiles with. Both are
  //: absolute, both are outside the checkout, and no other scenario may carry them.
  const namedTarball = process.env.CONVERSATIONS_CLI_NODE_TARBALL?.trim() ?? '';
  const namedTsc = process.env.CONVERSATIONS_CLI_TSC?.trim() ?? '';
  if (resolved.scenario === 'node-quickstart') {
    resolved.nodeTarball = environmentFile(assert, 'CONVERSATIONS_CLI_NODE_TARBALL');
    assert(
      resolved.nodeTarball.endsWith('.tgz'),
      'CONVERSATIONS_CLI_NODE_TARBALL must be the .tgz npm pack produced',
    );
    outsideCheckout('node-tarball', resolved.nodeTarball);
    resolved.tsc = environmentFile(assert, 'CONVERSATIONS_CLI_TSC');
    assert(
      !realpathSync(resolved.tsc).startsWith(`${resolved.repo}${path.sep}`),
      'CONVERSATIONS_CLI_TSC must be a standalone compiler outside the checkout',
    );
    assert(
      existsSync(path.join(resolved.repo, OFFLINE_HELPER_RELATIVE)),
      `the offline consumer helper is missing: ${OFFLINE_HELPER_RELATIVE}`,
    );
    const nodeMajor = Number(process.version.replace(/^v/u, '').split('.')[0]);
    assert(
      nodeMajor >= 22,
      `the node-quickstart helper needs Node 22 or newer; this group runs ${process.version}`,
    );
  } else {
    assert(
      namedTarball === '' && namedTsc === '',
      'CONVERSATIONS_CLI_NODE_TARBALL and CONVERSATIONS_CLI_TSC are inputs of the node-quickstart scenario only',
    );
  }
  return resolved;
  //: The driver starts this worktree's own compiled tree (`apps/api/dist`), so that is the tree this
  //: group checks and runs. A caller-supplied build directory is refused rather than silently
  //: ignored: nothing here may claim to have run a tree it did not start.
  assert(
    inputs.optionalValue(options, 'compiledApi') === undefined,
    `${inputs.origin(options, 'compiledApi')} is not an input of the cli group: it runs this worktree's own apps/api/dist`,
  );
  resolved.compiledApi = path.join(resolved.repo, COMPILED_API_RELATIVE);
  for (const entry of COMPILED_ENTRIES) {
    assert(
      existsSync(path.join(resolved.compiledApi, entry)),
      `the compiled entry ${entry} is missing from ${resolved.compiledApi}: run \`pnpm build\` first`,
    );
  }
  for (const [relative, what] of [
    [ADAPTER_RELATIVE, 'Python CLI adapter'],
    [LANE_MODULE_RELATIVE, 'CLI lane module'],
    [DRIVER_RELATIVE, 'mounted fixture driver'],
  ]) {
    assert(existsSync(path.join(resolved.repo, relative)), `the fixed ${what} is missing: ${relative}`);
  }
  assertSharedOracle(assert, resolved.repo);
  return resolved;
}

/** Count the driver's own check lines, so the group reports what really ran. */
function summarize(stdout) {
  const lines = String(stdout ?? '').split('\n');
  const passed = lines.filter((line) => line.startsWith('PASS  '));
  const failed = lines.filter((line) => line.startsWith('FAIL  '));
  return {
    passed: passed.length,
    failed: failed.length,
    cliChecks: passed.filter((line) => line.startsWith('PASS  cli:')).length,
    firstFailure: failed[0]?.slice(0, 200) ?? null,
  };
}

/**
 * Run the opt-in CLI scenario on the compiled tree and report its checks.
 *
 * The driver is spawned from this group's external work root with a child environment of its own:
 * the database pair, the interpreters, the external installation, the three ports, the fixture root,
 * the one scenario and the fixed opt-in switch. Nothing of those travels as an argument, so no
 * credential or DSN can reach a process listing or a recorded command line.
 */
export function cliGroup(options, host) {
  const { check, progress, state } = host;
  const checkout = check('cli:checkout', host.checkoutCheck);
  const source = check('cli:exact-commit', host.exactCommitCheck);
  if (!checkout || !source) {
    host.emit({
      skipped: ['the CLI scenario was not attempted because its checkout inputs failed'],
      pending: [...host.pending, ...CLI_PENDING],
    });
    return;
  }

  const fixtureRoot = mkdtempSync(path.join(state.work, `python-cli-${options.scenario}-`));
  progress(`cli: scenario ${options.scenario}; fixture root ${fixtureRoot}`);
  const outcome = check('cli:driver', () => {
    const record = host.run(process.execPath, [path.join(options.repo, DRIVER_RELATIVE)], {
      cwd: state.work,
      timeout: 900_000,
      env: {
        DATABASE_URL: options.applicationDsn,
        CONVERSATIONS_FIXTURE_LEDGER_DSN: options.ledgerDsn,
        CONVERSATIONS_HTTP_CONSUMER_DIR: options.consumer,
        CONVERSATIONS_HTTP_PYTHON: options.assistantPython,
        CONVERSATIONS_HTTP_SDK_PYTHON: options.sdkPython,
        CONVERSATIONS_HTTP_CLI_LANE: ADAPTER_RELATIVE,
        CONVERSATIONS_HTTP_CLI_SCENARIO: options.scenario,
        //: The `node-quickstart` scenario's own two inputs travel as environment of its lane only, so
        //: no scenario that does not run the helper can receive a tarball or a compiler.
        ...(options.scenario === 'node-quickstart'
          ? {
              CONVERSATIONS_HTTP_CLI_NODE_TARBALL: options.nodeTarball,
              CONVERSATIONS_HTTP_CLI_TSC: options.tsc,
            }
          : {}),
        CONVERSATIONS_HTTP_CLI_RELAY_PORT: String(options.relayPort),
        CONVERSATIONS_HTTP_APP_PORT: String(options.appPort),
        CONVERSATIONS_HTTP_AI_PORT: String(options.aiPort),
        CONVERSATIONS_HTTP_FIXTURE_ROOT: fixtureRoot,
      },
    });
    const summary = summarize(record.stdout);
    host.assert(
      record.exit === 0,
      `the mounted CLI scenario exited ${record.exit}: ${summary.firstFailure ?? 'no failing check'}`,
    );
    host.assert(summary.failed === 0, `the mounted CLI scenario failed a check: ${summary.firstFailure}`);
    host.assert(
      summary.cliChecks > 0,
      'the mounted CLI scenario printed no pass line from its own lane',
    );
    return summary;
  });

  host.emit({
    pending: [...host.pending, ...CLI_PENDING],
    inputs: {
      repo: options.repo,
      commit: options.sha,
      scenario: options.scenario,
      assistantPython: options.assistantPython,
      sdkPython: options.sdkPython,
      consumer: options.consumer,
      compiledApi: options.compiledApi,
      appPort: options.appPort,
      aiPort: options.aiPort,
      relayPort: options.relayPort,
      databases: 2,
      //: The `node-quickstart` scenario's caller is named here too, so the report says which tarball
      //: and which compiler that one ordinary Node run was driven with. Nothing else reads them.
      nodeTarball: options.nodeTarball ?? null,
      tsc: options.tsc ?? null,
    },
    source: host.sourceSummary(),
    cli: outcome ?? null,
  });
}
