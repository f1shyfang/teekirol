#!/usr/bin/env node
/**
 * Provisional phase 5 acceptance harness for the Conversations Python SDK.
 *
 * One group is implemented here: `package`, the external artifact-identity group.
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
 * Run it from an external working directory with the absolute script path, e.g.:
 *
 *   cd "$EXTERNAL_SCRATCH" && node /abs/repo/tests/acceptance/conversations-python/run.mjs package \
 *     --sha 0a9164ef2813da43110b17234c33628145dafb52 \
 *     --contract-blob 43c5aa1c45f108a6864777f9358818098933b15c \
 *     --python-312 /abs/python3.12 --python-314 /abs/python3.14 \
 *     --python-311 /abs/python3.11 --uv /abs/uv \
 *     --wheelhouses /abs/phase1/wheelhouses \
 *     --bootstrap /abs/provenance/bootstrap \
 *     --work /abs/private/scratch --report /abs/private/package.json
 *
 * Every input is also accepted through the clearly named environment variables in
 * `ENV_INPUTS`; no personal path is written into this file. The final JSON record
 * goes to stdout and, with `--report PATH`, to that file too.
 *
 * Not in scope, and reported as pending rather than attempted: the mounted
 * endpoints, the item 20 accepted composition and contract, the compiled decoder
 * observations, and the installed example run against a real fixture.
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

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ACCEPTANCE_DIR = path.dirname(SCRIPT_PATH);
const CONSUMERS_DIR = path.join(ACCEPTANCE_DIR, "consumers");
const REPO_FROM_SCRIPT = path.resolve(ACCEPTANCE_DIR, "..", "..", "..");
const PACKAGE_RELATIVE = "packages/conversations-python";
const HELPER_RELATIVE = `${PACKAGE_RELATIVE}/tools/build_dist.py`;
const LOCKS_RELATIVE = `${PACKAGE_RELATIVE}/locks`;
const CONTRACT_RELATIVE = "packages/conversations/openapi/v1.yaml";
const CONTRACT_STAGE_PATH = "src/teekirol_conversations/openapi/v1.yaml";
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
};

const PENDING = [
  "final mounted endpoints for the provisional SDK and CLI journeys",
  "item 20 accepted composition, contract blob and aggregate command",
  "compiled server decoder observations for both installed SDKs",
  "installed README/example run against a mounted fixture",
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
  const names = {
    "--sha": "sha",
    "--contract-blob": "contractBlob",
    "--repo": "repo",
    "--uv": "uv",
    "--wheelhouses": "wheelhouses",
    "--bootstrap": "bootstrap",
    "--work": "work",
    "--report": "report",
    "--python-312": "python312",
    "--python-314": "python314",
    "--python-311": "python311",
  };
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
  assert(options.group, "one group name is required (package)");
  return options;
}

function requiredPath(value, label, fallback) {
  const raw = value ?? (fallback === undefined ? undefined : fallback);
  assert(
    typeof raw === "string" && raw.length > 0,
    `${label} is required (argument or ${ENV_INPUTS[label.split("-")[0]] ?? "environment"})`,
  );
  const resolved = path.resolve(raw);
  assert(path.isAbsolute(resolved), `${label} must be an absolute path`);
  return resolved;
}

function resolveOptions(options) {
  const resolved = {
    group: options.group,
    sha: options.sha ?? process.env[ENV_INPUTS.sha],
    contractBlob: options.contractBlob ?? process.env[ENV_INPUTS.contractBlob],
    repo: path.resolve(options.repo ?? process.env[ENV_INPUTS.repo] ?? REPO_FROM_SCRIPT),
    uv: requiredPath(options.uv, "uv"),
    wheelhouses: requiredPath(options.wheelhouses, "wheelhouses"),
    bootstrap: requiredPath(options.bootstrap, "bootstrap"),
    work: path.resolve(options.work ?? process.env[ENV_INPUTS.work] ?? tmpdir()),
    report: options.report ?? process.env[ENV_INPUTS.report],
    python: {
      312: requiredPath(options.python312, "python-312"),
      314: requiredPath(options.python314, "python-314"),
      311: requiredPath(options.python311, "python-311"),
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
    `--sha must be one full 40-character commit id, got ${resolved.sha ?? "nothing"}`,
  );
  assert(
    /^[0-9a-f]{40}$/.test(resolved.contractBlob ?? ""),
    `--contract-blob must be one full Git blob id, got ${resolved.contractBlob ?? "nothing"}`,
  );
  for (const key of ["uv", "wheelhouses", "bootstrap"]) {
    assert(resolved[key] && path.isAbsolute(resolved[key]), `${key} must be an absolute path`);
    assert(existsSync(resolved[key]), `${key} does not exist: ${resolved[key]}`);
  }
  for (const lane of LANES) {
    const interpreter = resolved.python[lane];
    assert(
      interpreter && path.isAbsolute(interpreter) && existsSync(interpreter),
      `the py${lane} interpreter must be an absolute existing path (${ENV_INPUTS[`python${lane}`]})`,
    );
  }
  assert(
    resolved.python["311"] && existsSync(resolved.python["311"]),
    `the below-floor interpreter must be an absolute existing path (${ENV_INPUTS.python311})`,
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

function resolveSource() {
  const commit = git(["rev-parse", "--verify", `${state.options.sha}^{commit}`], { exit: 0 })
    .stdout.trim();
  assert(commit === state.options.sha, `--sha resolves to ${commit}`);
  const blob = git(["rev-parse", `${commit}:${CONTRACT_RELATIVE}`], { exit: 0 }).stdout.trim();
  assert(
    blob === state.options.contractBlob,
    `the contract blob at that commit is ${blob}, not the supplied one`,
  );
  const epoch = Number(git(["show", "-s", "--format=%ct", commit], { exit: 0 }).stdout.trim());
  assert(Number.isInteger(epoch) && epoch > 0, `the commit time is not a usable epoch: ${epoch}`);
  const contract = run("git", ["-C", state.repo, "cat-file", "blob", blob], {
    exit: 0,
    binary: true,
  });
  const contractSha256 = createHash("sha256").update(contract.buffer).digest("hex");
  return { commit, blob, epoch, contractSha256, contractBytes: contract.buffer.length };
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
    facts.contract.size === state.toolchain.contract.bytes,
    `${label} contract is ${facts.contract.size} bytes, reviewed ${state.toolchain.contract.bytes}`,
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

function verifyFloor(reference) {
  const floor = state.floor;
  check("floor:py311-refusal", () => {
    const venv = path.join(state.work, "py311", "venvs", "floor");
    mkdirSync(path.dirname(venv), { recursive: true });
    const bootstrapped = bootstrapVenv(venv, floor.interpreter);
    const attempt = run(
      bootstrapped.python,
      [
        "-I", "-m", "pip", "--isolated", "install", "--no-index", "--no-cache-dir",
        "--only-binary=:all:", "--find-links", reference.lane.wheelhouses.runtime,
        "--require-hashes", "-r", path.join(state.locks, "runtime.lock"),
        "-r", reference.locks.wheelLock,
      ],
    );
    assert(attempt.exit !== 0, "the below-floor interpreter installed the SDK");
    const combined = `${attempt.stdout}\n${attempt.stderr}`;
    assert(
      /Requires-Python|requires a different Python/i.test(combined),
      `the below-floor refusal did not mention Requires-Python: ${combined.slice(-600)}`,
    );
    assert(
      combined.includes(floor.facts.version),
      "the below-floor refusal did not name the running interpreter",
    );
    return {
      exit: attempt.exit,
      interpreter: floor.interpreter,
      version: floor.facts.version,
      reason: combined
        .split("\n")
        .filter((line) => /Python/i.test(line))
        .slice(-2)
        .map((line) => line.trim()),
    };
  });
}

function main() {
  const options = resolveOptions(parseArguments(process.argv.slice(2)));
  assert(
    options.group === "package",
    `group ${options.group} is not implemented here; implemented: package; pending: contract, journey, cli`,
  );
  state.options = options;
  state.repo = options.repo;
  state.uv = options.uv;
  state.helper = options.helper;
  state.wheelhouses = options.wheelhouses;
  state.bootstrap = options.bootstrap;
  state.locks = options.locks;
  state.toolchain = JSON.parse(readFileSync(path.join(options.locks, "toolchain.json"), "utf8"));
  state.work = mkdtempSync(path.join(options.work, "conversations-python-package-"));
  state.home = path.join(state.work, "home");
  state.tmp = path.join(state.work, "tmp");
  mkdirSync(state.home, { recursive: true });
  mkdirSync(state.tmp, { recursive: true });
  progress(`work root ${state.work}`);

  check("inputs:checkout", () => {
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
  });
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
  check("inputs:exact-commit", () => {
    state.source = resolveSource();
    assert(
      state.source.contractSha256 === state.toolchain.contract.sha256,
      `the contract at that commit is ${state.source.contractSha256}, ` +
        `reviewed ${state.toolchain.contract.sha256}`,
    );
    assert(
      state.source.blob === state.toolchain.contract.gitBlob,
      "the contract blob at that commit is not the reviewed blob",
    );
    assert(
      state.source.contractBytes === state.toolchain.contract.bytes,
      `the contract is ${state.source.contractBytes} bytes, reviewed ${state.toolchain.contract.bytes}`,
    );
    return {
      commit: state.source.commit,
      contractBlob: state.source.blob,
      contractSha256: state.source.contractSha256,
      contractBytes: state.source.contractBytes,
      sourceEpoch: state.source.epoch,
      sourceEpochUtc: new Date(state.source.epoch * 1000).toISOString(),
    };
  });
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

  const report = {
    group: "package",
    stage: "provisional",
    provisional: true,
    generatedAt: new Date().toISOString(),
    cwd: process.cwd(),
    cwdIsExternal:
      process.cwd() !== state.repo && !process.cwd().startsWith(`${state.repo}${path.sep}`),
    workRoot: state.work,
    checkout: state.checkout ?? null,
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
    source: state.source
      ? {
          commit: state.source.commit,
          contractBlob: state.source.blob,
          contractSha256: state.source.contractSha256,
          contractBytes: state.source.contractBytes,
          sourceEpoch: state.source.epoch,
          sourceEpochUtc: new Date(state.source.epoch * 1000).toISOString(),
        }
      : null,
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
    runs: runs.slice(-40),
    checks,
    failures,
    pending: PENDING,
    summary: {
      passed: checks.filter((item) => item.status === "pass").length,
      failed: checks.filter((item) => item.status === "fail").length,
    },
  };
  const rendered = `${JSON.stringify(report, null, 2)}\n`;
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
  progress("all executed phase 5 checks passed; mounted groups remain pending");
}

main();
