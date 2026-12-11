/**
 * The `journey` group: one ordinary mounted case, driven by the installed Python SDK.
 *
 * This group is the composition, not a second harness. Everything it needs is an external input the
 * operator supplies, and everything it observes belongs to the checked-in HTTP fixture driver:
 *
 *  * `http-fixture-acceptance.mjs` in this repository is spawned on a compiled tree that is *outside*
 *    the checkout, with the opt-in switch of its installed Python lane named and nothing else. That
 *    driver keeps its own preconditions, deterministic assistant, flag-off publication, offline signed
 *    provisioning, named booking ledger, restart and close, and the default Node and `curl` walk;
 *  * the lane's own half — its private pipe, its read-only scoped observations, its one pre-stop
 *    observation-and-restart action and its after-read counts — is `mounted-lifecycle.mjs` beside
 *    this module. The driver injects the lifecycle it shares and nothing else, so the item 21 code is
 *    exactly what runs when the switch is named and is not reached at all when it is not;
 *  * the Python case itself lives in `lifecycle_journey.py` beside this module and is executed by the
 *    *installed* SDK's own venv interpreter, so what is exercised is the distribution an operator
 *    installed rather than this tree's `src` layout. That interpreter also carries the oracle's YAML
 *    reader, because the case reads its contract out of its own installation instead of being handed
 *    one, and it has to read the accepted pin to accept those bytes;
 *  * the two databases are fresh ones the operator provisions and migrates per scenario. They are
 *    read from the environment only, never from a flag, and this group prints no DSN, database name,
 *    credential or subject — only counts, booleans and digests;
 *  * the ports are the group's own distinct literals (16482 and 16481 by default), so a journey run
 *    can sit beside a default driver run on 16472/16471 without either binding the other's listener.
 *
 * The operator's setup, per scenario, is the driver's own documented one — two fresh loopback
 * databases, one migrated application database and one empty provider ledger with
 * `fixture-issuance-ledger.sql` applied — plus a compiled `apps/api/dist` tree and one external
 * project that installed the packed Node client:
 *
 *   pnpm build
 *   DATABASE_URL=postgresql://...@127.0.0.1:5432/teekirol_conversations_journey \
 *     pnpm db:migrate:deploy
 *   psql "postgresql://...@127.0.0.1:5432/teekirol_provider_journey" -v ON_ERROR_STOP=1 \
 *     -f tests/acceptance/conversations/fixture-issuance-ledger.sql
 *
 *   CONVERSATIONS_JOURNEY_APPLICATION_DSN=postgresql://.../teekirol_conversations_journey \
 *   CONVERSATIONS_JOURNEY_LEDGER_DSN=postgresql://.../teekirol_provider_journey \
 *     node tests/acceptance/conversations-python/run.mjs journey \
 *       --repo "$REPO" --sha "$SDK_SHA" --contract-blob "$CONTRACT_BLOB" \
 *       --assistant-python /abs/assistant-venv/bin/python \
 *       --sdk-python /abs/sdk-venv/bin/python \
 *       --http-consumer /abs/npm-consumer \
 *       --work /abs/private/scratch --report /abs/private/journey.json
 *
 * The compiled tree is this worktree's own `apps/api/dist`, which is why a `--compiled-api` is
 * refused here instead of being read as the tree that ran.
 *
 * Not covered here, by design: the installed console script's own loss and restart scenarios are the
 * separate `cli` group beside this one, so the two compositions never share a database pair, a
 * listener or a count. Reported as pending rather than attempted: the item 20 aggregate command and
 * any mounted observation the accepted contract does not declare.
 */

