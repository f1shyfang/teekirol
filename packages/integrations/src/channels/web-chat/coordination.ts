import {
  OUTREACH_MESSAGE_SUBJECT,
  OUTREACH_QUESTION,
  coordinationCaseStateSchema,
  digestSchema,
  explanationSchema,
  shortTextSchema,
  timestampSchema,
  uuidSchema,
  type CoordinationCaseProjection,
  type CoordinationCaseState,
  type OutreachConsent,
  type OutreachConsentTerms,
  type OutreachDirectoryEntry,
} from '@teekirol/shared-types';
import { z } from 'zod';

/**
 * The customer-facing view of one outreach inquiry.
 *
 * A customer asked a question that needs someone outside Teekirol to answer it. Three
 * things have to be true on screen, in this order: the recipient, purpose, channel and the
 * *exact* text are shown before anything is sent; consent is an explicit, server-bound
 * decision on that exact text; and the answer, when it comes, names who gave it and when.
 *
 * This document is a presentation projection, not a second case vocabulary. It carries no
 * task, routing, provider, directory or reply-handle identifier: a customer sees who is
 * being asked, what will be said, and what came back. Every word of the outbound message is
 * derived from the consent terms the server froze, so what is displayed cannot drift from
 * what the digest covers.
 */

export const coordinationChannelLabelSchema = z.literal('Email');

export const coordinationRecipientSchema = z
  .object({
    /** The merchant as the directory names it. Never an address. */
    displayName: shortTextSchema,
    channel: coordinationChannelLabelSchema,
  })
  .strict();

export type CoordinationRecipient = z.infer<typeof coordinationRecipientSchema>;

/**
 * The proposal a customer is asked to approve, with the exact terms they approve.
 *
 * `consentDigest` travels back with the consent, so a changed question, recipient,
 * directory release, policy version or expiry cannot reuse an earlier decision.
 */
export const coordinationProposalViewSchema = z
  .object({
    proposalId: uuidSchema,
    consentDigest: digestSchema,
    recipient: coordinationRecipientSchema,
    /** One sentence: what we are asking this merchant, in customer words. */
    purpose: explanationSchema,
    subject: shortTextSchema,
    /** The complete outbound body, as it will be sent. */
    message: explanationSchema,
    /** What the message does not contain, so consent is informed. */
    disclosure: explanationSchema,
    expiresAt: timestampSchema,
    /** False when this customer cannot consent right now, with the reason below. */
    canConsent: z.boolean(),
    blockedReason: z
      .object({ code: shortTextSchema, detail: explanationSchema })
      .strict()
      .nullable(),
  })
  .strict();

export type CoordinationProposalView = z.infer<typeof coordinationProposalViewSchema>;

/** The attributed answer, or the explicit reason there is not one yet. */
export const coordinationAnswerViewSchema = z
  .object({
    value: z.enum(['yes', 'no', 'unknown']),
    /** The customer sentence for that answer value. */
    text: explanationSchema,
    /** Who said it, as the directory names them. */
    answeredBy: shortTextSchema,
    answeredAt: timestampSchema,
  })
  .strict();

export type CoordinationAnswerView = z.infer<typeof coordinationAnswerViewSchema>;

/**
 * Where the inquiry stands.
 *
 * `state` is the shared coordination vocabulary, `detail` and `nextStep` say what happened
 * and what happens next in plain language, and `pendingEffect` is true when a send may have
 * left Teekirol but has not been acknowledged. Nothing here reports an outcome the records
 * do not support: an unanswered question reads as waiting, and an unrecognised reply reads
 * as needing a person.
 */
