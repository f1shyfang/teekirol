import {
  availabilitySnapshotSchema,
  bookingChangeAppliedSchema,
  bookingChangeQuoteSchema,
  bookingOperationRecordSchema,
  bookingRecordSchema,
  describeSlot,
  slotKey,
  slotsEqual,
} from './models.js';
import type {
  AvailabilitySnapshot,
  BookingChangeApplied,
  BookingChangeQuote,
  BookingOperationRecord,
  BookingRecord,
  BookingStatus,
  Slot,
} from './models.js';
import { providerFailure, providerOk } from './ports.js';
import type {
  AvailabilityQuery,
  BookingChangeCommand,
  BookingProvider,
  BookingProviderGuarantees,
  BookingQuery,
  ChangeQuoteQuery,
  OperationQuery,
  ProviderResult,
} from './ports.js';
import type { Money } from '@teekirol/shared-types';

/**
 * In-memory booking fixture provider.
 *
 * This is the reusable fake the booking pilot, the workflow engine and the acceptance
 * suite run against while no external backend is selected. It is a faithful model of the
 * guarantees a real backend has to give us, not a mock of a particular vendor:
 *
 * - **Idempotent writes.** `applyChange` records every outcome by `operationKey`. Repeating
 *   a key with the same digest returns the recorded outcome, the same external reference and
 *   no second fee. Reusing a key with different parameters is refused with
 *   `operation_key_conflict`.
 * - **One fee per applied change.** A fee is appended to the booking's charge list exactly
 *   once, inside the same locked section that moves the slot.
 * - **Conditional write.** The target slot, the current fee and any supplied conditions
 *   (`quoteId`, `bookingRevision`, `availabilityRevision`) are re-checked inside the lock,
 *   so a slot lost after quote or a price changed after confirmation is refused, never
 *   applied at the old price.
 * - **Serialised concurrency.** Every call runs through a FIFO queue, so two confirmations
 *   arriving on two channels are applied one at a time in arrival order. There is no
 *   read-then-write race inside the fake, and tests see sequential effects.
 * - **Restart.** State is plain JSON in `snapshot()` and can be reloaded with `restore()`,
 *   or persisted continuously by passing a `BookingFixtureStore`. The operation ledger is
 *   part of that state, which is what lets the execution layer resolve a timeout that
 *   happened before a process restart. Quotes are snapshotted too, so a documented quote
 *   id survives a restart.
 * - **Fault injection.** `failNext`/`failNextApply` inject a rejection, a failure, or an
 *   ambiguous outcome before or after the write, which is how the timeout-after-success and
 *   lost-response paths are tested without a network.
 *
 * Fixture results are not provider sandbox evidence. `environment` is `fixture`, and
 * `describeBookingBackend` reports it as such.
 *
 * Known limits: one process holds the state, timestamps come from an injected clock, and
 * there is no capacity contention beyond the seeded slot rows.
 */

export interface FakeCharge {
  readonly operationKey: string;
  readonly amountMinor: number;
  readonly currency: string;
  readonly chargedAt: string;
}

export interface FakeServiceSeed {
  readonly companyId: string;
  readonly serviceId: string;
  readonly name: string;
  readonly durationMinutes: number;
  readonly timezone: string;
  /** The fee for one change, in minor units. `amountMinor: 0` means changes are free. */
  readonly changeFee: Money;
}

export interface FakeBookingSeed {
  readonly companyId: string;
  readonly bookingId: string;
  readonly serviceId: string;
  readonly slot: Slot;
  readonly status?: BookingStatus;
  /** Monotonic booking revision; defaults to 1. */
  readonly revision?: number;
}

export interface FakeSlotSeed {
  readonly companyId: string;
  readonly serviceId: string;
  readonly slot: Slot;
  /** How many bookings the slot can hold; the pilot's target slot uses 2. */
  readonly capacity: number;
}

interface FakeBookingRow {
  readonly companyId: string;
  readonly bookingId: string;
  readonly serviceId: string;
  slot: Slot;
  status: BookingStatus;
  revision: number;
  charges: FakeCharge[];
}

