import { auditEventSchema } from '@teekirol/shared-types';
import type { AuditEventKind } from '@teekirol/shared-types';

import type { AuditSink, ExecutionClock, IdSource } from './ports.js';

export interface AppendAuditInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly kind: AuditEventKind;
  readonly occurredAt: string;
  readonly actorId?: string;
  readonly operationId?: string;
  /** Free-form detail. Never carries a verification secret or a full card number. */
  readonly details?: Record<string, unknown>;
}

/**
 * Append one audit record. The record is validated against the shared contract before it
 * is written, so an operator reading the case can reconstruct the decision from the same
 * fields every other service uses.
 */
export async function appendAudit(
  sink: AuditSink,
  ids: IdSource,
  clock: ExecutionClock,
  input: AppendAuditInput,
): Promise<void> {
  const event = auditEventSchema.parse({
    contractVersion: '1.0',
    eventId: ids.uuid(),
    companyId: input.companyId,
    caseId: input.caseId,
    occurredAt: input.occurredAt || clock.now(),
    kind: input.kind,
    ...(input.actorId === undefined ? {} : { actorId: input.actorId }),
    ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
    ...(input.details === undefined ? {} : { details: input.details }),
  });
  await sink.append(event);
}

/** Compact a thrown error into audit-safe text of bounded length. */
export function describeError(error: unknown): string {
  const text = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
  return text.length > 400 ? `${text.slice(0, 397)}...` : text;
}

/** RFC 3339 timestamp `milliseconds` after `timestamp`. */
export function addMillis(timestamp: string, milliseconds: number): string {
  return new Date(Date.parse(timestamp) + milliseconds).toISOString();
}
