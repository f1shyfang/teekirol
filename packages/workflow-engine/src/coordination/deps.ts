/**
 * Injected dependencies of the coordination coordinator.
 *
 * One object, built once by the composition root, so the coordinator has no ambient
 * state: no environment read, no global clock, no module-level key. `replyHandleKey` is a
 * local fixture key used only to derive an unguessable reply handle; the handle itself is
 * never stored. `contentGuard` is required: a build that cannot decide a reply, a send or a
 * publication must not run these boundaries at all, and a guard that cannot decide answers
 * `unavailable`, which every caller treats as a refusal.
 */
import type { CoordinationContentGuardPort } from './content-guard.js';
import type {
  CoordinationClock,
  CoordinationIdSource,
  CoordinationStorePort,
  EvidenceSpecialistPort,
  OutreachAuthorityPort,
  OutreachDirectoryPort,
  OutreachPolicyPort,
  OutreachSpecialistPort,
  OutreachTransportPort,
} from './ports.js';

export interface CoordinationDeps {
  readonly store: CoordinationStorePort;
  readonly clock: CoordinationClock;
  readonly ids: CoordinationIdSource;
  readonly directory: OutreachDirectoryPort;
  readonly policy: OutreachPolicyPort;
  readonly authority: OutreachAuthorityPort;
  readonly transport: OutreachTransportPort;
  readonly outreach: OutreachSpecialistPort;
  readonly evidence: EvidenceSpecialistPort;
  /** Content decisions at the reply, send and publication boundaries. Never optional. */
  readonly contentGuard: CoordinationContentGuardPort;
  /** The configured provider account a send leaves from. Never an address. */
  readonly providerAccountRef: string;
  /** The directory this slice may use. One release at a time. */
  readonly directoryId: string;
  /** Local fixture key for deriving a per-send reply handle. Never persisted. */
  readonly replyHandleKey: string;
  readonly leaseMs: number;
  readonly consentTtlMs: number;
  readonly maxSendAttempts: number;
  readonly retryBackoffMs: number;
}

/** How long one dispatch claim is honoured before a sweep may reclaim it. */
export const DEFAULT_COORDINATION_LEASE_MS = 60_000;
/** Consent window for one proposal. */
export const DEFAULT_CONSENT_TTL_MS = 24 * 60 * 60 * 1000;
/** Bounded retry budget for one logical send, in attempts. */
export const DEFAULT_MAX_SEND_ATTEMPTS = 3;
/** Backoff before a retry of the same send key. */
export const DEFAULT_RETRY_BACKOFF_MS = 60_000;
/** The fixture directory this slice resolves against. */
export const DEFAULT_DIRECTORY_ID = 'fixture-directory';
