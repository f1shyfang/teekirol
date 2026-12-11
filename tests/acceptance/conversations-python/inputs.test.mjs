/**
 * Input resolution for the `package` group of the Python artifact harness, and for the
 * one scenario input the mounted `cli` group resolves before it binds anything.
 *
 * These cases never build, install or hash anything: they stop the harness inside
 * `resolveOptions`, so each one proves exactly one statement about how a path input
 * is chosen. A required path that is supplied and exists succeeds far enough for the
 * next validation to speak, a required path that is absent names both its flag and
 * its environment variable, and a value that is blank or relative is refused with
 * the spelling it actually came from. Every spawn gets a minimal environment, so an
 * inherited `CONVERSATIONS_*` value can never make a case pass.
 *
 * Not covered here, because they need real interpreters, wheelhouses and wheels:
 * the staging, build, install, consumer and floor checks themselves. These cases are
 * therefore no substitute for the package gate.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(HERE, "run.mjs");

//: The six inputs that must resolve to an existing path, in resolution order.
const INPUTS = [
  { key: "uv", flag: "--uv", env: "CONVERSATIONS_UV" },
  { key: "wheelhouses", flag: "--wheelhouses", env: "CONVERSATIONS_WHEELHOUSES" },
  { key: "bootstrap", flag: "--bootstrap", env: "CONVERSATIONS_BOOTSTRAP_WHEELHOUSE" },
  { key: "python312", flag: "--python-312", env: "CONVERSATIONS_PYTHON_312" },
  { key: "python314", flag: "--python-314", env: "CONVERSATIONS_PYTHON_314" },
  { key: "python311", flag: "--python-311", env: "CONVERSATIONS_PYTHON_311" },
];

const OPTIONAL_INPUTS = ["CONVERSATIONS_REPO", "CONVERSATIONS_WORK", "CONVERSATIONS_REPORT"];

//: The independently reviewed frozen contract blob, pinned literally in the header.
const CONTRACT_BLOB = "43c5aa1c45f108a6864777f9358818098933b15c";

/** One deliberately invalid commit id, so resolution stops before any work. */
const UNRESOLVED_SHA = "not-a-commit";

const SHA_MESSAGE = /--sha must be one full 40-character commit id/;

function scratchDirectory() {
  return mkdtempSync(path.join(tmpdir(), "conversations-inputs-"));
}

/** Create the empty file one required input must already point at. */
function provided(directory, name) {
  const file = path.join(directory, name);
  writeFileSync(file, "");
  return file;
}