export const coordinationStatusViewSchema = z
  .object({
    state: coordinationCaseStateSchema,
    headline: shortTextSchema,
    detail: explanationSchema,
    nextStep: explanationSchema,
    recipient: coordinationRecipientSchema.nullable(),
    purpose: explanationSchema.nullable(),
    /** The exact question the customer agreed to, once consent is recorded. */
    question: shortTextSchema.nullable(),
    /**
     * The inquiry this status belongs to.
     *
     * A control rendered beside the status names this proposal, so a page left open across a
     * cancelled inquiry and a later one cannot act on the later inquiry by accident.
     */
    proposalId: uuidSchema.nullable(),
    consentedAt: timestampSchema.nullable(),
    sentAt: timestampSchema.nullable(),
    expiresAt: timestampSchema.nullable(),
    answer: coordinationAnswerViewSchema.nullable(),
    pendingEffect: z.boolean(),
    canCancel: z.boolean(),
    canRefresh: z.boolean(),
  })
  .strict();

export type CoordinationStatusView = z.infer<typeof coordinationStatusViewSchema>;

/**
 * The whole coordination panel for one verified case.
 *
 * `available` is true only when this customer, on this case, could start a new inquiry. The
 * panel is omitted entirely (`coordination: null`) when the feature is off, so an ordinary
 * conversation looks exactly as it did before.
 */
export const coordinationViewSchema = z
  .object({
    available: z.boolean(),
    availableDetail: explanationSchema.nullable(),
    proposal: coordinationProposalViewSchema.nullable(),
    status: coordinationStatusViewSchema.nullable(),
  })
  .strict();

export type CoordinationView = z.infer<typeof coordinationViewSchema>;

/** The four explicit customer decisions, each bound to what the server showed. */
export const coordinationInquiryRequestSchema = z
  .object({
    caseId: uuidSchema,
    /**
     * The request the control that was rendered belongs to.
     *
     * The route issues one id per render, so a resubmitted form resolves to the proposal it
     * produced while a freshly rendered inquiry — after a cancel, a decline or an expiry —
     * opens a new one. Optional, so a direct API caller keeps its current behaviour.
     */
    requestId: uuidSchema.optional(),
  })
  .strict();
export type CoordinationInquiryRequest = z.infer<typeof coordinationInquiryRequestSchema>;

export const coordinationConsentRequestSchema = z
  .object({
    caseId: uuidSchema,
    proposalId: uuidSchema,
    consentDigest: digestSchema,
    /** An affirmative, explicit acknowledgement; a bare button cannot grant consent. */
    acknowledged: z.literal(true),
  })
  .strict();
export type CoordinationConsentRequest = z.infer<typeof coordinationConsentRequestSchema>;

export const coordinationDeclineRequestSchema = z
  .object({ caseId: uuidSchema, proposalId: uuidSchema })
  .strict();
export type CoordinationDeclineRequest = z.infer<typeof coordinationDeclineRequestSchema>;

export const coordinationCancelRequestSchema = z
  .object({
    caseId: uuidSchema,
    /** The inquiry the control that was rendered was shown for. Optional for direct callers. */
    proposalId: uuidSchema.optional(),
  })
  .strict();
export type CoordinationCancelRequest = z.infer<typeof coordinationCancelRequestSchema>;

export const coordinationOutcomeSchema = z.enum([
  'recorded',
  'already_recorded',
  'not_available',
  'stale',
  'blocked',
]);
export type CoordinationOutcome = z.infer<typeof coordinationOutcomeSchema>;

export const coordinationResponseSchema = z
  .object({
    outcome: coordinationOutcomeSchema,
    detail: explanationSchema,
    coordination: coordinationViewSchema,
  })
  .strict();
export type CoordinationResponse = z.infer<typeof coordinationResponseSchema>;

export const coordinationStatusResponseSchema = z
  .object({ coordination: coordinationViewSchema })
  .strict();
export type CoordinationStatusResponse = z.infer<typeof coordinationStatusResponseSchema>;

/** What the customer is told the message will not contain. */
export const COORDINATION_DISCLOSURE =
  'It contains only the question. No name, booking reference, appointment time or reason is sent.';

/** The sentence a customer reads as the purpose of the contact. */
export function coordinationPurpose(recipient: string): string {
  return `Ask ${recipient} whether they offer step-free entry.`;
}

