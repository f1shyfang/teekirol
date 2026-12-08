import { z } from 'zod';

import {
  actionKindSchema,
  resourceTypeSchema,
  timestampSchema,
  uuidSchema,
  workflowSchema,
} from './primitives.js';
import { contractVersionSchema } from './version.js';

export const verificationStatusSchema = z.enum(['pending', 'succeeded', 'failed', 'expired', 'locked', 'abandoned']);

export type VerificationStatus = z.infer<typeof verificationStatusSchema>;

export const verificationLevelSchema = z.enum([
  'contact_evidence',
  'challenge',
  'document',
  'in_person',
  'operator_assisted',
]);

/**
 * One company-approved verification attempt, scoped to the resource and actions it
 * unlocks. Secrets (response values, one-time codes, document images) are never
 * recorded, which is why `secretsRecorded` may only be `false`.
 */
export const verificationSchema = z
  .object({
    contractVersion: contractVersionSchema,
    verificationId: uuidSchema,
    companyId: uuidSchema,
    caseId: uuidSchema.optional(),
    subjectActorId: uuidSchema,
    workflow: workflowSchema,
    scope: z
      .object({
        resourceType: resourceTypeSchema,
        resourceId: uuidSchema,
        actions: z.array(actionKindSchema).min(1).max(10),
      })
      .strict(),
    level: verificationLevelSchema,
    status: verificationStatusSchema,
    attempts: z
      .object({
        used: z.number().int().nonnegative(),
        limit: z.number().int().min(1),
      })
      .strict(),
    startedAt: timestampSchema,
    expiresAt: timestampSchema,
    completedAt: timestampSchema.optional(),
    failureReason: z
      .enum(['incorrect_response', 'attempts_exhausted', 'timed_out', 'expired', 'subject_mismatch', 'provider_error'])
      .optional(),
    secretsRecorded: z.literal(false),
  })
  .strict();

export type Verification = z.infer<typeof verificationSchema>;

/**
 * True when this verification authorises `action` on its scope at `at`.
 *
 * An expired, failed, abandoned, locked or exhausted verification authorises nothing.
 * Contact evidence alone is never enough, whatever the record says it succeeded at, and
 * a verification used before it completed is not evidence yet. Expiry is exclusive: a
 * write dispatched at exactly `expiresAt` is late, not just in time.
 */
export function verificationAuthorizes(
  verification: Verification,
  at: string,
  action: z.infer<typeof actionKindSchema>,
): boolean {
  if (verification.status !== 'succeeded') return false;
  if (verification.level === 'contact_evidence') return false;
  if (verification.attempts.used > verification.attempts.limit) return false;
  if (verification.completedAt === undefined) return false;
  if (!verification.scope.actions.includes(action)) return false;

  const instant = Date.parse(at);
  const startedAt = Date.parse(verification.startedAt);
  const completedAt = Date.parse(verification.completedAt);
  const expiresAt = Date.parse(verification.expiresAt);
  if (![instant, startedAt, completedAt, expiresAt].every((value) => Number.isFinite(value))) return false;

  if (instant < startedAt || instant < completedAt) return false;
  return instant < expiresAt;
}
