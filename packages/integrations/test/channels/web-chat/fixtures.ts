import {
  caseSnapshotSchema,
  inboundMessageSchema,
  inboundMessageBatchSchema,
  outboundMessageSchema,
  type CaseSnapshot,
  type InboundMessage,
  type OutboundMessage,
} from '@teekirol/shared-types';

import caseBookingConfirmed from '@teekirol/shared-types/fixtures/v1/valid/case-snapshot.booking-confirmed.json';
import inboundWebChat from '@teekirol/shared-types/fixtures/v1/valid/inbound-message.web-chat.json';
import inboundBatchUnique from '@teekirol/shared-types/fixtures/v1/valid/inbound-message-batch.unique-deliveries.json';
import inboundBatchDuplicate from '@teekirol/shared-types/fixtures/v1/invalid/inbound-message-batch.duplicate-delivery.json';
import operationConfirmed from '@teekirol/shared-types/fixtures/v1/valid/operation.confirmed-booking.json';
import operationRejected from '@teekirol/shared-types/fixtures/v1/valid/operation.rejected-booking.json';
import operationUnknown from '@teekirol/shared-types/fixtures/v1/valid/operation.unknown-after-timeout.json';
import outboundAnswer from '@teekirol/shared-types/fixtures/v1/valid/outbound-message.answer-from-record.json';
import outboundConfirmed from '@teekirol/shared-types/fixtures/v1/valid/outbound-message.action-confirmed.json';
import outboundInventedReference from '@teekirol/shared-types/fixtures/v1/invalid/outbound-message.invented-reference.json';
import outboundPending from '@teekirol/shared-types/fixtures/v1/valid/outbound-message.pending-update.json';

/**
 * A's fixtures, parsed with A's schemas.
 *
 * Using the fixtures rather than hand-built documents means these tests fail when the
 * contract moves, and they never assert against a private copy of a shared example.
 */
export const fixtures = {
  caseSnapshot: caseSnapshotSchema.parse(caseBookingConfirmed) as CaseSnapshot,
  inboundMessage: inboundMessageSchema.parse(inboundWebChat) as InboundMessage,
  inboundBatchUnique: inboundMessageBatchSchema.parse(inboundBatchUnique),
  inboundBatchDuplicate,
  operationConfirmed: operationConfirmed,
  operationRejected: operationRejected,
  operationUnknown: operationUnknown,
  outboundAnswer: outboundMessageSchema.parse(outboundAnswer) as OutboundMessage,
  outboundConfirmed: outboundMessageSchema.parse(outboundConfirmed) as OutboundMessage,
  outboundPending: outboundMessageSchema.parse(outboundPending) as OutboundMessage,
  outboundInventedReference,
};

/** Every JSON path in a document, used to compare a built document with a fixture. */
export function keyPaths(value: unknown, path = '$'): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => keyPaths(item, `${path}[${index}]`));
  if (value !== null && typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .flatMap(([key, child]) => [`${path}.${key}`, ...keyPaths(child, `${path}.${key}`)])
      .sort();
  }
  return [];
}
