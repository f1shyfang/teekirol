import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type {
  ConnectorContext,
  ConnectorError,
  ConnectorExecutionResult,
  ConnectorLookupResult,
  ConnectorReadResult,
} from '@teekirol/shared-types';

import type { BookingChangeApplied, BookingReadData } from '../../models.js';
import { PILOT_BOOKING } from '../../pilot-fixture.js';

/** Fixed clock so `observedAt`, quote expiry and charge times are reproducible. */
export const FIXED_NOW = '2026-03-04T02:16:00.000Z';

export function fixedClock(): Date {
  return new Date(FIXED_NOW);
}

export type ExecuteContext = ConnectorContext & { readonly operationKey: string };

/** Context for the pilot case, with the company scope the connector must honour. */
export function pilotContext(overrides: Partial<ExecuteContext> = {}): ExecuteContext {
  return {
    companyId: PILOT_BOOKING.companyId,
    caseId: PILOT_BOOKING.caseId,
    correlationId: 'case-6b6a5f4e-test-1',
    operationKey: PILOT_BOOKING.operationKey,
    ...overrides,
  };
}

/** Walk up from the compiled test directory until the workspace root is found. */
export function repositoryRoot(): string {
  let directory = __dirname;
  for (let depth = 0; depth < 12; depth += 1) {
    if (existsSync(join(directory, 'pnpm-workspace.yaml'))) return directory;
    directory = dirname(directory);
  }
  throw new Error(`could not locate the workspace root above ${__dirname}`);
}

/** Load a fixture published by the shared contracts package, never a local copy. */
export function loadSharedFixture(relativePath: string): unknown {
  const absolute = join(repositoryRoot(), 'packages', 'shared-types', 'fixtures', 'v1', relativePath);
  return JSON.parse(readFileSync(absolute, 'utf8'));
}

export function requireConfirmed(
  result: ConnectorExecutionResult<BookingChangeApplied>,
): BookingChangeApplied & { readonly externalReference: string } {
  switch (result.status) {
    case 'confirmed':
      if (!result.data) throw new Error('confirmed without an applied booking change');
      return { ...result.data, externalReference: result.externalReference };
    case 'rejected':
      throw new Error(`expected a confirmed change, received rejected: ${result.error.code}`);
    case 'failed':
      throw new Error(`expected a confirmed change, received failed: ${result.error.code}`);
    case 'unknown':
      throw new Error(`expected a confirmed change, received unknown: ${result.error?.code ?? 'no code'}`);
  }
}

export function requireRejected(
  result: ConnectorExecutionResult<BookingChangeApplied>,
): ConnectorError {
  switch (result.status) {
    case 'rejected':
      return result.error;
    case 'confirmed':
      throw new Error('expected a rejection, received a confirmed change');
    case 'failed':
      throw new Error(`expected a rejection, received failed: ${result.error.code}`);
    case 'unknown':
      throw new Error(`expected a rejection, received unknown: ${result.error?.code ?? 'no code'}`);
  }
}

export function requireUnknown(
  result: ConnectorExecutionResult<BookingChangeApplied>,
): { readonly reason: string; readonly error?: ConnectorError } {
  switch (result.status) {
    case 'unknown':
      return { reason: result.reason, error: result.error };
    case 'confirmed':
      throw new Error('expected an unknown outcome, received a confirmed change');
    case 'rejected':
      throw new Error(`expected an unknown outcome, received rejected: ${result.error.code}`);
    case 'failed':
      throw new Error(`expected an unknown outcome, received failed: ${result.error.code}`);
  }
}

export function requireReadData(
  result: ConnectorReadResult<BookingReadData>,
): BookingReadData {
  if (result.status !== 'ok') {
    throw new Error(`expected a successful read, received ${result.error.code}`);
  }
  return result.data;
}

export function requireFailedRead(result: ConnectorReadResult<BookingReadData>): ConnectorError {
  if (result.status === 'ok') throw new Error('expected a failed read, received data');
  return result.error;
}

export function requireFoundLookup(
  result: ConnectorLookupResult,
): { readonly status: string; readonly externalReference?: string } {
  if (result.status !== 'found') {
    throw new Error(`expected a found lookup, received ${result.status}`);
  }
  return { status: result.lookup.status, externalReference: result.lookup.externalReference };
}

/** Assert a booking has not been changed: same slot, same revision, no charge. */
export function assertUnchanged(
  inspection: { readonly booking: { readonly slot: { date: string; startTime: string }; readonly revision: number }; readonly charges: readonly unknown[] },
  expectedSlot: { readonly date: string; readonly startTime: string },
): void {
  assert.deepEqual(inspection.booking.slot, expectedSlot);
  assert.equal(inspection.booking.revision, 1);
  assert.equal(inspection.charges.length, 0);
}
