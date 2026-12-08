/**
 * Shared contract metadata for the JSON fixtures both runtimes verify.
 *
 * The fixtures live in `fixtures/v1` next to the schemas in `schemas/v1`. This module
 * carries only the manifest shape and path helpers so it stays free of Node built-ins
 * and can be imported from a browser bundle.
 */

export const FIXTURE_DIRECTORY = 'fixtures/v1';
export const FIXTURE_MANIFEST_FILE = 'manifest.json';
export const SCHEMA_DIRECTORY = 'schemas/v1';

/** Schema file name for a manifest entry, relative to `SCHEMA_DIRECTORY`. */
export function schemaFileName(schema: string): string {
  return `${schema}.schema.json`;
}

export interface ValidFixtureExpectation {
  readonly id: string;
  readonly schema: string;
  readonly path: string;
  readonly expect: { readonly valid: true };
  readonly note: string;
}

export interface InvalidFixtureExpectation {
  readonly id: string;
  readonly schema: string;
  readonly path: string;
  /** Id of the check the fixture must trip: a semantic check name, or `schema`. */
  readonly expect: { readonly valid: false; readonly code: string };
  readonly note: string;
}

export type FixtureExpectation = ValidFixtureExpectation | InvalidFixtureExpectation;

export interface FixtureManifest {
  readonly contractVersion: string;
  readonly description: string;
  readonly fixtures: readonly FixtureExpectation[];
}
