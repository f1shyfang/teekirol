#!/usr/bin/env node
/**
 * Provisional phase 5 acceptance harness for the Conversations Python SDK.
 *
 * Three groups exist. `package`, implemented here, is the external artifact-identity
 * group.
 * It first requires the exact supplied commit at HEAD with a clean work tree,
 * because the helper, the hash locks and the consumer sources are read from that
 * tree, then stages the tracked package twice from that commit, builds and compares
 * the canonical sdist and the direct and sdist-derived wheels, inspects those
 * archives independently, consumes the wheel and the sdist offline from hash
 * locks, and type-checks a strict external consumer pair. Nothing is mounted,
 * compiled, published or fetched: every input is a path, the network is never
 * used and every subprocess runs outside the checkout.
 *
 * The harness is deliberately thin. Git, `pip` and the interpreter lanes do the
 * work; `packages/conversations-python/tools/build_dist.py` owns staging, the
 * RECORD check, the archive inspection and the direct-file hash locks, and the
 * consumers under `consumers/` hold the runtime and typing observations, which are
 * copied into the private work root and executed only from there.
 *
 * Run it from an external working directory, with the absolute script path and a
 * clean exact checkout, e.g.:
 *
 *   cd "$EXTERNAL_SCRATCH"
 *   SDK_SHA="$(git -C "$REPO" rev-parse HEAD)"
 *   CONTRACT_BLOB=43c5aa1c45f108a6864777f9358818098933b15c
 *   node "$REPO/tests/acceptance/conversations-python/run.mjs" package \
 *     --repo "$REPO" --sha "$SDK_SHA" --contract-blob "$CONTRACT_BLOB" \
 *     --python-312 /abs/python3.12 --python-314 /abs/python3.14 \
 *     --python-311 /abs/python3.11 --uv /abs/uv \
 *     --wheelhouses /abs/phase1/wheelhouses \
 *     --bootstrap /abs/provenance/bootstrap \
 *     --work /abs/private/scratch --report /abs/private/package.json
 *
 * Those are two independent identities. `--sha` is the commit under test, which
 * has to be exactly what `git rev-parse HEAD` reports in this work tree, while
 * `--contract-blob` is the independently reviewed YAML blob, written above as the
 * literal `43c5aa1c45f108a6864777f9358818098933b15c` so it can never be derived
 * from the commit under test. A blob is read one of two ways and nothing else: it
 * is the frozen phase 3 baseline recorded by the reviewed toolchain lock, or it is
 * the revision the hand-written `accepted-contract.json` pin at that commit names,
 * in its own bytes, digest, length and provenance. Anything else is refused. The
 * working directory must be outside the checkout, and so must `--work`.
 *
 * Every input is also accepted through the environment variable named beside it in
 * `ENV_INPUTS`, so the same invocation can be written without any path on the
 * command line. Those assignments have to reach `node`, so `cd` stands on a line of
 * its own *before* them:
 *
 *   cd "$EXTERNAL_SCRATCH"
 *   CONVERSATIONS_REPO="$REPO" \
 *   CONVERSATIONS_SDK_SHA="$(git -C "$REPO" rev-parse HEAD)" \
 *   CONVERSATIONS_CONTRACT_BLOB=43c5aa1c45f108a6864777f9358818098933b15c \
 *   CONVERSATIONS_WORK=/abs/private/scratch \
 *   CONVERSATIONS_REPORT=/abs/private/package.json \
 *   CONVERSATIONS_PYTHON_312=/abs/python3.12 \
 *   CONVERSATIONS_PYTHON_314=/abs/python3.14 \
 *   CONVERSATIONS_PYTHON_311=/abs/python3.11 \
 *   CONVERSATIONS_UV=/abs/uv \
 *   CONVERSATIONS_WHEELHOUSES=/abs/phase1/wheelhouses \
 *   CONVERSATIONS_BOOTSTRAP_WHEELHOUSE=/abs/provenance/bootstrap \
 *   node "$REPO/tests/acceptance/conversations-python/run.mjs" package
 *
 * An explicit flag always wins over the environment variable for the same input,
 * even when the flag carries an empty value, which is then refused as missing just
 * like an absent one. A missing value fails with a message naming both the flag and
 * the variable, and every other refusal names the input it actually read. The six
 * inputs that must exist on disk are `--uv`, `--wheelhouses`, `--bootstrap` and the
 * three interpreter lanes; each value is tested exactly as written, so a relative
 * path is refused instead of resolved. The final JSON record goes to stdout and,
 * with `--report PATH`, to that file too.
 *
 * Not in scope, and reported as pending rather than attempted: the item 20 aggregate
 * command, the Node quickstart's own CLI lane through the packed tarball, the mounted
 * refusal of a malformed or non-token page query, and any mounted observation the
 * accepted contract does not declare.
 *
 * The second group, `contract`, is the read-only comparison in
 * `contract-group.mjs`: it drives both installed clients over the fixed vectors,
 * captures what each one dispatches and reads those bytes back with this
 * checkout's compiled server decoder. It needs the same exact clean commit and
 * these four paths, all of which must exist:
 *
 *   node "$REPO/tests/acceptance/conversations-python/run.mjs" contract \
 *     --repo "$REPO" --sha "$SDK_SHA" --contract-blob "$CONTRACT_BLOB" \
 *     --sdk-python /abs/dev-venv/bin/python \
 *     --http-consumer /abs/consumer --compiled-api /abs/build/apps/api/dist \
 *     --work /abs/private/scratch --report /abs/private/contract.json
 *
 * The third group, `journey`, is the mounted composition in `journey-group.mjs`:
 * it spawns the checked-in HTTP fixture driver in its opt-in installed-Python mode
 * on a compiled tree, so one ordinary case is driven by the installed Python
 * distribution while the driver keeps its own assistant, provisioning, restart,
 * ledger and read-only observations. The operator supplies a fresh database pair
 * for each scenario in the environment — never on the command line — and the group
 * binds its own distinct loopback ports, so it can run beside a default driver run:
 *   cd "$EXTERNAL_SCRATCH"
 *
 *   CONVERSATIONS_JOURNEY_APPLICATION_DSN=postgresql://...@127.0.0.1:5432/app_journey \
 *   CONVERSATIONS_JOURNEY_LEDGER_DSN=postgresql://...@127.0.0.1:5432/provider_journey \
 *     node "$REPO/tests/acceptance/conversations-python/run.mjs" journey \
 *       --repo "$REPO" --sha "$SDK_SHA" --contract-blob "$CONTRACT_BLOB" \
 *       --assistant-python /abs/assistant-venv/bin/python \
 *       --sdk-python /abs/sdk-venv/bin/python \
 *       --http-consumer /abs/consumer \
 *       --work /abs/private/scratch --report /abs/private/journey.json
 *
 * The compiled tree of that group is this worktree's own `apps/api/dist`, built by
 * `pnpm build` at the exact commit under test, so `--compiled-api` is refused there
 * instead of being read as the tree that ran.
 *
 * The fourth group, `cli`, is the mounted console-script composition in `cli-group.mjs`:
 * it spawns the same driver with the opt-in switch of its installed CLI lane and exactly
 * one scenario of that lane, so the actual installed console entry — or the packaged
 * example the wheel ships — is driven at a caller boundary through a fixture-only
 * loopback relay that forwards every request unchanged and drops one completed successful
 * answer. One invocation is one scenario, `--scenario lost-start|lost-send|lost-proof|example`,
 * with a fresh database pair the operator names in the environment and this group's own
 * distinct loopback ports:
 *   cd "$EXTERNAL_SCRATCH"
 *
 *   CONVERSATIONS_CLI_APPLICATION_DSN=postgresql://...@127.0.0.1:5432/app_cli \
 *   CONVERSATIONS_CLI_LEDGER_DSN=postgresql://...@127.0.0.1:5432/provider_cli \
 *     node "$REPO/tests/acceptance/conversations-python/run.mjs" cli \
 *       --repo "$REPO" --sha "$SDK_SHA" --contract-blob "$CONTRACT_BLOB" \
 *       --scenario lost-start \
 *       --assistant-python /abs/assistant-venv/bin/python \
 *       --sdk-python /abs/sdk-venv/bin/python \
 *       --http-consumer /abs/consumer \
 *       --work /abs/private/scratch --report /abs/private/cli.json
 *
 * `--contract-blob` (or `CONVERSATIONS_CONTRACT_BLOB`) is the independently reviewed YAML
 * blob for every group that mounts something, `journey` and `cli` included: it is one full
 * 40-character Git blob id, it is checked against the commit under test before any fixture
 * I/O, and it is never derived from the commit itself.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  CONTRACT_PENDING,
  contractGroup,
  resolveContractOptions,
} from "./contract-group.mjs";
import { CLI_PENDING, cliGroup, resolveCliOptions } from "./cli-group.mjs";
import { JOURNEY_PENDING, journeyGroup, resolveJourneyOptions } from "./journey-group.mjs";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ACCEPTANCE_DIR = path.dirname(SCRIPT_PATH);
const CONSUMERS_DIR = path.join(ACCEPTANCE_DIR, "consumers");
const REPO_FROM_SCRIPT = path.resolve(ACCEPTANCE_DIR, "..", "..", "..");
const PACKAGE_RELATIVE = "packages/conversations-python";
const HELPER_RELATIVE = `${PACKAGE_RELATIVE}/tools/build_dist.py`;
const LOCKS_RELATIVE = `${PACKAGE_RELATIVE}/locks`;
const CONTRACT_RELATIVE = "packages/conversations/openapi/v1.yaml";
const CONTRACT_STAGE_PATH = "src/teekirol_conversations/openapi/v1.yaml";
const ACCEPTANCE_RELATIVE = "tests/acceptance/conversations-python";
const PIN_RELATIVE = `${ACCEPTANCE_RELATIVE}/accepted-contract.json`;
const LANES = ["312", "314"];
const CLOSURES = ["runtime", "dev"];
//: The consumer sources are staged byte-for-byte into the private external work
//: directory and executed from there, so no subprocess reads a file in the tree.
const CONSUMER_FILES = ["runtime_consumer.py", "typed_consumer.py", "typed_consumer_reject.py"];

const ENV_INPUTS = {
  sha: "CONVERSATIONS_SDK_SHA",
  contractBlob: "CONVERSATIONS_CONTRACT_BLOB",
  repo: "CONVERSATIONS_REPO",
  uv: "CONVERSATIONS_UV",
  wheelhouses: "CONVERSATIONS_WHEELHOUSES",
  bootstrap: "CONVERSATIONS_BOOTSTRAP_WHEELHOUSE",
  work: "CONVERSATIONS_WORK",
  report: "CONVERSATIONS_REPORT",
  python312: "CONVERSATIONS_PYTHON_312",
  python314: "CONVERSATIONS_PYTHON_314",
  python311: "CONVERSATIONS_PYTHON_311",
  sdkPython: "CONVERSATIONS_SDK_PYTHON",
  consumer: "CONVERSATIONS_HTTP_CONSUMER_DIR",
  compiledApi: "CONVERSATIONS_COMPILED_API",
  assistantPython: "CONVERSATIONS_ASSISTANT_PYTHON",
  scenario: "CONVERSATIONS_CLI_SCENARIO",
};

//: The explicit flag of every input, so the parser and the diagnostics share one
//: spelling and an environment value is never mistaken for a command-line value.
const FLAGS = {
  sha: "--sha",
  contractBlob: "--contract-blob",
  repo: "--repo",
  uv: "--uv",
  wheelhouses: "--wheelhouses",
  bootstrap: "--bootstrap",
  work: "--work",
  report: "--report",
  python312: "--python-312",
  python314: "--python-314",
  python311: "--python-311",
  sdkPython: "--sdk-python",
  consumer: "--http-consumer",
  compiledApi: "--compiled-api",
  assistantPython: "--assistant-python",
  scenario: "--scenario",
};

const PENDING = [
  "item 20 aggregate command over every group",
];

const checks = [];
const runs = [];
const failures = [];
const state = {};
const cache = {};

class HarnessError extends Error {}

function assert(condition, message) {
  if (!condition) throw new HarnessError(message);
}

function progress(message) {
  process.stderr.write(`${message}\n`);
}

function check(name, body) {
  progress(`- ${name}`);
  try {
    const detail = body();
    checks.push({ name, status: "pass", detail: detail ?? null });
    return detail;
  } catch (error) {
    const message = error instanceof HarnessError ? error.message : `${error.name}: ${error.message}`;
    failures.push(name);
    checks.push({ name, status: "fail", detail: message });
    progress(`  failed: ${message}`);
    return null;
  }
}

function parseArguments(argv) {
  const options = {};
  const names = Object.fromEntries(
    Object.entries(FLAGS).map(([key, flag]) => [flag, key]),
  );
  const rest = [...argv];
  while (rest.length > 0) {
    const token = rest.shift();
    if (!token.startsWith("--")) {
      assert(!options.group, `unexpected extra argument ${token}`);
      options.group = token;
      continue;
    }
    const key = names[token];
    assert(key, `unknown option ${token}`);
    const value = rest.shift();
    assert(value !== undefined && !value.startsWith("--"), `${token} needs a value`);
    options[key] = value;
  }
  assert(options.group, "one group name is required (package, contract, journey, cli)");
  return options;
}

function selected(options, key) {
  //: An explicit flag always wins over the environment variable of the same input,
  //: and an empty flag value still wins: it is refused as missing below instead of
  //: silently falling back to a valid environment value.
  const flag = options[key];
  if (typeof flag === "string") return flag;
  return process.env[ENV_INPUTS[key]];
}

function origin(options, key) {
  //: The exact spelling a refusal is about, so a diagnostic never points at the
  //: environment variable for a value that came from the flag, or the reverse.
  if (typeof options[key] === "string") return FLAGS[key];
  if (process.env[ENV_INPUTS[key]] !== undefined) return ENV_INPUTS[key];
  return `${FLAGS[key]} or ${ENV_INPUTS[key]}`;
}

function requiredValue(options, key, what) {
  const raw = selected(options, key);
  assert(
    raw !== undefined && raw.trim().length > 0,
    `${what} is required: pass ${FLAGS[key]} PATH or set ${ENV_INPUTS[key]}`,
  );
  return raw;
}

function requiredPath(options, key, what) {
  const raw = requiredValue(options, key, what);
  //: The raw value is tested, not ``path.resolve(raw)``: resolving would turn any
  //: relative value into an absolute one and accept it.
  assert(
    path.isAbsolute(raw),
    `${what} must be an absolute path, got ${origin(options, key)} ${raw}`,
  );
  return raw;
}

function optionalValue(options, key) {
  //: An optional input is absent when neither spelling supplied it, and a blank
  //: value is refused instead of being read as the default.
  const raw = selected(options, key);
  if (raw === undefined) return undefined;
  assert(
    raw.trim().length > 0,
    `${FLAGS[key]} is blank: omit it or give a value (or set ${ENV_INPUTS[key]})`,
  );
  return raw;
}

function shownValue(options, key) {
  //: The value a diagnostic quotes, with the spelling it actually came from.
  const raw = selected(options, key);
  if (raw === undefined) return `nothing (${FLAGS[key]} or ${ENV_INPUTS[key]})`;
  if (raw.trim().length === 0) return `a blank value from ${origin(options, key)}`;
  return `${raw} from ${origin(options, key)}`;
}

function resolveOptions(options) {
  const resolved = {
    group: options.group,
    sha: selected(options, "sha"),
    contractBlob: selected(options, "contractBlob"),
    repo: path.resolve(optionalValue(options, "repo") ?? REPO_FROM_SCRIPT),
    uv: requiredPath(options, "uv", "the uv executable"),
    wheelhouses: requiredPath(options, "wheelhouses", "the wheelhouse root"),
    bootstrap: requiredPath(options, "bootstrap", "the bootstrap wheelhouse"),
    work: path.resolve(optionalValue(options, "work") ?? tmpdir()),
    report: optionalValue(options, "report"),
    python: {
      312: requiredPath(options, "python312", "the CPython 3.12 interpreter"),
      314: requiredPath(options, "python314", "the CPython 3.14 interpreter"),
      311: requiredPath(options, "python311", "the below-floor CPython 3.11 interpreter"),
    },
  };
  //: The helper and the consumer sources are read and staged from `--repo`, so a
  //: different worktree could attest bytes this checkout never produced. The
  //: selected repository must therefore be the physical worktree holding this
  //: script; symlink aliases to it stay supported because both sides are
  //: canonicalized before they are compared.
  const physicalRepo = realpathSync(resolved.repo);
  const scriptRepo = realpathSync(REPO_FROM_SCRIPT);
  assert(
    physicalRepo === scriptRepo,
    `--repo must be the worktree containing this script (${scriptRepo}), got ${physicalRepo}`,
  );
  assert(
    /^[0-9a-f]{40}$/.test(resolved.sha ?? ""),
    `--sha must be one full 40-character commit id, got ${shownValue(options, "sha")}`,
  );
  assert(
    /^[0-9a-f]{40}$/.test(resolved.contractBlob ?? ""),
    `--contract-blob must be one full Git blob id, got ${shownValue(options, "contractBlob")}`,
  );
  for (const key of ["uv", "wheelhouses", "bootstrap"]) {
    assert(
      path.isAbsolute(resolved[key]),
      `${FLAGS[key]} must be an absolute path (or ${ENV_INPUTS[key]})`,
    );
    assert(
      existsSync(resolved[key]),
      `${origin(options, key)} does not exist: ${resolved[key]}`,
    );
  }
  for (const lane of LANES) {
    const interpreter = resolved.python[lane];
    assert(
      path.isAbsolute(interpreter) && existsSync(interpreter),
      `the py${lane} interpreter does not exist: ${interpreter} (${origin(options, `python${lane}`)})`,
    );
  }
  assert(
    existsSync(resolved.python["311"]),
    `the below-floor interpreter does not exist: ${resolved.python["311"]} (${origin(options, "python311")})`,
  );
  resolved.helper = path.join(resolved.repo, HELPER_RELATIVE);
  resolved.locks = path.join(resolved.repo, LOCKS_RELATIVE);
  assert(existsSync(resolved.helper), `the staging helper is missing: ${resolved.helper}`);
  const insideCheckout = (target) =>
    target === resolved.repo || target.startsWith(`${resolved.repo}${path.sep}`);
  assert(!insideCheckout(resolved.work), "the work root is inside the checkout");
  return resolved;
}

const CHILD_BASE_ENV = {
  LANG: "C.UTF-8",
  LC_ALL: "C.UTF-8",
  TZ: "UTC",
  PYTHONNOUSERSITE: "1",
  PYTHONDONTWRITEBYTECODE: "1",
  PIP_CONFIG_FILE: "/dev/null",
  PIP_DISABLE_PIP_VERSION_CHECK: "1",
  PIP_NO_INPUT: "1",
};

function run(file, args, settings = {}) {
  const cwd = settings.cwd ?? state.work;
  assert(
    cwd !== state.repo && !cwd.startsWith(`${state.repo}${path.sep}`),
    `a subprocess would run inside the checkout: ${cwd}`,
  );
  const environment = {};
  for (const [key, value] of Object.entries({
    ...CHILD_BASE_ENV,
    PATH: settings.path ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: state.home,
    TMPDIR: state.tmp,
    ...settings.env,
  })) {
    if (value !== undefined && value !== null) environment[key] = String(value);
  }
  const started = Date.now();
  const result = spawnSync(file, args, {
    cwd,
    env: environment,
    encoding: settings.binary ? "buffer" : "utf8",
    maxBuffer: 128 * 1024 * 1024,
    timeout: settings.timeout ?? 900_000,
  });
  if (result.error) throw new HarnessError(`${file} did not start: ${result.error.message}`);
  const record = {
    command: [file, ...args].join(" "),
    cwd,
    exit: result.status,
    durationMs: Date.now() - started,
    stdout: settings.binary ? "" : (result.stdout ?? ""),
    stderr: settings.binary ? "" : (result.stderr ?? ""),
    buffer: settings.binary ? (result.stdout ?? Buffer.alloc(0)) : null,
  };
  runs.push({
    command: record.command,
    cwd: record.cwd,
    exit: record.exit,
    durationMs: record.durationMs,
    stderrTail: settings.binary ? "" : record.stderr.slice(-2000),
  });
  if (settings.exit !== undefined && record.exit !== settings.exit) {
    throw new HarnessError(
      `${record.command} exited ${record.exit}, expected ${settings.exit}: ` +
        `${settings.binary ? "" : record.stderr.trim().slice(-1200)}`,
    );
  }
  return record;
}

function git(args, settings = {}) {
  return run("git", ["-C", state.repo, ...args], {
    ...settings,
    // This gate only reads the tree; never take optional locks in it.
    env: { GIT_OPTIONAL_LOCKS: "0", ...(settings.env ?? {}) },
  });
}

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function listFiles(directory) {
  return readdirSync(directory).sort();
}

function parseInventory(file) {
  const entries = new Map();
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const match = /^([0-9a-f]{64})\s+(\S+)$/.exec(line.trim());
    assert(match, `unparsable inventory line in ${path.basename(file)}: ${line}`);
    entries.set(match[2], match[1]);
  }
  return entries;
}

function parseJson(result, label) {
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new HarnessError(
      `${label} did not print one JSON record: ${result.stdout.slice(0, 400)}`,
    );
  }
}

function deepEqual(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function venvPython(venv) {
  return path.join(venv, "bin", "python");
}

function bootstrapVenv(venv, interpreter) {
  run(interpreter, ["-I", "-m", "venv", "--without-pip", venv], { exit: 0 });
  const python = venvPython(venv);
  run(
    state.uv,
    [
      "pip", "install", "--no-config", "--offline", "--no-cache",
      "--no-python-downloads", "--python", python, "--no-index",
      "--only-binary", ":all:", "--require-hashes",
      "--find-links", state.bootstrap, "-r", path.join(state.locks, "bootstrap.lock"),
    ],
    { exit: 0 },
  );
  const version = run(python, ["-I", "-m", "pip", "--version"], { exit: 0 });
  return { venv, python, pip: version.stdout.trim() };
}

function installLocked(python, wheelhouse, locked, settings = {}) {
  const binaries = settings.wheelsOnly === false ? [] : ["--only-binary=:all:"];
  return run(
    python,
    [
      "-I", "-m", "pip", "--isolated", "install", "--no-index", "--no-cache-dir",
      ...binaries, ...(settings.extra ?? []), "--find-links", wheelhouse,
      "--require-hashes", ...locked.flatMap((file) => ["-r", file]),
    ],
    { exit: 0 },
  );
}

function inspectInterpreter(interpreter, expression) {
  return JSON.parse(run(interpreter, ["-I", "-c", expression], { exit: 0 }).stdout);
}

function blobAt(commit, relative) {
  return git(["rev-parse", `${commit}:${relative}`], { exit: 0 }).stdout.trim();
}

function readBlob(blob) {
  return run("git", ["-C", state.repo, "cat-file", "blob", blob], {
    exit: 0,
    binary: true,
  }).buffer;
}

function isAncestor(ancestor, descendant) {
  const result = run(
    "git",
    ["-C", state.repo, "merge-base", "--is-ancestor", ancestor, descendant],
    { env: { GIT_OPTIONAL_LOCKS: "0" } },
  );
  assert(
    result.exit === 0 || result.exit === 1,
    `git merge-base --is-ancestor exited ${result.exit}`,
  );
  return result.exit === 0;
}

const PIN_SCHEMA = "accepted-contract-pin/1";
const PIN_GROUP = "test_accepted_contract";

//: Resolve the one reviewed identity the supplied `--contract-blob` names.
//:
//: The frozen baseline stays exactly as it was: the reviewed toolchain lock is
//: the authority and nothing new is read. The accepted revision is an opt-in
//: through the same required input, and it is only accepted when the technical
//: pin committed at the commit under test agrees with the supplied blob, the
//: actual bytes and their digest, when the pin's own provenance commits are real
//: ancestors of the commit under test, and when the pin keeps the frozen
//: baseline as its superseded block. A blob that is neither is refused.
function resolveReviewedPin(commit, blob, contractSha256, contractBytes) {
  const frozen = state.toolchain.contract;
  if (blob === frozen.gitBlob) {
    assert(
      contractSha256 === frozen.sha256,
      `the frozen contract at that commit is ${contractSha256}, reviewed ${frozen.sha256}`,
    );
    assert(
      contractBytes === frozen.bytes,
      `the frozen contract is ${contractBytes} bytes, reviewed ${frozen.bytes}`,
    );
    return {
      mode: "frozen",
      source: `${LOCKS_RELATIVE}/toolchain.json`,
      gitBlob: frozen.gitBlob,
      sha256: frozen.sha256,
      bytes: frozen.bytes,
    };
  }
  let payload;
  try {
    payload = JSON.parse(readBlob(blobAt(commit, PIN_RELATIVE)).toString("utf8"));
  } catch (error) {
    throw new HarnessError(
      `the supplied --contract-blob is neither the frozen blob nor pinned by ${PIN_RELATIVE} ` +
        `at that commit: ${error.message}`,
    );
  }
  assert(payload.schema === PIN_SCHEMA, `the accepted pin declares schema ${payload.schema}`);
  assert(payload.group === PIN_GROUP, `the accepted pin belongs to group ${payload.group}`);
  const accepted = payload.contract ?? {};
  assert(accepted.path === CONTRACT_RELATIVE, `the accepted pin names ${accepted.path}`);
  assert(
    accepted.openapi === "3.1.0" &&
      accepted.info_version === "0.1.0" &&
      accepted.contract_status === "preview",
    "the accepted pin does not describe the reviewed contract revision",
  );
  assert(
    accepted.git_blob === blob,
    `the supplied --contract-blob ${blob} is not the accepted pin blob ${accepted.git_blob}`,
  );
  assert(
    accepted.sha256 === contractSha256,
    `the accepted contract at that commit is ${contractSha256}, pinned ${accepted.sha256}`,
  );
  assert(
    accepted.bytes === contractBytes,
    `the accepted contract is ${contractBytes} bytes, pinned ${accepted.bytes}`,
  );
  for (const key of ["api_base_commit", "combined_replay_commit"]) {
    const value = payload[key];
    assert(
      typeof value === "string" && /^[0-9a-f]{40}$/.test(value),
      `the accepted pin records no ${key}`,
    );
    assert(
      isAncestor(value, commit),
      `the pin's ${key} ${value} is not an ancestor of --sha ${commit}`,
    );
  }
  const superseded = payload.superseded?.contract ?? {};
  assert(
    superseded.git_blob === frozen.gitBlob &&
      superseded.sha256 === frozen.sha256 &&
      superseded.bytes === frozen.bytes,
    "the accepted pin does not keep the frozen baseline as its superseded block",
  );
  return {
    mode: "accepted",
    source: PIN_RELATIVE,
    gitBlob: accepted.git_blob,
    sha256: accepted.sha256,
    bytes: accepted.bytes,
    apiBaseCommit: payload.api_base_commit,
    combinedReplayCommit: payload.combined_replay_commit,
  };
}

function resolveSource() {
  const commit = git(["rev-parse", "--verify", `${state.options.sha}^{commit}`], { exit: 0 })
    .stdout.trim();
  assert(commit === state.options.sha, `--sha resolves to ${commit}`);
  const blob = blobAt(commit, CONTRACT_RELATIVE);
  assert(
    blob === state.options.contractBlob,
    `the contract blob at that commit is ${blob}, not the supplied one`,
  );
  const epoch = Number(git(["show", "-s", "--format=%ct", commit], { exit: 0 }).stdout.trim());
  assert(Number.isInteger(epoch) && epoch > 0, `the commit time is not a usable epoch: ${epoch}`);
  const contract = readBlob(blob);
  const contractSha256 = createHash("sha256").update(contract).digest("hex");
  const pin = resolveReviewedPin(commit, blob, contractSha256, contract.length);
  return {
    commit,
    blob,
    epoch,
    contractSha256,
    contractBytes: contract.length,
    pin,
  };
}

function resolveLanes() {
  const lanes = [];
  for (const lane of LANES) {
    const interpreter = state.options.python[lane];
    const facts = inspectInterpreter(
      interpreter,
      "import json,platform,sys,sysconfig,zlib;print(json.dumps({" +
        "'version':platform.python_version()," +
        "'implementation':platform.python_implementation()," +
        "'machine':platform.machine(),'platform':platform.platform()," +
        "'abi':sysconfig.get_config_var('SOABI')," +
        "'zlib':zlib.ZLIB_VERSION,'zlibRuntime':zlib.ZLIB_RUNTIME_VERSION," +
        "'prefix':sys.prefix,'venv':sys.prefix!=sys.base_prefix}))",
    );
    const declared = state.toolchain.interpreters.find((item) => item.lane === `py${lane}`);
    assert(declared, `the reviewed toolchain records no py${lane} lane`);
    assert(
      declared.version && declared.machine && declared.sha256 && declared.abi,
      `the reviewed toolchain records no version, machine, digest and ABI for py${lane}`,
    );
    assert(
      facts.version === declared.version,
      `py${lane} is ${facts.version}; the reviewed lane is ${declared.version}`,
    );
    assert(facts.machine === declared.machine, `py${lane} machine is ${facts.machine}`);
    const sha256 = sha256File(interpreter);
    assert(
      sha256 === declared.sha256,
      `the py${lane} executable digest is ${sha256}, reviewed ${declared.sha256}`,
    );
    assert(
      facts.abi === declared.abi,
      `py${lane} ABI is ${facts.abi}, reviewed ${declared.abi}`,
    );
    lanes.push({
      id: `py${lane}`,
      tag: lane,
      interpreter,
      sha256,
      facts,
      declared,
      wheelhouses: {
        runtime: path.join(state.wheelhouses, `py${lane}-runtime`),
        dev: path.join(state.wheelhouses, `py${lane}-dev`),
      },
    });
  }
  return lanes;
}

function resolveFloor() {
  const facts = inspectInterpreter(
    state.options.python["311"],
    "import json,platform,sys,sysconfig,zlib;print(json.dumps({" +
      "'version':platform.python_version()," +
      "'implementation':platform.python_implementation()," +
      "'machine':platform.machine(),'abi':sysconfig.get_config_var('SOABI')," +
      "'zlib':zlib.ZLIB_VERSION,'prefix':sys.prefix}))",
  );
  const [major, minor] = facts.version.split(".").map(Number);
  assert(
    facts.implementation === "CPython" && major === 3 && minor === 11,
    `the below-floor interpreter reports ${facts.implementation} ${facts.version}, expected CPython 3.11`,
  );
  const sha256 = sha256File(state.options.python["311"]);
  return { interpreter: state.options.python["311"], sha256, facts };
}

function verifyInventories() {
  const report = {};
  for (const lane of state.lanes) {
    report[lane.id] = {};
    for (const closure of CLOSURES) {
      const wheelhouse = lane.wheelhouses[closure];
      assert(existsSync(wheelhouse), `the ${lane.id}-${closure} wheelhouse is missing`);
      const inventoryFile = path.join(state.locks, `wheels-${lane.id}-${closure}.sha256`);
      const inventory = parseInventory(inventoryFile);
      const recorded = state.toolchain.closures[closure].inventories[lane.id];
      assert(recorded, `the reviewed toolchain records no ${lane.id}-${closure} inventory`);
      const inventorySha256 = sha256File(inventoryFile);
      assert(
        inventorySha256 === recorded.sha256,
        `the ${lane.id}-${closure} inventory digest is ${inventorySha256}, reviewed ${recorded.sha256}`,
      );
      assert(
        inventory.size === recorded.wheels,
        `the ${lane.id}-${closure} inventory lists ${inventory.size} wheels, reviewed ${recorded.wheels}`,
      );
      const present = listFiles(wheelhouse);
      const expected = [...inventory.keys()].sort();
      assert(
        deepEqual(present, expected),
        `the ${lane.id}-${closure} wheelhouse is not the reviewed inventory: ` +
          `missing=${expected.filter((name) => !present.includes(name))} ` +
          `surplus=${present.filter((name) => !inventory.has(name))}`,
      );
      const digests = {};
      for (const name of present) {
        const digest = sha256File(path.join(wheelhouse, name));
        assert(
          digest === inventory.get(name),
          `the ${lane.id} ${closure} wheel ${name} has digest ${digest}, ` +
            `reviewed ${inventory.get(name)}`,
        );
        digests[name] = digest;
      }
      const lockFile = path.join(state.locks, `${closure}.lock`);
      const lockSha256 = sha256File(lockFile);
      assert(
        lockSha256 === state.toolchain.closures[closure].lockSha256,
        `the ${closure}.lock digest is ${lockSha256}, reviewed ${state.toolchain.closures[closure].lockSha256}`,
      );
      report[lane.id][closure] = {
        wheelhouse,
        inventoryFile,
        wheels: present.length,
        inventorySha256,
        lockFile,
        lockSha256,
        digests,
      };
    }
  }
  return report;
}

function laneDirectory(lane) {
  const directory = path.join(state.work, lane.id);
  mkdirSync(directory, { recursive: true });
  return directory;
}

function makeBuildVenv(lane) {
  const venv = path.join(laneDirectory(lane), "venvs", "build");
  const bootstrapped = bootstrapVenv(venv, lane.interpreter);
  installLocked(bootstrapped.python, lane.wheelhouses.dev, [
    path.join(state.locks, "dev.lock"),
  ]);
  const buildVersion = run(
    bootstrapped.python,
    ["-I", "-c", "import build,hatchling,pyproject_hooks;print(build.__version__)"],
    { exit: 0 },
  ).stdout.trim();
  return { ...bootstrapped, buildVersion };
}

function stageOnce(lane, python, label) {
  const directory = laneDirectory(lane);
  const stage = path.join(directory, `stage${label}`);
  const recordFile = path.join(directory, `stage${label}.json`);
  const staged = run(
    python,
    [
      "-I", state.helper, "stage",
      "--commit", state.source.commit,
      "--contract-blob", state.source.blob,
      "--contract-sha256", state.source.contractSha256,
      "--epoch", String(state.source.epoch),
      "--out", stage,
      "--record", recordFile,
    ],
    { exit: 0 },
  );
  const record = parseJson(staged, "stage");
  assert(record.commit === state.source.commit, "the stage record names another commit");
  assert(record.contractBlob === state.source.blob, "the stage record names another blob");
  assert(
    record.contractSha256 === state.source.contractSha256,
    "the stage record names another contract digest",
  );
  assert(
    record.commitTime === String(state.source.epoch),
    "the stage record carries another source time",
  );
  assert(
    existsSync(path.join(stage, CONTRACT_STAGE_PATH)),
    `the stage carries no ${CONTRACT_STAGE_PATH}`,
  );
  for (const entry of record.files) {
    const stamped = Math.floor(statSync(path.join(stage, entry.path)).mtimeMs / 1000);
    assert(
      stamped === state.source.epoch,
      `staged ${entry.path} is stamped ${stamped}, expected ${state.source.epoch}`,
    );
  }
  return { stage, record, label };
}

function buildOnce(python, lane, staged) {
  const out = path.join(laneDirectory(lane), `out${staged.label}`);
  run(
    python,
    ["-I", "-m", "build", "--no-isolation", "--wheel", "--sdist", "--outdir", out, staged.stage],
    { exit: 0, env: { SOURCE_DATE_EPOCH: String(state.source.epoch) } },
  );
  const files = listFiles(out);
  const wheels = files.filter((name) => name.endsWith(".whl"));
  const sdists = files.filter((name) => name.endsWith(".tar.gz"));
  assert(wheels.length === 1, `the ${staged.label} build produced ${wheels.length} wheels`);
  assert(sdists.length === 1, `the ${staged.label} build produced ${sdists.length} sdists`);
  assert(files.length === 2, `the ${staged.label} build produced extra files: ${files}`);
  return { out, wheel: path.join(out, wheels[0]), sdist: path.join(out, sdists[0]) };
}

function deriveOnce(python, lane, staged, artifacts) {
  const unpacked = path.join(laneDirectory(lane), `unpacked${staged.label}`);
  run(python, ["-I", state.helper, "unpack-sdist", "--sdist", artifacts.sdist, "--out", unpacked], {
    exit: 0,
  });
  const roots = listFiles(unpacked);
  assert(roots.length === 1, `the ${staged.label} sdist unpacked to ${roots}`);
  const out = path.join(laneDirectory(lane), `derived${staged.label}`);
  run(
    python,
    ["-I", "-m", "build", "--no-isolation", "--wheel", "--outdir", out, path.join(unpacked, roots[0])],
    { exit: 0, env: { SOURCE_DATE_EPOCH: String(state.source.epoch) } },
  );
  const wheels = listFiles(out).filter((name) => name.endsWith(".whl"));
  assert(wheels.length === 1, `the derived build produced ${wheels.length} wheels`);
  return { out, wheel: path.join(out, wheels[0]) };
}

function inspectArtifact(python, kind, artifact, stage) {
  const result = run(
    python,
    [
      "-I", state.helper, "inspect",
      "--kind", kind,
      "--artifact", artifact,
      "--stage", stage,
      "--epoch", String(state.source.epoch),
      "--contract-sha256", state.source.contractSha256,
    ],
    { exit: 0 },
  );
  return parseJson(result, `inspect ${kind}`);
}

function verifyFacts(kind, facts, artifact, stage) {
  const label = `${kind} ${path.basename(artifact)}`;
  const digest = sha256File(artifact);
  assert(facts.kind === kind, `${label} was described as ${facts.kind}`);
  assert(facts.sha256 === digest, `${label} digest differs: inspected ${facts.sha256}, computed ${digest}`);
  assert(facts.size === statSync(artifact).size, `${label} size differs from its record`);
  assert(facts.epoch === state.source.epoch, `${label} was inspected against another source time`);
  assert(existsSync(stage), `the ${label} stage is missing`);
  assert(
    deepEqual(facts.notices, []),
    `${label} carries unexpected notice or license files: ${JSON.stringify(facts.notices)}`,
  );
  assert(
    deepEqual(facts.metadata.license, []),
    `${label} claims a license the internal preview does not declare`,
  );
  assert(
    facts.metadata.requiresPython === state.toolchain.distribution.requiresPython,
    `${label} declares Requires-Python ${facts.metadata.requiresPython}`,
  );
  assert(
    facts.metadata.requiresDist.length === 1 &&
      facts.metadata.requiresDist[0] === "httpx<0.29,>=0.28.1",
    `${label} declares ${JSON.stringify(facts.metadata.requiresDist)}`,
  );
  assert(
    facts.contract.sha256 === state.source.contractSha256,
    `${label} carries contract ${facts.contract.sha256}`,
  );
  assert(
    facts.contract.size === state.source.contractBytes,
    `${label} contract is ${facts.contract.size} bytes, reviewed ${state.source.contractBytes}`,
  );
  const readme = Object.entries(facts.resources).find(([member]) => member.endsWith("README.md"));
  assert(readme && readme[1].size > 1000, `${label} carries no README`);
  const example = Object.entries(facts.resources).find(([member]) =>
    member.endsWith("examples/support_conversation.py"),
  );
  assert(example && example[1].size > 1000, `${label} carries no example`);
  const marker = Object.entries(facts.resources).find(([member]) => member.endsWith("py.typed"));
  assert(marker && marker[1].size === 0, `${label} carries no empty py.typed marker`);
  if (kind === "wheel") {
    assert(facts.wheelTag === "py3-none-any", `${label} is tagged ${facts.wheelTag}`);
    assert(facts.wheelVersion === "1.0", `${label} has wheel version ${facts.wheelVersion}`);
    assert(
      Object.keys(facts.entryPoints).length === 1,
      `${label} declares entry point groups ${Object.keys(facts.entryPoints)}`,
    );
    assert(
      facts.entryPoints.console_scripts["teekirol-conversations-quickstart"] ===
        "teekirol_conversations.cli:main",
      `${label} console script is ${JSON.stringify(facts.entryPoints.console_scripts)}`,
    );
    assert(
      facts.record.rows === facts.members.length,
      `${label} RECORD lists ${facts.record.rows} of ${facts.members.length} members`,
    );
    assert(facts.record.selfListed, `${label} RECORD does not list itself`);
    assert(
      facts.members.some(
        (member) =>
          member.path === "teekirol_conversations/examples/support_conversation.py" &&
          member.mode === 0o755,
      ),
      `${label} example is not executable`,
    );
    assert(
      facts.members.every((member) => member.mode === 0o644 || member.mode === 0o755),
      `${label} carries another file mode`,
    );
    assert(
      facts.members.every(
        (member) => deepEqual(member.timestamp, facts.members[0].timestamp),
      ),
      `${label} members carry different timestamps`,
    );
  } else {
    assert(facts.gzipMtime === state.source.epoch, `${label} gzip mtime is ${facts.gzipMtime}`);
    assert(facts.root === "teekirol_conversations-0.1.0", `${label} root is ${facts.root}`);
    assert(
      facts.members.every((member) => member.mtime === state.source.epoch),
      `${label} carries a member with another timestamp`,
    );
    assert(
      facts.members.every((member) => member.mode === 0o644 || member.mode === 0o755),
      `${label} carries another file mode`,
    );
    assert(
      facts.resources["pyproject.toml"]?.size > 500,
      `${label} carries no pyproject.toml`,
    );
  }
}

function buildLane(lane) {
  progress(`== lane ${lane.id}: CPython ${lane.facts.version}, zlib ${lane.facts.zlib}`);
  const result = { lane, staged: {}, artifacts: {}, derived: {}, facts: {}, digests: {} };
  const buildVenv = check(`build-venv:${lane.id}`, () => {
    const environment = makeBuildVenv(lane);
    return {
      venv: environment.venv,
      pip: environment.pip,
      build: environment.buildVersion,
      interpreter: lane.interpreter,
    };
  });
  assert(buildVenv, "the build environment is required");
  const python = venvPython(buildVenv.venv);

  for (const label of ["A", "B"]) {
    const staged = check(`stage:${lane.id}:${label}`, () => {
      const once = stageOnce(lane, python, label);
      return {
        stage: once.stage,
        trackedFiles: once.record.trackedFileCount,
        contractBlob: once.record.contractBlob,
        sourceTime: once.record.commitTime,
        files: once.record.files.length,
      };
    });
    if (!staged) throw new HarnessError(`stage ${label} failed`);
    result.staged[label] = { label, stage: staged.stage };
    result.digests[`stage${label}`] = staged.files;
  }
  check(`stage:${lane.id}:independent`, () => {
    const left = JSON.parse(readFileSync(path.join(laneDirectory(lane), "stageA.json"), "utf8"));
    const right = JSON.parse(readFileSync(path.join(laneDirectory(lane), "stageB.json"), "utf8"));
    const directoryA = left.stage;
    const directoryB = right.stage;
    assert(directoryA !== directoryB, "the two stages share one directory");
    delete left.stage;
    delete right.stage;
    assert(
      deepEqual(left, right),
      "the two independent stage records are not identical apart from their path",
    );
    const manifest = createHash("sha256")
      .update(JSON.stringify(right.files))
      .digest("hex");
    return { manifest, directories: [directoryA, directoryB] };
  });

  for (const label of ["A", "B"]) {
    const artifacts = check(`build:${lane.id}:${label}`, () => {
      const built = buildOnce(python, lane, result.staged[label]);
      return {
        out: built.out,
        wheel: built.wheel,
        sdist: built.sdist,
        wheelSha256: sha256File(built.wheel),
        sdistSha256: sha256File(built.sdist),
      };
    });
    if (!artifacts) throw new HarnessError(`build ${label} failed`);
    result.artifacts[label] = artifacts;
  }

  for (const label of ["A", "B"]) {
    const derived = check(`derive:${lane.id}:${label}`, () => {
      const built = deriveOnce(python, lane, result.staged[label], result.artifacts[label]);
      return { out: built.out, wheel: built.wheel, sha256: sha256File(built.wheel) };
    });
    if (!derived) throw new HarnessError(`derived wheel ${label} failed`);
    result.derived[label] = derived;
  }

  for (const label of ["A", "B"]) {
    result.digests[`wheel${label}`] = result.artifacts[label].wheelSha256;
    result.digests[`sdist${label}`] = result.artifacts[label].sdistSha256;
    result.digests[`derived${label}`] = result.derived[label].sha256;
  }

  check(`compare:${lane.id}:wheels`, () => {
    assert(
      result.digests.wheelA === result.digests.wheelB,
      `direct wheels differ: ${result.digests.wheelA} vs ${result.digests.wheelB}`,
    );
    return result.digests.wheelA;
  });
  check(`compare:${lane.id}:sdists`, () => {
    assert(
      result.digests.sdistA === result.digests.sdistB,
      `sdists differ: ${result.digests.sdistA} vs ${result.digests.sdistB}`,
    );
    return result.digests.sdistA;
  });
  check(`compare:${lane.id}:derived-wheels`, () => {
    assert(
      result.digests.derivedA === result.digests.derivedB,
      `derived wheels differ: ${result.digests.derivedA} vs ${result.digests.derivedB}`,
    );
    return result.digests.derivedA;
  });
  check(`compare:${lane.id}:direct-vs-derived`, () => {
    assert(
      result.digests.derivedA === result.digests.wheelA,
      `the sdist-derived wheel ${result.digests.derivedA} differs from the direct wheel ${result.digests.wheelA}`,
    );
    return result.digests.wheelA;
  });

  for (const label of ["A", "B"]) {
    for (const kind of ["wheel", "sdist"]) {
      const facts = check(`inspect:${lane.id}:${label}:${kind}`, () => {
        const artifact =
          kind === "wheel" ? result.artifacts[label].wheel : result.artifacts[label].sdist;
        const described = inspectArtifact(python, kind, artifact, result.staged[label].stage);
        verifyFacts(kind, described, artifact, result.staged[label].stage);
        return described;
      });
      if (!facts) throw new HarnessError(`inspection of ${kind} ${label} failed`);
      result.facts[`${kind}${label}`] = facts;
    }
  }
  check(`inspect:${lane.id}:independent`, () => {
    assert(
      deepEqual(result.facts.wheelA, result.facts.wheelB),
      "the two independently inspected wheels are not identical",
    );
    assert(
      deepEqual(result.facts.sdistA, result.facts.sdistB),
      "the two independently inspected sdists are not identical",
    );
    return {
      wheelMembers: result.facts.wheelA.members.length,
      sdistMembers: result.facts.sdistA.members.length,
      recordRows: result.facts.wheelA.record.rows,
      resources: Object.keys(result.facts.wheelA.resources).length,
    };
  });

  result.locks = check(`lock:${lane.id}`, () => {
    const directory = laneDirectory(lane);
    const wheelLock = path.join(directory, "wheel.lock");
    const derivedLock = path.join(directory, "derived-wheel.lock");
    const sdistLock = path.join(directory, "sdist.lock");
    run(python, [
      "-I", state.helper, "wheel-lock", "--wheel-dir", result.artifacts.A.out,
      "--stage", result.staged.A.stage, "--out", wheelLock,
      "--epoch", String(state.source.epoch),
      "--contract-sha256", state.source.contractSha256,
    ], { exit: 0 });
    run(python, [
      "-I", state.helper, "wheel-lock", "--wheel-dir", result.derived.A.out,
      "--stage", result.staged.A.stage, "--out", derivedLock,
      "--epoch", String(state.source.epoch),
      "--contract-sha256", state.source.contractSha256,
    ], { exit: 0 });
    run(python, [
      "-I", state.helper, "sdist-lock", "--sdist-dir", result.artifacts.A.out,
      "--stage", result.staged.A.stage, "--out", sdistLock,
      "--epoch", String(state.source.epoch),
      "--contract-sha256", state.source.contractSha256,
    ], { exit: 0 });
    for (const [file, expected] of [
      [wheelLock, result.digests.wheelA],
      [derivedLock, result.digests.derivedA],
      [sdistLock, result.digests.sdistA],
    ]) {
      const text = readFileSync(file, "utf8");
      assert(
        text.includes(`--hash=sha256:${expected}`),
        `${path.basename(file)} does not pin ${expected}`,
      );
      assert(
        text.includes(`contract-sha256: ${state.source.contractSha256}`),
        `${path.basename(file)} does not record the contract digest`,
      );
    }
    return { wheelLock, derivedLock, sdistLock };
  });
  result.python = python;
  return result;
}

function compareAcrossLanes(built) {
  // Cross-lane byte identity is a comparison fact, not a gate: two supported
  // interpreter lanes may legitimately rebuild an archive with a different zlib
  // and therefore a different digest. Same-lane rebuild equality and the
  // direct-versus-derived equality stay required in buildLane.
  const [first, second] = built;
  const comparisons = {};
  check("compare:lanes:wheels", () => {
    assert(first && second, "both lanes are required for the cross-lane comparison");
    const entry = {
      [first.lane.id]: first.digests.wheelA,
      [second.lane.id]: second.digests.wheelA,
      equal: first.digests.wheelA === second.digests.wheelA,
    };
    comparisons.wheels = entry;
    return entry;
  });
  check("compare:lanes:sdists", () => {
    assert(first && second, "both lanes are required for the cross-lane comparison");
    const entry = {
      [first.lane.id]: first.digests.sdistA,
      [second.lane.id]: second.digests.sdistA,
      equal: first.digests.sdistA === second.digests.sdistA,
    };
    comparisons.sdists = entry;
    return entry;
  });
  return comparisons;
}

function consumerArguments(built) {
  const facts = built.facts.wheelA;
  const scripts = facts.entryPoints.console_scripts;
  const [name, entry] = Object.entries(scripts)[0];
  assert(name && entry, "the wheel declares no console script to bind");
  return [
    "--distribution", facts.metadata.name,
    "--version", facts.metadata.version,
    "--requires-python", facts.metadata.requiresPython,
    ...facts.metadata.requiresDist.flatMap((item) => ["--requires-dist", item]),
    "--contract-sha256", facts.contract.sha256,
    "--entry-point", `${name}=${entry}`,
  ];
}

function runConsole(venv) {
  const script = path.join(venv, "bin", "teekirol-conversations-quickstart");
  assert(existsSync(script), "the console script was not installed");
  const result = run(script, ["--help"], { exit: 0 });
  const printed = `${result.stdout}${result.stderr}`;
  assert(
    printed.includes("usage: teekirol-conversations-quickstart"),
    "the installed console script did not print its usage",
  );
  const shebang = readFileSync(script, "utf8").split("\n")[0];
  assert(shebang.startsWith("#!"), "the console script has no interpreter line");
  return {
    script,
    shebang,
    helpLines: printed.trim().split("\n").length,
    onStdout: result.stdout.includes("usage: teekirol-conversations-quickstart"),
  };
}

function stageConsumers() {
  // The consumer sources live in the tree under review. Copy them into the
  // private external work directory and run only the copies, so every consumer
  // subprocess reads external bytes, and keep the source/copy digest equality as
  // evidence that the executed file is the reviewed one.
  const directory = path.join(state.work, "consumers");
  mkdirSync(directory, { recursive: true });
  const files = {};
  for (const name of CONSUMER_FILES) {
    const source = path.join(CONSUMERS_DIR, name);
    assert(existsSync(source), `the ${name} consumer is missing: ${source}`);
    const bytes = readFileSync(source);
    const copy = path.join(directory, name);
    writeFileSync(copy, bytes);
    const sourceSha256 = createHash("sha256").update(bytes).digest("hex");
    const copySha256 = sha256File(copy);
    assert(
      copySha256 === sourceSha256,
      `the staged ${name} digest ${copySha256} differs from ${source} ${sourceSha256}`,
    );
    files[name] = {
      source,
      copy,
      bytes: bytes.length,
      sourceSha256,
      copySha256,
      equal: copySha256 === sourceSha256,
    };
  }
  return { directory, files };
}

function runConsumer(venv, args, extra = []) {
  const result = run(
    venvPython(venv),
    ["-I", state.consumers.files["runtime_consumer.py"].copy, ...args, ...extra],
    { exit: 0 },
  );
  return JSON.parse(result.stdout);
}

function installRuntimeLane(lane, built, label, lockFile) {
  const venv = path.join(laneDirectory(lane), "venvs", label);
  const bootstrapped = bootstrapVenv(venv, lane.interpreter);
  installLocked(bootstrapped.python, lane.wheelhouses.runtime, [
    path.join(state.locks, "runtime.lock"),
    lockFile,
  ]);
  run(bootstrapped.python, ["-I", "-m", "pip", "check"], { exit: 0 });
  return bootstrapped;
}

function installLane(lane, built) {
  const args = consumerArguments(built);
  const direct = check(`install:${lane.id}:direct-wheel`, () => {
    const environment = installRuntimeLane(lane, built, "wheel-direct", built.locks.wheelLock);
    const console = runConsole(environment.venv);
    const report = runConsumer(environment.venv, args);
    assert(report.ok, report.error ?? "the runtime consumer failed");
    assert(
      report.checks.includes("runtime-only"),
      `the direct wheel lane is not runtime-only: ${report.checks}`,
    );
    assert(report.prepared.length === 8, `the consumer prepared ${report.prepared.length} requests`);
    assert(
      report.modulePath.startsWith(environment.venv),
      `the SDK was imported from ${report.modulePath}`,
    );
    assert(
      report.distribution.directUrl.includes(built.digests.wheelA),
      "the direct lane did not install the reviewed wheel",
    );
    return {
      venv: environment.venv,
      pip: environment.pip,
      console,
      python: report.python,
      modulePath: report.modulePath,
      checks: report.checks,
      resources: report.resources,
      prepared: report.prepared,
      directUrl: report.distribution.directUrl,
    };
  });
  const derived = check(`install:${lane.id}:derived-wheel`, () => {
    const environment = installRuntimeLane(
      lane,
      built,
      "wheel-derived",
      built.locks.derivedLock,
    );
    const console = runConsole(environment.venv);
    const report = runConsumer(environment.venv, args);
    assert(report.ok, report.error ?? "the derived-wheel consumer failed");
    assert(report.checks.includes("runtime-only"), "the derived wheel lane is not runtime-only");
    assert(report.prepared.length === 8, "the derived-wheel consumer prepared another request count");
    assert(
      report.distribution.directUrl.includes(built.digests.derivedA),
      "the derived lane did not install the derived artifact",
    );
    return {
      venv: environment.venv,
      console,
      modulePath: report.modulePath,
      directUrl: report.distribution.directUrl,
      resources: report.resources,
    };
  });
  const sdist = check(`install:${lane.id}:sdist`, () => {
    const venv = path.join(laneDirectory(lane), "venvs", "sdist");
    const bootstrapped = bootstrapVenv(venv, lane.interpreter);
    installLocked(bootstrapped.python, lane.wheelhouses.dev, [
      path.join(state.locks, "dev.lock"),
    ]);
    const builders = run(
      bootstrapped.python,
      ["-I", "-c", "import hatchling,pyproject_hooks;print('builders present')"],
      { exit: 0 },
    ).stdout.trim();
    installLocked(
      bootstrapped.python,
      lane.wheelhouses.runtime,
      [path.join(state.locks, "runtime.lock"), built.locks.sdistLock],
      { wheelsOnly: false, extra: ["--no-build-isolation"] },
    );
    run(bootstrapped.python, ["-I", "-m", "pip", "check"], { exit: 0 });
    const console = runConsole(venv);
    const report = runConsumer(venv, args, ["--allow-dev-modules"]);
    assert(report.ok, report.error ?? "the sdist consumer failed");
    assert(
      report.distribution.directUrl.includes(built.digests.sdistA),
      "the sdist lane did not install the reviewed sdist",
    );
    assert(
      report.distribution.directUrl.includes(path.basename(built.artifacts.A.sdist)),
      "the sdist lane installed another archive",
    );
    return {
      venv,
      builders,
      console,
      modulePath: report.modulePath,
      checks: report.checks,
      directUrl: report.distribution.directUrl,
      resources: report.resources,
    };
  });
  const typing = check(`typing:${lane.id}`, () => {
    const venv = path.join(laneDirectory(lane), "venvs", "typing");
    const bootstrapped = bootstrapVenv(venv, lane.interpreter);
    installLocked(bootstrapped.python, lane.wheelhouses.dev, [
      path.join(state.locks, "dev.lock"),
      built.locks.wheelLock,
    ]);
    const positiveFile = state.consumers.files["typed_consumer.py"].copy;
    const negativeFile = state.consumers.files["typed_consumer_reject.py"].copy;
    const positive = run(
      bootstrapped.python,
      ["-I", "-m", "mypy", "--strict", positiveFile],
      { exit: 0 },
    );
    assert(
      positive.stdout.includes("Success: no issues found"),
      `the positive consumer did not type-check: ${positive.stdout.slice(-600)}`,
    );
    const negative = run(
      bootstrapped.python,
      ["-I", "-m", "mypy", "--strict", negativeFile],
    );
    assert(negative.exit !== 0, "the negative consumer unexpectedly type-checked");
    const codes = [...negative.stdout.matchAll(/\[([a-z-]+)\]\s*$/gm)].map((match) => match[1]);
    for (const code of ["call-arg", "arg-type", "index", "misc"]) {
      assert(codes.includes(code), `the negative consumer did not report [${code}]`);
    }
    assert(codes.length === 4, `the negative consumer reported ${JSON.stringify(codes)}`);
    return {
      venv,
      consumers: { positive: positiveFile, negative: negativeFile },
      mypy: run(bootstrapped.python, ["-I", "-m", "mypy", "--version"], { exit: 0 }).stdout.trim(),
      positive: positive.stdout.trim().split("\n").pop(),
      negativeExit: negative.exit,
      negativeCodes: codes,
    };
  });
  return { direct, derived, sdist, typing };
}

function directWheelLock(lockFile, expected) {
  //: ``build_dist.py wheel-lock`` writes the direct requirement as two physical
  //: non-comment lines: ``NAME @ file:///....whl \\`` and the indented hash that
  //: continues it. Comment lines carry the recorded facts and are not directives.
  const directives = readFileSync(lockFile, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  assert(
    directives.length === 2,
    `the below-floor lock must hold one direct requirement and its hash, it holds ${directives.length}: ${JSON.stringify(directives)}`,
  );
  const [requirement, continuation] = directives;
  assert(
    requirement === `${expected.name} @ ${expected.uri} \\`,
    `the below-floor requirement ${JSON.stringify(requirement)} is not the direct wheel ${expected.uri}`,
  );
  assert(
    continuation === `--hash=sha256:${expected.sha256}`,
    `the below-floor hash ${JSON.stringify(continuation)} is not sha256:${expected.sha256}`,
  );
  return { requirement, continuation };
}

function absenceExpression(distributionName, importName) {
  //: Two independent answers from the installed environment itself: the recorded
  //: distributions and the import finder. A generic failing ``import`` would also
  //: succeed for a broken SDK, so neither of these can be replaced by one.
  const wanted = JSON.stringify(distributionName.toLowerCase().replace(/-/g, "_"));
  const imported = JSON.stringify(importName);
  const recorded = `(item.metadata.get("Name") or "")`;
  return (
    "import importlib.metadata as metadata, importlib.util, json;" +
    "print(json.dumps({" +
    `"distributions": sorted(name for name in (${recorded} for item in metadata.distributions())` +
    ` if name.lower().replace("-", "_") == ${wanted}),` +
    `"spec": importlib.util.find_spec(${imported}) is not None}))`
  );
}

function verifyFloor(reference) {
  //: The exact pinned floor of the manifest under test, and the one direct wheel
  //: requirement the below-floor attempt is allowed to see.
  const floor = state.floor;
  const distribution = state.toolchain.distribution;
  const requiresPython = distribution.requiresPython;
  const wheel = reference.artifacts.A.wheel;
  const wheelHash = reference.digests.wheelA;
  const manifest = check("floor:manifest", () => {
    const facts = reference.facts.wheelA.metadata;
    assert(
      facts.requiresPython === requiresPython,
      `the wheel records ${facts.requiresPython}, the manifest ${requiresPython}`,
    );
    assert(
      facts.name === distribution.name,
      `the wheel is ${facts.name}, the manifest ${distribution.name}`,
    );
    assert(
      requiresPython === ">=3.12",
      `the reviewed floor is >=3.12, the manifest records ${requiresPython}`,
    );
    return { requiresPython, name: facts.name, importName: distribution.importName };
  });
  if (!manifest) {
    progress("the manifest floor failed; no below-floor install is attempted");
    return;
  }
  const locked = check("floor:py311-wheel-only", () => {
    // The refusal may only ever be explained by this one direct wheel: no runtime
    // dependency, no index and no wheelhouse is available to the below-floor
    // attempt. The wheel is rehashed here, immediately before that install, and
    // the lock must be exactly its canonical two-line direct requirement.
    const wheelLock = reference.locks.wheelLock;
    const rehashed = sha256File(wheel);
    assert(
      rehashed === wheelHash,
      `the direct wheel now hashes to ${rehashed}, not the built ${wheelHash}`,
    );
    // Only ``pathlib.Path.as_uri`` defines the canonical spelling the builder
    // wrote: Node's ``pathToFileURL`` leaves punctuation such as parentheses
    // unescaped, so the already locked build interpreter prints the URI of this
    // exact absolute wheel instead of the harness rebuilding it.
    const uri = run(
      reference.python,
      [
        "-I",
        "-c",
        "import pathlib, sys; print(pathlib.Path(sys.argv[1]).as_uri())",
        realpathSync(wheel),
      ],
      { exit: 0 },
    ).stdout.trim();
    const parsed = directWheelLock(wheelLock, {
      name: manifest.name,
      uri,
      sha256: rehashed,
    });
    return { wheelLock, uri, wheelHash: rehashed, ...parsed };
  });
  if (!locked) {
    progress("the below-floor lock failed its exact check; no install is attempted");
    return;
  }
  check("floor:py311-refusal", () => {
    const venv = path.join(state.work, "py311", "venvs", "floor");
    mkdirSync(path.dirname(venv), { recursive: true });
    const bootstrapped = bootstrapVenv(venv, floor.interpreter);
    const attempt = run(
      bootstrapped.python,
      [
        "-I", "-m", "pip", "--isolated", "install", "--no-index", "--no-cache-dir",
        "--no-deps", "--only-binary=:all:", "--require-hashes",
        "-r", locked.wheelLock,
      ],
    );
    assert(attempt.exit !== 0, "the below-floor interpreter installed the SDK");
    const combined = `${attempt.stdout}\n${attempt.stderr}`;
    const refusals = combined
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /requires a different Python|Requires-Python/i.test(line));
    assert(
      refusals.length === 1,
      `the below-floor refusal is not one SDK-specific line: ${combined.slice(-800)}`,
    );
    const refusal = refusals[0];
    assert(
      refusal.includes(distribution.name),
      `the refusal does not name ${distribution.name}: ${refusal}`,
    );
    assert(
      refusal.includes(requiresPython),
      `the refusal does not name the supported minimum ${requiresPython}: ${refusal}`,
    );
    assert(
      refusal.includes(floor.facts.version),
      `the refusal does not name the running interpreter ${floor.facts.version}: ${refusal}`,
    );
    assert(
      !/No matching distribution|Could not find a version|Downloading|Building wheels/i.test(
        combined,
      ),
      `the below-floor attempt failed for an unrelated reason: ${combined.slice(-800)}`,
    );
    const absence = JSON.parse(
      run(
        bootstrapped.python,
        ["-I", "-c", absenceExpression(distribution.name, distribution.importName)],
        { exit: 0 },
      ).stdout,
    );
    assert(
      deepEqual(absence.distributions, []),
      `the below-floor environment records the SDK as installed: ${JSON.stringify(absence.distributions)}`,
    );
    assert(
      absence.spec === false,
      "the below-floor interpreter can still find the SDK it must refuse",
    );
    return {
      exit: attempt.exit,
      interpreter: floor.interpreter,
      version: floor.facts.version,
      refusal,
      requirement: locked.requirement,
      hash: locked.continuation,
      distributions: absence.distributions,
      spec: absence.spec,
    };
  });
}

//: Both groups read the same tree and the same reviewed source, so the gate that
//: proves that identity is written once and shared.
function checkoutCheck() {
  // The helper, the hash locks, the reviewed toolchain and the consumer sources
  // are all read from this work tree, so the gate starts by requiring the exact
  // supplied commit at HEAD with nothing staged, modified or untracked.
  const head = git(["rev-parse", "--verify", "HEAD"], { exit: 0 }).stdout.trim();
  const status = git(["status", "--porcelain=v1", "-uall"], { exit: 0 }).stdout;
  const entries = status.split("\n").filter((line) => line.length > 0);
  const clean = entries.length === 0;
  state.checkout = { head, expectedHead: state.options.sha, clean, entries: entries.length };
  assert(
    head === state.options.sha,
    `the repository HEAD is ${head}, not the supplied --sha ${state.options.sha}`,
  );
  assert(
    clean,
    `the repository work tree is not clean (${entries.length} entries): ${entries.slice(0, 8).join(" | ")}`,
  );
  return state.checkout;
}

function sourceSummary() {
  if (!state.source) return null;
  return {
    commit: state.source.commit,
    contractBlob: state.source.blob,
    contractSha256: state.source.contractSha256,
    contractBytes: state.source.contractBytes,
    sourceEpoch: state.source.epoch,
    sourceEpochUtc: new Date(state.source.epoch * 1000).toISOString(),
    pinMode: state.source.pin.mode,
    pinSource: state.source.pin.source,
  };
}

function exactCommitCheck() {
  //: `resolveSource` already refused anything the resolved pin does not
  //: describe, in either mode, so this check reports the identity it read.
  state.source = resolveSource();
  return sourceSummary();
}

//: Write the one JSON record of a group run and set the exit status from it, so
//: both groups report through exactly the same shape.
function emit(report) {
  const rendered = `${JSON.stringify(
    {
      group: state.options.group,
      stage: "provisional",
      provisional: true,
      generatedAt: new Date().toISOString(),
      cwd: process.cwd(),
      cwdIsExternal:
        process.cwd() !== state.repo && !process.cwd().startsWith(`${state.repo}${path.sep}`),
      workRoot: state.work,
      checkout: state.checkout ?? null,
      ...report,
      runs: runs.slice(-40),
      checks,
      failures,
      summary: {
        passed: checks.filter((item) => item.status === "pass").length,
        failed: checks.filter((item) => item.status === "fail").length,
      },
    },
    null,
    2,
  )}\n`;
  if (state.options.report) {
    writeFileSync(state.options.report, rendered);
    progress(`report ${state.options.report}`);
  }
  process.stdout.write(rendered);
  if (failures.length > 0) {
    progress(`${failures.length} check(s) failed`);
    process.exitCode = 1;
    return;
  }
  progress("every check this group executed passed; any group not named here was not run");
}

//: What the contract group may use of this harness, so the comparison stays in its
//: own module while the git, subprocess and reporting primitives stay here.
const CONTRACT_HOST = {
  assert,
  check,
  progress,
  run,
  emit,
  blobAt,
  readBlob,
  sourceSummary,
  state,
  HarnessError,
  pending: PENDING,
  repoFromScript: REPO_FROM_SCRIPT,
  inputs: { selected, requiredValue, requiredPath, optionalValue, origin, shownValue },
};

/// The journey group reads the same host primitives and adds the two input checks it states first.
const JOURNEY_HOST = {
  ...CONTRACT_HOST,
  checkoutCheck,
  exactCommitCheck,
};

/// The CLI group reads the same host primitives, and the two input checks it states first.
const CLI_HOST = {
  ...CONTRACT_HOST,
  checkoutCheck,
  exactCommitCheck,
};

function main() {
  const parsed = parseArguments(process.argv.slice(2));
  //: The one scenario of an invocation is an input of the `cli` group and of nothing else, so a
  //: caller who names it beside another group is refused instead of silently ignored.
  if (parsed.group !== "cli") {
    assert(
      parsed.scenario === undefined && process.env[ENV_INPUTS.scenario] === undefined,
      `${FLAGS.scenario} (${ENV_INPUTS.scenario}) is an input of the cli group only`,
    );
  }
  const options =
    parsed.group === "contract"
      ? resolveContractOptions(parsed, CONTRACT_HOST)
      : parsed.group === "journey"
        ? resolveJourneyOptions(parsed, JOURNEY_HOST)
        : parsed.group === "cli"
          ? resolveCliOptions(parsed, CLI_HOST)
          : resolveOptions(parsed);
  assert(
    options.group === "package" ||
      options.group === "contract" ||
      options.group === "journey" ||
      options.group === "cli",
    `group ${options.group} is not implemented here; implemented: package, contract, journey, cli`,
  );
  state.options = options;
  state.repo = options.repo;
  state.locks = options.locks ?? path.join(options.repo, LOCKS_RELATIVE);
  state.toolchain = JSON.parse(readFileSync(path.join(state.locks, "toolchain.json"), "utf8"));
  state.work = mkdtempSync(path.join(options.work, `conversations-python-${options.group}-`));
  state.home = path.join(state.work, "home");
  state.tmp = path.join(state.work, "tmp");
  mkdirSync(state.home, { recursive: true });
  mkdirSync(state.tmp, { recursive: true });
  progress(`work root ${state.work}`);

  if (options.group === "contract") {
    check("inputs:checkout", checkoutCheck);
    check("inputs:exact-commit", exactCommitCheck);
    if (failures.length > 0) {
      //: The comparisons read the source and vectors these two checks resolve, so a
      //: failure there stops the group instead of reading a commit never proved.
      progress("inputs failed; the contract comparisons are skipped");
      emit({
        skipped: [
          `the contract comparisons were not attempted because these input checks failed: ${failures.join(", ")}`,
        ],
        pending: [...PENDING, ...CONTRACT_PENDING],
      });
      return;
    }
    contractGroup(options, CONTRACT_HOST);
    return;
  }

  if (options.group === "journey") {
    //: The journey group is the mounted composition: it spawns the checked-in driver in its opt-in
    //: installed-Python mode on a compiled tree, with a fresh database pair the operator supplied in
    //: the environment. Nothing of that group runs on the package lane's inputs.
    journeyGroup(options, JOURNEY_HOST);
    return;
  }

  if (options.group === "cli") {
    //: The CLI group is the mounted console-script composition: the same driver, its opt-in CLI
    //: lane, exactly one scenario of that lane, and the fresh database pair the operator supplied.
    cliGroup(options, CLI_HOST);
    return;
  }

  state.uv = options.uv;
  state.helper = options.helper;
  state.wheelhouses = options.wheelhouses;
  state.bootstrap = options.bootstrap;
  check("inputs:checkout", checkoutCheck);
  check("inputs:uv", () => {
    const version = run(state.uv, ["--version"], { exit: 0 }).stdout.trim();
    const sha256 = sha256File(state.uv);
    const declared = state.toolchain.tools?.uv ?? {};
    assert(
      declared.version && declared.sha256,
      "the reviewed toolchain records no uv version and digest",
    );
    assert(
      version.split(/\s+/).includes(declared.version),
      `uv reports ${version}; the reviewed toolchain records ${declared.version}`,
    );
    assert(
      sha256 === declared.sha256,
      `the uv executable digest is ${sha256}, reviewed ${declared.sha256}`,
    );
    return { version, sha256, declaredVersion: declared.version, declaredSha256: declared.sha256 };
  });
  check("inputs:consumers", () => {
    state.consumers = stageConsumers();
    return state.consumers;
  });
  check("inputs:exact-commit", exactCommitCheck);
  check("inputs:lanes", () => {
    state.lanes = resolveLanes();
    return state.lanes.map((lane) => ({
      lane: lane.id,
      interpreter: lane.interpreter,
      version: lane.facts.version,
      declared: lane.declared.version,
      sha256: lane.sha256,
      declaredSha256: lane.declared.sha256,
      abi: lane.facts.abi,
      declaredAbi: lane.declared.abi,
      zlib: lane.facts.zlib,
      zlibRuntime: lane.facts.zlibRuntime,
      platform: lane.facts.platform,
    }));
  });
  check("inputs:below-floor", () => {
    state.floor = resolveFloor();
    return {
      interpreter: state.floor.interpreter,
      version: state.floor.facts.version,
      implementation: state.floor.facts.implementation,
      abi: state.floor.facts.abi,
      sha256: state.floor.sha256,
      zlib: state.floor.facts.zlib,
    };
  });
  check("inputs:inventories", () => {
    state.inventories = verifyInventories();
    return state.inventories;
  });
  check("inputs:notices", () => {
    const notices = path.join(state.locks, "NOTICES.md");
    assert(existsSync(notices), "the reviewed dependency notices are missing");
    const text = readFileSync(notices, "utf8");
    assert(text.length > 500, "the reviewed dependency notices are empty");
    return {
      file: notices,
      sha256: sha256File(notices),
      recorded: /[A-Za-z0-9.+-]+ [0-9]/.test(text),
    };
  });

  const built = [];
  const consumed = [];
  const skipped = [];
  if (failures.length > 0) {
    skipped.push(
      `the artifact, install and typing checks were not attempted because these input checks failed: ${failures.join(", ")}`,
    );
    progress("inputs failed; the artifact and consumer checks are skipped");
  } else {
    for (const lane of state.lanes ?? []) {
      const result = check(`lane:${lane.id}`, () => buildLane(lane));
      if (result) built.push(result);
    }
    if (built.length === LANES.length) state.laneComparisons = compareAcrossLanes(built);
    for (const entry of built) {
      const result = check(`consume:${entry.lane.id}`, () => installLane(entry.lane, entry));
      consumed.push({ lane: entry.lane.id, ...(result ?? {}) });
    }
    if (built[0]) verifyFloor(built[0]);
  }

  emit({
    consumers: state.consumers ?? null,
    inputs: {
      repo: state.repo,
      commit: state.options.sha,
      contractBlob: state.options.contractBlob,
      wheelhouses: state.wheelhouses,
      bootstrap: state.bootstrap,
      uv: state.options.uv,
      interpreters: state.options.python,
    },
    source: sourceSummary(),
    inventories: state.inventories ?? null,
    lanes: (state.lanes ?? []).map((lane) => ({
      id: lane.id,
      interpreter: lane.interpreter,
      sha256: lane.sha256,
      declaredVersion: lane.declared.version,
      declaredSha256: lane.declared.sha256,
      declaredAbi: lane.declared.abi,
      facts: lane.facts,
    })),
    belowFloor: state.floor ?? null,
    laneComparisons: state.laneComparisons ?? null,
    artifacts: built.map((entry) => ({
      lane: entry.lane.id,
      wheel: entry.artifacts.A.wheel,
      sdist: entry.artifacts.A.sdist,
      derivedWheel: entry.derived.A.wheel,
      digests: entry.digests,
      locks: entry.locks,
      members: {
        wheel: entry.facts.wheelA?.members.length ?? null,
        sdist: entry.facts.sdistA?.members.length ?? null,
        recordRows: entry.facts.wheelA?.record.rows ?? null,
        resources: entry.facts.wheelA ? Object.keys(entry.facts.wheelA.resources) : null,
        entryPoints: entry.facts.wheelA?.entryPoints ?? null,
        wheelTag: entry.facts.wheelA?.wheelTag ?? null,
        metadata: entry.facts.wheelA?.metadata ?? null,
        notices: entry.facts.wheelA?.notices ?? null,
      },
    })),
    consumes: consumed,
    skipped,
    pending: PENDING,
  });
}

main();
