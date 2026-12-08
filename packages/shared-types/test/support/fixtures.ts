import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

import type { FixtureExpectation, FixtureManifest } from '../../src/fixtures.js';

/**
 * Loads the package's published schemas and fixtures.
 *
 * The package root is found by walking up from the compiled test directory, so the
 * same code works from `dist-test` and from a source checkout.
 */
function findPackageRoot(): string {
  let directory = __dirname;
  for (let depth = 0; depth < 6; depth += 1) {
    if (existsSync(resolve(directory, 'fixtures', 'v1', 'manifest.json'))) return directory;
    directory = dirname(directory);
  }
  throw new Error(`could not find the package root above ${__dirname}`);
}

export const PACKAGE_ROOT = findPackageRoot();
export const SCHEMA_DIR = resolve(PACKAGE_ROOT, 'schemas', 'v1');
export const FIXTURE_DIR = resolve(PACKAGE_ROOT, 'fixtures', 'v1');

export type JsonDocument = Record<string, unknown>;

export function loadManifest(): FixtureManifest {
  return JSON.parse(readFileSync(resolve(FIXTURE_DIR, 'manifest.json'), 'utf8')) as FixtureManifest;
}

export function loadFixture(relativePath: string): JsonDocument {
  return JSON.parse(readFileSync(resolve(FIXTURE_DIR, relativePath), 'utf8')) as JsonDocument;
}

export function fixtures(): readonly FixtureExpectation[] {
  return loadManifest().fixtures;
}
