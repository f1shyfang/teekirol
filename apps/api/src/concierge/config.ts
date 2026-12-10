import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';

import { PILOT_BOOKING } from '@teekirol/integrations';
import { CODE_CEILINGS } from '@teekirol/shared-types';

import { ANALYTICS_CAPABILITIES, type AnalyticsCapability } from '../analytics/http/capabilities.js';
import { isCoordinationFailpoint, type CoordinationFailpoint } from '../coordination/failpoint.js';

/**
 * Deliberate configuration for the concierge pilot (assignment J).
 *
 * Every value is read here once, validated, and passed explicitly to the components that
 * need it. Nothing else in the concierge reads `process.env`, so a deployment cannot turn a
 * check off with an environment variable.
 *
 * The only supported mode is `fixture`. No booking, messaging, payments or verification
 * provider has been selected, and no credential exists for one. A request to start in any
 * other mode fails at boot rather than quietly falling back to a simulator.
 */

export const CONCIERGE_MODE = 'fixture' as const;
export type ConciergeMode = typeof CONCIERGE_MODE;

/**
 * The mode the process was asked to run in, or `null` when the pilot was not requested.
 *
 * Absent and empty are the same answer: start the baseline health-only application. Anything
 * else is a deliberate opt-in that has to validate, so a typo cannot fall back to a
 * simulator.
 */
export function readConciergeMode(env: NodeJS.ProcessEnv = process.env): string | null {
  const value = env.CONCIERGE_MODE?.trim();
  return value === undefined || value === '' ? null : value;
}

export interface PilotVerificationConfig {
  /** Attempts allowed per verification. Persisted, so a restart cannot reset it. */
  readonly attemptLimit: number;
  readonly ttlSeconds: number;
  readonly level: 'challenge';
  readonly factor: 'sms_otp';
  /**
   * Answer accepted by the local verification simulator. Synthesised per environment and
   * never given a default: a fixture code that ships with the code is a credential.
   */
  readonly code: string;
  /** Contact the simulator says the code went to; must match the company record. */
  readonly deliveryAddress: { readonly channel: 'sms'; readonly address: string };
}

export interface PilotOperatorConfig {
  /** Bearer token the operator console presents. No default, no header bypass. */
  readonly token: string;
  readonly actorId: string;
  readonly displayName: string;
  /** Role checked against a policy's `approvalRequirement.approverRole`. */
  readonly role: string;
}

/**
 * The fixture merchant the team inquiry may contact.
 *
 * There is one directory release with one entry, and the address is only ever a reference:
 * the ledger holds the destination, so a record can name a merchant without carrying contact
 * details. `enabled` is the opt-in that turns the whole flow on; it is off unless
 * `CONCIERGE_TEAM_ENABLED` says otherwise, and it is only honoured in fixture mode.
 */
export interface TeamFixtureConfig {
  readonly directoryId: string;
  readonly directoryVersion: string;
  readonly merchantRef: string;
  readonly merchantDisplayName: string;
  readonly destinationRef: string;
  readonly merchantPrincipalRef: string;
  /** The configured mailbox the callback tenant derives from. */
  readonly accountRef: string;
  readonly relaySecret: string;
  readonly merchantSecret: string;
  readonly consentTtlSeconds: number;
  readonly callbackToleranceSeconds: number;
  readonly callbackMaxBytes: number;
}

export interface TeamConfig {
  /** Off unless explicitly enabled: ordinary chat turns keep their current route. */
  readonly enabled: boolean;
  /**
   * True when the fixture directory and both callback secrets are present.
   *
   * A deployment can turn `enabled` off and keep reconciling effects it already dispatched:
   * reconciliation needs the fixture, not permission to start new work.
   */
  readonly configured: boolean;
  /** Null when no fixture merchant is configured. */
  readonly fixture: TeamFixtureConfig | null;
  /**
   * The merchant ledger directory.
   *
   * The fixture ledger is a directory of immutable receipts, one per company and send key:
   * a send installs one receipt, a lookup reads it back, and a restart reads the same
   * answer. It is never application state, which is what makes it an independent oracle.
   */
  readonly ledgerDir: string;
  /**
   * The outreach policy release.
   *
   * It is its own version, separate from the booking policy: the consent freezes it, and the
   * dispatch gate re-reads it, so a change here re-gates every existing approval while a
   * booking-policy change does not.
   */
  readonly policyVersion: string;
  /**
   * Local fixture key the per-send reply handle is derived from.
   *
   * It is never persisted and never sent: only the handle's digest is stored. A deployment
   * may set it; otherwise it is derived from the fixture references, so a restart derives
   * the same handle for the same send.
   */
  readonly replyHandleKey: string;
  /** The test-only pause point, or null. Only ever set in fixture mode. */
  readonly failpoint: TeamFailpointConfig | null;
}

/**
 * One local actor session with Coach analytics grants.
 *
 * The pilot has no identity provider: each fixture actor is a long bearer token from
 * configuration, mapped to one actor id and to the grants that actor holds. The token has
 * no default and is never logged, echoed in an error or derived from another value, so a
 * session credential that ships with the code cannot exist.
 *
 * The grants are explicit and separate: reading aggregates, reading provisional evidence,
 * adjudicating QA and taxonomy, reviewing coaching and disposing a billing hold are
 * different capabilities, and an ordinary operator bearer grants none of them. `caseIds` is
 * ordinary case read authority, which a drill-down needs besides its grant; listing it per
 * actor is what keeps an aggregate reader to permitted cohort counts and the evidence of the
 * cases it may actually read.
 */
