/**
 * The external consumer's installed client and the contract that installation really ships.
 *
 * The mounted acceptance driver holds its answers against the artifact a partner would actually
 * receive, not against the copy in this checkout: the installation that supplies the SDK also
 * supplies the OpenAPI document beside it, and this module is the small, closed resolver that proves
 * exactly that. Three facts are established, in this order, before anything else reads a contract:
 *
 *   1. the external project resolves the published package *inside its own* install — the install
 *      directory `node_modules/@teekirol/conversations`, canonicalized, contained by the consumer
 *      project, carrying the published manifest, and the entry the consumer's own `require`
 *      resolves, canonicalized, contained by that install;
 *   2. the installed package carries `openapi/v1.yaml`, canonicalized, contained by the same install,
 *      a regular file of a bounded size;
 *   3. those installed bytes are the checked-in candidate artifact, byte for byte.
 *
 * Every fact is a realpath comparison, so a symlink that leaves the install or a resolution that
 * climbs to a workspace copy is refused with its own code rather than exercised. There is no
 * fallback: a missing or mismatched installed artifact is a refusal, never the checkout's copy, and
 * no caller can ask this module for "the best available" contract.
 *
 * Nothing here starts a process, opens a socket, reads a credential or prints a path: the caller
 * receives facts and one digest, and reports them itself.
 */
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join, relative } from 'node:path';

/** The published package this installation has to be. */
export const INSTALLED_PACKAGE_NAME = '@teekirol/conversations';

/** The contract, as the published archive places it beside the built client. */
export const INSTALLED_CONTRACT_PATH = 'openapi/v1.yaml';

/** The largest artifact this resolver accepts; the published one is a small fraction of it. */
const MAX_ARTIFACT_BYTES = 512 * 1024;

/**
 * One refusal of the installed installation, named by a bounded code.
 *
 * A code is a fixed word from the closed set below, so a caller can report what was wrong without
 * echoing a path, a resolution or a byte:
 *
 *   consumer-missing          the named consumer project is not an existing directory
 *   consumer-inside-repository the consumer project is this checkout, or inside it
 *   install-missing           the consumer project has no installed `@teekirol/conversations`
 *   install-layout            the install is outside the consumer project, is not a directory, or
 *                             is not the published client
 *   entry-missing             the consumer's own resolution names no entry
 *   entry-outside-install     the resolved entry is outside the install directory
 *   artifact-missing          the installed package carries no OpenAPI artifact
 *   artifact-outside-install  the installed artifact is outside the install directory
 *   artifact-not-a-file       the installed artifact is not a regular file
 *   artifact-too-large        the installed artifact is larger than this resolver bounds
 *   artifact-unreadable       the installed artifact could not be read
 *   candidate-missing         the checked-in candidate artifact is missing or not a file
 *   candidate-unreadable      the checked-in candidate artifact could not be read
 *   candidate-too-large       the checked-in candidate artifact is larger than this resolver bounds
 *   artifact-mismatch         the installed artifact is not the checked-in candidate
 */
export class InstalledArtifactRefusal extends Error {
  /**
   * @param {string} code one fixed word from the closed set above
   * @param {string} message one bounded sentence, never carrying a path or an artifact byte
   */
  constructor(code, message) {
    super(message);
    this.name = 'InstalledArtifactRefusal';
    this.code = code;
  }
}

function refuse(code, message) {
  return new InstalledArtifactRefusal(code, message);
}

