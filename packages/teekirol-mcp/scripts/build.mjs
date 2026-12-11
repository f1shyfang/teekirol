/**
 * Build and bundle gate for the Teekirol MCP developer preview.
 *
 * The package ships one executable: `dist/main.mjs`, a Node 22 ESM program that
 * compiles the reviewed `data/` records, the package sources, the pinned
 * `@modelcontextprotocol/server` 2.5.0 tree and its Node shim into a single
 * file. This script produces it with the locked esbuild and then refuses to
 * leave a bundle that cannot be accounted for:
 *
 * - every bundled input maps to a package identity in the audited inventory
 *   below, whose `package.json` name/version/license and upstream `LICENSE`
 *   text still match the audited digest, and whose license text appears in
 *   `THIRD_PARTY_NOTICES.txt`; the source regions the SDK inlines into its own
 *   `dist` files are audited the same way, because they never appear in the
 *   dependency graph;
 * - the only externals are Node built-ins, and the output's own import
 *   statements name nothing else;
 * - the four reviewed records are compiled in and no other `data/` file is, so
 *   the executable loads no data at run time;
 * - the output carries the Node shebang, mode 0755, no source map and no
 *   absolute path from this build machine;
 * - `dist/main.meta.json` records the same inputs and stays out of the packed
 *   artifact, which `package.json` keeps to the entry, provenance, README and
 *   notices;
 * - the exact candidate starts over a closed empty stdin with an empty
 *   environment, validates its reviewed data and exits 0 without writing to
 *   either pipe.
 *
 * A gate that does not hold throws one message naming the input at fault and
 * the process exits nonzero, so `pnpm --filter @teekirol/mcp build` fails here
 * instead of at pack or install time. Nothing in this script reads the network,
 * writes outside the package or depends on the build machine's layout.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';

/** Package root, independent of the invoking working directory. */
const PACKAGE_DIR = fileURLToPath(new URL('..', import.meta.url));

const ENTRY = 'src/main.ts';
const OUT_DIR = 'dist';
const OUT_FILE = 'dist/main.mjs';
const META_FILE = 'dist/main.meta.json';
const MANIFEST_FILE = 'package.json';
const NOTICES_FILE = 'THIRD_PARTY_NOTICES.txt';
const SHEBANG = '#!/usr/bin/env node';
const ENTRY_MODE = 0o755;
const ENTRY_DEFINE = { TEEKIROL_CLI_ENTRY: 'true' };

/** The reviewed records the executable must compile in, in `files` order. */
const REVIEWED_DATA = [
  'data/catalog.json',
  'data/contracts/conversations-read-v1.json',
  'data/fixtures/empty-conversation.json',
  'data/provenance.json',
];

/** The only packed paths the build vouches for; the metafile stays out. */
const PACKED_ENTRIES = [
  OUT_FILE,
  'data/provenance.json',
  'README.md',
  NOTICES_FILE,
];

/** Node built-ins are the only permitted externals. */
const NODE_BUILTINS = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

/**
 * Packages whose code is compiled into `dist/main.mjs` by esbuild. `digest` is
 * the SHA-256 of the package's upstream `LICENSE` text after
 * `normalizeLicenseText`, recorded from the pinned install, and re-read from the
 * installed package on every build.
 */
const BUNDLED_PACKAGES = [
  {
    name: '@modelcontextprotocol/core',
    version: '2.5.0',
    license: 'Apache-2.0',
    digest: 'f5854c00454b526e423bde71d45f2ae4d60678833360eac1327b900a79396ea6',
  },
  {
    name: '@modelcontextprotocol/server',
    version: '2.5.0',
    license: 'Apache-2.0',
    digest: 'f5854c00454b526e423bde71d45f2ae4d60678833360eac1327b900a79396ea6',
  },
  {
    name: '@opentelemetry/api',
    version: '1.9.1',
    license: 'Apache-2.0',
    digest: '43070e2d4e532684de521b885f385d0841030efa2b1a20bafb76133a5e1379c1',
  },
  {
    name: 'zod',
    version: '4.2.1',
    license: 'MIT',
    digest: 'f61cacc2acb8b71aa79a128b3e732bf25e02aab40747bbbd5bf00c97c9cda28d',
  },
];