export interface AnalyticsActorSessionConfig {
  readonly token: string;
  readonly actorId: string;
  readonly displayName: string;
  readonly capabilities: readonly AnalyticsCapability[];
  /** The cases this actor may read. Empty means it may open no case at all. */
  readonly caseIds: readonly string[];
  /** The unclaimed inbound messages this actor's provisional grant covers. */
  readonly provisionalMessageIds: readonly string[];
}

/**
 * The evaluator's own lease.
 *
 * The maintenance loop drives the cadence, and every pass is bounded by the pages it may
 * scan and the passes it may run. The lease is short enough that the next pass restarts what
 * a dead worker left behind, and long enough that a slow pass is not restarted underneath
 * itself.
 */
export interface AnalyticsWorkerConfig {
  readonly leaseMs: number;
}

/**
 * Fixture analytics.
 *
 * Off unless `CONCIERGE_ANALYTICS_ENABLED` says otherwise, and only honoured in fixture
 * mode: capture is installed by the migration, but the inventory catch-up, the evaluator's
 * claims and the reads that would expose findings stay dark until a deployment opts in.
 * Analytics never changes what a customer conversation does.
 *
 * An enabled deployment is a local rehearsal and says so: the database, the AI service and
 * the listener must all be loopback, and the two actor sessions must carry their own tokens
 * and grants. Turning the option off pauses claims and reads in place; every queued
 * generation is kept, so re-enabling catches up rather than starting over.
 *
 * Off is also inert configuration: no actor session, lease or fee-fixture override is read,
 * so a stray variable cannot half-grant a Coach session or point a reader at a file.
 */
export interface AnalyticsConfig {
  readonly enabled: boolean;
  readonly worker: AnalyticsWorkerConfig;
  /** The configured local actor sessions. Empty unless the option is enabled. */
  readonly sessions: readonly AnalyticsActorSessionConfig[];
}

export interface ConciergeConfig {
  readonly mode: ConciergeMode;
  readonly companyId: string;
  readonly companyName: string;
  readonly databaseUrl: string;
  /**
   * The one listener address this pilot binds and reports.
   *
   * Unset, empty and whitespace-only all mean loopback: the pilot is a local process and a
   * blank value cannot name an address. Resolved once, so the address the boot check
   * validates is the address `listen` binds and the startup line prints.
   */
  readonly listenerHost: string;
  readonly ai: {
    readonly baseUrl: string;
    /** Service-to-service bearer token; required when the URL is not loopback. */
    readonly token: string | null;
    /**
     * The request-binding secret. It defaults to the fixture token, and the service derives the
     * same key from the same value, so the local pilot gets a keyed binding without a second
     * credential. `CONCIERGE_AI_BOUNDARY_KEY` overrides it when the two must be separated.
     */
    readonly signingSecret: string | null;
    readonly timeoutMs: number;
  };
  readonly files: {
    readonly directory: string;
    readonly bookingFixture: string;
    readonly chatSessions: string;
    readonly verificationMetadata: string;
    /**
     * The optional `fee_proof/v1` file fixture analytics may read.
     *
     * It holds synthetic quotes and offer receipts for the local rehearsal, never customer
     * data: with no file at this path the reader answers nothing and fee evidence stays
     * unproven, which is what an ordinary deployment sees. Read only when the analytics
     * option is on.
     */
    readonly feeProofFixture: string;
  };
  readonly booking: {
    readonly bookingId: string;
    readonly serviceId: string;
    readonly customerActorId: string;
    readonly serviceName: string;
    readonly timezone: string;
  };
  /**
   * The shared booking fixture this deployment calls, or null.
   *
   * Null is the ordinary composition: the in-process simulator, its durable snapshot file and
   * no socket. A shared fixture is a local acceptance process that owns the bookings, the
   * operations and every mutation, reached over loopback HTTP, and only ever selected in
   * fixture mode by `CONCIERGE_SHARED_BOOKING_FIXTURE=1` with its own URL and bearer.
   */
  readonly sharedBookingFixture: SharedBookingFixtureConfig | null;
  readonly verification: PilotVerificationConfig;
  readonly operator: PilotOperatorConfig;
  readonly team: TeamConfig;
  readonly analytics: AnalyticsConfig;
  readonly policy: {
    readonly policyId: string;
    readonly version: string;
    readonly effectiveFrom: string;
    readonly feeLimitMinor: number;
    readonly approvalThresholdMinor: number;
    readonly approverRole: string;
  };
  readonly recoveryIntervalMs: number;
  readonly claimLeaseMs: number;
}

export class ConciergeConfigError extends Error {
  constructor(readonly issues: readonly string[]) {
    super(`concierge configuration is invalid:\n- ${issues.join('\n- ')}`);
    this.name = 'ConciergeConfigError';
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The operator actor the pilot uses when `CONCIERGE_OPERATOR_ID` does not name one. */
const DEFAULT_OPERATOR_ACTOR_ID = 'eeeeeeee-0000-4000-8000-000000000001';

/** The one spelling uuids compare in: the pattern is case-insensitive, so `EEEE…` is `eeee…`. */
function canonicalUuid(value: string): string {
  return value.trim().toLowerCase();
}

function required(env: NodeJS.ProcessEnv, name: string, issues: string[]): string {
  const value = env[name];
  if (value === undefined || value.trim() === '') {
    issues.push(`${name} is required for the concierge pilot`);
    return '';
  }
  return value.trim();
}

function uuid(env: NodeJS.ProcessEnv, name: string, fallback: string, issues: string[]): string {
  const value = env[name]?.trim() || fallback;
  if (!UUID.test(value)) issues.push(`${name} must be a uuid, received ${JSON.stringify(value)}`);
  return value;
}

function integer(env: NodeJS.ProcessEnv, name: string, fallback: number, issues: string[]): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    issues.push(`${name} must be a positive integer, received ${JSON.stringify(raw)}`);
    return fallback;
  }
  return parsed;
}

