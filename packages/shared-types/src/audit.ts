import { z } from 'zod';

import { explanationSchema, parametersSchema, shortTextSchema, timestampSchema, uuidSchema } from './primitives.js';
import { contractVersionSchema } from './version.js';

/**
 * One append-only audit record. Read together, the events on a case let an operator
 * reconstruct who authorised an action, which policy version applied, what the backend
 * returned, and what the customer was told.
 */
export const auditEventKindSchema = z.enum([
  'message_received',
  'message_sent',
  'delivery_deduplicated',
  'identity_verified',
  'policy_evaluated',
  'confirmation_captured',
  'approval_decided',
  'operation_claimed',
  'operation_dispatched',
  'operation_result_recorded',
  'operation_reconciled',
  'handoff_started',
  'handoff_completed',
  'verification_withheld',
]);

export type AuditEventKind = z.infer<typeof auditEventKindSchema>;

export const auditEventSchema = z
  .object({
    contractVersion: contractVersionSchema,
    eventId: uuidSchema,
    companyId: uuidSchema,
    caseId: uuidSchema,
    occurredAt: timestampSchema,
    kind: auditEventKindSchema,
    actorId: uuidSchema.optional(),
    operationId: uuidSchema.optional(),
    details: parametersSchema.optional(),
  })
  .strict();

export type AuditEvent = z.infer<typeof auditEventSchema>;

/** Explanation text used when an operator summary is derived from audit events. */
export const auditSummaryTextSchema = explanationSchema;
export const auditLabelSchema = shortTextSchema;
