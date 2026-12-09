import type {
  ActionKind,
  Channel,
  ChatActionState,
  ChatMessageView,
  ChatVerificationSummary,
  CoordinationStatusView,
} from '@teekirol/integrations';

/**
 * Human wording for the chat screen.
 *
 * Labels follow DESIGN.md: sentence case, plain language, and a visible word beside every
 * colour. `actionStateTone` maps each state onto the semantic colour pair, so the same
 * mapping holds in the transcript and in the case panel.
 */

export type Tone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

export const ACTION_STATE_LABELS: Readonly<Record<ChatActionState, string>> = {
  none: 'No change yet',
  offered: 'Times available',
  awaiting_confirmation: 'Ready to confirm',
  pending: 'Submitted, waiting on the booking system',
  confirmed: 'Confirmed',
  failed: 'Not changed',
  needs_review: 'Checking the result',
  awaiting_approval: 'Waiting for approval',
  handed_off: 'With an adviser',
};

export function actionStateTone(state: ChatActionState): Tone {
  switch (state) {
    case 'confirmed':
      return 'success';
    case 'pending':
      return 'info';
    case 'failed':
      return 'danger';
    case 'needs_review':
    case 'awaiting_approval':
    case 'handed_off':
      return 'warning';
    default:
      return 'neutral';
  }
}

export const ACTION_LABELS: Readonly<Record<ActionKind, string>> = {
  'booking.update': 'changing this booking',
  'refund.issue': 'issuing this refund',
  'card.replace': 'ordering a replacement card',
  'identity.verify': 'confirming your identity',
};

export const CHANNEL_LABELS: Readonly<Record<Channel, string>> = {
  web_chat: 'Web chat',
  email: 'Email',
  voice: 'Phone',
  sms: 'SMS',
  whatsapp: 'WhatsApp',
};

export const VERIFICATION_STATUS_LABELS: Readonly<Record<ChatVerificationSummary['status'], string>> = {
  pending: 'Not verified',
  succeeded: 'Verified',
  failed: 'Verification failed',
  expired: 'Verification expired',
  locked: 'Verification locked',
  abandoned: 'Verification stopped',
};

export const RESOLUTION_TONES: Readonly<Record<NonNullable<ChatMessageView['resolution']>['kind'], Tone>> = {
  confirmed: 'success',
  pending: 'info',
  answered: 'info',
  next_step: 'neutral',
};

/**
 * A timestamp in the company's local time, with the zone named, so a customer reading on a
 * phone in another state is not misled by an unlabelled clock.
 */
export function formatTimestamp(iso: string, timeZone = 'Australia/Sydney'): string {
  const formatted = new Intl.DateTimeFormat('en-AU', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone,
  }).format(new Date(iso));
  return `${formatted} (${timeZone} time)`;
}

/** A short label for an operation status detail, from the shared status vocabulary. */
export function operationDetailLabel(detail: string): string {
  switch (detail) {
    case 'awaiting_approval':
      return 'Waiting for approval';
    case 'awaiting_dispatch':
      return 'Queued';
    case 'dispatched':
      return 'Sent to the booking system';
    case 'retrying':
      return 'Retrying';
    case 'timeout_after_write':
      return 'No confirmation yet';
    case 'provider_error':
      return 'Booking system error';
    case 'policy_denied':
      return 'Not allowed by policy';
    case 'validation_failed':
      return 'Refused by the booking system';
    case 'reconciled':
      return 'Confirmed by the booking system';
    default:
      return detail;
  }
}

/**
 * Wording for the merchant inquiry.
 *
 * The state names come from the shared coordination vocabulary, so the operator console and
 * the customer chat describe the same record the same way. Each state keeps a visible word
 * beside its colour.
 */
export const COORDINATION_STATE_LABELS: Readonly<Record<CoordinationStatusView['state'], string>> = {
  pending: 'Waiting for your decision',
  waiting_on_merchant: 'Waiting for the merchant',
  answered: 'Answered',
  cancelled: 'Cancelled',
  needs_review: 'Needs a person',
};

export function coordinationTone(state: CoordinationStatusView['state']): Tone {
  switch (state) {
    case 'answered':
      return 'success';
    case 'waiting_on_merchant':
      return 'info';
    case 'needs_review':
      return 'warning';
    case 'cancelled':
      return 'neutral';
    default:
      return 'neutral';
  }
}

export const COORDINATION_CONSENT_STATUS_LABELS: Readonly<Record<string, string>> = {
  proposed: 'Waiting for the customer',
  active: 'Approved by the customer',
  revoked: 'Cancelled',
  declined: 'Declined',
  expired: 'Expired',
};