import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const JOURNEY_RELATIVE = "tests/acceptance/conversations-python";
/** The one adapter the driver may execute; the switch is this exact repository-relative path. */
const ADAPTER_RELATIVE = `${JOURNEY_RELATIVE}/lifecycle_journey.py`;
/** The item 21 seam the driver dispatches its opt-in lane to, and the reading that lane uses. */
const LIFECYCLE_MODULE_RELATIVE = `${JOURNEY_RELATIVE}/mounted-lifecycle.mjs`;
const ORACLE_RELATIVE = `${JOURNEY_RELATIVE}/wire_oracle.py`;
const DRIVER_RELATIVE = "tests/acceptance/conversations/http-fixture-acceptance.mjs";
const COMPILED_API_RELATIVE = "apps/api/dist";
/** The compiled entries the driver starts and provisions with, all inside a build tree. */
const COMPILED_ENTRIES = [
  "main.js",
  "conversations/provision.js",
  "conversations/database-url.js",
  "conversations/handoff-copy.js",
];
/** The two loopback ports this group binds by default: the driver's own pair is 16472/16471. */
const DEFAULT_APP_PORT = "16482";
const DEFAULT_AI_PORT = "16481";

/**
 * What the group leaves to later batches instead of pretending to have run it.
 *
 * The installed console script's own loss and restart scenarios are not pending work of this group:
 * they are the separate `cli` group, which owns its own fresh database pair and its own listeners.
 */
export const JOURNEY_PENDING = [];

/** One literal loopback DSN, read from the environment only. */
function environmentDsn(assert, name) {
  const raw = process.env[name]?.trim() ?? "";
  assert(raw !== "", `${name} must name a fresh loopback database (it is never a flag)`);
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    assert(false, `${name} is not a PostgreSQL URL`);
  }
  assert(
    parsed.protocol === "postgresql:" || parsed.protocol === "postgres:",
    `${name} is not a PostgreSQL URL`,
  );
  assert(
    ["127.0.0.1", "::1", "[::1]"].includes(parsed.hostname),
    `${name} must name a literal numeric loopback address`,
  );
  const database = parsed.pathname.replace(/^\//u, "");
  assert(database !== "", `${name} names no database`);
  return { raw, database };
}

/** One literal loopback port from the environment, or this group's own default. */
function environmentPort(assert, name, fallback) {
  const raw = (process.env[name]?.trim() ?? "") || fallback;
  assert(/^[0-9]{4,5}$/u.test(raw), `${name} must be one decimal loopback port`);
  const port = Number(raw);
  assert(port > 0 && port <= 65_535, `${name} is not a port`);
  return port;
}

/**
 * The observing oracle is the reviewed one, and not a second reading beside it.
 *
 * The mounted case judges real wire bytes, so the code that judges them has to be the code the phase
 * 6 contract group already tests: the strict closed-keyword validator of `accepted_contract_support`,
 * loaded with that module's duplicate-key-safe loader from the bytes the installation ships. This is a
 * source assertion made before the group binds anything, and it fails if the adapter ever grows a
 * walker of its own again — a private walker is exactly what once let a synthetic non-scalar cursor
 * through, because the case that would have caught it had been written against the other reading.
 */
function assertSharedOracle(assert, repo) {
  const source = readFileSync(path.join(repo, ORACLE_RELATIVE), "utf8");
  assert(
    source.includes("import accepted_contract_support as support"),
    `${ORACLE_RELATIVE} must import the reviewed accepted-contract oracle`,
  );
  for (const call of ["support.Validator(", "support.load_contract(", "support.load_pin("]) {
    assert(source.includes(call), `${ORACLE_RELATIVE} must delegate to ${call.slice(0, -1)}`);
  }
  assert(
    !source.includes("def _validate("),
    `${ORACLE_RELATIVE} must not keep a schema walker of its own`,
  );
  assert(
    source.includes("resources.files(CONTRACT_PACKAGE)"),
    `${ORACLE_RELATIVE} must read the artifact the installation ships`,
  );
}

/**
 * Resolve the group's own inputs: the exact checkout, the installed interpreters, the external Node
 * installation, a compiled tree, and the operator's fresh database pair.
 */