const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1'] as const;

function isLoopback(url: URL): boolean {
  return (LOOPBACK_HOSTS as readonly string[]).includes(url.hostname);
}

/**
 * True for a loopback listener address, which is where a fixture process belongs.
 *
 * Exported so the Conversations foundation judges the *effective* listener `main` binds against
 * the same list, rather than a second copy of it.
 */
export function isLoopbackHost(host: string): boolean {
  return (LOOPBACK_HOSTS as readonly string[]).includes(host);
}

function flag(env: NodeJS.ProcessEnv, name: string, issues: string[]): boolean {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return false;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  issues.push(`${name} must be true or false, received ${JSON.stringify(raw)}`);
  return false;
}

/**
 * A test-only pause point for the crash-window rehearsal.
 *
 * It is refused outside fixture mode and refused for a relative or missing directory: the
 * pause exists to stop a local process in a known state, never to stall a deployment.
 */
export interface TeamFailpointConfig {
  readonly point: CoordinationFailpoint;
  readonly directory: string;
}

const TEAM_POLICY_VERSION = /^[0-9]+\.[0-9]+\.[0-9]+$/;

/**
 * Read the team inquiry configuration.
 *
 * Three decisions keep an unchanged pilot working:
 *
 * - with none of the team variables set, the feature is off and nothing is required;
 * - with the feature enabled, every fixture value and both callback secrets must be present,
 *   because a half-configured merchant boundary is worse than none;
 * - with the feature off but fixture values still set, the fixture stays usable: a
 *   deployment that stopped new work must still reconcile effects it already dispatched.
 *
 * The secrets have no defaults: a fixture secret that ships with the code is a credential.
 */
function loadTeamConfig(
  env: NodeJS.ProcessEnv,
  mode: string | null,
  companyId: string,
  issues: string[],
): TeamConfig {
  const enabled = flag(env, 'CONCIERGE_TEAM_ENABLED', issues);
  const directory = env.CONCIERGE_FIXTURE_DIR?.trim() || join('.concierge');
  const ledgerDir = env.CONCIERGE_TEAM_LEDGER_DIR?.trim() || join(directory, 'merchant-ledger');

  const read = (name: string): string => env[name]?.trim() ?? '';
  const relaySecret = read('CONCIERGE_TEAM_RELAY_SECRET');
  const merchantSecret = read('CONCIERGE_TEAM_MERCHANT_SECRET');
  const anyFixtureValue = [
    relaySecret,
    merchantSecret,
    read('CONCIERGE_TEAM_MERCHANT_REF'),
    read('CONCIERGE_TEAM_DESTINATION_REF'),
    read('CONCIERGE_TEAM_MERCHANT_PRINCIPAL_REF'),
    read('CONCIERGE_TEAM_ACCOUNT_REF'),
  ].some((value) => value !== '');

  if (enabled && mode !== CONCIERGE_MODE) {
    issues.push(
      'CONCIERGE_TEAM_ENABLED requires CONCIERGE_MODE=fixture: the merchant transport is a local fixture and cannot run against a real deployment',
    );
  }

  // The pause is a local test capability: a name without a real directory proves nothing,
  // and a directory without a name arms nothing.
  const failpointName = read('CONCIERGE_TEAM_FAILPOINT');
  const failpointDirectory = read('CONCIERGE_TEAM_FAILPOINT_DIR');
  const failpoint = readFailpoint(failpointName, failpointDirectory, mode, issues);

  if (!enabled && !anyFixtureValue) {
    return {
      enabled: false,
      configured: false,
      fixture: null,
      ledgerDir,
      policyVersion: read('CONCIERGE_TEAM_POLICY_VERSION') || '1.0.0',
      replyHandleKey: read('CONCIERGE_TEAM_REPLY_HANDLE_KEY') || '',
      failpoint,
    };
  }

  const fixture: TeamFixtureConfig = {
    directoryId: read('CONCIERGE_TEAM_DIRECTORY_ID') || 'fixture-merchant-directory',
    directoryVersion: read('CONCIERGE_TEAM_DIRECTORY_VERSION') || '2026-01-01.1',
    merchantRef: read('CONCIERGE_TEAM_MERCHANT_REF') || 'fixture.merchant.step-free',
    merchantDisplayName: read('CONCIERGE_TEAM_MERCHANT_NAME') || 'Harbour Lane Studio',
    destinationRef: read('CONCIERGE_TEAM_DESTINATION_REF') || 'fixture.mailbox.harbour-lane',
    merchantPrincipalRef: read('CONCIERGE_TEAM_MERCHANT_PRINCIPAL_REF') || 'fixture.principal.harbour-lane',
    accountRef: read('CONCIERGE_TEAM_ACCOUNT_REF') || 'fixture.account.merchant-mailbox',
    relaySecret,
    merchantSecret,
    consentTtlSeconds: integer(env, 'CONCIERGE_TEAM_CONSENT_TTL_SECONDS', 3_600, issues),
    callbackToleranceSeconds: integer(env, 'CONCIERGE_TEAM_CALLBACK_TOLERANCE_SECONDS', 300, issues),
    callbackMaxBytes: integer(env, 'CONCIERGE_TEAM_CALLBACK_MAX_BYTES', 16 * 1024, issues),
  };

  const requireSecret = (name: string, value: string): void => {
    if (value === '') issues.push(`${name} is required when the team inquiry is configured`);
    else if (value.length < 24) issues.push(`${name} must be at least 24 characters`);
  };
  if (enabled || anyFixtureValue) {
    requireSecret('CONCIERGE_TEAM_RELAY_SECRET', relaySecret);
    requireSecret('CONCIERGE_TEAM_MERCHANT_SECRET', merchantSecret);
  }
  if (relaySecret !== '' && merchantSecret !== '' && relaySecret === merchantSecret) {
    issues.push(
      'CONCIERGE_TEAM_RELAY_SECRET and CONCIERGE_TEAM_MERCHANT_SECRET must differ: transport authentication and merchant identity are separate proofs',
    );
  }
  if (!/^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$/.test(fixture.directoryVersion)) {
    issues.push('CONCIERGE_TEAM_DIRECTORY_VERSION must look like 2026-01-01.1');
  }
  if (fixture.consentTtlSeconds < 60) {
    issues.push('CONCIERGE_TEAM_CONSENT_TTL_SECONDS must be at least 60');
  }

  const usableSecrets =
    relaySecret.length >= 24 && merchantSecret.length >= 24 && relaySecret !== merchantSecret;

  // Its own release, versioned apart from the booking policy: the consent freezes this
  // version and the dispatch gate re-reads it, so the two policies cannot re-authorise
  // each other by sharing a number.
  const policyVersion = read('CONCIERGE_TEAM_POLICY_VERSION') || '1.0.0';
  if (!TEAM_POLICY_VERSION.test(policyVersion)) {
    issues.push('CONCIERGE_TEAM_POLICY_VERSION must look like 1.0.0');
  }

  /**
   * The key the per-send reply handle is derived from.
   *
   * It is a local fixture value, never persisted and never sent. Without an explicit key it
   * is derived from this deployment's fixed references, so a restart derives the same handle
   * for the same send instead of orphaning a reply that arrives afterwards.
   */
  const replyHandleKey =
    read('CONCIERGE_TEAM_REPLY_HANDLE_KEY') ||
    createHash('sha256')
      .update(
        `teekirol.reply-handle.v1:${companyId}:${fixture.directoryId}:${fixture.directoryVersion}:${fixture.merchantRef}:${fixture.accountRef}`,
      )
      .digest('hex');

  return {
    enabled,
    /**
     * Configured means the fixture secrets are usable, regardless of `enabled`: a
     * deployment that turned new work off must still reconcile effects it dispatched while
     * it was on.
     */
    configured: usableSecrets && /^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]+$/.test(fixture.directoryVersion),
    fixture,
    ledgerDir,
    policyVersion,
    replyHandleKey,
    failpoint,
  };
}

