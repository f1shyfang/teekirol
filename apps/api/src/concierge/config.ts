import { join } from 'node:path';

import { PILOT_BOOKING } from '@teekirol/integrations';
import { CODE_CEILINGS } from '@teekirol/shared-types';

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
