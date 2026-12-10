import { randomUUID } from 'node:crypto';

import {
  GuardDecisionService,
  createChannelContentGuard,
  createInMemoryGuardStore,
  guardRefusalDetail,
  type ChannelContentGuard,
  type GuardFingerprintKey,
  type GuardIdSource,
  type GuardIntakeRecord,
  type GuardIntentRecord,
  type GuardUnitOfWork,
  type InMemoryGuardStore,
} from '@teekirol/guardrails';
import type { GuardDecision, GuardSettingsRevision } from '@teekirol/shared-types';

/**
 * A fixture guard for the independent channel packages.
 *
 * The channel adapters are composed by a deployment that owns credentials and storage. Inside
 * this repository the same wiring is built over an explicitly scoped local store, so every
 * fixture callback and every fixture send goes through the *real* decision service: the same
 * limits, detectors, precedence, checkpoint and intent code the pilot uses. Nothing here is
 * a stub that always allows, and nothing here reaches a network, a database or an
 * environment file.
 *
 * The key is a syntactic fixture constant. It exists so a fixture candidate can be bound and
 * compared; it is not a deployment secret and is never logged or stored beside a fingerprint.
 */

export const FIXTURE_GUARD_KEY: GuardFingerprintKey = {
  keyVersion: 'fixture.v1',
  secret: 'fixture-only-channel-guard-fingerprint-key',
};

/** Lets a test make the guard's storage fail for the next calls it makes. */
export class FixtureGuardFault {
  private pending: Error | null = null;
  private skip = 0;

  fail(error: Error = new Error('guard storage is unavailable')): void {
    this.pending = error;
    this.skip = 0;
  }

  /**
   * Let `transactions` guard transactions succeed, then fail the next one.
   *
   * A channel path opens several transactions in order — the intake decision, the completion,
   * a refusal read — and a test that needs the *second* or *third* to fail says so here instead
   * of depending on how many calls happen to be made.
   */
  failAfter(transactions: number, error: Error = new Error('guard storage is unavailable')): void {
    this.pending = error;
    this.skip = Math.max(transactions, 0);
  }

  clear(): void {
    this.pending = null;
    this.skip = 0;
  }

  take(): Error | null {
    if (this.pending === null) return null;
    if (this.skip > 0) {
      this.skip -= 1;
      return null;
    }
    const failure = this.pending;
    this.pending = null;
    return failure;
  }
}

export interface FixtureChannelGuardOptions {
  readonly now?: () => string;
  readonly revision?: GuardSettingsRevision;
  readonly faults?: FixtureGuardFault;
  readonly leaseSeconds?: number;
  readonly ttlSeconds?: number;
}

export interface FixtureChannelGuard {
  /** The port a channel adapter receives. */
  readonly guard: ChannelContentGuard;
  readonly store: InMemoryGuardStore;
  readonly faults: FixtureGuardFault;
  readonly decisions: () => readonly GuardDecision[];
  readonly intents: () => readonly GuardIntentRecord[];
  readonly checkpoints: () => readonly GuardIntakeRecord[];
  /** The fixed, content-free refusal copy for a code, for result assertions. */
  refusalDetail(code: string): string;
}

export function createFixtureChannelGuard(
  options: FixtureChannelGuardOptions = {},
): FixtureChannelGuard {
  const store = createInMemoryGuardStore();
  if (options.revision !== undefined) store.seedRevision(options.revision);

  const faults = options.faults ?? new FixtureGuardFault();
  const unitOfWork: GuardUnitOfWork = {
    async transaction(companyId, work) {
      const failure = faults.take();
      if (failure !== null) throw failure;
      return store.unitOfWork.transaction(companyId, work);
    },
  };

  const ids: GuardIdSource = { next: () => randomUUID() };
  const clock = { now: options.now ?? (() => '2026-03-04T02:15:00.000Z') };
  const service = new GuardDecisionService({ store: unitOfWork, clock, ids });
  const guard = createChannelContentGuard({
    service,
    clock,
    key: FIXTURE_GUARD_KEY,
    ...(options.leaseSeconds === undefined ? {} : { claimLeaseSeconds: options.leaseSeconds }),
    ...(options.ttlSeconds === undefined ? {} : { fingerprintTtlSeconds: options.ttlSeconds }),
  });

  return {
    guard,
    store,
    faults,
    decisions: () => store.decisions(),
    intents: () => store.intents(),
    checkpoints: () => store.checkpoints(),
    refusalDetail: (code) => guardRefusalDetail(code),
  };
}