/**
 * Third-party source regions the published `@modelcontextprotocol/server`
 * 2.5.0 ESM files inline under `//#region` markers. They have no entry in the
 * lockfile, so the build detects them in the bundled files and matches the
 * directory the marker names against `pnpmDir`. Each `digest` is the audited
 * upstream `LICENSE` text, checked against the matching notices record.
 */
const EMBEDDED_REGIONS = [
  {
    name: 'ajv',
    version: '8.18.0',
    license: 'MIT',
    pnpmDir: 'ajv@8.18.0',
    digest: 'f2fde84e6c1f177681e152a4459f025a87e855c0aa374238ba79b2e72a15b57c',
  },
  {
    name: 'ajv-formats',
    version: '3.0.1',
    license: 'MIT',
    pnpmDir: 'ajv-formats@3.0.1_ajv@8.18.0',
    digest: '0eb7e0538bf86badc8cc36fc66164d495630f21f6998529188406fb00c782a5e',
  },
  {
    name: 'content-type',
    version: '1.0.5',
    license: 'MIT',
    pnpmDir: 'content-type@1.0.5',
    digest: 'fb06d5b872e5eac1ab3d21198d91270a3073ff08ba87fab2a9f4e32ccf573884',
  },
  {
    name: 'fast-deep-equal',
    version: '3.1.3',
    license: 'MIT',
    pnpmDir: 'fast-deep-equal@3.1.3',
    digest: 'aa407ee69b3f646286f5162d0679256a0fe5b7fcc51f104ffb647efe167715ea',
  },
  {
    name: 'fast-uri',
    version: '3.1.9',
    license: 'BSD-3-Clause',
    pnpmDir: 'fast-uri@3.1.9',
    digest: 'b010b0dfdfdb23d7396e03b82cd4621fc9bb8f95d6b0aea70b9c24e12074c786',
  },
  {
    name: 'json-schema-traverse',
    version: '1.0.0',
    license: 'MIT',
    pnpmDir: 'json-schema-traverse@1.0.0',
    digest: 'aa407ee69b3f646286f5162d0679256a0fe5b7fcc51f104ffb647efe167715ea',
  },
];

/**
 * Test-only and unbundled packages: the client SDK drives source tests, and
 * `@cfworker/json-schema` only reaches the SDK's workerd entry. Neither is
 * compiled in, so neither may appear in the runtime notices.
 */
const NOT_IN_RUNTIME = new Set(['@modelcontextprotocol/client', '@cfworker/json-schema']);

/**
 * The only module specifiers the bundled code may still name from inside string
 * literals: AJV's standalone validation generator emits `require(...)` calls as
 * generated-code source text. Nothing here is imported by this runtime; the
 * output is a single file and the generator is a schema compiler for callers.
 */
const EMBEDDED_REQUIRE_TEXT = [
  'ajv/dist/runtime/validation_error',
  'ajv/dist/runtime/uri',
  'ajv/dist/runtime/ucs2length',
  'ajv/dist/runtime/equal',
  'ajv-formats/dist/formats',
];

/** Notice headers and text blocks make the shipped texts machine-checkable. */
const NOTICE_HEADER = /^==== (bundled|embedded) \| (\S+) \| (\S+) \| (\S+) ====$/;
const LICENSE_BEGIN = '<<<';
const LICENSE_END = '>>>';

class BuildGateError extends Error {}

function fail(message) {
  throw new BuildGateError(message);
}

/**
 * The one normalization applied to both sides of every license comparison:
 * LF line endings, no trailing horizontal whitespace, no trailing blank lines.
 * Nothing else in the text is altered, so a record only matches when it carries
 * the upstream wording.
 */
function normalizeLicenseText(text) {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n+$/, '');
}

function licenseDigest(text) {
  return createHash('sha256').update(normalizeLicenseText(text), 'utf8').digest('hex');
}

function pnpmDirFor(name, version) {
  return `${name.replace('/', '+')}@${version}`;
}

