import type { ApprovalStatus, CaseStatus, Money, OperationStatus, WaitReason } from './api';

export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

export const CHANNEL_LABELS: Readonly<Record<string, string>> = {
  web_chat: 'Web chat',
  email: 'Email',
  voice: 'Voice',
  sms: 'SMS',
  whatsapp: 'WhatsApp',
};

export const WAIT_REASON_LABELS: Readonly<Record<WaitReason, string>> = {
  uncertain_operation: 'Outcome unknown',
  approval_required: 'Approval needed',
  identity_unresolved: 'Identity unresolved',
  customer_requested_transfer: 'Customer asked for a person',
  awaiting_operator: 'Waiting for an operator',
  awaiting_backend: 'Waiting for a backend',
  awaiting_customer: 'Waiting for the customer',
  automation: 'With automation',
  resolved: 'Resolved',
};

export const WAIT_REASON_TONES: Readonly<Record<WaitReason, Tone>> = {
  uncertain_operation: 'warning',
  approval_required: 'warning',
  identity_unresolved: 'warning',
  customer_requested_transfer: 'info',
  awaiting_operator: 'info',
  awaiting_backend: 'info',
  awaiting_customer: 'neutral',
  automation: 'neutral',
  resolved: 'success',
};

export const CASE_STATUS_LABELS: Readonly<Record<CaseStatus, string>> = {
  open: 'Open',
  awaiting_customer: 'Waiting for the customer',
  awaiting_operator: 'Waiting for an operator',
  awaiting_approval: 'Awaiting approval',
  awaiting_backend: 'Awaiting backend',
  resolved: 'Resolved',
  closed: 'Closed',
  handed_off: 'Handed off',
};

export const CASE_STATUS_TONES: Readonly<Record<CaseStatus, Tone>> = {
  open: 'info',
  awaiting_customer: 'neutral',
  awaiting_operator: 'info',
  awaiting_approval: 'warning',
  awaiting_backend: 'info',
  resolved: 'success',
  closed: 'neutral',
  handed_off: 'warning',
};

export const OPERATION_STATUS_LABELS: Readonly<Record<OperationStatus, string>> = {
  pending: 'Pending',
  in_flight: 'In flight',
  confirmed: 'Confirmed',
  rejected: 'Rejected',
  failed: 'Failed',
  unknown: 'Outcome unknown',
};

export const OPERATION_STATUS_TONES: Readonly<Record<OperationStatus, Tone>> = {
  pending: 'neutral',
  in_flight: 'info',
  confirmed: 'success',
  rejected: 'danger',
  failed: 'danger',
  unknown: 'warning',
};

export const APPROVAL_STATUS_LABELS: Readonly<Record<ApprovalStatus, string>> = {
  pending: 'Pending',
  approved: 'Approved',
  rejected: 'Rejected',
  expired: 'Expired',
};

export const APPROVAL_STATUS_TONES: Readonly<Record<ApprovalStatus, Tone>> = {
  pending: 'warning',
  approved: 'success',
  rejected: 'danger',
  expired: 'neutral',
};

export const POLICY_OUTCOME_LABELS: Readonly<Record<string, string>> = {
  allow: 'Allowed',
  deny: 'Denied',
  require_approval: 'Approval required',
  review: 'Needs review',
};

export const POLICY_OUTCOME_TONES: Readonly<Record<string, Tone>> = {
  allow: 'success',
  deny: 'danger',
  require_approval: 'warning',
  review: 'warning',
};

export const VERIFICATION_STATUS_LABELS: Readonly<Record<string, string>> = {
  verified: 'Verified',
  pending: 'Pending',
  failed: 'Failed',
  expired: 'Expired',
  not_started: 'Not started',
};

export const HANDOFF_REASON_LABELS: Readonly<Record<string, string>> = {
  customer_request: 'Customer request',
  approval_required: 'Approval required',
  identity_unresolved: 'Identity unresolved',
  cannot_complete: 'Cannot be completed here',
  uncertain_operation: 'Operation outcome unknown',
  policy_review: 'Policy review',
};

const TIME_FORMAT = new Intl.DateTimeFormat('en-AU', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
  timeZone: 'UTC',
});

/** Timestamps are shown in UTC with the zone named, so two channels agree. */
export function formatTimestamp(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return `${TIME_FORMAT.format(date)} UTC`;
}

export function formatMinorMoney(money: Money): string {
  return new Intl.NumberFormat('en-AU', {
    style: 'currency',
    currency: money.currency,
    minimumFractionDigits: 2,
  }).format(money.amountMinor / 100);
}

/** A digest shortened for one-line copy; the full value stays in the title attribute. */
export function shortDigest(digest: string): string {
  return digest.length <= 20 ? digest : `${digest.slice(0, 14)}…${digest.slice(-4)}`;
}

export function titleCase(value: string): string {
  return value.replaceAll('_', ' ');
}

export function parameterLabel(key: string): string {
  const spaced = key.replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2').replaceAll('_', ' ');
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/** Render a parameter value without inventing formatting for nested objects. */
export function parameterValue(value: unknown): string {
  if (value === null) return 'None';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value);
}

/**
 * Wording for the merchant inquiry section of a case.
 *
 * The state names are the shared coordination vocabulary; each keeps a visible word beside
 * its colour, as the rest of the console does.
 */
export const COORDINATION_LABELS: Readonly<
  Record<'pending' | 'waiting_on_merchant' | 'answered' | 'cancelled' | 'needs_review', string>
> = {
  pending: 'Waiting for the customer',
  waiting_on_merchant: 'Waiting for the merchant',
  answered: 'Answered',
  cancelled: 'Cancelled',
  needs_review: 'Needs review',
};

export const COORDINATION_TONES: Readonly<
  Record<'pending' | 'waiting_on_merchant' | 'answered' | 'cancelled' | 'needs_review', Tone>
> = {
  pending: 'neutral',
  waiting_on_merchant: 'info',
  answered: 'success',
  cancelled: 'neutral',
  needs_review: 'warning',
};

export const COORDINATION_CONSENT_LABELS: Readonly<Record<string, string>> = {
  proposed: 'Waiting for the customer',
  active: 'Approved by the customer',
  revoked: 'Cancelled',
  declined: 'Declined',
  expired: 'Expired',
};

/** Delivery states as shown beside the case's separate reconciliation status. */
export const COORDINATION_DELIVERY_LABELS: Readonly<Record<string, string>> = {
  prepared: 'Prepared, not sent',
  in_flight: 'Outcome pending, waiting for the transport record',
  accepted: 'Accepted by the transport',
  failed: 'Delivery failed',
  unknown: 'Unconfirmed',
  review: 'Under review',
  cancelled: 'Cancelled before it was sent',
};
