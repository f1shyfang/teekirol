import { z } from 'zod';

import { timestampSchema, uuidSchema } from './primitives.js';

/**
 * Where a case came from and how much it is allowed to do.
 *
 * The origin is a durable fact about the case, not a property of the request, the controller,
 * the current owner or the channel label. It is written once, in the transaction that creates
 * the case, and it cannot be widened afterwards. Every booking-mutating path resolves it from
 * (company, case) — or from a trusted operation-to-case binding — before it records a proposal,
 * a confirmation, an approval or an effect.
 *
 * `conversations_v1` is work that arrived through the partner API. It may be read, replied to
 * and handed off, and it may never reach the booking workflow that satisfies a customer's own
 * confirmation. `legacy_web_chat` is the pre-existing assisted booking path and keeps it.
 * `legacy_channel` is another established channel (email, SMS, voice, WhatsApp): read-only
 * unless its own case/operation chain proves it already executed a booking change.
 * `unproven` is history we could not prove; it is always ambiguous and always read-only.
 */

export const caseOriginKindSchema = z.enum([
  'conversations_v1',
  'legacy_web_chat',
  'legacy_channel',
  'unproven',
]);

export type CaseOriginKind = z.infer<typeof caseOriginKindSchema>;

export const caseCapabilitySchema = z.enum(['read_and_handoff', 'legacy_booking', 'read_only']);

export type CaseCapability = z.infer<typeof caseCapabilitySchema>;

export const caseOriginClassificationSchema = z.enum(['proven', 'ambiguous']);

export type CaseOriginClassification = z.infer<typeof caseOriginClassificationSchema>;

/**
 * The one capability a positive origin implies. A caller never chooses a capability; the
 * database holds the same pairs in `CaseOriginRecord_capability_by_origin`.
 */
export function capabilityForOrigin(origin: Exclude<CaseOriginKind, 'unproven'>): CaseCapability {
  switch (origin) {
    case 'conversations_v1':
      return 'read_and_handoff';
    case 'legacy_web_chat':
      return 'legacy_booking';
    case 'legacy_channel':
      return 'read_only';
  }
}

export const caseOriginEvidenceKindSchema = z.enum([
  /** A writer stating its own generation and reason for the case it is creating. */
  'writer_declaration',
  /** The original customer participant binding the case was opened for. */
  'customer_participant',
  /** An authenticated inbound delivery recorded at the case's creation instant. */
  'inbound_delivery',
  /** The intake guard decision that admitted that delivery. */
  'guard_decision',
  /** A case-scoped audit event corroborating the opening. */
  'audit_event',
  /** An operation the case already executed, which proves its capability. */
  'operation_chain',
]);

export type CaseOriginEvidenceKind = z.infer<typeof caseOriginEvidenceKindSchema>;

/**
 * One immutable reference to the stored row that proves something about the origin.
 *
 * `reference` is an identifier of a row in this tenant (a participant, message, decision,
 * event or operation id), never free text, an address or a proof. The reference is only
 * meaningful together with its kind, its company and its case.
 */
export const caseOriginEvidenceRefSchema = z
  .object({
    kind: caseOriginEvidenceKindSchema,
    reference: z.string().min(1).max(200),
    observedAt: timestampSchema.optional(),
  })
  .strict();

export type CaseOriginEvidenceRef = z.infer<typeof caseOriginEvidenceRefSchema>;

export const caseOriginRecordSchema = z
  .object({
    companyId: uuidSchema,
    caseId: uuidSchema,
    origin: caseOriginKindSchema,
    capability: caseCapabilitySchema,
    classification: caseOriginClassificationSchema,
    writerGeneration: z.number().int().min(1),
    classifiedAt: timestampSchema,
    evidence: z.array(caseOriginEvidenceRefSchema),
  })
  .strict();

export type CaseOriginRecord = z.infer<typeof caseOriginRecordSchema>;

/**
 * The generation of the writers this release ships.
 *
 * Case origin rows record the generation that wrote them and the database refuses anything
 * below the cutover minimum, so an out-of-date adapter that still knows how to write cases
 * cannot obtain the current ceiling.
 */
export const CASE_ORIGIN_WRITER_GENERATION = 2;