export function resolveJourneyOptions(options, host) {
  const { assert, inputs } = host;
  const resolved = {
    group: options.group,
    sha: inputs.selected(options, "sha"),
    contractBlob: inputs.selected(options, "contractBlob"),
    repo: path.resolve(inputs.optionalValue(options, "repo") ?? host.repoFromScript),
    assistantPython: inputs.requiredPath(
      options,
      "assistantPython",
      "the assistant interpreter",
    ),
    sdkPython: inputs.requiredPath(
      options,
      "sdkPython",
      "the installed SDK venv interpreter",
    ),
    consumer: inputs.requiredPath(
      options,
      "consumer",
      "the external Node consumer directory",
    ),
    work: path.resolve(inputs.optionalValue(options, "work") ?? tmpdir()),
    report: inputs.optionalValue(options, "report"),
  };
  resolved.locks = path.join(resolved.repo, "packages/conversations-python/locks");
  assert(
    realpathSync(resolved.repo) === realpathSync(host.repoFromScript),
    `--repo must be the worktree containing this script (${host.repoFromScript})`,
  );
  const outsideCheckout = (key, value) =>
    assert(
      value !== resolved.repo && !value.startsWith(`${resolved.repo}${path.sep}`),
      `--${key} must be outside the checkout: ${value}`,
    );
  outsideCheckout("http-consumer", resolved.consumer);
  outsideCheckout("work", resolved.work);
  assert(
    /^[0-9a-f]{40}$/u.test(resolved.sha ?? ""),
    `--sha must be one full 40-character commit id, got ${inputs.shownValue(options, "sha")}`,
  );
  assert(
    /^[0-9a-f]{40}$/u.test(resolved.contractBlob ?? ""),
    `--contract-blob must be one full Git blob id, got ${inputs.shownValue(options, "contractBlob")}`,
  );
  for (const [flag, value] of [
    ["assistant-python", resolved.assistantPython],
    ["sdk-python", resolved.sdkPython],
  ]) {
    assert(existsSync(value), `--${flag} does not exist: ${value}`);
  }
  assert(
    existsSync(
      path.join(resolved.consumer, "node_modules", "@teekirol", "conversations", "package.json"),
    ),
    `${inputs.origin(options, "consumer")} holds no installed Node client: ${resolved.consumer}`,
  );
  //: The driver starts this worktree's own compiled tree (`apps/api/dist`), so that is the tree this
  //: group checks and runs. A caller-supplied build directory is refused rather than silently
  //: ignored: nothing here may claim to have run a tree it did not start.
  assert(
    inputs.optionalValue(options, "compiledApi") === undefined,
    `${inputs.origin(options, "compiledApi")} is not an input of the journey group: it runs this worktree's own apps/api/dist`,
  );
  resolved.compiledApi = path.join(resolved.repo, COMPILED_API_RELATIVE);
  for (const entry of COMPILED_ENTRIES) {
    assert(
      existsSync(path.join(resolved.compiledApi, entry)),
      `the compiled entry ${entry} is missing from ${resolved.compiledApi}: run \`pnpm build\` first`,
    );
  }
  assert(
    existsSync(path.join(resolved.repo, ADAPTER_RELATIVE)),
    `the fixed Python adapter is missing from this checkout: ${ADAPTER_RELATIVE}`,
  );
  assert(
    existsSync(path.join(resolved.repo, LIFECYCLE_MODULE_RELATIVE)),
    `the item 21 lifecycle module is missing from this checkout: ${LIFECYCLE_MODULE_RELATIVE}`,
  );
  assertSharedOracle(assert, resolved.repo);
  assert(
    existsSync(path.join(resolved.repo, DRIVER_RELATIVE)),
    `the mounted fixture driver is missing from this checkout: ${DRIVER_RELATIVE}`,
  );
  const application = environmentDsn(assert, "CONVERSATIONS_JOURNEY_APPLICATION_DSN");
  const ledger = environmentDsn(assert, "CONVERSATIONS_JOURNEY_LEDGER_DSN");
  assert(
    application.database !== ledger.database,
    "the group needs two different databases: one migrated application database and one provider ledger",
  );
  resolved.applicationDsn = application.raw;
  resolved.ledgerDsn = ledger.raw;
  resolved.appPort = environmentPort(assert, "CONVERSATIONS_JOURNEY_APP_PORT", DEFAULT_APP_PORT);
  resolved.aiPort = environmentPort(assert, "CONVERSATIONS_JOURNEY_AI_PORT", DEFAULT_AI_PORT);
  assert(resolved.appPort !== resolved.aiPort, "the application and assistant ports must differ");
  return resolved;
}