interface FakeSlotRow {
  readonly companyId: string;
  readonly serviceId: string;
  readonly slot: Slot;
  readonly capacity: number;
  taken: number;
}

export interface FakeOperationEntry {
  readonly record: BookingOperationRecord;
  readonly applied?: BookingChangeApplied;
}

/** The whole fixture state as plain JSON, safe to store in a file or a database column. */
export interface BookingFixtureSnapshot {
  readonly version: 1;
  readonly savedAt: string;
  readonly availabilityRevision: number;
  readonly sequence: number;
  readonly referenceSequence: number;
  readonly services: readonly FakeServiceSeed[];
  readonly bookings: readonly FakeBookingRow[];
  readonly slots: readonly FakeSlotRow[];
  readonly quotes: readonly BookingChangeQuote[];
  readonly operations: readonly FakeOperationEntry[];
}

/**
 * Durable storage for the fixture state. Implement `load`/`save` with a file, a row or a
 * test double and the fake survives a restart exactly like a backend that keeps an
 * idempotency ledger.
 */
export interface BookingFixtureStore {
  load(): BookingFixtureSnapshot | null;
  save(snapshot: BookingFixtureSnapshot): void;
}

export function createMemoryFixtureStore(
  initial: BookingFixtureSnapshot | null = null,
): BookingFixtureStore {
  let current = initial;
  return {
    load: () => current,
    save: (snapshot) => {
      current = snapshot;
    },
  };
}

/**
 * An injected fault for the next call of one provider method.
 *
 * `ambiguous_after_apply` performs the write and then loses the response, which is the
 * "timeout after a successful application" case. `ambiguous_before_apply` loses the
 * request without writing, so a lookup must come back empty. `rejected` and `failed`
 * write nothing.
 */
export type FakeProviderFault =
  | {
      readonly kind: 'ambiguous_after_apply';
      readonly code?: string;
      readonly detail?: string;
      readonly reason?: 'timeout' | 'transport';
    }
  | {
      readonly kind: 'ambiguous_before_apply';
      readonly code?: string;
      readonly detail?: string;
      readonly reason?: 'timeout' | 'transport';
    }
  | { readonly kind: 'rejected'; readonly code: string; readonly detail?: string }
  | { readonly kind: 'failed'; readonly code: string; readonly detail?: string; readonly retryable?: boolean };

export type FakeProviderMethod =
  | 'getBooking'
  | 'listAvailability'
  | 'quoteChange'
  | 'applyChange'
  | 'getOperation';

/**
 * The only facts handed to a `applyChange` entry observer: the trusted tenant scope and the
 * caller-supplied idempotency key. The command body is deliberately excluded.
 */
export interface BookingApplyChangeEntry {
  readonly companyId: string;
  readonly operationKey: string;
}

/**
 * Fixture-only hook that runs when `applyChange` is entered and before the provider does any
 * work. Rejecting it aborts the call without touching provider state.
 */
export type BookingApplyChangeEntryObserver = (
  entry: BookingApplyChangeEntry,
) => Promise<void> | void;

export interface BookingFixtureSeed {
  readonly providerId?: string;
  readonly clock?: () => Date;
  /** When supplied, every mutation is saved and a fresh instance loads the saved state. */
  readonly store?: BookingFixtureStore;
  /**
   * Observe each `applyChange` entry, before locking, validation, faults, dedup or effect.
   * Used by loopback harnesses to record the entry independently of the fixture state.
   */
  readonly applyChangeEntryObserver?: BookingApplyChangeEntryObserver;
  readonly services?: readonly FakeServiceSeed[];
  readonly bookings?: readonly FakeBookingSeed[];
  readonly slots?: readonly FakeSlotSeed[];
  /** Mark each seeded booking's current slot as taken; defaults to true. */
  readonly occupyBookingSlots?: boolean;
  /** Quote lifetime in milliseconds; defaults to 15 minutes. */
  readonly quoteTtlMs?: number;
}

