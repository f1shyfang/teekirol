import { FORBIDDEN_RECORD_KEY_PATTERN, assertNoVerificationSecrets } from '@teekirol/shared-types';

import type { VerificationRecord } from './ports.js';

/**
 * Secret hygiene for the identity runtime.
 *
 * A challenge response, a one-time code, a PIN or a full card number must not reach a
 * reply, a transcript, an audit record, an execution trace or a log line. Provider calls
 * carry the response once; every value this module's callers return is checked here
 * first.
 */

/**
 * Throws when a value about to leave the runtime would carry a verification secret. Every
 * public result of the identity service is passed through it.
 */
export function guardSecretFree<T>(value: T, label: string): T {
  assertNoVerificationSecrets(value, label);
  return value;
}

/**
 * Remove secret-bearing keys from a value before it is recorded. Used for payloads that
 * originate outside the runtime (channel adapters and provider metadata) so an unexpected
 * `otp` field is dropped rather than copied into a transcript.
 */
export function redactSecrets<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => redactSecrets(item)) as unknown as T;
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_RECORD_KEY_PATTERN.test(key)) continue;
      result[key] = redactSecrets(child);
    }
    return result as T;
  }
  return value;
}

/**
 * The only shape an attempt may take in a transcript, a trace or an audit detail map. It
 * names the verdict, never the response.
 */
export function describeAttempt(input: {
  readonly verificationId: string;
  readonly attemptNumber: number;
  readonly outcome: 'matched' | 'mismatched' | 'provider_unavailable' | 'outcome_unknown';
  readonly at: string;
}): Readonly<Record<string, string | number>> {
  return {
    verificationId: input.verificationId,
    attemptNumber: input.attemptNumber,
    outcome: input.outcome,
    at: input.at,
  };
}

/** The secret-free facts of a record, safe to log. */
export function describeRecordForLog(record: VerificationRecord): Readonly<Record<string, string | number>> {
  const { verification } = record;
  return {
    verificationId: verification.verificationId,
    companyId: verification.companyId,
    caseId: verification.caseId ?? '',
    status: verification.status,
    attemptsUsed: verification.attempts.used,
    attemptsLimit: verification.attempts.limit,
    expiresAt: verification.expiresAt,
    connectorId: record.connectorId,
  };
}
