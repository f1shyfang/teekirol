/**
 * Ordinary deterministic packaging checks for the installed OpenAPI artifact.
 *
 * The mounted driver refuses an installation whose `openapi/v1.yaml` is missing or is not the
 * checked-in candidate. These cases prove that refusal on their own, without a database, a service,
 * a network call, `npm`, or the real tarball: each case writes a small synthetic external project
 * under a scratch directory outside the repository and asks the resolver what it makes of it.
 *
 * What every case asserts:
 *
 *   - a matching installation resolves, and reports the install, the entry and one digest — the
 *     artifact it names is the installed file, never the candidate's own path;
 *   - a missing artifact, a mismatched artifact, a missing install, an escaped install or entry, an
 *     artifact that is not a file, an artifact reached through a symlink out of the install, a
 *     consumer project inside the checkout and an absent candidate are each refused with their own
 *     fixed code, and no path is returned for the caller to load instead.
 *
 * The bytes here are synthetic. The approved candidate artifact is read only as a comparison input
 * in the case that pins reading one, and it is never written: nothing in this file modifies the
 * checked-in contract.
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  InstalledArtifactRefusal,
  resolveInstalledContractArtifact,
  resolveInstalledArtifact,
  resolveInstalledPackage,
} from './lib/installed-artifact.mjs';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/** One small synthetic OpenAPI document: a valid 3.1 shape, and nothing of the approved contract. */
const CONTRACT_BYTES = Buffer.from(
  [
    'openapi: 3.1.0',
    'info:',
    '  title: synthetic packaging fixture',
    '  version: 0.1.0',
    'paths: {}',
    '',
  ].join('\n'),
  'utf8',
);

const digests = new Map();
const scratchRoots = [];
const scratch = () => {
  const root = mkdtempSync(join(tmpdir(), 'teekirol-packaging-parity-'));
  scratchRoots.push(root);
  return root;
};
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

after(() => {
  for (const root of scratchRoots) rmSync(root, { recursive: true, force: true });
});

/**
 * One synthetic external project, laid out as `npm` would: a manifest, a resolving entry and the
 * installed package beside it.
 *
 * @param {{artifactBytes?: Buffer | null, entryTarget?: 'inside' | 'outside'}} [options] whether the
 *   install ships the artifact and where the resolved entry really lands
 */
function externalProject({ artifactBytes = CONTRACT_BYTES, entryTarget = 'inside' } = {}) {
  const consumerRoot = scratch();
  writeFileSync(join(consumerRoot, 'package.json'), JSON.stringify({ name: 'synthetic-consumer', private: true }), 'utf8');
  const installedRoot = join(consumerRoot, 'node_modules', '@teekirol', 'conversations');
  mkdirSync(join(installedRoot, 'dist'), { recursive: true });
  writeFileSync(
    join(installedRoot, 'package.json'),
    JSON.stringify({
      name: '@teekirol/conversations',
      version: '0.1.0',
      type: 'module',
      exports: { '.': { default: './dist/index.js' } },
    }),
    'utf8',
  );
  const entry = join(installedRoot, 'dist', 'index.js');
  if (entryTarget === 'inside') {
    writeFileSync(entry, 'export const ConversationsClient = class {};\n', 'utf8');
  } else {
    const outside = join(scratch(), 'index.js');
    writeFileSync(outside, 'export const ConversationsClient = class {};\n', 'utf8');
    symlinkSync(outside, entry);
  }
  if (artifactBytes !== null) {
    mkdirSync(join(installedRoot, 'openapi'), { recursive: true });
    writeFileSync(join(installedRoot, 'openapi', 'v1.yaml'), artifactBytes);
  }
  return { consumerRoot, installedRoot, candidatePath: candidateFor(CONTRACT_BYTES) };
}

/** One candidate file outside the consumer project, holding the bytes an install must carry. */
function candidateFor(bytes) {
  const key = digest(bytes);
  const known = digests.get(key);
  if (known !== undefined) return known;
  const directory = scratch();
  const path = join(directory, 'v1.yaml');
  writeFileSync(path, bytes);
  digests.set(key, path);
  return path;
}