/** The SHA-256 digest of one artifact's bytes, in lowercase hex. */
export function artifactDigest(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Whether one canonical path is strictly inside another.
 *
 * `relative` is what decides: an empty remainder is the parent itself, and a remainder that starts
 * with `..` or is absolute leaves the parent. A string prefix would accept `/tmp/install-copy` for
 * `/tmp/install`, so containment is never spelled that way here.
 */
function containedBy(parent, child) {
  const remainder = relative(parent, child);
  return remainder !== '' && !remainder.startsWith('..') && !isAbsolute(remainder);
}

/** One canonical directory, or a refusal that names its own code. */
function canonicalDirectory(path, code, message) {
  let real;
  try {
    real = realpathSync(path);
  } catch {
    throw refuse(code, message);
  }
  if (!statSync(real).isDirectory()) throw refuse(code, message);
  return real;
}

/**
 * One artifact file, canonicalized and bounded.
 *
 * @param {string} path the file the caller already placed inside a checked package
 * @param {string} outsideCode the refusal code for a path that escapes its package
 * @param {string} missingCode the refusal code for a path that is not there
 * @param {(real: string) => boolean} contained the containment rule of the package that holds it
 */
function readBoundedArtifact(path, { outsideCode, missingCode, contained }) {
  let real;
  try {
    real = realpathSync(path);
  } catch {
    throw refuse(missingCode, 'the package carries no readable OpenAPI artifact');
  }
  if (!contained(real)) throw refuse(outsideCode, 'the OpenAPI artifact is outside the package that must ship it');
  const stat = statSync(real);
  if (!stat.isFile()) throw refuse('artifact-not-a-file', 'the OpenAPI artifact is not a regular file');
  if (stat.size > MAX_ARTIFACT_BYTES) throw refuse('artifact-too-large', 'the OpenAPI artifact is larger than this resolver bounds');
  let bytes;
  try {
    bytes = readFileSync(real);
  } catch {
    throw refuse('artifact-unreadable', 'the OpenAPI artifact could not be read');
  }
  return { path: real, bytes, size: stat.size, digest: artifactDigest(bytes) };
}

/**
 * The external consumer's installed package, resolved inside its own `node_modules`.
 *
 * The consumer project is canonicalized first and refused when it is this checkout or inside it, so
 * a resolution that would simply find the workspace copy cannot pass for an installation. The
 * install directory is then canonicalized and must be strictly inside the consumer project, and the
 * entry the consumer's own `require` names must be strictly inside that install.
 *
 * @param {{consumerDir: string, repositoryRoot?: string}} options the named consumer project and the
 *   checkout whose own copies are never an installation
 * @returns {{consumerRoot: string, installedRoot: string, entry: string}}
 */
export function resolveInstalledPackage({ consumerDir, repositoryRoot }) {
  if (typeof consumerDir !== 'string' || consumerDir.trim() === '') {
    throw refuse('consumer-missing', 'no external consumer project was named');
  }
  const consumerRoot = canonicalDirectory(
    consumerDir,
    'consumer-missing',
    'the named external consumer project is not an existing directory',
  );
  if (typeof repositoryRoot === 'string' && repositoryRoot.trim() !== '') {
    let checkout = null;
    try {
      checkout = realpathSync(repositoryRoot);
    } catch {
      checkout = null;
    }
    if (checkout !== null && (consumerRoot === checkout || containedBy(checkout, consumerRoot))) {
      throw refuse('consumer-inside-repository', 'the external consumer project is this checkout or inside it');
    }
  }

  const installedRoot = canonicalDirectory(
    join(consumerRoot, 'node_modules', ...INSTALLED_PACKAGE_NAME.split('/')),
    'install-missing',
    'the external consumer project has no installed published package',
  );
  if (!containedBy(consumerRoot, installedRoot)) {
    throw refuse('install-layout', 'the installed package is outside the external consumer project');
  }

  let manifest;
  try {
    manifest = JSON.parse(readFileSync(join(installedRoot, 'package.json'), 'utf8'));
  } catch {
    throw refuse('install-layout', 'the installed package has no readable manifest');
  }
  if (typeof manifest !== 'object' || manifest === null || manifest.name !== INSTALLED_PACKAGE_NAME) {
    throw refuse('install-layout', 'the installed package is not the published client');
  }

  let entry;
  try {
    entry = realpathSync(createRequire(join(consumerRoot, 'package.json')).resolve(INSTALLED_PACKAGE_NAME));
  } catch {
    throw refuse('entry-missing', 'the external consumer project does not resolve the published entry');
  }
  if (!containedBy(installedRoot, entry)) {
    throw refuse('entry-outside-install', 'the resolved entry is outside the installed package');
  }
  return { consumerRoot, installedRoot, entry };
}

/**
 * The OpenAPI artifact the one installed package ships, canonicalized and contained by it.
 *
 * @param {{installedRoot: string, relativePath?: string}} options the install directory already
 *   resolved by {@link resolveInstalledPackage}
 * @returns {{path: string, bytes: Buffer, size: number, digest: string}}
 */
export function resolveInstalledArtifact({ installedRoot, relativePath = INSTALLED_CONTRACT_PATH }) {
  if (typeof installedRoot !== 'string' || installedRoot.trim() === '') {
    throw refuse('install-missing', 'no installed package was resolved');
  }
  const root = canonicalDirectory(installedRoot, 'install-missing', 'the installed package is not an existing directory');
  return readBoundedArtifact(join(root, relativePath), {
    outsideCode: 'artifact-outside-install',
    missingCode: 'artifact-missing',
    contained: (real) => containedBy(root, real),
  });
}

/**
 * The checked-in candidate artifact, which is the only thing an installation may hold.
 *
 * @param {string} candidatePath the checked-in `packages/conversations/openapi/v1.yaml`
 * @returns {{path: string, bytes: Buffer, size: number, digest: string}}
 */
export function readCandidateArtifact(candidatePath) {
  if (typeof candidatePath !== 'string' || candidatePath.trim() === '') {
    throw refuse('candidate-missing', 'no checked-in candidate artifact was named');
  }
  let real;
  try {
    real = realpathSync(candidatePath);
  } catch {
    throw refuse('candidate-missing', 'the checked-in candidate artifact is missing');
  }
  const stat = statSync(real);
  if (!stat.isFile()) throw refuse('candidate-missing', 'the checked-in candidate artifact is not a regular file');
  if (stat.size > MAX_ARTIFACT_BYTES) throw refuse('candidate-too-large', 'the checked-in candidate artifact is larger than this resolver bounds');
  let bytes;
  try {
    bytes = readFileSync(real);
  } catch {
    throw refuse('candidate-unreadable', 'the checked-in candidate artifact could not be read');
  }
  return { path: real, bytes, size: stat.size, digest: artifactDigest(bytes) };
}

/**
 * The installation, its own contract and that contract's parity with the candidate, in one call.
 *
 * The order is the point: the external package is resolved before any artifact is read, the
 * installed artifact is read from *that* install, and the candidate is compared afterwards. A
 * mismatch is a refusal — the caller never receives a path it could load "instead".
 *
 * @param {{consumerDir: string, repositoryRoot?: string, candidatePath: string, relativePath?: string}} options
 * @returns {{
 *   consumerRoot: string,
 *   installedRoot: string,
 *   entry: string,
 *   artifactPath: string,
 *   size: number,
 *   digest: string,
 *   candidateDigest: string,
 * }}
 */
export function resolveInstalledContractArtifact({ consumerDir, repositoryRoot, candidatePath, relativePath }) {
  const installed = resolveInstalledPackage({ consumerDir, repositoryRoot });
  const artifact = resolveInstalledArtifact({ installedRoot: installed.installedRoot, relativePath });
  const candidate = readCandidateArtifact(candidatePath);
  const identical = artifact.size === candidate.size && artifact.bytes.equals(candidate.bytes);
  if (!identical) {
    throw refuse('artifact-mismatch', 'the installed OpenAPI artifact is not the checked-in candidate');
  }
  return {
    ...installed,
    artifactPath: artifact.path,
    size: artifact.size,
    digest: artifact.digest,
    candidateDigest: candidate.digest,
  };
}