/**
 * Read the test-only pause point.
 *
 * A point name is accepted only in fixture mode, with an absolute directory, so a stray
 * environment variable cannot pause a deployment or write outside a local fixture tree.
 */
function readFailpoint(
  name: string,
  directory: string,
  mode: string | null,
  issues: string[],
): TeamFailpointConfig | null {
  if (name === '' && directory === '') return null;
  if (name === '') {
    issues.push('CONCIERGE_TEAM_FAILPOINT_DIR is set without CONCIERGE_TEAM_FAILPOINT');
    return null;
  }
  if (!isCoordinationFailpoint(name)) {
    issues.push(
      'CONCIERGE_TEAM_FAILPOINT must be one of after_intent_before_send, after_send_before_ack, after_intake_before_join, after_publication_before_ack',
    );
    return null;
  }
  if (mode !== CONCIERGE_MODE) {
    issues.push(
      'CONCIERGE_TEAM_FAILPOINT is a fixture-only test pause: it requires CONCIERGE_MODE=fixture',
    );
    return null;
  }
  if (directory === '' || !isAbsolute(directory)) {
    issues.push('CONCIERGE_TEAM_FAILPOINT_DIR must be an absolute local directory');
    return null;
  }
  return { point: name, directory };
}

/**
 * The two local actor sessions the fixture analytics option requires.
 *
 * They are read by name, not derived from one another or from the operator token: a
 * rehearsal needs a reader and a reviewer, and the review commands refuse a submission the
 * same actor made. Adding a third session would be a deployment decision, so this list is
 * deliberately fixed.
 */
const ANALYTICS_ACTOR_SESSIONS = ['READER', 'REVIEWER', 'AUTHOR'] as const;

/** A session token shorter than this is not worth calling a credential. */
const ANALYTICS_TOKEN_MINIMUM = 32;

/** A comma-separated environment list, trimmed, with empty entries dropped. */
function list(env: NodeJS.ProcessEnv, name: string): string[] {
  const raw = env[name]?.trim() ?? '';
  if (raw === '') return [];
  return raw
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '');
}

/** The grants one session lists, checked one by one against the analytics vocabulary. */
function analyticsGrants(
  env: NodeJS.ProcessEnv,
  name: string,
  issues: string[],
): AnalyticsCapability[] {
  const grants: AnalyticsCapability[] = [];
  for (const value of list(env, name)) {
    const match = ANALYTICS_CAPABILITIES.find((capability) => capability === value);
    if (match === undefined) {
      issues.push(`${name} names ${JSON.stringify(value)}, which is not one of ${ANALYTICS_CAPABILITIES.join(', ')}`);
      continue;
    }
    if (grants.includes(match)) {
      issues.push(`${name} lists ${match} more than once`);
      continue;
    }
    grants.push(match);
  }
  return grants;
}

function uuidList(env: NodeJS.ProcessEnv, name: string, issues: string[]): string[] {
  const values = list(env, name);
  for (const value of values) {
    if (!UUID.test(value)) issues.push(`${name} must list uuids, received ${JSON.stringify(value)}`);
  }
  return values;
}

/** The inert evaluator lease a deployment gets when it never opted in. */
const DEFAULT_ANALYTICS_LEASE_MS = 60_000;

/** The ordinary operator identity an enabled Coach session may never alias. */
interface OrdinaryOperatorIdentity {
  readonly token: string;
  /** Canonical form of the actor the operator console acts as. */
  readonly actorKey: string;
}

