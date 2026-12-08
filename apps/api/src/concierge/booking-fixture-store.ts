import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import type { BookingFixtureSnapshot, BookingFixtureStore } from '@teekirol/integrations';

/**
 * Local-only durable storage for the booking fixture provider (assignment J).
 *
 * The booking connector's fixture provider can persist its whole state — bookings, slots,
 * quotes and the operation ledger — through the `BookingFixtureStore` port. This adapter
 * writes that snapshot to one JSON file, so a development process that restarts can still
 * say what happened to a write it may have applied.
 *
 * Scope rules:
 *
 * - **Local development and tests only.** There is no encryption, no locking across
 *   processes and no retention policy. Production configuration is not assumed: the file
 *   path comes from the caller, never from a default that looks like a deployment.
 * - **No external service.** No database, no credentials, no network.
 * - **Fail closed.** A file that exists but does not hold a version 1 snapshot raises
 *   instead of being treated as an empty ledger. Silently starting empty would lose the
 *   operation ledger and let a second write through.
 * - **Atomic replace.** `save` writes a sibling temporary file and renames it over the
 *   target, so a crash mid-write leaves the previous snapshot rather than a truncated one.
 * - **Synchronous.** The port is synchronous, and a write outcome must be on disk before
 *   the provider reports it.
 */

export interface LocalBookingFixtureStoreOptions {
  /** Snapshot file path. Relative paths resolve against the working directory. */
  readonly filePath: string;
}

/** Raised when the snapshot file exists but cannot be trusted as a version 1 snapshot. */
export class InvalidBookingFixtureSnapshotError extends Error {
  constructor(
    readonly filePath: string,
    detail: string,
  ) {
    super(`booking fixture store: the snapshot at ${filePath} ${detail}`);
    this.name = 'InvalidBookingFixtureSnapshotError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const SNAPSHOT_ARRAY_FIELDS = ['services', 'bookings', 'slots', 'quotes', 'operations'] as const;
const SNAPSHOT_COUNTER_FIELDS = ['availabilityRevision', 'sequence', 'referenceSequence'] as const;

/** Structural check for the parts a restart depends on; the provider owns the rest. */
function assertSnapshot(filePath: string, value: unknown): asserts value is BookingFixtureSnapshot {
  if (!isRecord(value)) {
    throw new InvalidBookingFixtureSnapshotError(filePath, 'is not a JSON object');
  }
  if (value.version !== 1) {
    throw new InvalidBookingFixtureSnapshotError(
      filePath,
      `has version ${JSON.stringify(value.version)}; only version 1 is supported`,
    );
  }
  for (const field of SNAPSHOT_ARRAY_FIELDS) {
    if (!Array.isArray(value[field])) {
      throw new InvalidBookingFixtureSnapshotError(filePath, `has no "${field}" array`);
    }
  }
  for (const field of SNAPSHOT_COUNTER_FIELDS) {
    if (typeof value[field] !== 'number' || !Number.isFinite(value[field])) {
      throw new InvalidBookingFixtureSnapshotError(filePath, `has no numeric "${field}"`);
    }
  }
}

export class LocalBookingFixtureStore implements BookingFixtureStore {
  readonly filePath: string;

  constructor(options: LocalBookingFixtureStoreOptions | string) {
    this.filePath = typeof options === 'string' ? options : options.filePath;
    if (this.filePath.trim() === '') {
      throw new TypeError('booking fixture store: filePath must not be empty');
    }
  }

  /** The stored snapshot, or `null` when nothing has been written yet. */
  load(): BookingFixtureSnapshot | null {
    if (!existsSync(this.filePath)) return null;
    const text = readFileSync(this.filePath, 'utf8');
    if (text.trim() === '') return null;

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new InvalidBookingFixtureSnapshotError(
        this.filePath,
        `is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    assertSnapshot(this.filePath, parsed);
    return parsed;
  }

  /** Replace the stored snapshot, creating the directory if it does not exist. */
  save(snapshot: BookingFixtureSnapshot): void {
    assertSnapshot(this.filePath, snapshot);
    mkdirSync(dirname(this.filePath), { recursive: true });
    const temporaryPath = `${this.filePath}.tmp`;
    writeFileSync(temporaryPath, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
    renameSync(temporaryPath, this.filePath);
  }
}

export function createLocalBookingFixtureStore(
  options: LocalBookingFixtureStoreOptions | string,
): LocalBookingFixtureStore {
  return new LocalBookingFixtureStore(options);
}