/**
 * What a case-creating writer must supply. There is no default and no company, actor or
 * capability field: the company comes from the scoped transaction, the capability from the
 * origin, and the classification of a new case is always `proven`.
 */
export const newCaseOriginSchema = z
  .object({
    origin: z.enum(['conversations_v1', 'legacy_web_chat', 'legacy_channel']),
    writerGeneration: z.number().int().min(1),
    evidence: z.array(caseOriginEvidenceRefSchema).min(1),
  })
  .strict();

export type NewCaseOrigin = z.infer<typeof newCaseOriginSchema>;

export const caseOriginPurposeSchema = z.enum([
  'prepare',
  'confirmation',
  'approval',
  'effect_claim',
  'dispatch',
  'reconciliation',
  'projection',
  /** A populated cutover fencing work that already existed. */
  'cutover',
]);

export type CaseOriginPurpose = z.infer<typeof caseOriginPurposeSchema>;

export const caseOriginRefusalSchema = z.enum([
  /** The case belongs to the partner API: reads, replies and handoff only. */
  'conversations_v1_origin',
  /** The case has no proven origin, so nothing may act on it. */
  'ambiguous_origin',
  /** A proven origin whose ceiling is below the mutation that was attempted. */
  'capability_exceeded',
  /** No origin row exists at all, which no closed case may be missing. */
  'missing_origin',
]);

export type CaseOriginRefusal = z.infer<typeof caseOriginRefusalSchema>;

/** An operation and the case it is bound to, resolved under the same lock order. */
export interface CaseOriginOperationBinding {
  readonly operationId: string;
  readonly caseId: string;
  readonly origin: CaseOriginRecord | null;
}

export interface AuthorizeBookingMutationInput {
  readonly companyId: string;
  readonly caseId: string;
  readonly purpose: CaseOriginPurpose;
  /** The operation being dispatched, prepared or reconciled, when the caller has one. */
  readonly operationId?: string;
  /**
   * What the refusal is idempotent for: the operation id, or the case. Defaults to the
   * operation id when present and the case otherwise.
   */
  readonly targetKey?: string;
  readonly detectedAt: string;
}

/**
 * The decision, and never a superset of it.
 *
 * A refusal carries the identifier of the quarantine row committed in the same transaction.
 * Callers must return or commit that refusal instead of throwing: quarantine is a durable
 * outcome, and a rollback would erase the evidence that the attempt happened.
 */
export type BookingMutationAuthority =
  | { readonly allowed: true; readonly origin: CaseOriginRecord }
  | {
      readonly allowed: false;
      readonly refusal: CaseOriginRefusal;
      readonly quarantineId: string;
      readonly origin: CaseOriginRecord | null;
    };

/**
 * The shared, company-scoped capability port.
 *
 * The gateway, the execution engine, the recovery sweep, the operator wiring and the
 * connector boundary all take this same port inside their own transaction, so a single
 * implementation decides every booking-mutation request:
 *
 * - `lock` / `lockOperation` take the case anchor row lock first, in the store's lock order,
 *   and return the origin the caller must branch on.
 * - `authorizeBookingMutation` locks, decides and, when refusing, writes the quarantine row.
 *   The caller then commits (`return`) rather than throws, so the refusal survives.
 * - `fenceQueuedEffects` records one refusal per non-terminal operation of a case, which is
 *   what a populated cutover does to work that was already queued when the case turned out to
 *   be ambiguous.
 */
export interface CaseOriginRepository {
  read(companyId: string, caseId: string): Promise<CaseOriginRecord | null>;
  /** `SELECT ... FOR UPDATE` of the origin row. */
  lock(companyId: string, caseId: string): Promise<CaseOriginRecord | null>;
  /** The operation's case and that case's origin, resolved under the case lock. */
  lockOperation(companyId: string, operationId: string): Promise<CaseOriginOperationBinding | null>;
  authorizeBookingMutation(input: AuthorizeBookingMutationInput): Promise<BookingMutationAuthority>;
  /** Record the refusal for every queued, in-flight or unknown operation of the case. */
  fenceQueuedEffects(input: {
    readonly companyId: string;
    readonly caseId: string;
    readonly detectedAt: string;
  }): Promise<number>;
}