/**
 * Read the fixture analytics option.
 *
 * Three decisions keep an unchanged pilot working:
 *
 * - with the option off, nothing is read: no actor session, lease or fee-fixture override is
 *   parsed, so an ordinary deployment keeps the inert defaults and a stray variable cannot
 *   half-grant a Coach session or point a reader at a file;
 * - with the option on, both actor sessions are required, each with its own token, actor id
 *   and explicit grants, because a half-configured grant boundary is worse than none;
 * - an enabled session may not alias the ordinary operator: not its bearer, and not its
 *   actor id, including the default id the operator gets when none is configured. An
 *   operator bearer carries no Coach grants, so a session naming that actor would hand the
 *   ordinary console a Coach boundary.
 *
 * The tokens are only ever compared here and passed to the authenticator; no message quotes
 * one.
 */
function loadAnalyticsConfig(
  env: NodeJS.ProcessEnv,
  mode: string | null,
  operator: OrdinaryOperatorIdentity,
  enabled: boolean,
  issues: string[],
): AnalyticsConfig {
  if (enabled && mode !== CONCIERGE_MODE) {
    issues.push(
      'CONCIERGE_ANALYTICS_ENABLED requires CONCIERGE_MODE=fixture: the analytics slice reads synthetic records only',
    );
  }
  if (!enabled) {
    return { enabled, worker: { leaseMs: DEFAULT_ANALYTICS_LEASE_MS }, sessions: [] };
  }

  const worker: AnalyticsWorkerConfig = {
    leaseMs: integer(env, 'CONCIERGE_ANALYTICS_WORKER_LEASE_MS', DEFAULT_ANALYTICS_LEASE_MS, issues),
  };
  if (worker.leaseMs < 5_000) {
    issues.push('CONCIERGE_ANALYTICS_WORKER_LEASE_MS must be at least 5000');
  }

  const suffixes = ['_TOKEN', '_ID', '_NAME', '_CAPABILITIES', '_CASES', '_PROVISIONAL'] as const;

  const sessions: AnalyticsActorSessionConfig[] = [];
  for (const actor of ANALYTICS_ACTOR_SESSIONS) {
    const prefix = `CONCIERGE_ANALYTICS_${actor}`;
    const read = (suffix: string): string => env[`${prefix}${suffix}`]?.trim() ?? '';
    const token = read('_TOKEN');
    if (actor === 'AUTHOR' && suffixes.every((suffix) => read(suffix) === '')) continue;
    if (token === '') {
      issues.push(`${prefix}_TOKEN is required when fixture analytics is enabled: each local actor session carries its own token`);
      continue;
    }
    if (token.length < ANALYTICS_TOKEN_MINIMUM) {
      issues.push(`${prefix}_TOKEN must be at least ${ANALYTICS_TOKEN_MINIMUM} characters`);
    }
    if (token === operator.token) {
      issues.push(
        `${prefix}_TOKEN must differ from CONCIERGE_OPERATOR_TOKEN: an ordinary operator bearer does not grant analytics access`,
      );
    }
    const actorId = canonicalUuid(read('_ID'));
    if (!UUID.test(actorId)) {
      issues.push(`${prefix}_ID must be a uuid naming the actor this session authenticates as`);
    } else if (actorId === operator.actorKey) {
      issues.push(
        `${prefix}_ID must differ from CONCIERGE_OPERATOR_ID: a Coach session authenticates as its own actor, never as the ordinary operator`,
      );
    }
    const capabilities = analyticsGrants(env, `${prefix}_CAPABILITIES`, issues);
    if (capabilities.length === 0) {
      issues.push(
        `${prefix}_CAPABILITIES must name at least one grant from ${ANALYTICS_CAPABILITIES.join(', ')}`,
      );
    }
    const caseIds = uuidList(env, `${prefix}_CASES`, issues);
    if (list(env, `${prefix}_CASES`).length === 0) {
      issues.push(
        `${prefix}_CASES must name at least one case: a Coach session reads the cohort and only the cases it is granted, so it needs a case authority to hold`,
      );
    }
    const provisionalMessageIds = uuidList(env, `${prefix}_PROVISIONAL`, issues);
    if (provisionalMessageIds.length > 0 && !capabilities.includes('provisional_evidence')) {
      issues.push(
        `${prefix}_PROVISIONAL names unclaimed messages without the provisional_evidence grant, which would cover nothing`,
      );
    }
    sessions.push({
      token,
      actorId,
      displayName: read('_NAME') || `Coach ${actor.toLowerCase()}`,
      capabilities,
      caseIds,
      provisionalMessageIds,
    });
  }

  if (new Set(sessions.map((session) => session.actorId)).size !== sessions.length) {
    issues.push('analytics actor sessions must name different actors: coaching and billing review must come from someone other than the submitter');
  }
  if (new Set(sessions.map((session) => session.token)).size !== sessions.length) {
    issues.push('analytics actor sessions must authenticate with different tokens');
  }

  return { enabled, worker, sessions };
}

/**
 * The shared booking fixture this deployment calls instead of its in-process simulator.
 *
 * A local acceptance rehearsal needs one booking backend that the customer path, the
 * operator console and the recovery sweep all act on, so the fixture runs as its own
 * loopback process and this deployment takes the HTTP adapter. Nothing about it is a
 * production choice: it is refused outside fixture mode, the origin is a literal
 * `http://127.0.0.1:<port>` with no credentials, path, query or fragment, and its bearer is
 * a dedicated synthetic token, never a pilot credential.
 *
 * `providerId` stays the connector id the in-process simulator has always reported, so an
 * operation an earlier run persisted still resolves to the same backend when the recovery
 * sweep looks it up after a restart.
 */