/** Count the driver's own check lines, so the group reports what really ran. */
function summarize(stdout) {
  const lines = String(stdout ?? "").split("\n");
  const passed = lines.filter((line) => line.startsWith("PASS  "));
  const failed = lines.filter((line) => line.startsWith("FAIL  "));
  const preStop = lines.filter((line) =>
    /^python lane  the turn was occupied when sampled count=1 accepted=true msg_eq=true adm_eq=true rcpt_principal_eq=true conv_principal_eq=true company_eq=true start_key_eq=true$/u.test(line),
  );
  return {
    passed: passed.length,
    failed: failed.length,
    pythonChecks: passed.filter((line) => line.startsWith("PASS  python:")).length,
    firstFailure: failed[0]?.slice(0, 200) ?? null,
    preStop,
  };
}

/**
 * Run the opt-in ordinary Python child on the compiled tree and report its checks.
 *
 * The driver is spawned from this group's external work root with a child environment of its own:
 * the database pair, the interpreter, the external installation, the ports, the fixture root and the
 * fixed opt-in switch. Nothing of those travels as an argument, so no credential or DSN can reach a
 * process listing or a recorded command line.
 */
export function journeyGroup(options, host) {
  const { assert, check, progress, state } = host;
  const checkout = check("journey:checkout", host.checkoutCheck);
  const source = check("journey:exact-commit", host.exactCommitCheck);
  if (!checkout || !source) {
    host.emit({
      skipped: ["the journey was not attempted because its checkout inputs failed"],
      pending: [...host.pending, ...JOURNEY_PENDING],
    });
    return;
  }

  const fixtureRoot = mkdtempSync(path.join(state.work, "python-journey-fixture-"));
  progress(`journey: fixture root ${fixtureRoot}`);
  const outcome = check("journey:driver", () => {
    const record = host.run(process.execPath, [path.join(options.repo, DRIVER_RELATIVE)], {
      cwd: state.work,
      timeout: 900_000,
      env: {
        DATABASE_URL: options.applicationDsn,
        CONVERSATIONS_FIXTURE_LEDGER_DSN: options.ledgerDsn,
        CONVERSATIONS_HTTP_CONSUMER_DIR: options.consumer,
        CONVERSATIONS_HTTP_PYTHON: options.assistantPython,
        CONVERSATIONS_HTTP_SDK_PYTHON: options.sdkPython,
        CONVERSATIONS_HTTP_PYTHON_JOURNEY: ADAPTER_RELATIVE,
        CONVERSATIONS_HTTP_APP_PORT: String(options.appPort),
        CONVERSATIONS_HTTP_AI_PORT: String(options.aiPort),
        CONVERSATIONS_HTTP_FIXTURE_ROOT: fixtureRoot,
      },
    });
    const summary = summarize(record.stdout);
    assert(
      record.exit === 0,
      `the mounted Python journey exited ${record.exit}: ${summary.firstFailure ?? "no failing check"}`,
    );
    assert(summary.failed === 0, `the mounted Python journey failed a check: ${summary.firstFailure}`);
    assert(summary.preStop.length === 1, "the mounted Python journey did not retain one scoped occupied sample");
    assert(
      summary.pythonChecks > 0,
      "the mounted Python journey printed no pass line from its own lane",
    );
    return summary;
  });

  host.emit({
    pending: [...host.pending, ...JOURNEY_PENDING],
    inputs: {
      repo: options.repo,
      commit: options.sha,
      assistantPython: options.assistantPython,
      sdkPython: options.sdkPython,
      consumer: options.consumer,
      compiledApi: options.compiledApi,
      appPort: options.appPort,
      aiPort: options.aiPort,
      databases: 2,
    },
    source: host.sourceSummary(),
    journey: outcome ?? null,
  });
}