function identityOf(entry) {
  return `${entry.name}@${entry.version}`;
}

// --- bundle ------------------------------------------------------------------

/**
 * Bundles the entry into the shipped executable. `external` is the Node builtin
 * list, so any other import is refused here rather than left as a runtime
 * dependency; `sourcemap` stays off and `legalComments` stays out of the file
 * because the notices are shipped as their own audited file.
 */
async function bundle() {
  await rm(path.join(PACKAGE_DIR, OUT_DIR), { recursive: true, force: true });
  await mkdir(path.join(PACKAGE_DIR, OUT_DIR), { recursive: true });

  const result = await build({
    absWorkingDir: PACKAGE_DIR,
    entryPoints: [ENTRY],
    outfile: OUT_FILE,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    external: [...NODE_BUILTINS],
    define: ENTRY_DEFINE,
    banner: { js: SHEBANG },
    sourcemap: false,
    legalComments: 'none',
    metafile: true,
    logLevel: 'warning',
  });

  await writeFile(
    path.join(PACKAGE_DIR, META_FILE),
    `${JSON.stringify(result.metafile, null, 2)}\n`,
    'utf8',
  );
  await chmod(path.join(PACKAGE_DIR, OUT_FILE), ENTRY_MODE);
  return result.metafile;
}

// --- manifest and entry gates -------------------------------------------------

/**
 * Confirms the manifest still packs exactly the entry, provenance, README and
 * notices, keeps the metafile and the build inputs out of the tarball, points
 * `bin` at the executable and declares no runtime dependency of its own.
 */
async function verifyManifest() {
  const manifest = JSON.parse(await readFile(path.join(PACKAGE_DIR, MANIFEST_FILE), 'utf8'));
  if (manifest.bin?.['teekirol-mcp'] !== OUT_FILE) {
    fail(`${MANIFEST_FILE} must map bin.teekirol-mcp to ${OUT_FILE}`);
  }
  const files = [...(manifest.files ?? [])].sort();
  const packed = [...PACKED_ENTRIES].sort();
  if (JSON.stringify(files) !== JSON.stringify(packed)) {
    const extra = files.filter((entry) => !packed.includes(entry));
    const missing = packed.filter((entry) => !files.includes(entry));
    fail(
      `${MANIFEST_FILE} packs ${extra.join(', ') || 'nothing extra'} and omits ${
        missing.join(', ') || 'nothing'
      }; the artifact is ${packed.join(', ')}`,
    );
  }
  if (Object.keys(manifest.dependencies ?? {}).length > 0) {
    fail(`${MANIFEST_FILE} must declare no runtime dependency`);
  }
}

/** Requires every packed path to exist with content, so the tarball is complete. */
async function verifyPackedFiles() {
  for (const entry of PACKED_ENTRIES) {
    const packed = await stat(path.join(PACKAGE_DIR, entry)).catch(() => null);
    if (packed === null) fail(`${entry} is missing from the package`);
    if (packed.size === 0) fail(`${entry} is empty`);
  }
}

/** Checks the executable's shebang, mode and the rest of the dist directory. */
async function verifyEntryFile() {
  const entryPath = path.join(PACKAGE_DIR, OUT_FILE);
  const fileStat = await stat(entryPath);
  if ((fileStat.mode & 0o777) !== ENTRY_MODE) {
    fail(`${OUT_FILE} must be mode ${ENTRY_MODE.toString(8)}, found ${(fileStat.mode & 0o777).toString(8)}`);
  }
  const text = await readFile(entryPath, 'utf8');
  const firstLine = text.slice(0, text.indexOf('\n'));
  if (firstLine !== SHEBANG) fail(`${OUT_FILE} must start with ${SHEBANG}`);
  for (const sibling of await readdir(path.join(PACKAGE_DIR, OUT_DIR))) {
    if (sibling !== path.basename(OUT_FILE) && sibling !== path.basename(META_FILE)) {
      fail(`${OUT_DIR}/${sibling} is not part of the artifact`);
    }
  }
  return text;
}

