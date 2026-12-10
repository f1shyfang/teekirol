import type { Channel, Consent, OutboundMessage } from '@teekirol/shared-types';

import { buildReplySubject, renderReplySubject, sanitiseHeaderValue } from './headers.js';
import { resolveThreading } from './threading.js';
import type {
  EmailDispatch,
  EmailMailbox,
  EmailOutboundBlockCode,
  EmailThreadStore,
  EmailThreadingOutcome,
} from './ports.js';

/**
 * Outbound rules for the email channel.
 *
 * The channel the customer used owns the conversation: a reply goes to that channel. Sending
 * on a different channel is a channel change, and a channel change needs consent that was
 * captured and recorded, not inferred. The adapter therefore refuses to send this reply when
 * the case did not start on email and consent is not `granted`.
 */

export type OutboundGuard =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly code: EmailOutboundBlockCode; readonly detail: string };

export interface OutboundGuardInput {
  readonly message: OutboundMessage;
  readonly mailbox: EmailMailbox;
  readonly caseOriginChannel: Channel;
  readonly consent?: Consent;
  /** The destination address, already normalised. */
  readonly to: string;
}

export function evaluateOutboundGuard(input: OutboundGuardInput): OutboundGuard {
  const { message, mailbox, caseOriginChannel, consent, to } = input;

  if (message.to.channel !== 'email') {
    return block(
      'not_email_channel',
      `the email adapter cannot deliver to the ${message.to.channel} channel`,
    );
  }
  if (to.length === 0) {
    return block('invalid_message', 'destination address is not an email address');
  }
  if (message.companyId !== mailbox.companyId) {
    return block(
      'company_mismatch',
      'the sending mailbox belongs to a different company than the message',
    );
  }
  if (to !== message.to.address.trim().toLowerCase()) {
    return block('invalid_message', 'destination address changed after normalisation');
  }
  if (caseOriginChannel !== 'email' && consent?.status !== 'granted') {
    return block(
      'consent_required',
      `replying by email to a ${caseOriginChannel} conversation needs granted consent; consent is ${
        consent?.status ?? 'missing'
      }`,
    );
  }
  return { allowed: true };
}

function block(code: EmailOutboundBlockCode, detail: string): OutboundGuard {
  return { allowed: false, code, detail };
}

export interface OutboundPlan {
  readonly dispatch: EmailDispatch;
  readonly threading: EmailThreadingOutcome;
  readonly subject: string;
  /**
   * Size, in UTF-16 code units, of the complete subject candidate: the supplied subject before
   * any normalisation and the complete rendered subject before the header cap, whichever is
   * longer.
   *
   * The header that goes out is shortened to fit; this number is what the platform guard
   * measures, so a subject that would be cut on the way out is refused on its real length
   * instead of being admitted as the shorter string.
   */
  readonly subjectCodeUnits: number;
}

export interface BuildOutboundDispatchInput {
  readonly message: OutboundMessage;
  readonly mailbox: EmailMailbox;
  readonly threads: EmailThreadStore;
  /** Destination address, already normalised. */
  readonly to: string;
  /** Explicit subject from the caller; otherwise a reply reuses the parent's subject. */
  readonly subject?: string;
  readonly defaultSubject: string;
  readonly maxReferences?: number;
}

/**
 * Builds the provider-ready message: threading headers resolved against this case's own
 * sent messages, a sanitised subject, and the outbound `messageId` as the idempotency key
 * so a provider can deduplicate a repeat.
 */
export async function buildOutboundDispatch(input: BuildOutboundDispatchInput): Promise<OutboundPlan> {
  const { message, mailbox, threads, to, subject, defaultSubject, maxReferences } = input;
  const threading = await resolveThreading({
    threads,
    companyId: message.companyId,
    caseId: message.caseId,
    ...(message.inReplyToMessageId !== undefined ? { inReplyToMessageId: message.inReplyToMessageId } : {}),
    ...(maxReferences !== undefined ? { maxReferences } : {}),
  });

  const explicit = subject !== undefined ? sanitiseHeaderValue(subject) : '';
  const base = explicit.length > 0 ? explicit : threading.previousSubject;
  // The complete rendered subject, before the header cap. A reply prepends `Re: ` and may reuse
  // a long thread subject, so the rendered value is measured rather than its base.
  const rendered =
    threading.outcome.mode === 'reply'
      ? renderReplySubject(base, defaultSubject)
      : explicit.length > 0
        ? explicit
        : sanitiseHeaderValue(defaultSubject);
  const replySubject =
    threading.outcome.mode === 'reply'
      ? buildReplySubject(base, defaultSubject)
      : rendered;

  // The complete candidate: the supplied subject exactly as the caller wrote it — before the
  // newline projection, the whitespace collapsing and the trim — and the complete rendered
  // subject before the header cap. Whoever measures the smaller of the two would admit a
  // subject that is cut on the way out.
  const subjectCodeUnits = Math.max(subject?.length ?? 0, rendered.length);

  return {
    dispatch: {
      companyId: message.companyId,
      caseId: message.caseId,
      messageId: message.messageId,
      from: mailbox.address,
      to,
      subject: replySubject.length > 0 ? replySubject : sanitiseHeaderValue(defaultSubject),
      text: message.content.text,
      headers: threading.headers,
    },
    threading: threading.outcome,
    subject: replySubject,
    subjectCodeUnits,
  };
}
