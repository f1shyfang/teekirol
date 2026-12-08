import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

/**
 * Loads assignment A's published fixtures, so the channel tests compare against the
 * authoritative contracts rather than a local copy of them.
 */

export type JsonDocument = Record<string, unknown>;

function findSharedTypesFixtures(): string {
  let directory = __dirname;
  for (let depth = 0; depth < 10; depth += 1) {
    const candidate = resolve(directory, 'packages', 'shared-types', 'fixtures', 'v1');
    if (existsSync(resolve(candidate, 'manifest.json'))) return candidate;
    directory = dirname(directory);
  }
  throw new Error(`could not find packages/shared-types/fixtures/v1 above ${__dirname}`);
}

export const SHARED_FIXTURES = findSharedTypesFixtures();

export function loadSharedFixture(relativePath: string): JsonDocument {
  return JSON.parse(readFileSync(resolve(SHARED_FIXTURES, relativePath), 'utf8')) as JsonDocument;
}
