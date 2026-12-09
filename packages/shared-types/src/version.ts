import { z } from 'zod';

/**
 * Version of the wire contracts published in `schemas/v1` and `fixtures/v1`.
 * A minor bump adds optional fields; anything else is a new major directory.
 */
export const CONTRACT_VERSION = '1.0';
export const CONTRACT_MAJOR = 1;
export const CONTRACTS_SCHEMA_DIR = 'schemas/v1';
export const CONTRACTS_FIXTURE_DIR = 'fixtures/v1';

export const contractVersionSchema = z
  .string()
  .regex(/^1\.[0-9]+$/, 'contractVersion must be 1.<minor>');

export type ContractVersion = z.infer<typeof contractVersionSchema>;

/** True when `version` is readable by this package (major 1). */
export function isSupportedContractVersion(version: string): boolean {
  return /^[0-9]+\.[0-9]+$/.test(version) && Number(version.split('.')[0]) === CONTRACT_MAJOR;
}

/**
 * Guard for adapters and fixtures: reject a document from another contract major
 * instead of silently reading fields that may have changed meaning.
 */
export function assertSupportedContractVersion(version: unknown, label = 'document'): ContractVersion {
  if (typeof version !== 'string' || !isSupportedContractVersion(version)) {
    throw new TypeError(`${label}: unsupported contract version ${JSON.stringify(version)}`);
  }
  return version;
}