/**
 * Rejects a bundle that carries a source map reference or an absolute path from
 * this machine, so the packed file stays reproducible anywhere.
 */
function verifyNoMachinePaths(text) {
  if (text.includes('sourceMappingURL')) fail(`${OUT_FILE} must not reference a source map`);
  const forbidden = [PACKAGE_DIR, tmpdir(), '/home/', '/Users/', '/root/'];
  for (const token of forbidden) {
    if (text.includes(token)) fail(`${OUT_FILE} embeds the build-machine path ${token}`);
  }
  const absoluteRoot = /(?:^|[^A-Za-z0-9._~:/\\-])\/(?:bin|dev|etc|home|lib|opt|proc|root|sbin|srv|sys|tmp|usr|var)\//;
  text.split('\n').forEach((line, index) => {
    if (index === 0) return; // the shebang names /usr/bin/env on purpose
    if (absoluteRoot.test(line)) fail(`${OUT_FILE}:${index + 1} embeds an absolute filesystem path`);
  });
}

/** Requires every import statement in the output to name an allowlisted builtin. */
function verifyOutputImports(text) {
  const specifiers = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('import ') && !line.startsWith('export ')) continue;
    if (line.startsWith('export {')) continue;
    const match = /\bfrom\s+"([^"]+)"/.exec(line) ?? /^import\s+"([^"]+)"/.exec(line);
    if (match === null) fail(`${OUT_FILE} has an import statement this gate cannot read`);
    if (!NODE_BUILTINS.has(match[1])) {
      fail(`${OUT_FILE} imports ${match[1]}, which is not a Node built-in`);
    }
    specifiers.push(match[1]);
  }
  return specifiers;
}

/**
 * Reviews every dynamic load in the output. A file bundle has no loader, so the
 * only accepted `require(` occurrences are AJV's generated-code strings and the
 * extension API's `require` method definition; `import(` is refused outright.
 */