const ANSWER_TEXT: Readonly<Record<'yes' | 'no' | 'unknown', string>> = {
  yes: 'Yes, they offer step-free entry.',
  no: 'No, they do not offer step-free entry.',
  unknown: 'They did not confirm whether they offer step-free entry.',
};

const STATE_HEADLINES: Readonly<Record<CoordinationCaseState, string>> = {
  pending: 'Ready for your decision',
  waiting_on_merchant: 'Waiting for the merchant',
  answered: 'Answered by the merchant',
  cancelled: 'Cancelled',
  needs_review: 'Needs a person to check',
};

const STATE_DETAIL: Readonly<Record<CoordinationCaseState, string>> = {
  pending: 'Teekirol has not contacted anyone. The question and the merchant are shown in full before you decide.',
  waiting_on_merchant: 'We sent the question you approved. Nothing else has been shared.',
  answered: 'The merchant replied, and the answer is attributed to them below.',
  cancelled: 'No further message will be sent for this question.',
  needs_review:
    'We could not use the reply as an answer about step-free entry. An adviser will check it before anything else happens.',
};

/**
 * The review detail when the records hold no answer at all.
 *
 * A review can come from a silent merchant, an unconfirmed send or a reply nobody has read
 * yet. Without a durable record that an answer arrived, the copy says what is true of every
 * one of those: the answer is not settled and a person will check. It does not imply a reply.
 */
const REVIEW_NO_RECEIVED_ANSWER =
  'We could not confirm an answer about step-free entry. An adviser will check before anything else happens.';

/**
 * The detail for a send that is not acknowledged yet.
 *
 * A delivery record is the only proof a message reached the merchant, so an inquiry with no
 * acknowledgement says exactly that instead of claiming a send.
 */
const UNSENT_DETAIL = 'We have not yet confirmed that the question you approved reached the merchant.';
const CANCELLED_AFTER_SEND =
  'The merchant was already contacted, and no further message will be sent for this question.';
const CANCELLED_BEFORE_SEND = 'No message was sent for this question, and none will be.';
/**
 * A cancellation that leaves an effect unaccounted for.
 *
 * A cancelled inquiry is not proof that nothing left, so the copy neither claims the merchant
 * was contacted nor claims nothing was sent: it names what is unconfirmed and stops there. An
 * empty lookup is not evidence that a message could never arrive.
 */
const CANCELLED_WITH_UNCONFIRMED_SEND =
  'We are still confirming whether an earlier message about this question reached the merchant. No further message will be sent.';

const STATE_NEXT_STEP: Readonly<Record<CoordinationCaseState, string>> = {
  pending: 'Check the recipient, the question and the expiry, then accept or decline.',
  waiting_on_merchant: 'You can close this page. The answer will appear here when the merchant replies.',
  answered: 'Use the answer as you need. Booking changes still follow their own confirmation.',
  cancelled: 'Nothing further will be sent. Ask again if you would like us to contact a merchant.',
  needs_review: 'An adviser will review the reply. Nothing is sent to the merchant in the meantime.',
};

/** Next step when a send is not acknowledged: the customer waits, a person can check. */
const UNSENT_NEXT_STEP =
  'Wait for the reply. If this stays unconfirmed, an adviser will check the send before anything else happens.';

/** Next step when a review holds no answer: a person decides, and nothing is promised. */
const REVIEW_NO_RECEIVED_ANSWER_NEXT_STEP =
  'An adviser will check what happened. Nothing is sent to the merchant in the meantime.';

