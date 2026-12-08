/**
 * Contract plumbing between @teekirol/shared-types and Prisma.
 *
 * The contract schemas are the authority: every document is parsed on the way in
 * and on the way out, so a row that drifts from the published shape fails loudly
 * instead of flowing into a customer reply.
 *
 * Only the `safeParse` surface of a zod schema is used, so this package depends on
 * the contracts but not on zod itself.
 */
import type { $Enums } from '@prisma/client';

import type { ActionKind } from '@teekirol/shared-types';

import { contractViolation } from './errors.js';

/** The subset of a zod schema this package relies on. */
export interface ContractSchema<T> {
  safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues: unknown } };
}

/**
 * Action kinds are the one contract enum whose PostgreSQL spelling differs from
 * the TypeScript spelling, because `.` is not a Prisma identifier character. The
 * database stores the contract value (`booking.update`); the client speaks
 * `booking_update`. Both directions are total, so a new action kind is a type
 * error here rather than a silent miss.
 */
export const ACTION_KIND_TO_DB = {
  'booking.update': 'booking_update',
  'refund.issue': 'refund_issue',
  'card.replace': 'card_replace',
  'identity.verify': 'identity_verify',
} as const satisfies Readonly<Record<ActionKind, $Enums.ActionKind>>;

export const ACTION_KIND_FROM_DB = {
  booking_update: 'booking.update',
  refund_issue: 'refund.issue',
  card_replace: 'card.replace',
  identity_verify: 'identity.verify',
} as const satisfies Readonly<Record<$Enums.ActionKind, ActionKind>>;

export function actionKindToDb(action: ActionKind): $Enums.ActionKind {
  return ACTION_KIND_TO_DB[action];
}

export function actionKindFromDb(action: $Enums.ActionKind): ActionKind {
  return ACTION_KIND_FROM_DB[action];
}

/** Parse a document against its contract schema, or fail with `contract_violation`. */
export function parseContract<T>(schema: ContractSchema<T>, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw contractViolation(`${label} does not satisfy the v1 contracts`, {
      issues: result.error.issues,
    });
  }
  return result.data;
}

/** RFC 3339 in UTC, which every contract timestamp accepts. */
export function toIso(timestamp: Date): string {
  return timestamp.toISOString();
}

export function toIsoOrNull(timestamp: Date | null): string | null {
  return timestamp === null ? null : timestamp.toISOString();
}

/** Parse a contract timestamp for storage; throws `contract_violation` on garbage. */
export function toDate(timestamp: string): Date {
  const parsed = new Date(timestamp);
  if (Number.isNaN(parsed.getTime())) {
    throw contractViolation('timestamp is not a valid date', { timestamp });
  }
  return parsed;
}

export function toDateOrNull(timestamp: string | undefined): Date | null {
  return timestamp === undefined ? null : toDate(timestamp);
}