function verifyDynamicLoading(text) {
  if (/\bimport\s*\(/.test(text)) fail(`${OUT_FILE} contains a dynamic import`);

  const generated = [];
  const methods = [];
  for (const match of text.matchAll(/require\(/g)) {
    const start = match.index;
    const before = text[start - 1];
    const call = /^require\("([A-Za-z0-9@/._-]+)"\)/.exec(text.slice(start, start + 256));
    if (before === '`' || before === "'" || before === '"') {
      if (call === null) fail(`${OUT_FILE} has a require( inside a string this gate cannot read`);
      generated.push(call[1]);
      continue;
    }
    const lineStart = text.lastIndexOf('\n', start) + 1;
    const line = text.slice(lineStart, text.indexOf('\n', start));
    if (!/^\s*require\([A-Za-z_$][\w$]*\) \{$/.test(line)) {
      fail(`${OUT_FILE} calls require( at offset ${start}, which a single-file ESM bundle cannot resolve`);
    }
    methods.push(line.trim());
  }

  const expected = [...EMBEDDED_REQUIRE_TEXT].sort();
  if (JSON.stringify([...generated].sort()) !== JSON.stringify(expected)) {
    fail(
      `${OUT_FILE} embeds generated require() text other than ${EMBEDDED_REQUIRE_TEXT.join(', ')}`,
    );
  }
  if (methods.length !== 1 || methods[0] !== 'require(extensionId) {') {
    fail(`${OUT_FILE} has an unexpected require method definition`);
  }
}

// --- metafile and inventory gates --------------------------------------------

const PNPM_INPUT =
  /^(?<root>.*?node_modules\/\.pnpm\/(?<dir>[^/]+)\/node_modules\/(?<name>(?:@[^/]+\/)?[^/]+))\//;

/**
 * Classifies one bundled input: a reviewed record, a first-party source file or
 * a package file inside the pnpm store. Anything else is unaccounted.
 */
function classifyInput(inputPath) {
  const pnpm = PNPM_INPUT.exec(inputPath);
  if (pnpm !== null) {
    return {
      kind: 'package',
      dir: pnpm.groups.dir,
      name: pnpm.groups.name,
      root: pnpm.groups.root,
    };
  }
  if (REVIEWED_DATA.includes(inputPath)) return { kind: 'reviewed-data' };
  if (inputPath.startsWith('src/')) return { kind: 'package-source' };
  fail(`${OUT_FILE} bundles ${inputPath}, which is outside the audited inventory`);
}

function identityFromPnpmDir(dir, name) {
  const separator = dir.lastIndexOf('@');
  if (separator <= 0) fail(`cannot read a package identity from ${dir}`);
  const scoped = dir.slice(0, separator).replace('+', '/');
  if (scoped !== name) fail(`pnpm directory ${dir} does not belong to ${name}`);
  return { name, version: dir.slice(separator + 1) };
}

/**
 * Rejects a metafile that names absolute paths, a second output, a non-builtin
 * external or a non-external import, and returns the inputs that reached the
 * output.
 */
function verifyMetafile(metafile) {
  const outputs = Object.keys(metafile.outputs);
  if (outputs.length !== 1 || outputs[0] !== OUT_FILE) {
    fail(`${META_FILE} must describe exactly ${OUT_FILE}`);
  }
  for (const key of [...Object.keys(metafile.inputs), ...outputs]) {
    if (path.isAbsolute(key) || key.includes(PACKAGE_DIR)) {
      fail(`${META_FILE} records the absolute path ${key}`);
    }
  }
  const output = metafile.outputs[OUT_FILE];
  for (const entry of output.imports) {
    if (entry.external !== true) fail(`${META_FILE} reports a bundled import of ${entry.path}`);
    if (!NODE_BUILTINS.has(entry.path)) fail(`${META_FILE} reports the external ${entry.path}`);
  }
  return Object.entries(output.inputs).filter(([, value]) => value.bytesInOutput > 0);
}

/** Requires every bundled package file to match its audited identity and text. */
async function verifyBundledPackages(packageInputs) {
  const found = new Map();
  for (const [inputPath] of packageInputs) {
    const input = classifyInput(inputPath);
    if (input.kind !== 'package') continue;
    const identity = identityFromPnpmDir(input.dir, input.name);
    found.set(`${identity.name}@${identity.version}`, {
      name: identity.name,
      version: identity.version,
      dir: input.dir,
      root: input.root,
    });
  }

  const verified = new Map();
  for (const [identity, info] of [...found].sort()) {
    const entry = BUNDLED_PACKAGES.find(
      (candidate) => candidate.name === info.name && candidate.version === info.version,
    );
    if (entry === undefined) {
      fail(`${OUT_FILE} bundles ${identity}, which has no audited package notice`);
    }
    if (pnpmDirFor(entry.name, entry.version) !== info.dir) {
      fail(
        `${OUT_FILE} bundles ${entry.name} from ${info.dir}, not ${pnpmDirFor(entry.name, entry.version)}`,
      );
    }
    const root = path.join(PACKAGE_DIR, info.root);
    const manifest = JSON.parse(await readFile(path.join(root, MANIFEST_FILE), 'utf8'));
    if (manifest.name !== entry.name || manifest.version !== entry.version) {
      fail(`${info.root} declares ${manifest.name}@${manifest.version}, not ${identity}`);
    }
    if (manifest.license !== entry.license) {
      fail(`${identity} declares ${manifest.license}, not the audited ${entry.license}`);
    }
    const notices = (await readdir(root)).filter((name) => /^(licen[cs]e|notice|copying)/i.test(name));
    if (notices.length !== 1 || notices[0] !== 'LICENSE') {
      fail(`${identity} ships ${notices.join(', ') || 'no license file'}, not one LICENSE`);
    }
    const digest = licenseDigest(await readFile(path.join(root, 'LICENSE'), 'utf8'));
    if (digest !== entry.digest) fail(`${identity} LICENSE no longer matches the audited text`);
    verified.set(identity, { ...info, license: entry.license });
  }

  for (const entry of BUNDLED_PACKAGES) {
    if (!verified.has(identityOf(entry))) {
      fail(`audited package ${identityOf(entry)} is no longer bundled`);
    }
  }

  return verified;
}

/** Requires the reviewed records, and only them, to be compiled in. */
function verifyReviewedData(packageInputs) {
  const dataInputs = packageInputs
    .map(([inputPath]) => inputPath)
    .filter((inputPath) => inputPath.startsWith('data/'));
  for (const record of REVIEWED_DATA) {
    if (!dataInputs.includes(record)) fail(`${record} is not compiled into ${OUT_FILE}`);
  }
  const unexpected = dataInputs.filter((inputPath) => !REVIEWED_DATA.includes(inputPath));
  if (unexpected.length > 0) {
    fail(`${OUT_FILE} compiles unreviewed data: ${unexpected.join(', ')}`);
  }
}

/**
 * Reads every `//#region` marker of every bundled package file and maps it to
 * the audited embedded contributor that produced it. Unknown regions and
 * contributors that stopped being inlined both fail, so the notices track the
 * SDK build rather than a stale hand-written list.
 */
async function verifyEmbeddedRegions(packageInputs) {
  const detected = new Map();
  for (const [inputPath] of packageInputs) {
    const input = classifyInput(inputPath);
    if (input.kind !== 'package') continue;
    const text = await readFile(path.join(PACKAGE_DIR, inputPath), 'utf8');
    for (const marker of text.matchAll(/^\/\/#region (\S+)$/gm)) {
      const region = /node_modules\/\.pnpm\/([^/]+)\//.exec(marker[1]);
      if (region === null) continue;
      const dir = region[1];
      const entry = EMBEDDED_REGIONS.find((candidate) => candidate.pnpmDir === dir);
      if (entry === undefined) {
        fail(`${OUT_FILE} inlines source region ${dir}, which has no audited notice`);
      }
      detected.set(entry.pnpmDir, entry);
    }
  }
  for (const entry of EMBEDDED_REGIONS) {
    if (!detected.has(entry.pnpmDir)) {
      fail(`audited embedded contributor ${identityOf(entry)} is no longer inlined`);
    }
  }
  return detected;
}

// --- notices gate -------------------------------------------------------------

/**
 * Splits `THIRD_PARTY_NOTICES.txt` into identity records with their verbatim
 * license text. The format is documented in the file itself.
 */
function parseNotices(text) {
  const lines = text.split('\n');
  const records = [];
  let current = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const header = NOTICE_HEADER.exec(line);
    if (header !== null) {
      if (current !== null) fail(`${NOTICES_FILE} has two headers for ${current.name}`);
      current = {
        scope: header[1],
        name: header[2],
        version: header[3],
        license: header[4],
        body: null,
      };
      continue;
    }
    if (line === LICENSE_BEGIN) {
      if (current === null) fail(`${NOTICES_FILE} has a license text without a header`);
      const body = [];
      index += 1;
      while (index < lines.length && lines[index] !== LICENSE_END) {
        body.push(lines[index]);
        index += 1;
      }
      if (index >= lines.length) fail(`${NOTICES_FILE} has an unterminated license text`);
      current.body = body.join('\n');
      records.push(current);
      current = null;
      continue;
    }
    if (line === LICENSE_END) fail(`${NOTICES_FILE} has a stray license terminator`);
  }
  if (current !== null) fail(`${NOTICES_FILE} has a header without a license text`);
  return records;
}

/**
 * Requires exactly one notice per audited identity, with the audited license
 * text, and no record for code the bundle does not contain.
 */
function verifyNotices(records, packages, regions) {
  const audited = [
    ...BUNDLED_PACKAGES.map((entry) => ({ scope: 'bundled', entry })),
    ...EMBEDDED_REGIONS.map((entry) => ({ scope: 'embedded', entry })),
  ];
  const seen = new Set();

  for (const record of records) {
    if (NOT_IN_RUNTIME.has(record.name)) {
      fail(`${record.name} is not compiled into ${OUT_FILE} and has no runtime notice`);
    }
    const match = audited.find(
      (candidate) =>
        candidate.scope === record.scope &&
        candidate.entry.name === record.name &&
        candidate.entry.version === record.version,
    );
    if (match === undefined) {
      fail(`${NOTICES_FILE} records ${record.name}@${record.version}, which is not an audited input`);
    }
    const key = `${record.scope} ${identityOf(match.entry)}`;
    if (seen.has(key)) fail(`${NOTICES_FILE} records ${identityOf(match.entry)} twice`);
    seen.add(key);
    if (record.license !== match.entry.license) {
      fail(`${identityOf(match.entry)} notice says ${record.license}, audited ${match.entry.license}`);
    }
    if (licenseDigest(record.body) !== match.entry.digest) {
      fail(`${identityOf(match.entry)} notice does not carry the audited upstream license text`);
    }
  }

  const bundledIds = new Set(packages.keys());
  const embeddedIds = new Set([...regions.values()].map(identityOf));
  for (const [scope, identities] of [
    ['bundled', bundledIds],
    ['embedded', embeddedIds],
  ]) {
    const recorded = new Set(
      records.filter((record) => record.scope === scope).map((record) => `${record.name}@${record.version}`),
    );
    for (const identity of identities) {
      if (!recorded.has(identity)) fail(`${NOTICES_FILE} is missing the ${scope} notice for ${identity}`);
    }
    for (const identity of recorded) {
      if (!identities.has(identity)) {
        fail(`${NOTICES_FILE} records the ${scope} notice for unbundled ${identity}`);
      }
    }
  }
}

// --- startup gate -------------------------------------------------------------

/**
 * Runs the exact candidate with a closed empty stdin and an empty environment.
 * A bundle that cannot validate its reviewed data exits nonzero here, and a
 * clean start writes nothing to stdout or stderr.
 */
function verifyStartup() {
  const probe = spawnSync(process.execPath, [path.join(PACKAGE_DIR, OUT_FILE)], {
    cwd: tmpdir(),
    input: '',
    encoding: 'utf8',
    timeout: 20000,
    env: {},
  });
  if (probe.error !== undefined) fail(`the built entry could not be started: ${probe.error.message}`);
  if (probe.signal !== null) fail(`the built entry ended on ${probe.signal}`);
  const diagnostic = probe.stderr.trim();
  if (probe.status !== 0) {
    fail(
      `the built entry exited ${probe.status} over a closed empty stdin${
        diagnostic === '' ? '' : `: ${diagnostic}`
      }`,
    );
  }
  if (probe.stdout !== '') fail(`the built entry wrote to stdout without a request: ${probe.stdout}`);
  if (probe.stderr !== '') fail(`the built entry wrote to stderr over a closed empty stdin: ${probe.stderr}`);
}

// --- build --------------------------------------------------------------------

async function main() {
  await verifyManifest();
  const metafile = await bundle();
  await verifyPackedFiles();
  const text = await verifyEntryFile();
  verifyNoMachinePaths(text);
  const externals = verifyOutputImports(text);
  verifyDynamicLoading(text);
  const packageInputs = verifyMetafile(metafile);
  verifyReviewedData(packageInputs);
  const packages = await verifyBundledPackages(packageInputs);
  const regions = await verifyEmbeddedRegions(packageInputs);
  verifyNotices(parseNotices(await readFile(path.join(PACKAGE_DIR, NOTICES_FILE), 'utf8')), packages, regions);
  verifyStartup();

  const entry = await readFile(path.join(PACKAGE_DIR, OUT_FILE));
  const digest = createHash('sha256').update(entry).digest('hex');
  console.log(`externals ${JSON.stringify(externals)}`);
  for (const [identity, info] of [...packages].sort()) {
    console.log(`package ${identity} ${info.license}`);
  }
  for (const region of [...regions.values()].sort((a, b) => a.pnpmDir.localeCompare(b.pnpmDir))) {
    console.log(`SDK embedded source region ${region.pnpmDir}`);
  }
  console.log(`${OUT_FILE} ${entry.byteLength} bytes sha256 ${digest}`);
}

try {
  await main();
} catch (error) {
  if (error instanceof BuildGateError) {
    console.error(`BUILD_GATE: ${error.message}`);
    process.exit(1);
  }
  throw error;
}