function run(environment, args, group = "package") {
  const result = spawnSync(process.execPath, [RUNNER, group, ...args], {
    cwd: tmpdir(),
    encoding: "utf8",
    env: {
      PATH: "/usr/bin:/bin",
      HOME: tmpdir(),
      TMPDIR: tmpdir(),
      LC_ALL: "C.UTF-8",
      ...environment,
    },
    timeout: 120_000,
  });
  assert.equal(result.error, undefined, `the harness did not start: ${result.error}`);
  return {
    code: result.status,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

/** Every required flag but `skip`, each pointing at an existing file. */
function flagArguments(directory, skip) {
  const args = ["--sha", UNRESOLVED_SHA];
  for (const input of INPUTS) {
    if (input.key === skip) continue;
    args.push(input.flag, provided(directory, input.key));
  }
  return args;
}

test("explicit flags resolve all six required paths", () => {
  const directory = scratchDirectory();
  try {
    const { code, output } = run({}, flagArguments(directory, null));
    assert.notEqual(code, 0, "an invalid commit id must not be accepted");
    // The six paths are resolved and checked before the commit id is validated, so
    // reaching this message means every flag was consumed and every path existed.
    assert.match(output, SHA_MESSAGE);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the environment resolves all six required paths", () => {
  const directory = scratchDirectory();
  try {
    const environment = {};
    for (const input of INPUTS) {
      environment[input.env] = provided(directory, input.key);
    }
    const { code, output } = run(environment, ["--sha", UNRESOLVED_SHA]);
    assert.notEqual(code, 0);
    assert.match(output, SHA_MESSAGE);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an explicit flag wins over the environment variable for every input", () => {
  const directory = scratchDirectory();
  try {
    // One run supplies all six flags and sets all six variables to relative
    // values, which are refused outright: a resolution that reaches the commit
    // id can only have read the flag of every input, so one spawn settles them.
    const environment = {};
    for (const input of INPUTS) {
      environment[input.env] = `relative-${input.key}`;
    }
    const { code, output } = run(environment, flagArguments(directory, null));
    assert.notEqual(code, 0);
    assert.match(output, SHA_MESSAGE, "an explicit flag did not win over its variable");
    assert.doesNotMatch(
      output,
      /must be an absolute path/,
      `an explicit flag lost to its variable: ${output.slice(-400)}`,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("an empty flag is refused instead of read from the environment", () => {
  const directory = scratchDirectory();
  try {
    for (const input of INPUTS) {
      const environment = { [input.env]: provided(directory, `${input.key}-env`) };
      const args = flagArguments(directory, input.key);
      args.push(input.flag, "");
      const { code, output } = run(environment, args);
      assert.notEqual(code, 0);
      assert.ok(
        output.includes("is required") && output.includes(`pass ${input.flag} PATH`),
        `${input.flag} was not refused as blank: ${output.slice(-400)}`,
      );
      assert.ok(
        output.includes(`set ${input.env}`),
        `${input.env} was not named beside the blank flag: ${output.slice(-400)}`,
      );
      assert.doesNotMatch(
        output,
        SHA_MESSAGE,
        `${input.flag} silently fell back to ${input.env}: ${output.slice(-400)}`,
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a missing required path names both its flag and its variable", () => {
  const directory = scratchDirectory();
  try {
    for (const input of INPUTS) {
      const { code, output } = run({}, flagArguments(directory, input.key));
      assert.notEqual(code, 0);
      assert.ok(
        output.includes("is required") && output.includes(`pass ${input.flag} PATH`),
        `${input.flag} was not reported as missing: ${output.slice(-400)}`,
      );
      assert.ok(
        output.includes(`set ${input.env}`),
        `${input.env} was not named in the diagnostic: ${output.slice(-400)}`,
      );
      assert.doesNotMatch(output, SHA_MESSAGE);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a relative value is refused as written and names the spelling it came from", () => {
  const directory = scratchDirectory();
  try {
    const fromFlag = run(
      { CONVERSATIONS_UV: provided(directory, "uv-env") },
      [...flagArguments(directory, "uv"), "--uv", "relative-uv"],
    );
    assert.notEqual(fromFlag.code, 0);
    assert.ok(
      fromFlag.output.includes("must be an absolute path, got --uv relative-uv"),
      `the relative flag was not refused as written: ${fromFlag.output.slice(-400)}`,
    );
    assert.doesNotMatch(fromFlag.output, /CONVERSATIONS_UV/, "the flag did not win");
    assert.doesNotMatch(fromFlag.output, SHA_MESSAGE);

    const fromEnvironment = run(
      { CONVERSATIONS_UV: "relative-uv" },
      flagArguments(directory, "uv"),
    );
    assert.notEqual(fromEnvironment.code, 0);
    assert.ok(
      fromEnvironment.output.includes(
        "must be an absolute path, got CONVERSATIONS_UV relative-uv",
      ),
      `the relative variable was not named: ${fromEnvironment.output.slice(-400)}`,
    );
    assert.doesNotMatch(fromEnvironment.output, /get --uv|got --uv/);
    assert.doesNotMatch(fromEnvironment.output, SHA_MESSAGE);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the harness documents both invocation forms and every input", () => {
  const source = readFileSync(RUNNER, "utf8");
  const header = source.slice(0, source.indexOf("*/"));
  for (const input of [...INPUTS, ...OPTIONAL_INPUTS]) {
    const name = input.env ?? input;
    assert.ok(header.includes(name), `${name} is not documented in the header`);
  }
  assert.ok(header.includes("--python-311"), "the floor flag is not documented");
  assert.ok(
    header.includes("rev-parse HEAD") &&
      !header.includes("rev-parse HEAD:packages/conversations/openapi/v1.yaml"),
    "the commit is derived from the checkout while the contract blob is not",
  );
  assert.ok(
    header.includes(`CONTRACT_BLOB=${CONTRACT_BLOB}`) &&
      header.includes(`CONVERSATIONS_CONTRACT_BLOB=${CONTRACT_BLOB}`),
    "the frozen reviewed contract blob is not pinned literally",
  );
});

test("both package invocations change directory before the assignments", () => {
  const source = readFileSync(RUNNER, "utf8");
  const header = source.slice(0, source.indexOf("*/"));
  const lines = header
    .split("\n")
    .map((line) => line.replace(/^\s*\*/, "").trimEnd());
  const command = 'node "$REPO/tests/acceptance/conversations-python/run.mjs"';
  const invoked = lines.filter((line) => line.includes(command));
  const tail = (line) => line.slice(line.indexOf(command) + command.length);
  //: The `package` group documents exactly two forms — its flags and its environment — and those two
  //: are what this case counts. Other groups name the same entry point and are recognized below, so a
  //: third documented group can never stand in for a package form that stopped being documented.
  const packageForms = invoked.filter((line) => /^\s+package\b/u.test(tail(line)));
  assert.equal(packageForms.length, 2, "both package forms must end in the same node invocation");
  //: Every other documented invocation is one of the groups this harness implements, named here so a
  //: new form is a deliberate addition rather than an uncounted command.
  const otherGroups = invoked
    .filter((line) => !packageForms.includes(line))
    .map((line) => tail(line).trim().split(/\s+/u)[0]);
  assert.deepEqual(
    [...new Set(otherGroups)].sort(),
    ["cli", "contract", "journey"],
    `an undocumented invocation form reached the header: ${otherGroups.join(",")}`,
  );
  //: Four forms assign their own inputs: both package forms, the journey composition and the mounted
  //: console-script scenario. An assignment prefixed to another command reaches only that command, so
  //: each of them changes directory on a line of its own first.
  assert.equal(
    packageForms.length +
      otherGroups.filter((group) => group === "journey" || group === "cli").length,
    4,
    "the forms that assign inputs are both package forms, the journey and the cli group",
  );
  assert.equal(
    lines.filter((line) => line.trim() === 'cd "$EXTERNAL_SCRATCH"').length,
    4,
    "each form that assigns its inputs changes directory on a line of its own",
  );
  for (const line of lines) {
    // An assignment prefixed to another command reaches that command only, so the
    // documented shell must never hand the variables to `cd` or to a `&&` list.
    assert.doesNotMatch(
      line,
      /(^|\s)(cd|CONVERSATIONS_\w+=|SDK_SHA=|CONTRACT_BLOB=)[^\n]*&&\s*node /,
      `an assignment would reach only the command it prefixes: ${line.trim()}`,
    );
  }
  const assignments = lines.filter((line) => /^CONVERSATIONS_\w+=/.test(line.trim()));
  assert.ok(
    assignments.length >= 10,
    `the environment form assigns every input before node, it assigns ${assignments.length}`,
  );
  for (const line of assignments) {
    assert.match(line.trim(), /\\$/, `${line.trim()} must continue the node environment`);
  }
});

// --------------------------------------------------------------- the mounted cli group's inputs

//: The one scenario input the cli group resolves, and the two databases it never reads from a flag.
const CLI_SCENARIO = "lost-start";

/** A full 40-character identifier, so a case stops at the input it is really about. */
const FORMATTED_SHA = "0".repeat(40);

/** The external project shape the group requires: one installed Node client, and nothing else. */
function consumerProject(directory) {
  const project = path.join(directory, "consumer");
  const installed = path.join(project, "node_modules", "@teekirol", "conversations");
  mkdirSync(installed, { recursive: true });
  writeFileSync(path.join(installed, "package.json"), "{}\n");
  return project;
}

/** Every flag of the cli group that must resolve before the scenario is even read. */
function cliArguments(directory, { scenario = CLI_SCENARIO, blob = FORMATTED_SHA } = {}) {
  const args = [
    "--sha",
    FORMATTED_SHA,
    "--contract-blob",
    blob,
    "--assistant-python",
    provided(directory, "assistant-python"),
    "--sdk-python",
    provided(directory, "sdk-python"),
    "--http-consumer",
    consumerProject(directory),
    "--work",
    directory,
  ];
  if (scenario !== null) args.push("--scenario", scenario);
  return args;
}

test("the cli group requires exactly one explicit scenario", () => {
  const directory = scratchDirectory();
  try {
    const missing = run({}, cliArguments(directory, { scenario: null }), "cli");
    assert.notEqual(missing.code, 0);
    assert.ok(
      missing.output.includes("pass --scenario PATH") &&
        missing.output.includes("set CONVERSATIONS_CLI_SCENARIO"),
      `the missing scenario was not refused by both spellings: ${missing.output.slice(-400)}`,
    );

    const unknown = run({}, cliArguments(directory, { scenario: "lost-everything" }), "cli");
    assert.notEqual(unknown.code, 0);
    assert.ok(
      unknown.output.includes(
        "--scenario must be exactly one of lost-start, lost-send, lost-proof, example, node-quickstart",
      ),
      `an unknown scenario was not refused as written: ${unknown.output.slice(-400)}`,
    );

    const blank = run(
      { CONVERSATIONS_CLI_SCENARIO: CLI_SCENARIO },
      [...cliArguments(directory, { scenario: null }), "--scenario", ""],
      "cli",
    );
    assert.notEqual(blank.code, 0);
    assert.ok(
      blank.output.includes("is required") && blank.output.includes("set CONVERSATIONS_CLI_SCENARIO"),
      `a blank scenario fell back to its variable: ${blank.output.slice(-400)}`,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the cli group requires its two fresh databases from the environment only", () => {
  const directory = scratchDirectory();
  try {
    const missing = run({}, cliArguments(directory), "cli");
    assert.notEqual(missing.code, 0);
    assert.ok(
      missing.output.includes("CONVERSATIONS_CLI_APPLICATION_DSN must name a fresh loopback database"),
      `the application database was not required by name: ${missing.output.slice(-400)}`,
    );

    const oneNamed = run(
      { CONVERSATIONS_CLI_APPLICATION_DSN: "postgresql://user@127.0.0.1:5432/app_cli" },
      cliArguments(directory),
      "cli",
    );
    assert.notEqual(oneNamed.code, 0);
    assert.ok(
      oneNamed.output.includes("CONVERSATIONS_CLI_LEDGER_DSN must name a fresh loopback database"),
      `the provider ledger was not required by name: ${oneNamed.output.slice(-400)}`,
    );

    const sameDatabase = run(
      {
        CONVERSATIONS_CLI_APPLICATION_DSN: "postgresql://user@127.0.0.1:5432/one",
        CONVERSATIONS_CLI_LEDGER_DSN: "postgresql://user@127.0.0.1:5432/one",
      },
      cliArguments(directory),
      "cli",
    );
    assert.notEqual(sameDatabase.code, 0);
    assert.ok(
      sameDatabase.output.includes("needs two different databases"),
      `one database was accepted twice: ${sameDatabase.output.slice(-400)}`,
    );

    const remote = run(
      {
        CONVERSATIONS_CLI_APPLICATION_DSN: "postgresql://user@db.example:5432/app_cli",
        CONVERSATIONS_CLI_LEDGER_DSN: "postgresql://user@127.0.0.1:5432/provider_cli",
      },
      cliArguments(directory),
      "cli",
    );
    assert.notEqual(remote.code, 0);
    assert.ok(
      remote.output.includes("must name a literal numeric loopback address"),
      `a remote database was accepted: ${remote.output.slice(-400)}`,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the cli group's reviewed contract blob must be one full Git blob id", () => {
  const directory = scratchDirectory();
  try {
    const partial = run({}, cliArguments(directory, { blob: "43c5aa1" }), "cli");
    assert.notEqual(partial.code, 0);
    assert.ok(
      partial.output.includes("--contract-blob must be one full Git blob id"),
      `a partial blob was accepted: ${partial.output.slice(-400)}`,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the scenario input belongs to the cli group alone", () => {
  const fromFlag = run({}, ["--scenario", CLI_SCENARIO], "package");
  assert.notEqual(fromFlag.code, 0);
  assert.ok(
    fromFlag.output.includes("--scenario (CONVERSATIONS_CLI_SCENARIO) is an input of the cli group only"),
    `another group accepted the scenario flag: ${fromFlag.output.slice(-400)}`,
  );

  const fromEnvironment = run({ CONVERSATIONS_CLI_SCENARIO: CLI_SCENARIO }, [], "contract");
  assert.notEqual(fromEnvironment.code, 0);
  assert.ok(
    fromEnvironment.output.includes("is an input of the cli group only"),
    `another group accepted the scenario variable: ${fromEnvironment.output.slice(-400)}`,
  );
});
