/**
 * Shared fixtures for the PostgreSQL suites.
 *
 * The documents are the ones A published: the same files both contract runtimes
 * verify. A row that cannot round-trip one of them is a persistence bug, not a
 * fixture problem.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import type {
  ActionProposal,
  Approval,
  AuditEvent,
  CaseSnapshot,
  Confirmation,
  Handoff,
  InboundMessage,
  Operation,
  NewCaseOrigin,
  OutboundMessage,
  PolicyDecision,
  ServiceCase,
  Verification,
} from '@teekirol/shared-types';
import { CASE_ORIGIN_WRITER_GENERATION } from '@teekirol/shared-types';

const FIXTURE_DIRECTORY = join(__dirname, '../../../../shared-types/fixtures/v1/valid');

function load<T>(name: string): T {
  return JSON.parse(readFileSync(join(FIXTURE_DIRECTORY, name), 'utf8')) as T;
}

export function bookingConfirmedSnapshot(): CaseSnapshot {
  return load<CaseSnapshot>('case-snapshot.booking-confirmed.json');
}

export function unknownOutcomeSnapshot(): CaseSnapshot {
  return load<CaseSnapshot>('case-snapshot.unknown-outcome-handoff.json');
}

export function refundAwaitingApprovalSnapshot(): CaseSnapshot {
  return load<CaseSnapshot>('case-snapshot.refund-awaiting-approval.json');
}

export function confirmedBookingOperation(): Operation {
  return load<Operation>('operation.confirmed-booking.json');
}

export function rejectedBookingOperation(): Operation {
  return load<Operation>('operation.rejected-booking.json');
}

export function unknownBookingOperation(): Operation {
  return load<Operation>('operation.unknown-after-timeout.json');
}

export function bookingChangeConfirmation(): Confirmation {
  return load<Confirmation>('confirmation.booking-change.json');
}

export function allowBookingDecision(): PolicyDecision {
  return load<PolicyDecision>('policy-decision.allow-booking.json');
}

export function pendingRefundApproval(): Approval {
  return load<Approval>('approval.pending-refund.json');
}

export function approvedRefundApproval(): Approval {
  return load<Approval>('approval.approved-refund.json');
}

export function operatorAcceptedHandoff(): Handoff {
  return load<Handoff>('handoff.operator-accepted.json');
}

export function webChatInbound(): InboundMessage {
  return load<InboundMessage>('inbound-message.web-chat.json');
}

export function pendingUpdateReply(): OutboundMessage {
  return load<OutboundMessage>('outbound-message.pending-update.json');
}

export function actionConfirmedReply(): OutboundMessage {
  return load<OutboundMessage>('outbound-message.action-confirmed.json');
}

export function operationResultAuditEvent(): AuditEvent {
  return load<AuditEvent>('audit-event.operation-result.json');
}

export function bookingChangeCase(): ServiceCase {
  return load<ServiceCase>('case.booking-change-open.json');
}

export function openedRequestCase(): ServiceCase {
  return load<ServiceCase>('case.request-opened.json');
}

export function succeededVerification(): Verification {
  return load<Verification>('verification.succeeded-booking.json');
}

export function confirmedBookingProposal(): ActionProposal {
  return load<ActionProposal>('action-proposal.confirmed-booking.json');
}

/**
 * A pending operation bound to the booking proposal, for claim races. The fixtures
 * only publish decided operations, so the pending state is derived here rather than
 * invented in the contracts.
 */
export function pendingBookingOperation(
  overrides: { readonly operationId?: string; readonly operationKey?: string } = {},
): Operation {
  const confirmed = confirmedBookingOperation();
  const operationId = overrides.operationId ?? nextUuid();
  return {
    contractVersion: confirmed.contractVersion,
    operationId,
    operationKey: overrides.operationKey ?? `booking.change-${operationId.slice(0, 8)}-20260306`,
    companyId: confirmed.companyId,
    caseId: confirmed.caseId,
    proposalId: confirmed.proposalId,
    action: confirmed.action,
    parametersDigest: confirmed.parametersDigest,
    requestedAt: '2026-03-04T02:19:00.000Z',
    status: 'pending',
    statusDetail: 'awaiting_dispatch',
    attempts: [],
    requiresReconciliation: false,
    connector: confirmed.connector,
  };
}

let counter = 0;

/** A valid uuid for objects a test has to invent (a second proposal, an operator, a message). */
export function nextUuid(): string {
  counter += 1;
  return `00000000-0000-4000-8000-${counter.toString(16).padStart(12, '0')}`;
}

/**
 * The origin the suites create their cases under.
 *
 * These are the legacy assisted booking path's own cases: the store, the gateway and the engine
 * spec build them directly rather than through a delivery, so the origin is declared by the writer
 * and carries that declaration as its single evidence reference.
 */
export function legacyWebChatOrigin(): NewCaseOrigin {
  return {
    origin: 'legacy_web_chat',
    writerGeneration: CASE_ORIGIN_WRITER_GENERATION,
    evidence: [{ kind: 'writer_declaration', reference: 'legacy-web-chat-test-writer' }],
  };
}