/** Run one case and answer the refusal it raised, asserting it is a bounded one. */
function refusalOf(run) {
  try {
    run();
  } catch (error) {
    assert.ok(error instanceof InstalledArtifactRefusal, `expected a bounded refusal, saw ${error?.name ?? 'an error'}`);
    assert.match(error.message, /^[A-Za-z0-9 .,'-]+$/u);
    return error.code;
  }
  return null;
}

describe('installed OpenAPI artifact packaging', () => {
  test('a matching installation resolves its own contract and reports one digest', () => {
    const project = externalProject();
    const resolved = resolveInstalledContractArtifact({
      consumerDir: project.consumerRoot,
      repositoryRoot: ROOT,
      candidatePath: project.candidatePath,
    });
    assert.equal(resolved.installedRoot, project.installedRoot);
    assert.equal(resolved.artifactPath, join(project.installedRoot, 'openapi', 'v1.yaml'));
    assert.equal(resolved.digest, digest(CONTRACT_BYTES));
    assert.equal(resolved.candidateDigest, resolved.digest);
    assert.equal(resolved.size, CONTRACT_BYTES.length);
    assert.ok(resolved.entry.startsWith(`${project.installedRoot}/`), 'the entry is inside the install');
  });

  test('an installation that ships no artifact is refused, not answered from the candidate', () => {
    const project = externalProject({ artifactBytes: null });
    assert.equal(
      refusalOf(() =>
        resolveInstalledContractArtifact({
          consumerDir: project.consumerRoot,
          repositoryRoot: ROOT,
          candidatePath: project.candidatePath,
        }),
      ),
      'artifact-missing',
    );
  });

  test('an installation whose artifact differs from the candidate is refused', () => {
    const project = externalProject({ artifactBytes: Buffer.from('openapi: 3.1.0\npaths: {}\n', 'utf8') });
    assert.equal(
      refusalOf(() =>
        resolveInstalledContractArtifact({
          consumerDir: project.consumerRoot,
          repositoryRoot: ROOT,
          candidatePath: project.candidatePath,
        }),
      ),
      'artifact-mismatch',
    );
  });

  test('an artifact that differs by one byte is a mismatch', () => {
    const shifted = Buffer.from(CONTRACT_BYTES);
    shifted[shifted.length - 2] = 0x21;
    const project = externalProject({ artifactBytes: shifted });
    assert.equal(
      refusalOf(() =>
        resolveInstalledContractArtifact({
          consumerDir: project.consumerRoot,
          repositoryRoot: ROOT,
          candidatePath: project.candidatePath,
        }),
      ),
      'artifact-mismatch',
    );
  });

  test('a consumer project with no installed package is refused', () => {
    const consumerRoot = scratch();
    writeFileSync(join(consumerRoot, 'package.json'), JSON.stringify({ name: 'synthetic-consumer' }), 'utf8');
    assert.equal(
      refusalOf(() => resolveInstalledPackage({ consumerDir: consumerRoot, repositoryRoot: ROOT })),
      'install-missing',
    );
  });

  test('a consumer project inside the checkout is refused', () => {
    assert.equal(
      refusalOf(() => resolveInstalledPackage({ consumerDir: join(ROOT, 'packages', 'conversations'), repositoryRoot: ROOT })),
      'consumer-inside-repository',
    );
  });

  test('an install reached through a symlink out of the consumer project is refused', () => {
    const consumerRoot = scratch();
    writeFileSync(join(consumerRoot, 'package.json'), JSON.stringify({ name: 'synthetic-consumer' }), 'utf8');
    const elsewhere = externalProject({});
    mkdirSync(join(consumerRoot, 'node_modules', '@teekirol'), { recursive: true });
    symlinkSync(elsewhere.installedRoot, join(consumerRoot, 'node_modules', '@teekirol', 'conversations'));
    assert.equal(
      refusalOf(() => resolveInstalledPackage({ consumerDir: consumerRoot, repositoryRoot: ROOT })),
      'install-layout',
    );
  });

  test('an entry that resolves outside the install is refused', () => {
    const project = externalProject({ entryTarget: 'outside' });
    assert.equal(
      refusalOf(() => resolveInstalledPackage({ consumerDir: project.consumerRoot, repositoryRoot: ROOT })),
      'entry-outside-install',
    );
  });

  test('an artifact reached through a symlink out of the install is refused', () => {
    const project = externalProject({ artifactBytes: null });
    const elsewhere = scratch();
    const outside = join(elsewhere, 'v1.yaml');
    writeFileSync(outside, CONTRACT_BYTES);
    mkdirSync(join(project.installedRoot, 'openapi'), { recursive: true });
    symlinkSync(outside, join(project.installedRoot, 'openapi', 'v1.yaml'));
    assert.equal(
      refusalOf(() => resolveInstalledArtifact({ installedRoot: project.installedRoot })),
      'artifact-outside-install',
    );
  });

  test('an artifact placed where a directory is expected is refused', () => {
    const project = externalProject({ artifactBytes: null });
    mkdirSync(join(project.installedRoot, 'openapi', 'v1.yaml'), { recursive: true });
    assert.equal(
      refusalOf(() => resolveInstalledArtifact({ installedRoot: project.installedRoot })),
      'artifact-not-a-file',
    );
  });

  test('a missing candidate artifact is refused before any comparison', () => {
    const project = externalProject();
    assert.equal(
      refusalOf(() =>
        resolveInstalledContractArtifact({
          consumerDir: project.consumerRoot,
          repositoryRoot: ROOT,
          candidatePath: join(scratch(), 'absent.yaml'),
        }),
      ),
      'candidate-missing',
    );
  });
});