export interface DeriveCoordinationViewInput {
  /** Server time, used to decide whether a consent or reply handle has expired. */
  readonly now: string;
  /** False when the customer has no live inquiry and none may be started. */
  readonly available: boolean;
  readonly availableDetail?: string;
  /** The stored proposal, or the active grant, for this case. */
  readonly consent: OutreachConsent | null;
  /** The directory entry the proposal resolves to, for the display name. */
  readonly recipient: OutreachDirectoryEntry | null;
  /** True when the case is owned by an operator, or automation is paused. */
  readonly operatorOwnsCase: boolean;
  /** The coordinator's projection, when a run exists. */
  readonly projection?: CoordinationCaseProjection;
  /** The expiry shown for a proposal that has not been answered or sent. */
  readonly consentExpiresAt?: string;
  /** When a send is acknowledged, from the delivery record. Never guessed. */
  readonly sentAt?: string;
  /** When accepted evidence was received, from the evidence record. Never `now`. */
  readonly answeredAt?: string;
}

function stateOf(input: DeriveCoordinationViewInput): CoordinationCaseState | null {
  // An approval that lapsed before the customer decided is not a decision: the panel offers
  // fresh terms instead of a state for an inquiry nobody granted.
  if (input.consent !== null && input.consent.status === 'proposed' && lapsed(input.consent.terms.expiresAt, input.now)) {
    return null;
  }
  if (input.projection !== undefined) return input.projection.caseState;
  const status = input.consent?.status;
  if (status === 'proposed') return 'pending';
  if (status === 'declined' || status === 'revoked') return 'cancelled';
  if (status === 'active') return 'waiting_on_merchant';
  return null;
}

function termsOf(input: DeriveCoordinationViewInput): OutreachConsentTerms | null {
  return input.consent?.terms ?? null;
}

/** True when `instant` has passed. An unparseable value is not treated as an expiry. */
function lapsed(instant: string | undefined, now: string): boolean {
  if (instant === undefined) return false;
  const at = Date.parse(instant);
  const atNow = Date.parse(now);
  return Number.isFinite(at) && Number.isFinite(atNow) && at <= atNow;
}

/**
 * What happened, in the customer's words.
 *
 * A delivery acknowledgement is the only record that a message reached the merchant, so an
 * unacknowledged send is described as exactly that rather than as a send. The coordinator's
 * internal reason is deliberately not shown: it names checks, not outcomes.
 *
 * Two facts decide the copy beyond the state. `pendingEffect` is the case's outstanding
 * effect — a send that may have left — and `receivedButUnprocessed` is the case's durable
 * record that a timely answer arrived and has not become a result. Both are typed facts, not
 * parsed prose, so this copy cannot drift from what the records hold.
 */
function detailFor(input: {
  readonly state: CoordinationCaseState;
  readonly acknowledged: boolean;
  readonly pendingEffect: boolean;
  readonly receivedButUnprocessed: boolean;
}): string {
  const { state, acknowledged, pendingEffect, receivedButUnprocessed } = input;
  if (state === 'waiting_on_merchant') return acknowledged ? STATE_DETAIL.waiting_on_merchant : UNSENT_DETAIL;
  if (state === 'cancelled') {
    // A cancellation is not proof that nothing left: an unaccounted effect keeps the copy
    // from claiming that no message was sent.
    if (pendingEffect) return CANCELLED_WITH_UNCONFIRMED_SEND;
    return acknowledged ? CANCELLED_AFTER_SEND : CANCELLED_BEFORE_SEND;
  }
  // A review with no durable answer behind it must not imply a reply the records do not hold.
  if (state === 'needs_review' && !receivedButUnprocessed) return REVIEW_NO_RECEIVED_ANSWER;
  return STATE_DETAIL[state];
}

/**
 * Build the customer's coordination panel.
 *
 * Every field comes from a stored consent, the directory release it named, or the
 * coordinator's projection. The function never states that a message was sent, or that an
 * answer exists, without a record behind it.
 */