export interface SharedBookingFixtureConfig {
  /** The fixture's origin: `http://127.0.0.1:<port>`, and nothing after the port. */
  readonly baseUrl: string;
  /** The fixture process's own bearer token. */
  readonly token: string;
  /** The historical connector id, kept so persisted operations resolve after a restart. */
  readonly providerId: string;
}

/** The one spelling of a shared fixture origin: literal loopback HTTP and an explicit port. */
const SHARED_BOOKING_FIXTURE_ORIGIN = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/;

/** True for a literal loopback origin: no scheme swap, no credentials, no path or query. */
function isSharedBookingFixtureOrigin(value: string): boolean {
  const match = SHARED_BOOKING_FIXTURE_ORIGIN.exec(value);
  if (match === null) return false;
  const port = Number(match[1]);
  return port >= 1 && port <= 65_535;
}

/** A bearer shorter than this is not worth calling a dedicated credential. */
const SHARED_BOOKING_FIXTURE_TOKEN_MINIMUM = 32;

/** The connector id the pilot simulator has always reported; kept for recovery continuity. */
const SHARED_BOOKING_FIXTURE_PROVIDER_ID = 'booking-local-pilot';

/**
 * Read the shared booking fixture option.
 *
 * Three decisions keep an unchanged pilot working:
 *
 * - with none of these variables set, the in-process simulator is composed exactly as
 *   before, so ordinary callers and tests need no fixture process;
 * - with `CONCIERGE_SHARED_BOOKING_FIXTURE=1`, the URL and the token are both required: a
 *   URL without its bearer, or a bearer without its URL, is half a boundary and fails;
 * - a URL or token without the flag also fails, because selecting a remote fixture has to be
 *   an explicit act rather than a stray variable pointing a deployment elsewhere.
 *
 * The bearer is compared against the pilot's own credentials, never against a default: a
 * fixture token that ships with the code, or a copy of the operator bearer, would be a
 * credential this deployment did not create.
 *
 * The invocation ledger is the fixture process's alone. Its DSN and key are refused here, so
 * this application cannot be handed a write path into the record of what the fixture did.
 */
function loadSharedBookingFixtureConfig(
  env: NodeJS.ProcessEnv,
  mode: string | null,
  pilotCredentials: readonly string[],
  issues: string[],
): SharedBookingFixtureConfig | null {
  const enabled = flag(env, 'CONCIERGE_SHARED_BOOKING_FIXTURE', issues);
  const baseUrl = env.CONCIERGE_SHARED_BOOKING_FIXTURE_URL?.trim() ?? '';
  const token = env.CONCIERGE_SHARED_BOOKING_FIXTURE_TOKEN?.trim() ?? '';

  if (!enabled) {
    if (baseUrl !== '' || token !== '') {
      issues.push(
        'CONCIERGE_SHARED_BOOKING_FIXTURE_URL and CONCIERGE_SHARED_BOOKING_FIXTURE_TOKEN are only read with CONCIERGE_SHARED_BOOKING_FIXTURE=1: calling a shared fixture is a deliberate act',
      );
    }
    return null;
  }

  if (mode !== CONCIERGE_MODE) {
    issues.push(
      'CONCIERGE_SHARED_BOOKING_FIXTURE requires CONCIERGE_MODE=fixture: a shared fixture is a local acceptance process, never an external booking backend',
    );
  }

  if (baseUrl === '' || token === '') {
    issues.push(
      'CONCIERGE_SHARED_BOOKING_FIXTURE_URL and CONCIERGE_SHARED_BOOKING_FIXTURE_TOKEN must be set together: neither reaches the shared fixture on its own',
    );
    return null;
  }

  if (!isSharedBookingFixtureOrigin(baseUrl)) {
    issues.push(
      'CONCIERGE_SHARED_BOOKING_FIXTURE_URL must be a literal http://127.0.0.1:<port> origin, with no credentials, path, query or fragment',
    );
  }
  if (token.length < SHARED_BOOKING_FIXTURE_TOKEN_MINIMUM) {
    issues.push(
      `CONCIERGE_SHARED_BOOKING_FIXTURE_TOKEN must be at least ${SHARED_BOOKING_FIXTURE_TOKEN_MINIMUM} characters: the shared fixture has no default bearer`,
    );
  }
  if (pilotCredentials.includes(token)) {
    issues.push(
      'CONCIERGE_SHARED_BOOKING_FIXTURE_TOKEN must be a dedicated synthetic token, not a copy of a pilot credential',
    );
  }

  // Presented to be refused, never defaulted to: the fixture process writes the record of
  // each `applyChange` entry, and this process holds no DSN, no key and no grant to it.
  for (const name of [
    'CONCIERGE_ACCEPTANCE_BOOKING_FIXTURE_RECORDER_URL',
    'CONCIERGE_ACCEPTANCE_BOOKING_FIXTURE_RECORDING_KEY',
  ]) {
    if ((env[name] ?? '').trim() !== '') {
      issues.push(
        `${name} must not be set on this process: the shared fixture owns its invocation ledger, and this deployment holds neither its DSN nor its key`,
      );
    }
  }

  return { baseUrl, token, providerId: SHARED_BOOKING_FIXTURE_PROVIDER_ID };
}

/** True when an absolute URL names a loopback host and nothing else. */
export function isLoopbackUrl(value: string): boolean {
  try {
    return isLoopback(new URL(value));
  } catch {
    return false;
  }
}

/** True when a database URL names loopback PostgreSQL and nothing else. */
function isLoopbackPostgresUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return /^postgres(ql)?:$/.test(url.protocol) && isLoopback(url);
  } catch {
    return false;
  }
}

/**
 * Read the pilot configuration.
 *
 * Local-only defaults (fixture files, the contract fixture's booking and company ids) are
 * deliberate: they describe the local pilot, and every one of them can be overridden. The
 * verification answer and the operator token have no default at all.
 *
 * The listener host is resolved once here, so the boot check, `listen` and the startup line
 * all use the same address.
 */
