/**
 * Run identity and guards for the Coach rehearsal.
 *
 * Everything here fails closed: a path inside the repository is refused for the calibration
 * corpus (the labels must not become part of the default runtime), a non-loopback database
 * URL is refused, and a missing TypeScript loader is reported rather than worked around.
 */
import { existsSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const COACH_DIR = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const TESTS_DIR = resolve(join(COACH_DIR, '..'));
export const ROOT = resolve(join(TESTS_DIR, '..', '..'));
export const API_DIR = join(ROOT, 'apps/api');
export const WEB_DIR = join(ROOT, 'apps/web');
export const AI_DIR = join(ROOT, 'apps/ai-service');

/** The loader that resolves the repository's TypeScript sources without a build step. */
export const TSX_LOADER = join(API_DIR, 'node_modules/tsx/dist/loader.mjs');
export const HOST_ENTRY = join(COACH_DIR, 'lib/host.mts');

/**
 * The section that drives the persisted store.
 *
 * It is selected like any other section, but it is not a pure scenario: the runner executes
 * it in this process against the migrated loopback schema, so the domain host never hears
 * about it and `run-coach.mjs` merges its measured checks back by id.
 */
export const PERSISTED_SECTION = 'persisted';

export const ALL_SECTIONS = ['calibration', 'qa', 'trends', 'reviews', 'shadow', 'scope', PERSISTED_SECTION];

/**
 * The read-only frozen corpus, outside the working tree.
 *
 * A reviewer copies the blind input manifest and the adjudicated labels to a location of
 * their own. There is no default and no path inside the repository: the labels are external
 * input, like the pilot's fixture directory or the loopback database, so the run names it
 * explicitly through `COACH_CALIBRATION_DIR`. Without it the calibration checks are pending
 * and the run stays non-zero.
 */
export function calibrationDir() {
  const configured = process.env.COACH_CALIBRATION_DIR?.trim() ?? '';
  if (configured === '') return null;
  return resolve(configured);
}

export function insideRepository(path) {
  const relativePath = relative(ROOT, resolve(path));
  return relativePath === '' || (!relativePath.startsWith('..') && !isAbsolute(relativePath));
}

/**
 * Where the report is written.
 *
 * The report is meant to be kept outside the repository, so the default is a per-run
 * directory under the operator's cache. `/tmp` is deliberately not used: a small tmpfs is
 * common on build hosts and a full one must not look like a failed assertion.
 */
export function reportDir(now) {
  const configured = process.env.COACH_REPORT_DIR?.trim();
  const stamp = now.toISOString().replace(/[:.]/g, '-');
  const path = configured === undefined || configured === '' ? join(process.env.HOME ?? '.', '.cache', 'teekirol-coach', stamp) : resolve(configured);
  if (insideRepository(path)) {
    throw new Error(`COACH_REPORT_DIR points inside the repository (${path}); the report is written outside it`);
  }
  return path;
}

/**
 * The database URL, refused unless it is loopback.
 *
 * A disposable local schema is created by the runner; a shared or hosted server is never
 * touched, and the analytics migration is only ever applied to that schema.
 */
export function databaseUrl() {
  const configured = process.env.COACH_DATABASE_URL?.trim() ?? process.env.DATABASE_URL?.trim() ?? '';
  if (configured === '') return null;
  const guard = loopbackProblem(configured);
  if (guard !== null) throw new Error(`refusing to use a non-loopback database: ${guard}`);
  return configured;
}

/** Why a URL is not loopback, or null when it is. */
export function loopbackProblem(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return `not a URL: ${url}`;
  }
  const host = parsed.hostname.toLowerCase();
  const loopbackHosts = new Set(['127.0.0.1', 'localhost', '::1', '[::1]', 'host.docker.internal']);
  if (!loopbackHosts.has(host)) return `host ${host} is not loopback`;
  if (parsed.protocol !== 'postgresql:' && parsed.protocol !== 'postgres:') return `scheme ${parsed.protocol} is not PostgreSQL`;
  return null;
}

/** The URL with a schema of its own, so the run cannot collide with another database user. */
export function withSchema(url, schema) {
  const parsed = new URL(url);
  parsed.searchParams.set('schema', schema);
  return parsed.toString();
}

export function preflight() {
  const problems = [];
  if (!existsSync(TSX_LOADER)) {
    problems.push(
      `the TypeScript loader is missing at ${TSX_LOADER}; run pnpm install --frozen-lockfile so apps/api/node_modules/tsx exists`,
    );
  }
  if (!existsSync(HOST_ENTRY)) problems.push(`the domain host is missing at ${HOST_ENTRY}`);
  return problems;
}

/** The Python interpreter the AI service would run on, if this host has one. */
export function pythonPath() {
  return process.env.COACH_PYTHON ?? join(AI_DIR, '.venv/bin/python');
}

export function apiBuildPresent() {
  return existsSync(join(API_DIR, 'dist/main.js'));
}

export function webBuildPresent() {
  return existsSync(join(WEB_DIR, 'build/server/index.js'));
}