export interface FakeBookingInspection {
  readonly booking: BookingRecord;
  readonly charges: readonly FakeCharge[];
  readonly operations: readonly BookingOperationRecord[];
}

function serviceKey(companyId: string, serviceId: string): string {
  return `${companyId}|${serviceId}`;
}

function bookingKey(companyId: string, bookingId: string): string {
  return `${companyId}|${bookingId}`;
}

function slotRowKey(companyId: string, serviceId: string, slot: Slot): string {
  return `${companyId}|${serviceId}|${slotKey(slot)}`;
}

function operationId(companyId: string, operationKey: string): string {
  return `${companyId}|${operationKey}`;
}

function formatMoney(money: Money): string {
  return `${money.currency} ${(money.amountMinor / 100).toFixed(2)}`;
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export class InMemoryBookingProvider implements BookingProvider {
  readonly providerId: string;
  readonly environment = 'fixture' as const;
  readonly guarantees: BookingProviderGuarantees = {
    idempotentWrite: true,
    lookupSupported: true,
    conditionalRevision: true,
  };

  private readonly clock: () => Date;
  private readonly store?: BookingFixtureStore;
  private readonly quoteTtlMs: number;
  private readonly applyChangeEntryObserver?: BookingApplyChangeEntryObserver;
  private readonly faults = new Map<FakeProviderMethod, FakeProviderFault[]>();

  private services = new Map<string, FakeServiceSeed>();
  private bookings = new Map<string, FakeBookingRow>();
  private slots = new Map<string, FakeSlotRow>();
  private quotes = new Map<string, BookingChangeQuote>();
  private operations = new Map<string, FakeOperationEntry>();

  private availabilityRevision = 0;
  private sequence = 0;
  private referenceSequence = 88_212;

  /** FIFO queue: every provider call is serialised against this tail. */
  private tail: Promise<unknown> = Promise.resolve();

  constructor(seed: BookingFixtureSeed = {}) {
    this.providerId = seed.providerId ?? 'booking-fixture';
    this.clock = seed.clock ?? (() => new Date());
    this.store = seed.store;
    this.quoteTtlMs = seed.quoteTtlMs ?? 15 * 60 * 1000;
    this.applyChangeEntryObserver = seed.applyChangeEntryObserver;

    const restored = this.store?.load() ?? null;
    if (restored !== null) {
      this.restore(restored);
    } else {
      this.applySeed(seed);
    }
  }

  private now(): string {
    return this.clock().toISOString();
  }

  private nextUuid(): string {
    this.sequence += 1;
    return `9f000000-0000-4000-8000-${this.sequence.toString(16).padStart(12, '0')}`;
  }

  private run<T>(operation: () => Promise<T> | T): Promise<T> {
    const result = this.tail.then(operation, operation);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private applySeed(seed: BookingFixtureSeed): void {
    for (const service of seed.services ?? []) {
      this.services.set(serviceKey(service.companyId, service.serviceId), service);
    }
    for (const row of seed.slots ?? []) {
      this.slots.set(slotRowKey(row.companyId, row.serviceId, row.slot), {
        companyId: row.companyId,
        serviceId: row.serviceId,
        slot: row.slot,
        capacity: row.capacity,
        taken: 0,
      });
    }
    for (const booking of seed.bookings ?? []) {
      this.bookings.set(bookingKey(booking.companyId, booking.bookingId), {
        companyId: booking.companyId,
        bookingId: booking.bookingId,
        serviceId: booking.serviceId,
        slot: booking.slot,
        status: booking.status ?? 'confirmed',
        revision: booking.revision ?? 1,
        charges: [],
      });
      if (seed.occupyBookingSlots !== false) {
        const key = slotRowKey(booking.companyId, booking.serviceId, booking.slot);
        const existing = this.slots.get(key);
        const capacity = existing?.capacity ?? 1;
        this.slots.set(key, {
          companyId: booking.companyId,
          serviceId: booking.serviceId,
          slot: booking.slot,
          capacity,
          taken: Math.min(capacity, (existing?.taken ?? 0) + 1),
        });
      }
    }
    this.availabilityRevision = 1;
  }

  /* ----------------------------- scenario control ---------------------------- */

  /** Queue a fault for the next call of one provider method. */
  failNext(method: FakeProviderMethod, fault: FakeProviderFault): void {
    const queue = this.faults.get(method) ?? [];
    queue.push(fault);
    this.faults.set(method, queue);
  }

  /** Queue a fault for the next `applyChange` call. */
  failNextApply(fault: FakeProviderFault): void {
    this.failNext('applyChange', fault);
  }

  /** Drop any queued faults. */
  resetFaults(): void {
    this.faults.clear();
  }

  private takeFault(method: FakeProviderMethod): FakeProviderFault | undefined {
    const queue = this.faults.get(method);
    if (!queue || queue.length === 0) return undefined;
    return queue.shift();
  }

  /** Change the fee that applies to one service; the next quote reflects it. */
  async setChangeFee(query: { serviceId: string; fee: Money; companyId?: string }): Promise<void> {
    await this.run(() => {
      const keys = [...this.services.keys()].filter((key) => key.endsWith(`|${query.serviceId}`));
      const scoped = query.companyId === undefined ? keys : keys.filter((key) => key.startsWith(`${query.companyId}|`));
      for (const key of scoped) {
        const service = this.services.get(key);
        if (service) this.services.set(key, { ...service, changeFee: query.fee });
      }
      this.availabilityRevision += 1;
      this.persist();
    });
  }

  /** Take the remaining capacity of a slot, as another booking would. */
  async takeSlot(query: { companyId: string; serviceId: string; slot: Slot }): Promise<void> {
    await this.run(() => {
      const key = slotRowKey(query.companyId, query.serviceId, query.slot);
      const row = this.slots.get(key);
      const capacity = row?.capacity ?? 1;
      this.slots.set(key, {
        companyId: query.companyId,
        serviceId: query.serviceId,
        slot: query.slot,
        capacity,
        taken: capacity,
      });
      this.availabilityRevision += 1;
      this.persist();
    });
  }

  /** Free one place in a slot. */
  async releaseSlot(query: { companyId: string; serviceId: string; slot: Slot }): Promise<void> {
    await this.run(() => {
      const key = slotRowKey(query.companyId, query.serviceId, query.slot);
      const row = this.slots.get(key);
      if (!row) return;
      this.slots.set(key, { ...row, taken: Math.max(0, row.taken - 1) });
      this.availabilityRevision += 1;
      this.persist();
    });
  }

  /** Move a booking into another status, e.g. `cancelled` for a permanent refusal. */
  async setBookingStatus(query: {
    companyId: string;
    bookingId: string;
    status: BookingStatus;
  }): Promise<void> {
    await this.run(() => {
      const key = bookingKey(query.companyId, query.bookingId);
      const row = this.bookings.get(key);
      if (!row) return;
      this.bookings.set(key, { ...row, status: query.status, revision: row.revision + 1 });
      this.persist();
    });
  }

  /** Read the fixture's view of one booking: its record, charges and recorded operations. */
  async inspectBooking(query: BookingQuery): Promise<FakeBookingInspection | null> {
    return this.run(() => {
      const row = this.bookings.get(bookingKey(query.companyId, query.bookingId));
      if (!row) return null;
      const service = this.services.get(serviceKey(query.companyId, row.serviceId));
      if (!service) return null;
      const booking = bookingRecordSchema.parse({
        companyId: row.companyId,
        bookingId: row.bookingId,
        serviceId: row.serviceId,
        serviceName: service.name,
        status: row.status,
        slot: row.slot,
        durationMinutes: service.durationMinutes,
        timezone: service.timezone,
        revision: row.revision,
        changeFee: service.changeFee,
      });
      return {
        booking,
        charges: clone(row.charges),
        operations: clone(this.operationsOf(query.companyId)),
      };
    });
  }

  /** The provider's recorded operations for one company, as a lookup would report them. */
  async listOperations(companyId: string): Promise<readonly BookingOperationRecord[]> {
    return this.run(() => clone(this.operationsOf(companyId)));
  }

  private operationsOf(companyId: string): BookingOperationRecord[] {
    return [...this.operations.values()]
      .filter((entry) => entry.record.companyId === companyId)
      .map((entry) => entry.record);
  }

  /* ------------------------------ persistence ------------------------------- */

  /** A deep-copied, JSON-serialisable snapshot of the whole fixture state. */
  snapshot(): BookingFixtureSnapshot {
    return clone({
      version: 1 as const,
      savedAt: this.now(),
      availabilityRevision: this.availabilityRevision,
      sequence: this.sequence,
      referenceSequence: this.referenceSequence,
      services: [...this.services.values()],
      bookings: [...this.bookings.values()],
      slots: [...this.slots.values()],
      quotes: [...this.quotes.values()],
      operations: [...this.operations.values()],
    });
  }

  /** Replace the live state with a snapshot, as a restarted process would. */
  restore(snapshot: BookingFixtureSnapshot): void {
    if (snapshot.version !== 1) {
      throw new TypeError(`booking fixture: unsupported snapshot version ${String(snapshot.version)}`);
    }
    this.services = new Map(snapshot.services.map((service) => [serviceKey(service.companyId, service.serviceId), service]));
    this.bookings = new Map(snapshot.bookings.map((row) => [bookingKey(row.companyId, row.bookingId), row]));
    this.slots = new Map(
      snapshot.slots.map((row) => [slotRowKey(row.companyId, row.serviceId, row.slot), row]),
    );
    this.quotes = new Map(snapshot.quotes.map((quote) => [quote.quoteId, quote]));
    this.operations = new Map(
      snapshot.operations.map((entry) => [operationId(entry.record.companyId, entry.record.operationKey), entry]),
    );
    this.availabilityRevision = snapshot.availabilityRevision;
    this.sequence = snapshot.sequence;
    this.referenceSequence = snapshot.referenceSequence;
  }

  private persist(): void {
    this.store?.save(this.snapshot());
  }

  /* ------------------------------ provider API ------------------------------ */

  async getBooking(query: BookingQuery): Promise<ProviderResult<BookingRecord | null>> {
    return this.run(() => {
      const fault = this.takeFault('getBooking');
      if (fault) return this.faultForRead<BookingRecord | null>(fault);
      return this.bookingInLock(query);
    });
  }

  async listAvailability(
    query: AvailabilityQuery,
  ): Promise<ProviderResult<AvailabilitySnapshot | null>> {
    return this.run(() => {
      const fault = this.takeFault('listAvailability');
      if (fault) return this.faultForRead<AvailabilitySnapshot | null>(fault);
      return this.availabilityInLock(query);
    });
  }

  async quoteChange(query: ChangeQuoteQuery): Promise<ProviderResult<BookingChangeQuote | null>> {
    return this.run(() => {
      const fault = this.takeFault('quoteChange');
      if (fault) return this.faultForRead<BookingChangeQuote | null>(fault);
      return this.quoteInLock(query);
    });
  }

  async applyChange(command: BookingChangeCommand): Promise<ProviderResult<BookingChangeApplied>> {
    await this.applyChangeEntryObserver?.({
      companyId: command.companyId,
      operationKey: command.operationKey,
    });
    return this.run(() => this.applyInLock(command));
  }

  async getOperation(query: OperationQuery): Promise<ProviderResult<BookingOperationRecord | null>> {
    return this.run(() => {
      const fault = this.takeFault('getOperation');
      if (fault) return this.faultForRead<BookingOperationRecord | null>(fault);
      return providerOk(this.operations.get(operationId(query.companyId, query.operationKey))?.record ?? null);
    });
  }

  /* ------------------------------ internals -------------------------------- */

  private faultForRead<T>(fault: FakeProviderFault): ProviderResult<T> {
    switch (fault.kind) {
      case 'rejected':
        return providerFailure({ kind: 'rejected', code: fault.code, detail: fault.detail ?? 'the provider rejected the read' });
      case 'failed':
        return providerFailure({
          kind: 'failed',
          code: fault.code,
          detail: fault.detail ?? 'the provider failed the read',
          retryable: fault.retryable ?? true,
        });
      case 'ambiguous_after_apply':
      case 'ambiguous_before_apply':
        return providerFailure({
          kind: 'failed',
          code: fault.code ?? 'provider_timeout',
          detail: fault.detail ?? 'the provider did not answer the read',
          retryable: true,
        });
    }
  }

  private bookingInLock(query: BookingQuery): ProviderResult<BookingRecord | null> {
    const row = this.bookings.get(bookingKey(query.companyId, query.bookingId));
    if (!row) return providerOk(null);
    const service = this.services.get(serviceKey(query.companyId, row.serviceId));
    if (!service) {
      return providerFailure({
        kind: 'failed',
        code: 'service_missing',
        detail: 'the booking references a service this provider does not hold',
        retryable: false,
      });
    }
    return providerOk(
      bookingRecordSchema.parse({
        companyId: row.companyId,
        bookingId: row.bookingId,
        serviceId: row.serviceId,
        serviceName: service.name,
        status: row.status,
        slot: row.slot,
        durationMinutes: service.durationMinutes,
        timezone: service.timezone,
        revision: row.revision,
        changeFee: service.changeFee,
      }),
    );
  }

  private availabilityInLock(query: AvailabilityQuery): ProviderResult<AvailabilitySnapshot | null> {
    const service = this.services.get(serviceKey(query.companyId, query.serviceId));
    if (!service) return providerOk(null);

    const slots = [...this.slots.values()]
      .filter(
        (row) =>
          row.companyId === query.companyId &&
          row.serviceId === query.serviceId &&
          row.slot.date >= query.fromDate &&
          row.slot.date <= query.toDate,
      )
      .sort((left, right) => slotKey(left.slot).localeCompare(slotKey(right.slot)))
      .map((row) => ({
        slot: row.slot,
        available: row.taken < row.capacity,
        remainingCapacity: Math.max(0, row.capacity - row.taken),
      }));

    return providerOk(
      availabilitySnapshotSchema.parse({
        companyId: query.companyId,
        serviceId: query.serviceId,
        timezone: service.timezone,
        fromDate: query.fromDate,
        toDate: query.toDate,
        revision: this.availabilityRevision,
        slots,
      }),
    );
  }

  private quoteInLock(query: ChangeQuoteQuery): ProviderResult<BookingChangeQuote | null> {
    const row = this.bookings.get(bookingKey(query.companyId, query.bookingId));
    if (!row) return providerOk(null);
    const service = this.services.get(serviceKey(query.companyId, row.serviceId));
    if (!service) return providerOk(null);

    const slotRow = this.slots.get(slotRowKey(query.companyId, row.serviceId, query.toSlot));
    const available = slotRow !== undefined && slotRow.taken < slotRow.capacity;
    const changeable = row.status === 'confirmed';
    const reason = !changeable
      ? `the booking is ${row.status} and cannot be changed`
      : slotsEqual(row.slot, query.toSlot)
        ? 'the target slot is the slot the booking is already on'
        : undefined;

    const now = this.clock();
    const quote = bookingChangeQuoteSchema.parse({
      companyId: query.companyId,
      bookingId: row.bookingId,
      quoteId: this.nextUuid(),
      serviceId: row.serviceId,
      fromSlot: row.slot,
      toSlot: query.toSlot,
      available,
      changeable,
      fee: service.changeFee,
      bookingRevision: row.revision,
      availabilityRevision: this.availabilityRevision,
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.quoteTtlMs).toISOString(),
      reason,
    });
    this.quotes.set(quote.quoteId, quote);
    this.persist();
    return providerOk(quote);
  }

  private applyInLock(command: BookingChangeCommand): ProviderResult<BookingChangeApplied> {
    const key = operationId(command.companyId, command.operationKey);
    const existing = this.operations.get(key);
    if (existing) return this.replayInLock(existing, command);

    const fault = this.takeFault('applyChange');
    if (fault) {
      switch (fault.kind) {
        case 'ambiguous_after_apply': {
          const applied = this.applyWritingInLock(command);
          if (!applied.ok) return applied;
          return providerFailure({
            kind: 'ambiguous',
            code: fault.code ?? 'gateway_timeout',
            detail: fault.detail ?? 'the booking provider did not respond before the deadline',
            reason: fault.reason ?? 'timeout',
          });
        }
        case 'ambiguous_before_apply':
          return providerFailure({
            kind: 'ambiguous',
            code: fault.code ?? 'gateway_timeout',
            detail: fault.detail ?? 'the request was lost before the booking provider applied it',
            reason: fault.reason ?? 'transport',
          });
        case 'rejected':
          return this.rejectInLock(command, fault.code, fault.detail ?? 'the booking provider rejected the change');
        case 'failed':
          return providerFailure({
            kind: 'failed',
            code: fault.code,
            detail: fault.detail ?? 'the booking provider failed the change without writing',
            retryable: fault.retryable ?? true,
          });
      }
    }

    return this.applyWritingInLock(command);
  }

  private replayInLock(
    existing: FakeOperationEntry,
    command: BookingChangeCommand,
  ): ProviderResult<BookingChangeApplied> {
    if (existing.record.parametersDigest !== command.parametersDigest) {
      return providerFailure({
        kind: 'rejected',
        code: 'operation_key_conflict',
        detail: 'this operation key was already used for different parameters',
      });
    }
    if (existing.record.status === 'confirmed' && existing.applied) {
      return providerOk(existing.applied);
    }
    if (existing.record.status === 'rejected') {
      const failure = existing.record.failure ?? {
        code: 'provider_rejected',
        detail: 'the booking provider rejected this change',
      };
      return providerFailure({ kind: 'rejected', code: failure.code, detail: failure.detail });
    }
    return providerFailure({
      kind: 'ambiguous',
      code: 'operation_pending',
      detail: 'the provider holds the operation without a terminal outcome',
      reason: 'timeout',
    });
  }

  private rejectInLock(
    command: BookingChangeCommand,
    code: string,
    detail: string,
  ): ProviderResult<BookingChangeApplied> {
    const reason = { code, detail: detail.slice(0, 500) };
    this.operations.set(operationId(command.companyId, command.operationKey), {
      record: bookingOperationRecordSchema.parse({
        companyId: command.companyId,
        operationKey: command.operationKey,
        bookingId: command.parameters.bookingId,
        status: 'rejected',
        parametersDigest: command.parametersDigest,
        failure: reason,
      }),
    });
    this.persist();
    return providerFailure({ kind: 'rejected', code: reason.code, detail: reason.detail });
  }

  private applyWritingInLock(command: BookingChangeCommand): ProviderResult<BookingChangeApplied> {
    const parameters = command.parameters;
    const row = this.bookings.get(bookingKey(command.companyId, parameters.bookingId));
    if (!row) {
      return this.rejectInLock(command, 'resource_not_found', 'the booking is not known to this company');
    }
    const service = this.services.get(serviceKey(command.companyId, row.serviceId));
    if (!service || row.serviceId !== parameters.serviceId) {
      return this.rejectInLock(command, 'service_mismatch', 'the service does not match the booking');
    }
    if (row.status !== 'confirmed') {
      return this.rejectInLock(
        command,
        'booking_not_changeable',
        `the booking is ${row.status} and cannot be changed`,
      );
    }

    const conditions = command.conditions;
    if (conditions?.bookingRevision !== undefined && conditions.bookingRevision !== row.revision) {
      return this.rejectInLock(
        command,
        'booking_changed',
        'the booking changed after this quote was issued; re-read it and confirm again',
      );
    }
    if (
      conditions?.availabilityRevision !== undefined &&
      conditions.availabilityRevision !== this.availabilityRevision
    ) {
      return this.rejectInLock(
        command,
        'stale_availability',
        'availability changed after this quote was issued; re-check the slot and confirm again',
      );
    }
    if (conditions?.quoteId !== undefined) {
      const quote = this.quotes.get(conditions.quoteId);
      const current =
        quote !== undefined &&
        quote.companyId === command.companyId &&
        quote.bookingId === row.bookingId &&
        slotsEqual(quote.toSlot, parameters.toSlot) &&
        quote.bookingRevision === row.revision &&
        quote.fee.amountMinor === service.changeFee.amountMinor &&
        quote.fee.currency === service.changeFee.currency;
      if (!current) {
        return this.rejectInLock(
          command,
          'quote_superseded',
          'the quote this change was based on is no longer current',
        );
      }
    }

    if (!slotsEqual(row.slot, parameters.fromSlot)) {
      return this.rejectInLock(
        command,
        'from_slot_mismatch',
        `the booking is now on ${describeSlot(row.slot)}, not ${describeSlot(parameters.fromSlot)}`,
      );
    }
    if (
      service.changeFee.amountMinor !== parameters.feeMinor ||
      service.changeFee.currency !== parameters.currency
    ) {
      return this.rejectInLock(
        command,
        'fee_changed',
        `the change fee is now ${formatMoney(service.changeFee)}; re-quote and confirm the new amount`,
      );
    }

    const targetKey = slotRowKey(command.companyId, row.serviceId, parameters.toSlot);
    const target = this.slots.get(targetKey);
    if (!target || target.taken >= target.capacity) {
      return this.rejectInLock(
        command,
        'slot_unavailable',
        `the slot on ${describeSlot(parameters.toSlot)} is no longer available`,
      );
    }

    this.releaseCapacityInLock(command.companyId, row.serviceId, row.slot);
    this.slots.set(targetKey, { ...target, taken: target.taken + 1 });
    this.availabilityRevision += 1;

    const previousSlot = row.slot;
    this.bookings.set(bookingKey(command.companyId, row.bookingId), {
      ...row,
      slot: parameters.toSlot,
      revision: row.revision + 1,
      charges: [
        ...row.charges,
        {
          operationKey: command.operationKey,
          amountMinor: parameters.feeMinor,
          currency: parameters.currency,
          chargedAt: this.now(),
        },
      ],
    });

    this.referenceSequence += 1;
    const applied = bookingChangeAppliedSchema.parse({
      bookingId: row.bookingId,
      serviceId: row.serviceId,
      fromSlot: previousSlot,
      toSlot: parameters.toSlot,
      fee: service.changeFee,
      bookingRevision: row.revision + 1,
      appliedAt: this.now(),
      operationKey: command.operationKey,
      externalReference: `BK-${this.referenceSequence}`,
    });

    this.operations.set(operationId(command.companyId, command.operationKey), {
      record: bookingOperationRecordSchema.parse({
        companyId: command.companyId,
        operationKey: command.operationKey,
        bookingId: row.bookingId,
        status: 'confirmed',
        externalReference: applied.externalReference,
        fee: applied.fee,
        parametersDigest: command.parametersDigest,
        appliedAt: applied.appliedAt,
      }),
      applied,
    });
    this.persist();
    return providerOk(applied);
  }

  private releaseCapacityInLock(companyId: string, serviceId: string, slot: Slot): void {
    const key = slotRowKey(companyId, serviceId, slot);
    const row = this.slots.get(key);
    if (!row) return;
    this.slots.set(key, { ...row, taken: Math.max(0, row.taken - 1) });
  }
}

/** Build the fixture provider. Kept as a function so call sites read like configuration. */
export function createBookingFixtureProvider(seed: BookingFixtureSeed = {}): InMemoryBookingProvider {
  return new InMemoryBookingProvider(seed);
}