export function loadConciergeConfig(env: NodeJS.ProcessEnv = process.env): ConciergeConfig {
  const issues: string[] = [];

  const mode = readConciergeMode(env);
  if (mode === null) {
    issues.push(
      'CONCIERGE_MODE is required to start the concierge pilot: without it the API serves GET /health only',
    );
  } else if (mode !== CONCIERGE_MODE) {
    issues.push(
      `CONCIERGE_MODE=${JSON.stringify(mode)} is not supported: no external provider is selected, so only ${CONCIERGE_MODE} is available`,
    );
  }

  const companyId = uuid(env, 'CONCIERGE_PILOT_COMPANY_ID', PILOT_BOOKING.companyId, issues);
  const databaseUrl = env.DATABASE_URL?.trim() ?? '';
  if (databaseUrl === '') issues.push('DATABASE_URL is required');

  const aiUrl = env.CONCIERGE_AI_URL?.trim() || 'http://127.0.0.1:8000';
  let parsedAiUrl: URL | null = null;
  try {
    parsedAiUrl = new URL(aiUrl);
  } catch {
    issues.push(`CONCIERGE_AI_URL must be an absolute http URL, received ${JSON.stringify(aiUrl)}`);
  }
  const aiToken = env.CONCIERGE_AI_SERVICE_TOKEN?.trim() || null;
  const aiBoundaryKey = env.CONCIERGE_AI_BOUNDARY_KEY?.trim() || aiToken;
  if (parsedAiUrl !== null && !isLoopback(parsedAiUrl) && aiToken === null) {
    issues.push(
      'CONCIERGE_AI_SERVICE_TOKEN is required when CONCIERGE_AI_URL is not loopback: the AI turn endpoint accepts authorised case context',
    );
  }

  const code = env.CONCIERGE_VERIFICATION_CODE?.trim() ?? '';
  if (code === '') {
    issues.push(
      'CONCIERGE_VERIFICATION_CODE is required: the local verification simulator has no built-in answer',
    );
  }

  const operatorToken = env.CONCIERGE_OPERATOR_TOKEN?.trim() ?? '';
  if (operatorToken === '') {
    issues.push('CONCIERGE_OPERATOR_TOKEN is required to authenticate the operator console');
  } else if (operatorToken.length < 24) {
    issues.push('CONCIERGE_OPERATOR_TOKEN must be at least 24 characters');
  }
  // The ordinary operator identity is resolved once, default included, so the Coach check
  // compares against the actor and bearer this process actually honours.
  const operatorActorId = uuid(env, 'CONCIERGE_OPERATOR_ID', DEFAULT_OPERATOR_ACTOR_ID, issues);

  const analyticsEnabled = flag(env, 'CONCIERGE_ANALYTICS_ENABLED', issues);

  const directory = env.CONCIERGE_FIXTURE_DIR?.trim() || join('.concierge');
  // Analytics-only override: with the option off the path stays at its inert default, so an
  // ordinary deployment is never steered at a fee fixture file.
  const feeProofFile = join(directory, 'fee-proof-fixture.json');
  const feeProofFixture = analyticsEnabled
    ? env.CONCIERGE_ANALYTICS_FEE_PROOF_FILE?.trim() || feeProofFile
    : feeProofFile;

  /**
   * The credentials this deployment already honours. Read once, before the literal, so the
   * shared fixture bearer can be compared against them and cannot be a copy of one.
   */
  const pilotCredentials = [operatorToken, code, aiToken, aiBoundaryKey].filter(
    (value): value is string => value !== null && value !== '',
  );

  const config: ConciergeConfig = {
    mode: CONCIERGE_MODE,
    companyId,
    companyName: env.CONCIERGE_PILOT_COMPANY_NAME?.trim() || 'Teekirol pilot company',
    databaseUrl,
    listenerHost: env.CONCIERGE_HOST?.trim() || '127.0.0.1',
    ai: {
      baseUrl: aiUrl.replace(/\/$/, ''),
      token: aiToken,
      signingSecret: aiBoundaryKey,
      timeoutMs: integer(env, 'CONCIERGE_AI_TIMEOUT_MS', 10_000, issues),
    },
    files: {
      directory,
      bookingFixture:
        env.CONCIERGE_BOOKING_FIXTURE_FILE?.trim() || join(directory, 'booking-fixture.json'),
      chatSessions: env.CONCIERGE_CHAT_SESSION_FILE?.trim() || join(directory, 'chat-sessions.json'),
      verificationMetadata:
        env.CONCIERGE_VERIFICATION_FILE?.trim() || join(directory, 'verification-records.json'),
      feeProofFixture,
    },
    booking: {
      bookingId: uuid(env, 'CONCIERGE_PILOT_BOOKING_ID', PILOT_BOOKING.bookingId, issues),
      serviceId: uuid(env, 'CONCIERGE_PILOT_SERVICE_ID', PILOT_BOOKING.serviceId, issues),
      customerActorId: uuid(
        env,
        'CONCIERGE_PILOT_CUSTOMER_ACTOR_ID',
        PILOT_BOOKING.customerActorId,
        issues,
      ),
      serviceName: env.CONCIERGE_PILOT_SERVICE_NAME?.trim() || 'Initial consultation',
      timezone: env.CONCIERGE_PILOT_TIMEZONE?.trim() || PILOT_BOOKING.timezone,
    },
    sharedBookingFixture: loadSharedBookingFixtureConfig(env, mode, pilotCredentials, issues),
    verification: {
      attemptLimit: integer(env, 'CONCIERGE_VERIFICATION_ATTEMPT_LIMIT', 3, issues),
      ttlSeconds: integer(env, 'CONCIERGE_VERIFICATION_TTL_SECONDS', 900, issues),
      level: 'challenge',
      factor: 'sms_otp',
      code,
      deliveryAddress: {
        channel: 'sms',
        address: env.CONCIERGE_VERIFICATION_CONTACT?.trim() || '+61412345678',
      },
    },
    operator: {
      token: operatorToken,
      actorId: operatorActorId,
      displayName: env.CONCIERGE_OPERATOR_NAME?.trim() || 'Pilot operator',
      role: env.CONCIERGE_OPERATOR_ROLE?.trim() || 'booking_supervisor',
    },
    team: loadTeamConfig(env, mode, companyId, issues),
    analytics: loadAnalyticsConfig(
      env,
      mode,
      { token: operatorToken, actorKey: canonicalUuid(operatorActorId) },
      analyticsEnabled,
      issues,
    ),
    policy: {
      policyId: env.CONCIERGE_POLICY_ID?.trim() || 'booking-changes',
      version: env.CONCIERGE_POLICY_VERSION?.trim() || '1.0.0',
      effectiveFrom: env.CONCIERGE_POLICY_EFFECTIVE_FROM?.trim() || '2026-01-01T00:00:00.000Z',
      feeLimitMinor: integer(env, 'CONCIERGE_POLICY_FEE_LIMIT_MINOR', 5000, issues),
      approvalThresholdMinor: integer(
        env,
        'CONCIERGE_POLICY_APPROVAL_THRESHOLD_MINOR',
        5000,
        issues,
      ),
      approverRole: env.CONCIERGE_POLICY_APPROVER_ROLE?.trim() || 'booking_supervisor',
    },
    recoveryIntervalMs: integer(env, 'CONCIERGE_RECOVERY_INTERVAL_MS', 15_000, issues),
    claimLeaseMs: integer(env, 'CONCIERGE_CLAIM_LEASE_MS', 60_000, issues),
  };

  if (config.verification.code !== '' && !/^\d{6,10}$/.test(config.verification.code)) {
    issues.push('CONCIERGE_VERIFICATION_CODE must be 6 to 10 digits');
  }
  if (config.verification.ttlSeconds < 60) {
    issues.push('CONCIERGE_VERIFICATION_TTL_SECONDS must be at least 60');
  }
  // The code ceilings are maxima: a longer or more permissive challenge is a startup
  // error, reported by field name only so no configured value is echoed.
  if (config.verification.attemptLimit > CODE_CEILINGS.challengeAttempts) {
    issues.push('CONCIERGE_VERIFICATION_ATTEMPT_LIMIT exceeds the code challenge attempt ceiling');
  }
  if (config.verification.ttlSeconds > CODE_CEILINGS.challengeLifetimeSeconds) {
    issues.push('CONCIERGE_VERIFICATION_TTL_SECONDS exceeds the code challenge lifetime ceiling');
  }
  if (config.policy.approvalThresholdMinor > config.policy.feeLimitMinor) {
    issues.push('CONCIERGE_POLICY_APPROVAL_THRESHOLD_MINOR may not exceed CONCIERGE_POLICY_FEE_LIMIT_MINOR');
  }
  if (config.analytics.enabled) {
    // The rehearsal is local, and says so at boot: a shared database, a remote AI service or
    // a public listener would put synthetic findings and real traffic in the same place.
    if (!isLoopbackUrl(config.databaseUrl)) {
      issues.push(
        'CONCIERGE_ANALYTICS_ENABLED is a local rehearsal: DATABASE_URL must point at a loopback database',
      );
    }
    if (parsedAiUrl === null || !isLoopback(parsedAiUrl)) {
      issues.push(
        'CONCIERGE_ANALYTICS_ENABLED is a local rehearsal: CONCIERGE_AI_URL must be loopback',
      );
    }
    // The effective host, not the raw variable: `main` binds and reports this same value.
    if (!isLoopbackHost(config.listenerHost)) {
      issues.push(
        'CONCIERGE_ANALYTICS_ENABLED is a local rehearsal: CONCIERGE_HOST must be a loopback address',
      );
    }
  }

  if (config.sharedBookingFixture !== null) {
    // The same local boundary an enabled rehearsal keeps, and for the same reason: a shared
    // fixture is a loopback process, so a shared database, a remote AI service or a public
    // listener would mix synthetic fixture results with real traffic.
    if (!isLoopbackPostgresUrl(config.databaseUrl)) {
      issues.push(
        'CONCIERGE_SHARED_BOOKING_FIXTURE is a local acceptance rehearsal: DATABASE_URL must point at a loopback database',
      );
    }
    if (parsedAiUrl === null || !isLoopback(parsedAiUrl)) {
      issues.push(
        'CONCIERGE_SHARED_BOOKING_FIXTURE is a local acceptance rehearsal: CONCIERGE_AI_URL must be loopback',
      );
    }
    if (!isLoopbackHost(config.listenerHost)) {
      issues.push(
        'CONCIERGE_SHARED_BOOKING_FIXTURE is a local acceptance rehearsal: CONCIERGE_HOST must be a loopback address',
      );
    }
    // The fixture process owns the snapshot and this deployment only reads it, so a rehearsal
    // has to name one file: a default path here and the fixture's own default there would be
    // two files that never agree.
    if (config.analytics.enabled && (env.CONCIERGE_BOOKING_FIXTURE_FILE?.trim() ?? '') === '') {
      issues.push(
        'CONCIERGE_BOOKING_FIXTURE_FILE must name the shared fixture snapshot when CONCIERGE_ANALYTICS_ENABLED is on: the read-only ledger and the fixture process must read and write the same file',
      );
    }
  }

  if (issues.length > 0) throw new ConciergeConfigError(issues);
  return config;
}