export function deriveCoordinationView(input: DeriveCoordinationViewInput): CoordinationView {
  const consent = input.consent;
  const terms = termsOf(input);
  const state = stateOf(input);
  const projection = input.projection;
  const displayName =
    projection?.attribution?.displayName ?? terms?.merchantDisplayName ?? input.recipient?.displayName;

  const proposalLapsed = terms !== null && lapsed(terms.expiresAt, input.now);

  const proposal: CoordinationProposalView | null =
    consent !== null && consent.status === 'proposed' && terms !== null && !proposalLapsed
      ? coordinationProposalViewSchema.parse({
          proposalId: consent.proposalId,
          consentDigest: consent.consentDigest,
          recipient: { displayName: terms.merchantDisplayName, channel: 'Email' },
          purpose: coordinationPurpose(terms.merchantDisplayName),
          subject: OUTREACH_MESSAGE_SUBJECT,
          message: terms.question,
          disclosure: COORDINATION_DISCLOSURE,
          expiresAt: terms.expiresAt,
          canConsent: !input.operatorOwnsCase,
          blockedReason: input.operatorOwnsCase
            ? { code: 'operator_owns_case', detail: 'An adviser is handling this request, so nothing is sent automatically.' }
            : null,
        })
      : null;

  // The expiry sentence belongs to an approval that can still be used. A closed inquiry has
  // no deadline left to state, and saying one would read as a claim about the past.
  const expiry =
    state === 'pending' || state === 'waiting_on_merchant'
      ? (terms?.expiresAt ?? projection?.consentExpiresAt ?? input.consentExpiresAt ?? null)
      : null;
  const sentAt = input.sentAt ?? null;
  const acknowledged = sentAt !== null;
  // The case's outstanding effect and its durable received answer, both from the coordinator.
  const pendingEffect = projection?.pendingEffect === true;

  const status: CoordinationStatusView | null =
    state === null
      ? null
      : coordinationStatusViewSchema.parse({
          state,
          headline: STATE_HEADLINES[state],
          detail: detailFor({
            state,
            acknowledged,
            pendingEffect,
            receivedButUnprocessed: projection?.receivedButUnprocessed === true,
          }),
          nextStep:
            state === 'waiting_on_merchant' && !acknowledged
              ? UNSENT_NEXT_STEP
              : state === 'needs_review' && projection?.receivedButUnprocessed !== true
                ? REVIEW_NO_RECEIVED_ANSWER_NEXT_STEP
                : STATE_NEXT_STEP[state],
          recipient: displayName === undefined
            ? null
            : { displayName, channel: 'Email' },
          purpose: displayName === undefined ? null : coordinationPurpose(displayName),
          question: terms?.question ?? projection?.question ?? null,
          proposalId: projection?.proposalId ?? consent?.proposalId ?? null,
          consentedAt: consent?.consentedAt ?? null,
          sentAt,
          expiresAt: expiry !== null && !lapsed(expiry, input.now) ? expiry : null,
          answer:
            state === 'answered' && projection?.answer !== undefined && input.answeredAt !== undefined
              ? coordinationAnswerViewSchema.parse({
                  value: projection.answer,
                  text: ANSWER_TEXT[projection.answer],
                  answeredBy: projection.attribution?.displayName ?? displayName ?? 'the merchant',
                  answeredAt: input.answeredAt,
                })
              : null,
          pendingEffect,
          canCancel: (state === 'pending' || state === 'waiting_on_merchant') && !proposalLapsed,
          // Only an inquiry that may still be answered offers a check for a reply: a result,
          // a review or a cancellation has nothing left to check.
          canRefresh: state === 'waiting_on_merchant',
        });

  return coordinationViewSchema.parse({
    available: input.available && !input.operatorOwnsCase,
    availableDetail: input.available && !input.operatorOwnsCase
      ? COORDINATION_AVAILABLE_DETAIL
      : input.operatorOwnsCase
        ? 'An adviser is handling this request, so nothing is sent automatically.'
        : (input.availableDetail ?? null),
    proposal,
    status,
  });
}

/** The sentence beside the control that starts an inquiry. */
export const COORDINATION_AVAILABLE_DETAIL =
  `We can ask one merchant, by email, a single question: “${OUTREACH_QUESTION.text}” You will see the exact wording first.`;
