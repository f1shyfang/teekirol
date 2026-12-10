import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';

import { PILOT_BOOKING } from '@teekirol/integrations';
import { CODE_CEILINGS } from '@teekirol/shared-types';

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

export interface ConciergeConfig {
  readonly mode: ConciergeMode;
  readonly companyId: string;
  readonly companyName: string;
  readonly databaseUrl: string;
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
  };
  readonly booking: {
    readonly bookingId: string;
    readonly serviceId: string;
    readonly customerActorId: string;
    readonly serviceName: string;
    readonly timezone: string;
  };
  readonly verification: PilotVerificationConfig;
  readonly operator: PilotOperatorConfig;
  readonly team: TeamConfig;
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

function isLoopback(url: URL): boolean {
  return url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '::1';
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
 * Read the pilot configuration.
 *
 * Local-only defaults (fixture files, the contract fixture's booking and company ids) are
 * deliberate: they describe the local pilot, and every one of them can be overridden. The
 * verification answer and the operator token have no default at all.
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

  const directory = env.CONCIERGE_FIXTURE_DIR?.trim() || join('.concierge');

  const config: ConciergeConfig = {
    mode: CONCIERGE_MODE,
    companyId,
    companyName: env.CONCIERGE_PILOT_COMPANY_NAME?.trim() || 'Teekirol pilot company',
    databaseUrl,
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
      actorId: uuid(
        env,
        'CONCIERGE_OPERATOR_ID',
        'eeeeeeee-0000-4000-8000-000000000001',
        issues,
      ),
      displayName: env.CONCIERGE_OPERATOR_NAME?.trim() || 'Pilot operator',
      role: env.CONCIERGE_OPERATOR_ROLE?.trim() || 'booking_supervisor',
    },
    team: loadTeamConfig(env, mode, companyId, issues),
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

  if (issues.length > 0) throw new ConciergeConfigError(issues);
  return config;
}
